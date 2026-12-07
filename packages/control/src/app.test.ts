import { Meeting, sha256Hex, type CostMonth, type VmPowerState } from "@cloudpilot/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { API_METHODS, createApp, runningMeetings, type Req } from "./app.js";
import { AzureVmController, type VmController } from "./azure.js";
import type { Config } from "./config.js";
import { MemoryStore } from "./store.js";

const OWNER = "cp_owner_token";
const KEY = "signing";

class FakeVm implements VmController {
  power: VmPowerState = "deallocated";
  size = "Standard_B2als_v2";
  ip: string | null = "1.2.3.4";
  calls: string[] = [];
  async status() {
    return {
      power: this.power,
      size: this.size,
      region: "centralindia",
      fqdn: this.ip ? "box.centralindia.cloudapp.azure.com" : null,
      publicIp: this.ip,
      since: null,
    };
  }
  async start() {
    this.calls.push("start");
    this.ip = "1.2.3.4";
    this.power = "running";
  }
  async deallocate() {
    this.calls.push("deallocate");
    this.power = "deallocated";
  }
  async ensurePublicIp() {
    this.calls.push("address");
    this.ip = "1.2.3.4";
  }
  async releasePublicIp() {
    this.calls.push("release");
    const had = !!this.ip;
    this.ip = null;
    return had;
  }
  async resize(s: string) {
    this.calls.push(`resize:${s}`);
    this.size = s;
  }
}

let store: MemoryStore;
let vm: FakeVm;
let clock: Date;
let api: ReturnType<typeof createApp>;

const call = (method: string, path: string, body?: unknown, token: string | null = OWNER) =>
  api.handle({
    method,
    path,
    body,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  } satisfies Req);

beforeEach(async () => {
  store = new MemoryStore();
  vm = new FakeVm();
  clock = new Date("2026-11-15T04:00:00Z");
  api = createApp({
    store,
    vm,
    ownerTokenSha256: await sha256Hex(OWNER),
    signingKey: KEY,
    budgetUsd: 8,
    prejoinMinutes: 8,
    now: () => clock,
  });
});

const meeting = {
  autoJoin: true,
  title: "Ops Mgmt",
  url: "https://meet.google.com/abc-defg-hij",
  startAt: "2026-11-15T04:30:00Z",
  endAt: "2026-11-15T06:00:00Z",
};

describe("auth", () => {
  it("rejects missing and wrong tokens", async () => {
    expect((await call("GET", "/vm/status", undefined, null)).status).toBe(401);
    expect((await call("GET", "/vm/status", undefined, "nope")).status).toBe(401);
    expect((await call("GET", "/health", undefined, null)).status).toBe(200);
  });

  it("mints scoped tokens, enforces scope and revocation", async () => {
    const r = await call("POST", "/tokens", { label: "Claude Code", scopes: ["mcp"], ttlHours: 2 });
    expect(r.status).toBe(201);
    const { token, info } = r.body as { token: string; info: { id: string } };
    expect((await call("GET", "/vm/status", undefined, token)).status).toBe(403);
    expect((await call("GET", "/tokens", undefined, token)).status).toBe(403);
    // scoped token with meetings scope can sync
    const r2 = await call("POST", "/tokens", { label: "agent", scopes: ["meetings"], ttlHours: 2 });
    const t2 = (r2.body as { token: string }).token;
    expect((await call("GET", "/agent/sync", undefined, t2)).status).toBe(200);
    await call("DELETE", `/tokens/${info.id}`);
    const sync = (await call("GET", "/agent/sync", undefined, t2)).body as { revoked: string[] };
    expect(sync.revoked).toContain(info.id);
  });
});

