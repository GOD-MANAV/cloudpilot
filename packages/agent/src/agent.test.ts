import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex, signToken, type Meeting } from "@cloudpilot/shared";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { teamsWebUrl } from "./bot/adapters/teams.js";
import { countFromLabel } from "./bot/adapters/types.js";
import { zoomWebClientUrl } from "./bot/adapters/zoom.js";
import { joinStall, missedWhileBusy } from "./bot/join-watch.js";
import { directImageUrl, fetchImageFromLink, isPublicAddress } from "./image-link.js";
import { ffmpegArgs } from "./bot/recorder.js";
import { ShotEngine } from "./bot/shots.js";
import { ControlLink } from "./control.js";
import { buildMime, localDay, summaryHtml } from "./delivery/email.js";
import { Delivery, pickHighlights } from "./delivery/pipeline.js";
import type { Google } from "./delivery/google.js";
import { IdleWatch } from "./idle.js";
import { buildServer } from "./server.js";
import { settingsFile } from "./settings.js";

const solid = (r: number, g: number, b: number) =>
  sharp({ create: { width: 320, height: 200, channels: 3, background: { r, g, b } } }).jpeg().toBuffer();
const split = () =>
  sharp({ create: { width: 320, height: 200, channels: 3, background: { r: 255, g: 255, b: 255 } } })
    .composite([{ input: { create: { width: 160, height: 200, channels: 3, background: { r: 0, g: 0, b: 0 } } }, left: 0, top: 0 }])
    .jpeg()
    .toBuffer();
const gradient = async () => {
  const w = 320, h = 200, buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) buf.fill(Math.round(((x + y * 2) % 97) * 2.6), (y * w + x) * 3, (y * w + x) * 3 + 3);
  return sharp(buf, { raw: { width: w, height: h, channels: 3 } }).jpeg().toBuffer();
};

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cp-agent-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("platform URLs", () => {
  it("rewrites Zoom invites to the web client", () => {
    expect(zoomWebClientUrl("https://us02web.zoom.us/j/81234567890?pwd=abc.1")).toBe(
      "https://app.zoom.us/wc/join/81234567890?pwd=abc.1",
    );
    expect(zoomWebClientUrl("https://example.zoom.us/my/someone")).toBe("https://example.zoom.us/my/someone");
  });
  it("forces Teams into the browser", () => {
    const u = new URL(teamsWebUrl("https://teams.microsoft.com/l/meetup-join/19%3ameeting_x%40thread.v2/0?context=%7b%7d"));
    expect(u.searchParams.get("msLaunch")).toBe("false");
    expect(u.searchParams.get("context")).toBe("{}");
  });
  it("parses participant counts", () => {
    expect(countFromLabel("Show everyone (12)")).toBe(12);
    expect(countFromLabel("People")).toBeNull();
  });
});

