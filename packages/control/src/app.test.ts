import { sha256Hex, type VmPowerState } from "@cloudpilot/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { API_METHODS, createApp, type Req } from "./app.js";
import type { VmController } from "./azure.js";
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
    const m = (await call("POST", "/meetings", meeting)).body as { id: string };
    await call("PATCH", `/meetings/${m.id}`, { status: "live" });
    clock = new Date(clock.getTime() + 3 * 3600_000);
    await api.tick();
    expect(vm.power).toBe("running");

    await call("PUT", "/settings", { maxRunHours: 0 }); // no limit
    await call("PATCH", `/meetings/${m.id}`, { status: "done" });
    clock = new Date(clock.getTime() + 10 * 3600_000);
    await api.tick();
    expect(vm.power).toBe("running");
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

  it("join-now marks the meeting and starts the VM", async () => {
    const m = (await call("POST", "/meetings", { ...meeting, autoJoin: false })).body as { id: string };
    const r = await call("POST", `/meetings/${m.id}/join-now`);
    expect(r.status).toBe(200);
    expect(vm.power).toBe("running");
    const sync = (await call("GET", "/agent/sync")).body as { due: string[] };
    expect(sync.due).toContain(m.id);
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