describe("function host", () => {
  it("routes every HTTP method the client sends to the control plane", async () => {
    const { readFile } = await import("node:fs/promises");
    const src = await readFile(new URL("../../shared/src/client.ts", import.meta.url), "utf8");
    const used = new Set([...src.matchAll(/this\.ctl\([^;]*?method: "([A-Z]+)"/g)].map((m) => m[1]!));
    expect(used.size).toBeGreaterThan(2);
    for (const m of used) expect(API_METHODS).toContain(m);
  });
});

describe("machine", () => {
  it("passes on Azure's reason when a start is refused, and shows 'starting' right after one is accepted", async () => {
    vm.start = async () => {
      throw new Error("QuotaExceeded: core quota reached");
    };
    const refused = await call("POST", "/vm/start", { purpose: "dev" });
    expect(refused.status).toBe(502);
    expect((refused.body as { error: string }).error).toContain("QuotaExceeded");
    expect(vm.calls.filter((c) => c.startsWith("resize"))).toEqual([]); // not a capacity problem: no size hopping

    vm.start = async () => {}; // accepted, but Azure still reports "deallocated" for a moment
    const accepted = await call("POST", "/vm/start", { purpose: "dev" });
    expect((accepted.body as { power: string }).power).toBe("starting");
  });

  it("orders fallback sizes by the processor preference without ever moving to a pricier tier", async () => {
    const { fallbackSizes } = await import("./app.js");
    expect(fallbackSizes("Standard_B2als_v2")).toEqual(["Standard_B2als_v2", "Standard_B2ls_v2", "Standard_B2s"]);
    expect(fallbackSizes("Standard_B2als_v2", "intel")).toEqual(["Standard_B2ls_v2", "Standard_B2s", "Standard_B2als_v2"]);
    expect(fallbackSizes("Standard_B2ls_v2", "amd")).toEqual(["Standard_B2als_v2", "Standard_B2ls_v2", "Standard_B2s"]);
    expect(fallbackSizes("Standard_B4als_v2", "intel")).toEqual(["Standard_B4als_v2"]); // no Intel twin: keep the size

    await call("PUT", "/settings", { cpu: "intel" });
    await call("POST", "/vm/start", { purpose: "dev" });
    expect(vm.size).toBe("Standard_B2ls_v2");
  });

  it("starts a same-shape size when Azure is full, and tries the full one last next time", async () => {
    const full = new Set(["Standard_B2als_v2"]);
    const realStart = vm.start.bind(vm);
    vm.start = async () => {
      vm.calls.push(`start@${vm.size}`);
      if (full.has(vm.size)) throw new Error("AllocationFailed: We do not have sufficient capacity for the requested VM size in this region.");
      await realStart();
    };
    const r = await call("POST", "/vm/start", { purpose: "dev" });
    expect(r.status).toBe(200);
    expect(vm.size).toBe("Standard_B2ls_v2"); // same 2 vCPU · 4 GB, Intel
    expect(vm.calls).toContain("start@Standard_B2als_v2");

    await call("POST", "/vm/stop");
    vm.calls = [];
    await call("POST", "/vm/start", { purpose: "dev" });
    expect(vm.calls).not.toContain("start@Standard_B2als_v2"); // went straight to the size that works

    full.add("Standard_B2ls_v2").add("Standard_B2s");
    clock = new Date(clock.getTime() + 7 * 3600_000); // old "full" notes expire
    await call("POST", "/vm/stop");
    const none = await call("POST", "/vm/start", { purpose: "dev" });
    expect(none.status).toBe(503);
    expect((none.body as { error: string }).error).toContain("no free machines");
  });

  it("starts, stops and only resizes when stopped", async () => {
    expect((await call("POST", "/vm/start")).status).toBe(200);
    expect(vm.power).toBe("running");
    expect((await call("POST", "/vm/resize", { size: "Standard_B2as_v2" })).status).toBe(409);
    await call("POST", "/vm/stop");
    expect((await call("POST", "/vm/resize", { size: "Standard_B2as_v2" })).status).toBe(200);
    expect(vm.size).toBe("Standard_B2as_v2");
    expect((await call("POST", "/vm/resize", { size: "Standard_D64s_v5" })).status).toBe(400);
  });

  it("starts at the dev size for you and the meeting size for meetings", async () => {
    const B2 = "Standard_B2als_v2";
    expect((await call("GET", "/vm/profiles")).body).toEqual({ dev: B2, meetings: B2, deployed: B2 });
    const r = await call("PUT", "/vm/profiles", { dev: "Standard_B4as_v2" });
    expect(r.body).toEqual({ dev: "Standard_B4as_v2", meetings: B2, deployed: B2 });
    expect((await call("PUT", "/vm/profiles", { dev: "Standard_D64s_v5" })).status).toBe(400);
    // a scoped machine token can read the sizes but not change them
    const t = ((await call("POST", "/tokens", { label: "ai", scopes: ["machine"], ttlHours: 1 })).body as { token: string }).token;
    expect((await call("GET", "/vm/profiles", undefined, t)).status).toBe(200);
    expect((await call("PUT", "/vm/profiles", { dev: "Standard_B2as_v2" }, t)).status).toBe(403);

    await call("POST", "/vm/start");
    expect(vm.size).toBe("Standard_B4as_v2");
    expect(vm.calls).toEqual(["resize:Standard_B4as_v2", "start"]);
    // already running: no resize, the size applies from the next start
    await call("POST", "/vm/start", { purpose: "meetings" });
    expect(vm.size).toBe("Standard_B4as_v2");

    await call("POST", "/vm/stop");
    await call("POST", "/meetings", meeting);
    clock = new Date("2026-11-15T04:25:00Z");
    await api.tick();
    expect(vm.power).toBe("running");
    expect(vm.size).toBe("Standard_B2als_v2");
  });

  it("defaults to the deployed size, even one outside the menu", async () => {
    vm.size = "Standard_B2s";
    expect((await call("GET", "/vm/profiles")).body).toEqual({ dev: "Standard_B2s", meetings: "Standard_B2s", deployed: "Standard_B2s" });
    await call("POST", "/vm/start");
    expect(vm.calls).toEqual(["start"]);
    await call("POST", "/vm/stop");
    expect((await call("PUT", "/vm/profiles", { dev: "Standard_B2as_v2" })).status).toBe(200);
    expect((await call("PUT", "/vm/profiles", { dev: "Standard_B2s" })).status).toBe(200);
  });

  it("restarts a running machine at the dev size", async () => {
    await call("POST", "/vm/start");
    await call("PUT", "/vm/profiles", { dev: "Standard_B4as_v2" });
    const r = await call("POST", "/vm/restart", { purpose: "dev" });
    expect(r.status).toBe(200);
    expect(vm.power).toBe("deallocated");
    // the next status poll finishes the restart
    expect(((await call("GET", "/vm/status")).body as { power: string }).power).toBe("running");
    expect(vm.size).toBe("Standard_B4as_v2");
    expect(vm.calls).toEqual(["start", "deallocate", "resize:Standard_B4as_v2", "start"]);
    // and only once
    await call("POST", "/vm/stop");
    await call("GET", "/vm/status");
    expect(vm.power).toBe("deallocated");
  });

  it("finishes a pending restart from the timer too, but never during a meeting", async () => {
    await call("POST", "/vm/start");
    await call("PUT", "/vm/profiles", { dev: "Standard_B2as_v2" });
    await call("POST", "/vm/restart");
    await api.tick();
    expect(vm.power).toBe("running");
    expect(vm.size).toBe("Standard_B2as_v2");

    const m = (await call("POST", "/meetings", meeting)).body as { id: string };
    await call("PATCH", `/meetings/${m.id}`, { status: "live" });
    expect((await call("POST", "/vm/restart")).status).toBe(409);
    expect(vm.power).toBe("running");
    // AI links with machine scope can't restart it
    const t = ((await call("POST", "/tokens", { label: "ai", scopes: ["machine"], ttlHours: 1 })).body as { token: string }).token;
    expect((await call("POST", "/vm/restart", undefined, t)).status).toBe(403);
  });

  it("still starts a meeting when Azure refuses the meeting size", async () => {
    await call("PUT", "/vm/profiles", { dev: "Standard_B8als_v2", meetings: "Standard_B8als_v2" });
    vm.resize = async () => {
      throw new Error("QuotaExceeded");
    };
    expect((await call("POST", "/vm/start")).status).toBe(409);
    expect(vm.power).toBe("deallocated");
    const m = (await call("POST", "/meetings", { ...meeting, autoJoin: false })).body as { id: string };
    expect((await call("POST", `/meetings/${m.id}/join-now`)).status).toBe(200);
    expect(vm.power).toBe("running");
    expect(vm.size).toBe("Standard_B2als_v2");
  });

  it("blocks start when over budget unless overridden", async () => {
    await store.putUsage({ month: "2026-11", hours: 200, usd: 8.5, lastSampleAt: null });
    expect((await call("POST", "/vm/start")).status).toBe(402);
    expect((await call("POST", "/budget/override")).status).toBe(204);
    expect((await call("POST", "/vm/start")).status).toBe(200);
  });
});

describe("meetings + tick", () => {
  it("creates a meeting with defaults and platform detection", async () => {
    const r = await call("POST", "/meetings", meeting);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ platform: "meet", status: "scheduled", presence: "camera-off" });
    expect((await call("POST", "/meetings", { ...meeting, endAt: meeting.startAt })).status).toBe(400);
  });

  it("only schedules new meetings by default; the default can be changed", async () => {
    const { autoJoin: _, ...plain } = meeting;
    expect((await call("GET", "/settings")).body).toEqual({ autoStartNewMeetings: false, maxRunHours: 8, cpu: "any" });
    const m = (await call("POST", "/meetings", plain)).body as { autoJoin: boolean };
    expect(m.autoJoin).toBe(false);
    clock = new Date("2026-11-15T04:25:00Z");
    await api.tick();
    expect(vm.calls).not.toContain("start"); // nothing runs for a scheduled-only meeting
    expect(vm.power).toBe("deallocated");

    expect((await call("PUT", "/settings", { autoStartNewMeetings: true })).status).toBe(200);
    expect(((await call("POST", "/meetings", plain)).body as { autoJoin: boolean }).autoJoin).toBe(true);
    // an explicit choice always wins
    expect(((await call("POST", "/meetings", { ...plain, autoJoin: false })).body as { autoJoin: boolean }).autoJoin).toBe(false);
    expect((await call("PUT", "/settings", { maxRunHours: 99 })).status).toBe(400);
  });

  it("safety-stops a machine left running, but never during a meeting", async () => {
    await call("PUT", "/settings", { maxRunHours: 2 });
    await call("POST", "/vm/start");
    clock = new Date(clock.getTime() + 119 * 60_000);
    await api.tick();
    expect(vm.power).toBe("running");
    clock = new Date(clock.getTime() + 2 * 60_000);
    await api.tick();
    expect(vm.power).toBe("deallocated");

    await call("POST", "/vm/start");
    const m = (await call("POST", "/meetings", { ...meeting, endAt: "2026-11-15T09:00:00Z" })).body as { id: string };
    await call("PATCH", `/meetings/${m.id}`, { status: "live" });
    clock = new Date(clock.getTime() + 3 * 3600_000); // 09:01, running over by a minute
    await api.tick();
    expect(vm.power).toBe("running");

    await call("PUT", "/settings", { maxRunHours: 0 }); // no limit
    await call("PATCH", `/meetings/${m.id}`, { status: "done" });
    clock = new Date(clock.getTime() + 10 * 3600_000);
    await api.tick();
    expect(vm.power).toBe("running");
  });

  it("a meeting stuck on 'live' doesn't hold off the safety stop or the budget guard", async () => {
    const stuck = (await call("POST", "/meetings", meeting)).body as { id: string };
    await call("PATCH", `/meetings/${stuck.id}`, { status: "live" });
    clock = new Date("2026-11-28T04:00:00Z"); // 13 days later
    await call("POST", "/vm/start");
    expect((await call("POST", "/vm/restart")).status).toBe(200); // nor does it block a restart
    await call("GET", "/vm/status");
    expect(vm.power).toBe("running");
    clock = new Date("2026-11-29T00:00:00Z"); // 20 h running
    await api.tick();
    expect(vm.power).toBe("deallocated");

    await call("POST", "/vm/start");
    await store.putUsage({ month: "2026-11", hours: 200, usd: 8.5, lastSampleAt: null });
    await api.tick();
    expect(vm.power).toBe("deallocated");
  });

  it("never counts a meeting as over while the bot may still be in it", () => {
    const m = (x: Partial<Meeting>) =>
      Meeting.parse({ ...meeting, id: "m", platform: "meet", status: "live", createdAt: "", ...x }); // 04:30 to 06:00, 15 min overrun
    const at = (time: string, x: Partial<Meeting> = {}) => runningMeetings([m(x)], new Date(`2026-11-${time}:00Z`)).length === 1;
    expect(at("15T06:14")).toBe(true);
    expect(at("15T06:20")).toBe(true); // saving the recording
    expect(at("15T06:46")).toBe(false);
    expect(at("15T08:50", { overrunMinutes: 180 })).toBe(true);
    expect(at("15T05:00", { status: "joining" })).toBe(true);
    expect(at("15T05:00", { status: "scheduled" })).toBe(false);
    // "Join now" ignores the end time: the bot stays up to 4 h
    const joined = { joinNowAt: "2026-11-15T05:50:00Z" };
    expect(at("15T09:49", joined)).toBe(true);
    expect(at("15T10:21", joined)).toBe(false);
    // pressed days early, then stuck: not "live" until the real start; then live again at the scheduled time
    const early = { joinNowAt: "2026-11-12T05:00:00Z" };
    expect(at("13T05:00", early)).toBe(false);
    expect(at("15T04:30", early)).toBe(true);
    expect(at("15T08:29", early)).toBe(true);
    expect(at("16T04:30", early)).toBe(false);
  });

  it("changing one thing about a meeting or a setting keeps the rest", async () => {
    const chosen = {
      ...meeting, presence: "static-image", record: false, overrunMinutes: 60, leaveWhenAloneMinutes: 0, joinAs: "guest", guestName: "Alex",
      screenshots: { enabled: false, randomMinMinutes: 1, randomMaxMinutes: 2, onSlideChange: false, slideSensitivity: 20 },
      delivery: { drive: true, email: true, keepOnVm: false, includeRecording: false },
    };
    const m = (await call("POST", "/meetings", chosen)).body as Meeting;
    expect((await call("PATCH", `/meetings/${m.id}`, { autoJoin: false })).body).toEqual({ ...m, autoJoin: false });
    await call("PATCH", `/meetings/${m.id}`, { autoJoin: true });
    expect((await call("PATCH", `/meetings/${m.id}`, { status: "live" })).body).toEqual({ ...m, status: "live" });

    await call("PUT", "/settings", { autoStartNewMeetings: true, maxRunHours: 3, cpu: "intel" });
    expect((await call("PUT", "/settings", { cpu: "amd" })).body).toEqual({ autoStartNewMeetings: true, maxRunHours: 3, cpu: "amd" });
  });

  it("keep-on holds off the safety stop: for some hours, or until you press Stop", async () => {
    await call("PUT", "/settings", { maxRunHours: 2 });
    await call("POST", "/vm/start");
    expect((await call("POST", "/vm/keep-on", { hours: 3 })).status).toBe(204);
    clock = new Date(clock.getTime() + 150 * 60_000); // 2.5 h: past the safety stop, inside keep-on
    await api.tick();
    expect(vm.power).toBe("running");
    clock = new Date(clock.getTime() + 40 * 60_000); // keep-on over
    await api.tick();
    expect(vm.power).toBe("deallocated");

    await call("POST", "/vm/start");
    await call("POST", "/vm/keep-on", { hours: "forever" });
    clock = new Date(clock.getTime() + 20 * 3600_000);
    await api.tick();
    expect(vm.power).toBe("running");
    // Stop ends it; the next run is back to normal
    await call("POST", "/vm/stop");
    await call("POST", "/vm/start");
    clock = new Date(clock.getTime() + 3 * 3600_000);
    await api.tick();
    expect(vm.power).toBe("deallocated");
    expect((await call("POST", "/vm/keep-on", { hours: 99 })).status).toBe(400);
  });

  it("wakes the VM 8 minutes before an auto-join meeting, not earlier", async () => {
    await call("POST", "/meetings", meeting);
    clock = new Date("2026-11-15T04:20:00Z");
    await api.tick();
    expect(vm.calls).not.toContain("start");
    clock = new Date("2026-11-15T04:23:00Z");
    await api.tick();
    expect(vm.calls).toContain("start");
  });

  it("releases the public IP after deallocation and meters usage while running", async () => {
    await api.tick(); // deallocated with IP → release
    expect(vm.calls).toContain("release");
    vm.power = "running";
    vm.ip = "1.2.3.4";
    clock = new Date(clock.getTime() + 5 * 60_000);
    await api.tick();
    const u = await store.getUsage("2026-11");
    expect(u.hours).toBeCloseTo(5 / 60, 5);
    expect(u.usd).toBeGreaterThan(0);
  });

  it("counts the credit down from the balance the owner typed in, also into the next month", async () => {
    const left = async () => ((await call("GET", "/credit")).body as { leftUsd: number | null }).leftUsd;
    const run = async (hours: number) => {
      for (let i = 0; i < hours * 12; i++) {
        clock = new Date(clock.getTime() + 5 * 60_000);
        await api.tick();
      }
    };
    expect(await left()).toBeNull();
    vm.power = "running";
    clock = new Date("2026-11-30T20:00:00Z");
    await run(2); // before the balance was typed in: already in Microsoft's number
    expect((await call("PUT", "/credit", { leftUsd: 60 })).status).toBe(200);
    expect(await left()).toBe(60);
    await run(4); // until 02:00 on 1 December
    const on = 60 - 4 * (0.038 + 0.005 + 2.5 / 730);
    expect(await left()).toBeCloseTo(on, 1);
    expect(await left()).toBeLessThan(59.9);
    vm.power = "deallocated";
    const before = (await left())!;
    await run(24); // off: only the disk and the control plane
    expect(before - (await left())!).toBeCloseTo((24 * 2.5) / 730, 4);

    const dec = (await call("GET", "/credit/2026-12")).body as CostMonth;
    expect(dec.days.map((d) => d.date)).toEqual(["2026-12-02", "2026-12-01"]);
    expect(dec.earlier).toBe("2026-11");
    const nov = (await call("GET", "/credit/2026-11")).body as CostMonth;
    expect(nov).toMatchObject({ earlier: null, undatedUsd: 0 });
    expect(nov.days).toHaveLength(1);
    expect(nov.days[0]!.hours + dec.days[1]!.hours).toBeCloseTo(6, 1);
  });

  it("keeps costs from before there was a daily history, and the fixed costs out of the budget guard", async () => {
    await store.putUsage({ month: "2026-11", hours: 50, usd: 2, lastSampleAt: clock.toISOString() });
    clock = new Date(clock.getTime() + 5 * 60_000);
    await api.tick();
    const nov = (await call("GET", "/credit/2026-11")).body as CostMonth;
    expect(nov.undatedUsd).toBeCloseTo(2, 6);
    expect(((await call("GET", "/usage")).body as { monthToDateUsd: number }).monthToDateUsd).toBe(2);
  });

  it("only lets the owner see or set the credit, and refuses nonsense", async () => {
    const { token } = (await call("POST", "/tokens", { label: "x", scopes: ["machine"], ttlHours: 2 })).body as { token: string };
    for (const [m, p] of [["GET", "/credit"], ["PUT", "/credit"], ["GET", "/credit/2026-11"]] as const) expect((await call(m, p, { leftUsd: 5 }, token)).status).toBe(403);
    expect((await call("PUT", "/credit", { leftUsd: -1 })).status).toBe(400);
    expect((await call("GET", "/credit/2026-13")).status).toBe(404);
  });

  it("join-now marks the meeting and starts the VM", async () => {
    const m = (await call("POST", "/meetings", { ...meeting, autoJoin: false })).body as { id: string };
    const r = await call("POST", `/meetings/${m.id}/join-now`);
    expect(r.status).toBe(200);
    expect(vm.power).toBe("running");
    const sync = (await call("GET", "/agent/sync")).body as { due: string[] };
    expect(sync.due).toContain(m.id);
  });

  it("join-now reaches the bot for a meeting that's over or days away", async () => {
    for (const days of [-2, 3]) {
      const at = (h: number) => new Date(clock.getTime() + (days * 24 + h) * 3600_000).toISOString();
      const m = (await call("POST", "/meetings", { ...meeting, autoJoin: false, startAt: at(0), endAt: at(1) })).body as { id: string };
      const seen = async () => ((await call("GET", "/agent/sync")).body as { due: string[]; meetings: { id: string }[] });
      expect((await seen()).meetings.map((x) => x.id)).not.toContain(m.id);
      await call("POST", `/meetings/${m.id}/join-now`);
      expect((await seen()).due).toContain(m.id);
      await call("PATCH", `/meetings/${m.id}`, { status: "live" });
      clock = new Date(clock.getTime() + 60 * 60_000); // an hour in: still known to the bot
      expect((await seen()).meetings.map((x) => x.id)).toContain(m.id);
    }
  });

  it("imports meetings from an ICS feed (opt-in auto-join)", async () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:1",
      "SUMMARY:Lecture",
      "DTSTART:20261116T043000Z",
      "DTEND:20261116T060000Z",
      "LOCATION:https://us02web.zoom.us/j/123?pwd=x",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:2",
      "SUMMARY:No link",
      "DTSTART:20261116T043000Z",
      "DTEND:20261116T060000Z",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    api = createApp({
      store,
      vm,
      ownerTokenSha256: await sha256Hex(OWNER),
      signingKey: KEY,
      budgetUsd: 8,
      prejoinMinutes: 8,
      now: () => clock,
      fetch: (async () => new Response(ics)) as typeof fetch,
    });
    const r = await call("POST", "/meetings/import-ics", { icsUrl: "https://calendar.example.com/x.ics" });
    expect(r.status).toBe(200);
    const list = r.body as { platform: string; autoJoin: boolean }[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ platform: "zoom", autoJoin: false });
    // A second calendar is added, not swapped in; the secret links are never returned.
    await call("POST", "/meetings/import-ics", { icsUrl: "https://calendar.google.com/secret/basic.ics" });
    await call("POST", "/meetings/import-ics", { icsUrl: "https://calendar.google.com/secret/basic.ics" });
    const cals = (await call("GET", "/calendars")).body as { id: string; host: string }[];
    expect(cals.map((x) => x.host)).toEqual(["calendar.example.com", "calendar.google.com"]);
    expect(JSON.stringify(cals)).not.toContain("secret");
    expect((await call("DELETE", `/calendars/${cals[0]!.id}`)).status).toBe(204);
    expect(await store.getFlag("ics-url")).toBe("https://calendar.google.com/secret/basic.ics");
  });
});