describe("delivery keeps your files until Drive has all of them", () => {
  it("never deletes local files after a partial upload, and a retry fills the same folder", async () => {
    const { mkdir, writeFile, access } = await import("node:fs/promises");
    const dir = join(await mkdtemp(join(tmpdir(), "cp-del-")), "mtg_1");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "a.jpg"), "a");
    await writeFile(join(dir, "b.jpg"), "b");
    let failB = true;
    const uploads: string[] = [];
    const folders: string[] = [];
    const google = {
      status: async () => ({ connected: true, email: "me@example.com", redirectUri: "" }),
      rootFolder: async () => "root",
      createFolder: async (name: string) => (folders.push(name), { id: "f1", webViewLink: "https://drive/f1" }),
      upload: async (p: string) => {
        if (failB && p.endsWith("b.jpg")) throw new Error("network");
        uploads.push(p.slice(-5));
        return { id: "x", webViewLink: "https://drive/x" };
      },
    } as unknown as Google;
    const settings = settingsFile(dir);
    const d = new Delivery(google, async () => ({ ...(await settings.read()), timeZone: "Asia/Kolkata" }), 1);
    const meeting = {
      id: "mtg_1",
      title: "Ops",
      startAt: "2026-11-15T20:45:00Z", // 02:15 on the 16th in India
      delivery: { drive: true, email: false, keepOnVm: false, includeRecording: false },
    } as unknown as Meeting;
    const shots = [{ file: "a.jpg" }, { file: "b.jpg" }] as never;
    const finished = { meeting, dir, shots, recording: null, outcome: "done" as const, note: null };

    const first = await d.deliver(finished);
    expect(first.errors.join()).toMatch(/1 of 2 files/);
    await expect(access(dir)).resolves.toBeUndefined(); // still on the machine
    expect(folders).toEqual(["2026-11-16 · Ops"]); // the owner's date, not UTC's

    failB = false;
    const second = await d.deliver(finished);
    expect(second.errors).toEqual([]);
    expect(folders).toHaveLength(1); // same folder reused
    expect(uploads).toEqual(["a.jpg", "b.jpg"]); // a.jpg not uploaded twice
    await expect(access(dir)).rejects.toThrow(); // only now removed (keepOnVm: false)
  });

  it("formats days in the owner's time zone, UTC when unknown", () => {
    expect(localDay("2026-11-15T20:45:00Z", "Asia/Kolkata")).toBe("2026-11-16");
    expect(localDay("2026-11-15T20:45:00Z", undefined)).toBe("2026-11-15");
    expect(localDay("2026-11-15T20:45:00Z", "Not/AZone")).toBe("2026-11-15");
  });
});

describe("meetings missed while busy", () => {
  const ms = [
    { id: "a", startAt: "2026-11-15T10:00:00Z" },
    { id: "b", startAt: "2026-11-15T10:30:00Z" },
  ];
  it("waits 10 minutes for an overlapping meeting, then reports it missed", () => {
    const t = (hhmm: string) => Date.parse(`2026-11-15T${hhmm}:00Z`);
    expect(missedWhileBusy(["a", "b"], ms, new Set(["a"]), "a", t("10:35"))).toEqual([]);
    expect(missedWhileBusy(["a", "b"], ms, new Set(["a"]), "a", t("10:41"))).toEqual(["b"]);
    expect(missedWhileBusy(["b"], ms, new Set(), null, t("10:50"))).toEqual([]); // not busy: it gets joined
  });
});

describe("photo from a link", () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
  const publicDns = async () => ["142.250.1.1"];
  const reply = (status: number, body: BodyInit | null, headers: Record<string, string> = {}) => new Response(body, { status, headers });

  it("turns share links into direct downloads", () => {
    expect(directImageUrl("https://drive.google.com/file/d/1AbCdEfGhIjKlMn/view?usp=sharing")).toBe(
      "https://drive.google.com/uc?export=download&id=1AbCdEfGhIjKlMn",
    );
    expect(directImageUrl("https://drive.google.com/open?id=1AbCdEfGhIjKlMn")).toBe("https://drive.google.com/uc?export=download&id=1AbCdEfGhIjKlMn");
    expect(directImageUrl("https://www.dropbox.com/s/abc/me.jpg?dl=0")).toBe("https://www.dropbox.com/s/abc/me.jpg?dl=1");
    expect(directImageUrl("https://example.com/me.png")).toBe("https://example.com/me.png");
  });

  it("knows which addresses are private", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "168.63.129.16", "192.168.1.1", "172.20.0.1", "100.64.0.1", "::1", "fd00::1", "::ffff:127.0.0.1"])
      expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ["142.250.1.1", "20.204.42.174", "2606:4700::1"]) expect(isPublicAddress(ip), ip).toBe(true);
  });

  it("downloads a real image, following public redirects", async () => {
    const seen: string[] = [];
    const f = (async (u: URL) => {
      seen.push(String(u));
      return seen.length === 1 ? reply(302, null, { location: "https://cdn.example.com/me.png" }) : reply(200, PNG);
    }) as unknown as typeof fetch;
    const r = await fetchImageFromLink("https://example.com/me", { fetch: f, resolve: publicDns });
    expect(r.type).toBe("image/png");
    expect(seen).toEqual(["https://example.com/me", "https://cdn.example.com/me.png"]);
  });

  it("refuses private addresses, plain http, non-images and huge files", async () => {
    const ok = (async () => reply(200, PNG)) as unknown as typeof fetch;
    await expect(fetchImageFromLink("http://example.com/me.png", { fetch: ok, resolve: publicDns })).rejects.toThrow(/https/);
    await expect(fetchImageFromLink("https://169.254.169.254/metadata", { fetch: ok })).rejects.toThrow(/private/);
    await expect(fetchImageFromLink("https://sneaky.example.com/x", { fetch: ok, resolve: async () => ["127.0.0.1"] })).rejects.toThrow(/private/);
    // a public link that redirects to the Azure metadata service
    let n = 0;
    const redir = (async () => (n++ === 0 ? reply(302, null, { location: "https://169.254.169.254/" }) : reply(200, PNG))) as unknown as typeof fetch;
    await expect(fetchImageFromLink("https://example.com/x", { fetch: redir, resolve: publicDns })).rejects.toThrow(/private/);
    const html = (async () => reply(200, "<html>Sign in</html>")) as unknown as typeof fetch;
    await expect(fetchImageFromLink("https://example.com/x", { fetch: html, resolve: publicDns })).rejects.toThrow(/PNG or JPEG/);
    await expect(fetchImageFromLink("https://example.com/x", { fetch: ok, resolve: publicDns, maxBytes: 100 })).rejects.toThrow(/15 MB/);
  });
});