describe("machine address", () => {
  it("isn't taken away by the timer while a start is under way", async () => {
    vm.ip = null;
    vm.start = async () => {
      vm.ip = "1.2.3.4"; // Azure still says "deallocated" here
      await api.tick();
      vm.power = "running";
    };
    expect((await call("POST", "/vm/start")).status).toBe(200);
    expect(vm.ip).toBe("1.2.3.4");
    // Off again: the address still goes, so it doesn't cost money.
    vm.power = "deallocated";
    clock = new Date(clock.getTime() + 11 * 60_000);
    await api.tick();
    expect(vm.ip).toBeNull();
  });

  it("is put back when the machine runs without one", async () => {
    vm.power = "running";
    vm.ip = null;
    await api.tick();
    expect(vm.ip).toBe("1.2.3.4");
    await api.tick();
    expect(vm.calls.filter((c) => c === "address")).toHaveLength(1);
  });

  it("is known while the machine is off and its IP is gone", async () => {
    const ctl = new AzureVmController({ subscriptionId: "s", dnsLabel: "box", location: "centralindia" } as Config);
    let ip = async (): Promise<object> => {
      throw new Error("ResourceNotFound");
    };
    Object.assign(ctl, {
      compute: { virtualMachines: { get: async () => ({ location: "centralindia" }), instanceView: async () => ({ statuses: [{ code: "PowerState/deallocated" }] }) } },
      network: { publicIPAddresses: { get: () => ip() } },
    });
    expect(await ctl.status()).toMatchObject({ power: "deallocated", publicIp: null, fqdn: "box.centralindia.cloudapp.azure.com" });
    ip = async () => ({ ipAddress: "1.2.3.4", dnsSettings: { fqdn: "real.example.com" } });
    expect((await ctl.status()).fqdn).toBe("real.example.com");
  });
});

describe("calendars", () => {
  const A = "https://calendar.google.com/secret-a/basic.ics";
  const B = "https://calendar.google.com/secret-b/basic.ics";
  const ZOOM = "LOCATION:https://zoom.us/j/123";
  let feeds: Record<string, string | Error>;

  const stamp = (iso: string) => iso.replace(/[-:]/g, "") + "00Z"; // "2026-11-16T10:00" → 20261116T100000Z
  /** A one-hour event. */
  const ev = (uid: string, start: string, ...more: string[]) => [
    "BEGIN:VEVENT", `UID:${uid}`, `SUMMARY:Class ${uid}`, `DTSTART:${stamp(start)}`, `DTEND:${stamp(start.replace(/T(..)/, (_, h: string) => `T${String(+h + 1).padStart(2, "0")}`))}`, ZOOM, ...more, "END:VEVENT",
  ];
  const cal = (...events: string[][]) => ["BEGIN:VCALENDAR", ...events.flat(), "END:VCALENDAR"].join("\r\n");
  const add = (url = A) => call("POST", "/meetings/import-ics", { icsUrl: url });
  const list = async () => (await call("GET", "/meetings")).body as Meeting[];
  const starts = async () => (await list()).map((m) => m.startAt.slice(5, 16));
  const patch = (m: Meeting, body: object) => call("PATCH", `/meetings/${m.id}`, body);
  /** The hourly refresh, an hour later by default. */
  const refresh = async (at = new Date(clock.getTime() + 3600_000)) => {
    clock = at;
    return api.tick();
  };

  beforeEach(async () => {
    feeds = {}; // clock: 15 Nov 2026 04:00Z, a Sunday
    api = createApp({
      store, vm, ownerTokenSha256: await sha256Hex(OWNER), signingKey: KEY, budgetUsd: 8, prejoinMinutes: 8, now: () => clock,
      fetch: (async (url: string) => {
        const f = feeds[url]!;
        if (f instanceof Error) throw f;
        return new Response(f);
      }) as typeof fetch,
    });
  });

  /** Stored as an import did before meetings remembered their calendar. */
  async function oldImport(uid: string, start: string, more: Partial<Meeting> = {}) {
    const iso = `${start}:00.000Z`;
    const id = "ics_" + (await sha256Hex(`${uid}|${iso}`)).slice(0, 16);
    const { ics: _, ...row } = Meeting.parse({
      title: `Class ${uid}`, url: "https://zoom.us/j/123", startAt: iso, endAt: new Date(Date.parse(iso) + 3600_000).toISOString(),
      id, platform: "zoom", status: "scheduled", createdAt: iso, source: "ics", ...more,
    });
    await store.putMeeting(row as Meeting);
    return id;
  }

  it("imports with Drive and email on, and names calendars without giving away the link", async () => {
    feeds[A] = cal(ev("a", "2026-11-16T10:00")).replace("BEGIN:VEVENT", "X-WR-CALNAME:Lectures\r\nBEGIN:VEVENT");
    feeds[B] = cal(ev("b", "2026-11-17T10:00", "SUMMARY:" + "x".repeat(300)));
    await add(A);
    await add(B);
    expect((await list()).map((m) => [m.autoJoin, m.delivery])).toEqual(Array(2).fill([false, { drive: true, email: true, keepOnVm: true, includeRecording: true }]));
    const r = (await call("GET", "/calendars")).body as { id: string }[];
    expect(r).toEqual([
      { id: expect.any(String), host: "calendar.google.com", name: "Lectures" },
      { id: expect.any(String), host: "calendar.google.com", name: null },
    ]);
    expect(JSON.stringify([r, await list()])).not.toContain("secret");
    feeds[B] = feeds[B].replace("BEGIN:VEVENT", "X-WR-CALNAME:Work\r\nBEGIN:VEVENT");
    await refresh();
    expect((await call("GET", "/calendars")).body).toMatchObject([{ name: "Lectures" }, { name: "Work" }]);
  });

  it("a moved event keeps your choices and leaves nothing at the old time; a cancelled one goes", async () => {
    feeds[A] = cal(ev("a", "2026-11-16T10:00"), ev("b", "2026-11-17T10:00"), ev("c", "2026-11-18T10:00"));
    await add();
    for (const m of await list())
      await patch(m, { autoJoin: true, presence: "static-image", delivery: { drive: true, email: false, keepOnVm: true, includeRecording: false } });
    const before = await list();
    feeds[A] = cal(ev("a", "2026-11-19T15:00"), ev("c", "2026-11-18T10:00", "STATUS:CANCELLED"));
    await refresh();
    expect(await list()).toEqual([{ ...before[0], startAt: "2026-11-19T15:00:00.000Z", endAt: "2026-11-19T16:00:00.000Z" }]);

    // Moved past the 14 days: followed there, so the choices are still there when it comes round.
    feeds[A] = cal(ev("a", "2026-12-20T15:00"), ev("new", "2026-12-21T15:00"));
    await refresh();
    await refresh();
    expect(await list()).toMatchObject([{ id: before[0]!.id, startAt: "2026-12-20T15:00:00.000Z", autoJoin: true }]);
  });

  it("follows one moved date of a repeating event, a skipped one, and the whole series", async () => {
    const weekly = (start: string, ...more: string[]) => ev("w", start, "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR", ...more);
    feeds[A] = cal(weekly("2026-11-02T10:00"));
    await add();
    expect(await starts()).toEqual(["11-16T10:00", "11-18T10:00", "11-20T10:00", "11-23T10:00", "11-25T10:00", "11-27T10:00"]);
    const [mon, wed, fri] = await list();
    await patch(mon!, { autoJoin: true });
    await patch(wed!, { autoJoin: true });

    // Monday moves onto Friday's time, Friday is skipped.
    feeds[A] = cal(weekly("2026-11-02T10:00", "EXDATE:20261120T100000Z"), ev("w", "2026-11-20T10:00", "RECURRENCE-ID:20261116T100000Z"));
    await refresh();
    expect(await starts()).toEqual(["11-18T10:00", "11-20T10:00", "11-23T10:00", "11-25T10:00", "11-27T10:00"]);
    expect((await list()).filter((m) => m.autoJoin).map((m) => m.id)).toEqual([wed!.id, mon!.id]);
    expect(await store.getMeeting(fri!.id)).toBeNull();

    // The whole series moves to 14:00.
    feeds[A] = cal(weekly("2026-11-02T14:00"));
    await refresh();
    expect(await starts()).toEqual(["11-16T14:00", "11-18T14:00", "11-20T14:00", "11-23T14:00", "11-25T14:00", "11-27T14:00"]);
    expect((await list()).filter((m) => m.autoJoin).map((m) => m.startAt.slice(5, 10))).toContain("11-18");
    expect((await list()).filter((m) => m.autoJoin)).toHaveLength(2);
  });

  it("a date that only just came within 14 days doesn't inherit auto-join from a cancelled one", async () => {
    clock = new Date("2026-11-15T09:30:00Z");
    feeds[A] = cal(ev("d", "2026-11-01T10:00", "RRULE:FREQ=DAILY"));
    await add();
    const last = (await list()).at(-1)!;
    expect(last.startAt).toBe("2026-11-28T10:00:00.000Z");
    await patch(last, { autoJoin: true });
    feeds[A] = cal(ev("d", "2026-11-01T10:00", "RRULE:FREQ=DAILY", "EXDATE:20261128T100000Z"));
    await refresh(new Date("2026-11-15T10:00:00Z"));
    expect((await list()).at(-1)).toMatchObject({ startAt: "2026-11-29T10:00:00.000Z", autoJoin: false });
    expect(await store.getMeeting(last.id)).toBeNull();
  });

  it("a failed, cut-off, empty or unreadable download never removes anything", async () => {
    const good = cal(ev("a", "2026-11-16T10:00"), ev("b", "2026-11-17T10:00"));
    feeds[A] = good;
    await add();
    const before = await list();
    const unreadable = ev("b", "2026-11-17T10:00").map((l) => (l.startsWith("DTSTART") ? "DTSTART;TZID=Nowhere Time:20261117T100000" : l));
    const bad = [
      new Error("timeout"), "", "<html>sign in</html>", "BEGIN:VCALENDAR", good.slice(0, good.indexOf("UID:b")), cal(), cal(["BEGIN:VEVENT", "garbage", "END:VEVENT"]),
      cal(ev("a", "2026-11-16T10:00"), unreadable),
      good.replaceAll(ZOOM, "LOCATION:Busy"), // published without details: the link we had still works
    ];
    for (const f of bad) {
      feeds[A] = f;
      await refresh();
      expect(await list()).toEqual(before);
    }
  });

  it("leaves meetings that are live, over, or being joined alone, and other people's calendars' and your own", async () => {
    feeds[A] = cal(...["live", "done", "failed", "now", "past", "gone"].map((u, i) => ev(u, `2026-11-15T${10 + i}:00`)), ev("z", "2026-11-20T10:00"));
    feeds[B] = cal(ev("b", "2026-11-17T10:00"));
    await add(A);
    await add(B);
    await call("POST", "/meetings", { ...meeting, autoJoin: false, startAt: "2026-11-18T10:00:00Z", endAt: "2026-11-18T11:00:00Z" });
    const by = Object.fromEntries((await list()).map((m) => [m.ics?.uid ?? "mine", m]));
    for (const s of ["live", "done", "failed"]) await patch(by[s]!, { status: s });
    await patch(by.past!, { startAt: "2026-11-15T01:00:00Z", endAt: "2026-11-15T02:00:00Z" });
    clock = new Date("2026-11-15T04:58:00Z");
    await call("POST", `/meetings/${by.now!.id}/join-now`);
    feeds[A] = cal(ev("z", "2026-11-20T10:00"));
    await refresh(new Date("2026-11-15T05:00:00Z"));
    expect((await list()).map((m) => m.ics?.uid ?? "mine").sort()).toEqual(["b", "done", "failed", "live", "mine", "now", "past", "z"]);
  });

  it("a meeting the bot is in can't be deleted while the machine runs", async () => {
    feeds[A] = cal(ev("a", "2026-11-16T10:00"));
    await add();
    const a = (await list())[0]!;
    await patch(a, { status: "live" });
    vm.power = "running";
    expect((await call("DELETE", `/meetings/${a.id}`)).status).toBe(409);
    vm.power = "deallocated"; // it died mid-meeting
    expect((await call("DELETE", `/meetings/${a.id}`)).status).toBe(204);
  });

  it("a meeting you removed stays removed, until its calendar is connected again", async () => {
    feeds[A] = cal(ev("a", "2026-11-16T10:00"), ev("b", "2026-11-17T10:00"));
    await add();
    const a = (await list()).find((m) => m.ics?.uid === "a")!;
    expect((await call("DELETE", `/meetings/${a.id}`)).status).toBe(204);
    await refresh();
    feeds[A] = cal(ev("a", "2026-11-16T15:00"), ev("b", "2026-11-17T10:00")); // also when it moves
    await refresh();
    expect((await list()).map((m) => m.ics?.uid)).toEqual(["b"]);
    const [c] = (await call("GET", "/calendars")).body as { id: string }[];
    await call("DELETE", `/calendars/${c!.id}`);
    await add();
    expect((await list()).map((m) => m.ics?.uid)).toEqual(["a", "b"]);
  });

  it("an event held once and moved to another day is a new meeting with the same choices", async () => {
    feeds[A] = cal(ev("a", "2026-11-15T05:00"));
    await add();
    const first = (await list())[0]!;
    await patch(first, { autoJoin: true, presence: "static-image", status: "done", note: "Left: everyone else had gone" });
    feeds[A] = cal(ev("a", "2026-11-17T10:00"));
    await refresh(new Date("2026-11-15T07:00:00Z"));
    await refresh();
    expect(await list()).toMatchObject([
      { id: first.id, status: "done", startAt: "2026-11-15T05:00:00.000Z" },
      { status: "scheduled", startAt: "2026-11-17T10:00:00.000Z", autoJoin: true, presence: "static-image", note: null },
    ]);

    // Moved, held, then moved back to a time it was planned for before: still doesn't overwrite what was held.
    feeds[A] = cal(ev("a", "2026-11-18T10:00"));
    await refresh();
    await patch((await list())[1]!, { status: "done" });
    feeds[A] = cal(ev("a", "2026-11-17T10:00"));
    await refresh();
    expect((await list()).map((m) => [m.startAt.slice(5, 10), m.status])).toEqual([["11-15", "done"], ["11-17", "scheduled"], ["11-18", "done"]]);
  });

  it("removing a calendar removes its upcoming meetings, unless another calendar has them too", async () => {
    feeds[A] = cal(ev("a", "2026-11-16T10:00"), ev("both", "2026-11-17T10:00"), ev("held", "2026-11-18T10:00"));
    feeds[B] = cal(ev("both", "2026-11-17T10:00"));
    await add(A);
    await add(B);
    expect(await list()).toHaveLength(3); // the shared one isn't doubled
    for (const m of await list()) await patch(m, m.ics!.uid === "held" ? { status: "done" } : { autoJoin: true });
    const [a, b] = (await call("GET", "/calendars")).body as { id: string }[];
    expect((await call("DELETE", `/calendars/${a!.id}`)).status).toBe(204);
    expect((await list()).map((m) => [m.ics!.uid, m.autoJoin])).toEqual([["both", true], ["held", false]]);
    await call("DELETE", `/calendars/${b!.id}`);
    expect((await list()).map((m) => m.ics!.uid)).toEqual(["held"]);
  });

  it("a calendar removed while it downloads stays removed", async () => {
    feeds[A] = cal(ev("a", "2026-11-16T10:00"));
    await add();
    const [a] = (await call("GET", "/calendars")).body as { id: string }[];
    api = createApp({
      store, vm, ownerTokenSha256: await sha256Hex(OWNER), signingKey: KEY, budgetUsd: 8, prejoinMinutes: 8, now: () => clock,
      fetch: (async () => {
        await call("DELETE", `/calendars/${a!.id}`);
        return new Response(feeds[A] as string);
      }) as typeof fetch,
    });
    await refresh();
    expect(await list()).toEqual([]);
    expect((await call("GET", "/calendars")).body).toEqual([]);
  });

  it("adopts meetings imported before calendars were remembered", async () => {
    await store.setFlag("ics-url", `${A}\n${B}`);
    const kept = await oldImport("a", "2026-11-16T10:00", { autoJoin: true, presence: "static-image" });
    const keptB = await oldImport("b", "2026-11-17T10:00", { autoJoin: true });
    const moved = await oldImport("m", "2026-11-18T10:00", { autoJoin: true });
    const unknown = await oldImport("x", "2026-11-19T10:00", { autoJoin: true });
    // A's new event looks like one of B's (same title and link), and A is read first.
    feeds[A] = cal(ev("a", "2026-11-16T10:00"), ev("a2", "2026-11-20T10:00", "SUMMARY:Class b"));
    feeds[B] = cal(ev("b", "2026-11-17T10:00"), ev("m", "2026-11-18T15:00"));
    await refresh();
    await refresh();
    const rows = await list();
    expect(rows.pop()).toMatchObject({ autoJoin: false, ics: { uid: "a2" } });
    expect(rows.map((m) => m.id)).toEqual([kept, keptB, moved, unknown]); // no doubles, none lost
    expect(rows.every((m) => m.autoJoin)).toBe(true);
    expect(rows[0]).toMatchObject({ presence: "static-image", delivery: { drive: true, email: true }, ics: { uid: "a" } });
    expect(rows[2]!.startAt).toBe("2026-11-18T15:00:00.000Z");
    // From now on it follows its event.
    feeds[A] = cal(ev("other", "2026-11-25T10:00"));
    await refresh();
    expect(await store.getMeeting(kept)).toBeNull();
  });
});