describe("join watch", () => {
  const MIN = 60_000;
  it("fails a join that stays outside the meeting for 3 minutes", () => {
    let s = joinStall("prejoin", false, null, 0);
    expect(s).toEqual({ stalledSince: 0, fail: null });
    s = joinStall("unknown", false, s.stalledSince, 2 * MIN);
    expect(s.fail).toBeNull();
    s = joinStall("unknown", false, s.stalledSince, 3 * MIN);
    expect(s.fail).toMatch(/sign-in may be needed/i);
    expect(joinStall("prejoin", false, 0, 3 * MIN).fail).toMatch(/join screen/i);
  });

  it("doesn't count time in the waiting room or the meeting", () => {
    expect(joinStall("waiting", false, 0, 10 * MIN)).toEqual({ stalledSince: null, fail: null });
    expect(joinStall("unknown", true, 0, 10 * MIN)).toEqual({ stalledSince: null, fail: null });
    // after leaving the waiting room the clock starts again
    expect(joinStall("unknown", false, null, 10 * MIN)).toEqual({ stalledSince: 10 * MIN, fail: null });
  });
});

describe("recorder", () => {
  it("builds crash-safe low-CPU ffmpeg args", () => {
    const a = ffmpegArgs({ display: ":1", fps: 8, out: "/data/x.mp4" });
    expect(a).toContain("x11grab");
    expect(a.join(" ")).toContain("frag_keyframe");
    expect(a[a.indexOf("-framerate") + 1]).toBe("8");
    expect(a.at(-1)).toBe("/data/x.mp4");
  });
});

describe("ShotEngine", () => {
  it("captures manual shots and detects slide changes but not identical frames", async () => {
    const white = await solid(255, 255, 255);
    const changed = await split();
    const engine = new ShotEngine(join(dir, "m1"), "m1", async () => white);
    await engine.init();
    await engine.take("manual");
    expect(engine.shots).toHaveLength(1);
    expect(await engine.checkSlide(10, white)).toBe(false); // baseline
    expect(await engine.checkSlide(10, white)).toBe(false); // same slide
    expect(await engine.checkSlide(10, await gradient())).toBe(true); // new slide
    expect(await engine.checkSlide(10, changed)).toBe(false); // debounced (<8s)
    const index = JSON.parse(await readFile(join(dir, "m1", "shots.json"), "utf8"));
    expect(index.map((s: { reason: string }) => s.reason)).toEqual(["manual", "slide"]);
  });

  it("stops random shots for good, even if one was being taken when the meeting ended", async () => {
    const white = await solid(255, 255, 255);
    let grabs = 0;
    let release: () => void = () => undefined;
    const engine = new ShotEngine(join(dir, "m2"), "m2", () => {
      grabs++;
      return new Promise<Buffer>((r) => (release = () => r(white)));
    });
    await engine.init();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      engine.start({ enabled: true, randomMinMinutes: 0.01, randomMaxMinutes: 0.01, onSlideChange: false, slideSensitivity: 10 });
      await vi.advanceTimersByTimeAsync(700); // the random shot starts…
      expect(grabs).toBe(1);
      engine.stop(); // …the meeting ends while it is still being taken
      release();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(grabs).toBe(1); // and no new timer was set
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("IdleWatch keep-on", () => {
  it("still stops after the keep-on idle limit, also when kept on until stopped", async () => {
    let fired = 0;
    const w = new IdleWatch(20, async () => void fired++, async () => 0);
    w.keepOnUntil = Number.POSITIVE_INFINITY;
    const t0 = Date.now();
    expect(await w.check(t0 + 30 * 60_000)).toBe(false); // past 20 min, but kept on
    expect(await w.check(t0 + 61 * 60_000)).toBe(true); // idle an hour: stop
    w.keepOnIdleMinutes = 0; // "Never"
    w.touch();
    expect(await w.check(Date.now() + 10 * 3600_000)).toBe(false);
    expect(fired).toBe(1);
  });
});

describe("IdleWatch", () => {
  it("deallocates only after the idle window, never while held", async () => {
    let fired = 0;
    const w = new IdleWatch(20, async () => void fired++, async () => 0);
    const t0 = Date.now();
    expect(await w.check(t0 + 10 * 60_000)).toBe(false);
    const release = w.hold("meeting");
    expect(await w.check(t0 + 30 * 60_000)).toBe(false);
    release();
    expect(await w.check(Date.now() + 21 * 60_000)).toBe(true);
    expect(fired).toBe(1);
  });
  it("treats CPU load as activity", async () => {
    const w = new IdleWatch(1, async () => undefined, async () => 0.9);
    expect(await w.check(Date.now() + 5 * 60_000)).toBe(false);
  });
});

describe("delivery", () => {
  const shots = Array.from({ length: 40 }, (_, i) => ({
    reason: i === 5 ? "manual" : i % 7 === 0 ? "slide" : "random",
    takenAt: new Date(Date.UTC(2026, 10, 15, 4, i)).toISOString(),
  }));
  it("picks highlights spread across the meeting, keeping manual shots", () => {
    const h = pickHighlights(shots, 8);
    expect(h).toHaveLength(8);
    expect(h.some((s) => s.reason === "manual")).toBe(true);
    expect(h[0]!.takenAt < h[7]!.takenAt).toBe(true);
  });
  it("builds a valid multipart email with inline images", async () => {
    const meeting = {
      id: "m",
      title: "Ops <Lecture>",
      startAt: "2026-11-15T04:30:00Z",
      platform: "meet",
    } as unknown as Meeting;
    const jpeg = await solid(10, 20, 30);
    const shot = { id: "s", meetingId: "m", takenAt: "2026-11-15T04:35:00Z", reason: "slide" as const, file: "a.jpg", bytes: 1 };
    const html = summaryHtml({ meeting, outcome: "done", note: null, images: [{ cid: "c1", jpeg, shot }], totalShots: 3, driveUrl: "https://drive.google.com/x", recordingUrl: null });
    expect(html).toContain("Ops &lt;Lecture&gt;");
    expect(html).toContain("cid:c1");
    expect(html).toContain("+2 more");
    const mime = buildMime({ to: "me@example.com", subject: "Notes ✓", html, images: [{ cid: "c1", jpeg, shot }] });
    expect(mime).toMatch(/Content-Type: multipart\/related; boundary="cp_[0-9a-f]+"/);
    expect(mime).toContain("Content-ID: <c1>");
    expect(mime.split("\r\n").every((l) => l.length <= 998)).toBe(true);
  });
});

describe("HTTP server", async () => {
  const OWNER = "cp_owner";
  const KEY = "k";
  const home = await mkdtemp(join(tmpdir(), "cp-home-"));
  const cfg = {
    fqdn: "box.example.com",
    port: 0,
    ownerTokenSha256: await sha256Hex(OWNER),
    signingKey: KEY,
    controlUrl: "",
    dataDir: home,
    home,
    display: ":1",
    chromePath: "",
    chromeProfile: "",
    idleMinutes: 20,
    aiUser: "",
    aiHome: home,
  };
  const idle = new IdleWatch(20, async () => undefined, async () => 0);
  const { ActivityLog } = await import("./activity.js");
  const activity = new ActivityLog();
  const fillEmptyDesktop = vi.fn(async () => undefined);
  const app = await buildServer({
    cfg,
    control: new ControlLink(cfg),
    bot: { state: { phase: "idle" }, on() {}, off() {}, fillEmptyDesktop } as never,
    idle,
    google: { status: async () => ({ connected: false, email: null, redirectUri: "" }) } as never,
    delivery: {} as never,
    settings: settingsFile(home),
    activity,
    accounts: { list: async () => [], check: async () => ({}), signIn: async () => undefined, signOut: async () => undefined } as never,
    joinMeeting: async () => undefined,
  });
  const auth = (t: string) => ({ authorization: `Bearer ${t}` });
  // what the app holds after signing in: a signed device token with the "owner" scope
  const DEVICE = await signToken(KEY, { id: "dev_phone", expiresAt: 4e9, scopes: ["owner"] });

  it("health is public; everything else needs a token", async () => {
    expect((await app.inject({ url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/status" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/status", headers: auth(DEVICE) })).statusCode).toBe(200);
    // the raw owner key is only for signing in (with the authenticator code), never a bearer
    expect((await app.inject({ url: "/status", headers: auth(OWNER) })).statusCode).toBe(401);
  });

  it("rejects unauthenticated uploads before reading the body", async () => {
    const r = await app.inject({
      method: "PUT",
      url: "/files?path=big.bin",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.alloc(3 * 1024 * 1024),
    });
    expect(r.statusCode).toBe(401);
  });

  it.skipIf(process.platform === "win32")("enforces scopes for file access (which runs as the sandbox user)", async () => {
    const viewer = await signToken(KEY, { id: "v", expiresAt: 4e9, scopes: ["view"] });
    expect((await app.inject({ url: "/files", headers: auth(viewer) })).statusCode).toBe(403);
    const put = await app.inject({
      method: "PUT",
      url: "/files?path=proj/hello.txt",
      headers: { ...auth(DEVICE), "content-type": "application/octet-stream" },
      payload: Buffer.from("hi"),
    });
    expect(put.statusCode).toBe(200);
    expect((await app.inject({ url: "/files?path=proj/hello.txt", headers: auth(DEVICE) })).body).toBe("hi");
    const list = (await app.inject({ url: "/files?path=proj", headers: auth(DEVICE) })).json() as { name: string }[];
    expect(list.map((e) => e.name)).toEqual(["hello.txt"]);
  });

  it("redacts secrets in settings and preserves them on round-trip", async () => {
    await app.inject({ method: "PUT", url: "/settings", headers: auth(DEVICE), payload: { smtp: { host: "smtp.gmail.com", user: "u", pass: "secret" } } });
    const got = (await app.inject({ url: "/settings", headers: auth(DEVICE) })).json();
    expect(got.smtp.pass).toBe("••••");
    await app.inject({ method: "PUT", url: "/settings", headers: auth(DEVICE), payload: { smtp: got.smtp } });
    const raw = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    expect(raw.smtp.pass).toBe("secret");
  });

  it("speaks MCP and lists tools for an mcp-scoped token (header or path)", async () => {
    const t = await signToken(KEY, { id: "ai", expiresAt: 4e9, scopes: ["mcp"] });
    const body = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    expect((await app.inject({ method: "POST", url: "/mcp", headers, payload: body })).statusCode).toBe(401);
    for (const req of [
      { url: "/mcp", headers: { ...headers, ...auth(t) } },
      { url: `/mcp/${t}`, headers },
    ]) {
      const r = await app.inject({ method: "POST", ...req, payload: body });
      expect(r.statusCode).toBe(200);
      const names = (r.json() as { result: { tools: { name: string }[] } }).result.tools.map((x) => x.name);
      expect(names).toEqual(expect.arrayContaining(["run_command", "read_file", "write_file", "list_directory", "machine_info"]));
    }
  });

  it("desktop login needs the owner and sets a session cookie (not the token) that forward-auth accepts", async () => {
    const viewer = await signToken(KEY, { id: "v2", expiresAt: 4e9, scopes: ["view"] });
    expect((await app.inject({ method: "POST", url: "/desktop/ticket", headers: auth(viewer) })).statusCode).toBe(403);
    expect((await app.inject({ url: `/desktop/login?token=${DEVICE}` })).statusCode).toBe(401); // tokens never go in the URL
    const { url } = (await app.inject({ method: "POST", url: "/desktop/ticket", headers: auth(DEVICE) })).json() as { url: string };
    const path = url.replace("https://box.example.com", "");
    const r = await app.inject({ url: path });
    expect(r.statusCode).toBe(302);
    expect((await app.inject({ url: path })).statusCode).toBe(401); // single use
    expect(fillEmptyDesktop).toHaveBeenCalledTimes(1);
    expect(r.headers.location).toBe("https://box.example.com:8443/?resize=scale");
    const c = String(r.headers["set-cookie"]).split(";")[0]!;
    expect(c).not.toContain(DEVICE.slice(0, 20));
    expect((await app.inject({ url: "/auth/desktop", headers: { cookie: "cp_desktop=forged" } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/auth/desktop", headers: { cookie: c } })).statusCode).toBe(200);
    expect((await app.inject({ url: "/auth/desktop" })).statusCode).toBe(401);
  });
});

describe("auto-leave when people are leaving", async () => {
  const { autoLeaveDecision, AutoLeave } = await import("./settings.js");
  const on = AutoLeave.parse({ enabled: true }); // minPeople 3, 25% of peak, 3 min grace, 10 min warm-up
  const t0 = 1_000_000;
  const at = (min: number) => t0 + min * 60_000;
  it("does nothing when disabled or during warm-up", () => {
    expect(autoLeaveDecision(AutoLeave.parse({}), { count: 1, peak: 40, joinedAt: t0, lowSince: null, now: at(30) }).leave).toBeNull();
    expect(autoLeaveDecision(on, { count: 2, peak: 40, joinedAt: t0, lowSince: null, now: at(5) }).leave).toBeNull();
  });
  it("needs the low headcount to last the grace period", () => {
    const first = autoLeaveDecision(on, { count: 3, peak: 40, joinedAt: t0, lowSince: null, now: at(60) });
    expect(first.leave).toBeNull();
    expect(first.lowSince).toBe(at(60));
    const later = autoLeaveDecision(on, { count: 3, peak: 40, joinedAt: t0, lowSince: first.lowSince, now: at(63.5) });
    expect(later.leave).toMatch(/only 3 people left/);
  });
  it("leaves when most of a big class has gone, and resets if people come back", () => {
    let s = autoLeaveDecision(on, { count: 9, peak: 40, joinedAt: t0, lowSince: null, now: at(80) });
    expect(s.lowSince).toBe(at(80)); // 9 <= 25% of 40
    expect(autoLeaveDecision(on, { count: 20, peak: 40, joinedAt: t0, lowSince: s.lowSince, now: at(82) }).lowSince).toBeNull();
    s = autoLeaveDecision(on, { count: 9, peak: 40, joinedAt: t0, lowSince: at(80), now: at(84) });
    expect(s.leave).toMatch(/9 of 40/);
  });
  it("ignores the percentage rule for tiny meetings", () => {
    expect(autoLeaveDecision(on, { count: 4, peak: 6, joinedAt: t0, lowSince: null, now: at(30) }).lowSince).toBeNull();
  });
});

describe("AI activity feed", () => {
  it.skipIf(process.platform === "win32")("logs MCP calls with the link name, and blocks them while paused", async () => {
    const { ActivityLog } = await import("./activity.js");
    const { buildMcpServer } = await import("./mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const log = new ActivityLog();
    const events: string[] = [];
    log.on("event", (e) => events.push(e.type));
    const server = buildMcpServer({ sandbox: { user: "", home: dir }, fqdn: "x", onActivity: () => undefined, activity: log, actor: { id: "t1", label: "Claude Code" } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
    await client.callTool({ name: "write_file", arguments: { path: "x.txt", content: "hello" } });
    await client.callTool({ name: "read_file", arguments: { path: "x.txt" } });
    expect(log.list()[0]).toMatchObject({ actor: "Claude Code", tool: "read_file", status: "ok" });
    expect(events).toEqual(expect.arrayContaining(["start", "end"]));
    log.pause(5);
    const r = (await client.callTool({ name: "read_file", arguments: { path: "x.txt" } })) as { isError?: boolean };
    expect(r.isError).toBe(true);
    expect(log.list()[0]!.status).toBe("blocked");
    log.pause(0);
    expect(log.paused).toBe(false);
  });
});

describe("meeting accounts", async () => {
  const { judgeSignedIn } = await import("./accounts.js");
  it("tells signed-in from signed-out by where the page lands", () => {
    expect(judgeSignedIn("teams", "https://teams.microsoft.com/v2/")).toBe(true);
    expect(judgeSignedIn("teams", "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?x=1")).toBe(false);
    expect(judgeSignedIn("zoom", "https://zoom.us/signin#/login")).toBe(false);
    expect(judgeSignedIn("zoom", "https://zoom.us/profile")).toBe(true);
    expect(judgeSignedIn("google", "https://accounts.google.com/v3/signin/identifier")).toBe(false);
    expect(judgeSignedIn("google", "https://myaccount.google.com/")).toBe(true);
  });
});

describe("opening the live desktop", () => {
  const setup = async (over: Record<string, unknown>) => {
    const { BotRunner } = await import("./bot/runner.js");
    const goto = vi.fn(async () => undefined);
    const bot = new BotRunner({ display: ":9" } as never, {} as never, (async () => ({})) as never);
    const launch = vi.fn(async () => ({ pages: () => [{ url: () => "about:blank", goto }] }));
    Object.assign(bot, { x11: { hasWindow: async () => false }, launch, ...over });
    return { bot, goto, launch };
  };
  it("opens one browser on an empty desktop, even when asked twice at once", async () => {
    const { bot, goto, launch } = await setup({});
    await Promise.all([bot.fillEmptyDesktop(), bot.browser(), bot.browser()]);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(goto).toHaveBeenCalledWith("https://www.google.com/");
  });
  it("leaves open windows and meetings alone", async () => {
    for (const over of [{ x11: { hasWindow: async () => true } }, { state: { phase: "in-meeting" } }]) {
      const { bot, launch } = await setup(over);
      await bot.fillEmptyDesktop();
      expect(launch).not.toHaveBeenCalled();
    }
  });
});

describe("phone trackpad", () => {
  it("turns trackpad messages into xdotool commands and rejects junk", async () => {
    const { Pointer, pointerArgs } = await import("./bot/x11.js");
    const args = (m: unknown) => pointerArgs(Pointer.parse(m));
    expect(args({ t: "move", x: 10.4, y: 20.6 })).toEqual(["mousemove", "10", "21"]);
    expect(args({ t: "click", b: 3 })).toEqual(["click", "--repeat", "1", "--delay", "80", "3"]);
    expect(args({ t: "down", b: 1 })).toEqual(["mousedown", "1"]);
    expect(args({ t: "scroll", dy: -2 })).toEqual(["click", "--repeat", "2", "4"]);
    expect(args({ t: "scroll", dx: 1, dy: 3 })).toEqual(["click", "--repeat", "3", "5", "click", "--repeat", "1", "7"]);
    expect(Pointer.safeParse({ t: "click", b: 9 }).success).toBe(false);
    expect(Pointer.safeParse({ t: "key", k: "rm -rf" }).success).toBe(false);
    expect(Pointer.safeParse({ t: "move", x: -1, y: 0 }).success).toBe(false);
  });
});