describe("device login (owner key + authenticator code)", () => {
  const SECRET = "JBSWY3DPEHPK3PXP";
  it("issues a revocable device token only with both factors, and locks after 5 failures", async () => {
    const { totpAt } = await import("@cloudpilot/shared");
    const login = createApp({
      store,
      vm,
      ownerTokenSha256: await sha256Hex(OWNER),
      signingKey: KEY,
      totpSecret: SECRET,
      budgetUsd: 8,
      prejoinMinutes: 8,
      now: () => clock,
    });
    const code = await totpAt(SECRET, clock.getTime());
    const go = (ownerToken: string, c: string) =>
      login.handle({ method: "POST", path: "/auth/login", headers: {}, body: { ownerToken, code: c, deviceName: "Pixel", kind: "phone" } });
    expect((await go(OWNER, "000000")).status).toBe(401);
    expect((await go("cp_wrong_key", code)).status).toBe(401);
    const ok = await go(OWNER, code);
    expect(ok.status).toBe(201);
    const { token, info } = ok.body as { token: string; info: { id: string; label: string } };
    expect(info.label).toBe("Phone · Pixel");
    const st = await login.handle({ method: "GET", path: "/vm/status", headers: { authorization: `Bearer ${token}` } });
    expect(st.status).toBe(200);
    // the owner key alone is not a credential once an authenticator is configured
    expect((await login.handle({ method: "GET", path: "/vm/status", headers: { authorization: `Bearer ${OWNER}` } })).status).toBe(401);
    // a code can't be replayed
    expect((await go(OWNER, code)).status).toBe(401);
    await login.handle({ method: "DELETE", path: `/tokens/${info.id}`, headers: { authorization: `Bearer ${token}` } });
    expect((await login.handle({ method: "GET", path: "/vm/status", headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    for (let i = 0; i < 5; i++) await go(OWNER, "111111");
    expect((await go(OWNER, code)).status).toBe(429);
    // the lockout is per address: someone else hammering the login can't lock the owner out
    clock = new Date(clock.getTime() + 60_000);
    const fresh = await totpAt(SECRET, clock.getTime());
    const fromHome = await login.handle({
      method: "POST",
      path: "/auth/login",
      headers: { "x-client-ip": "203.0.113.7" },
      body: { ownerToken: OWNER, code: fresh, deviceName: "Tab", kind: "phone" },
    });
    expect(fromHome.status).toBe(201);

    // after the lock ends, its record is removed; old failures don't count toward a new lock
    clock = new Date(clock.getTime() + 16 * 60_000);
    expect((await go(OWNER, "222222")).status).toBe(401);
    expect(await store.getFlag(`login-lock-${(await sha256Hex("unknown")).slice(0, 16)}`)).toBeNull();
    for (let i = 0; i < 3; i++) await go(OWNER, "333333");
    clock = new Date(clock.getTime() + 20 * 60_000); // those 4 failures are now old
    await go(OWNER, "444444");
    const fresh2 = await totpAt(SECRET, clock.getTime());
    expect((await go(OWNER, fresh2)).status).toBe(201); // not locked: only 1 recent failure
  });

  it("adds a device with a one-time code instead of the owner key", async () => {
    const { totpAt } = await import("@cloudpilot/shared");
    const app = createApp({ store, vm, ownerTokenSha256: await sha256Hex(OWNER), signingKey: KEY, totpSecret: SECRET, budgetUsd: 8, prejoinMinutes: 8, now: () => clock });
    const step = () => (clock = new Date(clock.getTime() + 30_000)); // a fresh authenticator code each time
    const go = async (ownerToken: string) =>
      app.handle({ method: "POST", path: "/auth/login", headers: { "x-client-ip": "198.51.100.9" }, body: { ownerToken, code: await totpAt(SECRET, step().getTime()), deviceName: "Tab", kind: "phone" } });
    const signedIn = (await go(OWNER)).body as { token: string };
    const auth = { authorization: `Bearer ${signedIn.token}` };

    expect((await app.handle({ method: "POST", path: "/auth/pair-code", headers: {} })).status).toBe(401);
    const made = await app.handle({ method: "POST", path: "/auth/pair-code", headers: auth });
    const { code } = made.body as { code: string };
    expect((await go(code)).status).toBe(201);
    expect((await go(code)).status).toBe(401); // works once

    const late = ((await app.handle({ method: "POST", path: "/auth/pair-code", headers: auth })).body as { code: string }).code;
    clock = new Date(clock.getTime() + 11 * 60_000);
    expect((await go(late)).status).toBe(401); // expired
  });
});
