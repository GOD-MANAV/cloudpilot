import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { buildMime, localDayTime, summaryHtml } from "./delivery/email.js";
import { Delivery, pickHighlights } from "./delivery/pipeline.js";
import { Google } from "./delivery/google.js";
import { IdleWatch } from "./idle.js";
import { buildServer } from "./server.js";
import { Settings, settingsFile } from "./settings.js";

// A shell the tests control, so terminals need no real one.
const shell = vi.hoisted(() => ({ opened: false, out: (_s: string) => undefined as void, typed: [] as string[] }));
vi.mock("node-pty", () => ({
  spawn: () => ({
    onData: (f: (s: string) => void) => void Object.assign(shell, { out: f, opened: true }),
    onExit: () => undefined,
    write: (s: string) => void shell.typed.push(s),
    resize: () => undefined,
    kill: () => undefined,
  }),
}));
// Set to a stand-in process to run AI commands without a real shell.
const aiProcess = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("./sandbox.js", async (original) => {
  const real = await original<typeof import("./sandbox.js")>();
  return { ...real, spawnAs: (...a: Parameters<typeof real.spawnAs>) => aiProcess.current ?? real.spawnAs(...a) };
});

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
    const { access } = await import("node:fs/promises");
    const dir = join(await mkdtemp(join(tmpdir(), "cp-del-")), "mtg_1");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "a.jpg"), "a");
    await writeFile(join(dir, "b.jpg"), "b");
    let failB = true;
    let folderThere = true;
    const uploads: string[] = [];
    const folders: string[] = [];
    const google = {
      status: async () => ({ connected: true, email: "me@example.com", redirectUri: "" }),
      rootFolder: async () => "root",
      exists: async () => folderThere,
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
    expect(folders).toEqual(["2026-11-16 02-15 · Ops"]); // the owner's date, not UTC's

    failB = false;
    const second = await d.deliver(finished);
    expect(second.errors).toEqual([]);
    expect(folders).toHaveLength(1); // same folder reused
    expect(uploads).toEqual(["a.jpg", "b.jpg"]); // a.jpg not uploaded twice
    await expect(access(dir)).rejects.toThrow(); // only now removed (keepOnVm: false)

    // Sent before, but you deleted the folder in Drive since: everything goes up again, into a new folder.
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "delivery.json"), JSON.stringify({ ...second, uploaded: ["a.jpg", "b.jpg"] }));
    folderThere = false;
    uploads.length = 0;
    await d.deliver(finished);
    expect(folders).toHaveLength(2);
    expect(uploads).toEqual(["a.jpg", "b.jpg"]);
  });

  it("formats day and time in the owner's time zone, UTC when unknown", () => {
    expect(localDayTime("2026-11-15T20:45:00Z", "Asia/Kolkata")).toBe("2026-11-16 02-15");
    expect(localDayTime("2026-11-15T18:30:00Z", "Asia/Kolkata")).toBe("2026-11-16 00-00"); // midnight, not 24-00
    expect(localDayTime("2026-11-15T20:45:00Z", undefined)).toBe("2026-11-15 20-45");
    expect(localDayTime("2026-11-15T20:45:00Z", "Not/AZone")).toBe("2026-11-15 20-45");
  });

  it("makes the main Drive folder again only when Drive says it's gone", async () => {
    const data = await mkdtemp(join(tmpdir(), "cp-google-"));
    await mkdir(join(data, "secrets"));
    const save = (rootFolderId: string) =>
      writeFile(join(data, "secrets", "google.json"), JSON.stringify({ refreshToken: "r", email: null, rootFolderId }));
    let lookup = 404;
    let made = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("/token")) return Response.json({ access_token: "t", expires_in: 3600 });
      if (url.includes("/files/")) return Response.json({}, { status: url.includes("/files/new1?") ? 200 : lookup });
      return Response.json({ id: `new${++made}`, webViewLink: "x" });
    });
    try {
      const g = new Google(data, "box", async () => ({ clientId: "c", clientSecret: "s" }));
      await save("gone");
      expect(await g.rootFolder()).toBe("new1");
      expect(await g.rootFolder()).toBe("new1"); // remembered
      await save("old");
      lookup = 500;
      await expect(g.rootFolder()).rejects.toThrow(/500/); // a hiccup must not make a second folder
      expect(made).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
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
  it("counts a moving desktop mouse as use, not one that lies still", async () => {
    const w = new IdleWatch(20, async () => undefined, async () => 0);
    let at = "x:1 y:1";
    w.pointer = async () => at;
    const t0 = Date.now();
    expect(await w.check(t0 + 10 * 60_000)).toBe(false);
    at = "x:9 y:9";
    expect(await w.check(t0 + 19 * 60_000)).toBe(false);
    expect(await w.check(t0 + 38 * 60_000)).toBe(false); // 19 min since it moved
    w.pointer = async () => Promise.reject(new Error("no desktop"));
    expect(await w.check(t0 + 40 * 60_000)).toBe(true);
  });
  it("sees a meeting that starts while it is checking", async () => {
    const w = new IdleWatch(20, async () => undefined, async () => (w.hold("meeting"), 0));
    expect(await w.check(Date.now() + 60 * 60_000)).toBe(false);
  });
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
  const bot = Object.assign(new EventEmitter(), { state: { phase: "idle", meetingId: null as string | null }, busy: false, endLive: async () => undefined });
  const control = new ControlLink(cfg);
  const deliver = vi.fn(async (_f: { meeting: Meeting }) => ({ holds: idle.status().holds }));
  const app = await buildServer({
    cfg,
    control,
    bot: bot as never,
    idle,
    google: { status: async () => ({ connected: false, email: null, redirectUri: "" }) } as never,
    delivery: { deliver } as never,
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

  it("sends files to the desktop's Downloads folder and back, for the owner only", async () => {
    const headers = { ...auth(DEVICE), "content-type": "application/octet-stream" };
    const put = (name: string, payload: Buffer, h: object = headers) => app.inject({ method: "PUT", url: `/downloads?name=${encodeURIComponent(name)}`, headers: h, payload });
    const viewer = await signToken(KEY, { id: "f", expiresAt: 4e9, scopes: ["files", "view"] });
    expect((await put("a.txt", Buffer.from("x"), { ...headers, ...auth(viewer) })).statusCode).toBe(403);
    // Bigger than the normal limit, and a name that tries to leave the folder.
    expect((await put("../../नोट्स.pdf", Buffer.alloc(3 * 1024 * 1024, 7))).json()).toEqual({ name: "_.._नोट्स.pdf" });
    expect((await put("a.txt", Buffer.from("one"))).json()).toEqual({ name: "a.txt" });
    expect((await put("a.txt", Buffer.from("two"))).json()).toEqual({ name: "a (1).txt" });
    expect((await put("empty.txt", Buffer.alloc(0))).statusCode).toBe(200);
    const names = async () => ((await app.inject({ url: "/downloads", headers: auth(DEVICE) })).json() as { name: string }[]).map((f) => f.name).sort();
    expect(await names()).toEqual(["_.._नोट्स.pdf", "a (1).txt", "a.txt", "empty.txt"].sort());

    const link = (name: string) => app.inject({ method: "POST", url: "/downloads/link", headers: auth(DEVICE), payload: { name } });
    expect((await link("../settings.json")).statusCode).toBe(404);
    const got = await app.inject({ url: new URL((await link("_.._नोट्स.pdf")).json().url).pathname });
    expect(got.rawPayload.length).toBe(3 * 1024 * 1024);
    expect(got.headers["content-disposition"]).toMatch(/^attachment; filename\*=UTF-8''_\.\._%E0/);
    expect((await app.inject({ url: "/downloads/get/guess" })).statusCode).toBe(404);

    const del = (name: string) => app.inject({ method: "DELETE", url: `/downloads?name=${encodeURIComponent(name)}`, headers: auth(DEVICE) });
    expect((await del("../settings.json")).statusCode).toBe(404);
    expect((await del("a.txt")).statusCode).toBe(200);
    expect(await names()).not.toContain("a.txt");
  });

  it("redacts secrets in settings and preserves them on round-trip", async () => {
    await app.inject({ method: "PUT", url: "/settings", headers: auth(DEVICE), payload: { smtp: { host: "smtp.gmail.com", user: "u", pass: "secret" } } });
    const got = (await app.inject({ url: "/settings", headers: auth(DEVICE) })).json();
    expect(got.smtp.pass).toBe("••••");
    await app.inject({ method: "PUT", url: "/settings", headers: auth(DEVICE), payload: { smtp: got.smtp } });
    const raw = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    expect(raw.smtp.pass).toBe("secret");
  });

  it("saving one setting leaves the others alone", async () => {
    const put = (payload: object) => app.inject({ method: "PUT", url: "/settings", headers: auth(DEVICE), payload });
    await put({ keepOnIdleMinutes: 0, ntfy: { enabled: true, server: "https://ntfy.sh", topic: "my-topic" } });
    await put({ emailTo: "me@example.com" });
    const got = (await app.inject({ url: "/settings", headers: auth(DEVICE) })).json();
    expect(got).toMatchObject({ keepOnIdleMinutes: 0, emailTo: "me@example.com", ntfy: { topic: "my-topic" } });
  });

  /** Minutes the machine counts as idle after `fn`, having been idle for 10 before it. */
  const idleAfter = async (fn: () => unknown) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      idle.touch();
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await fn();
      return idle.status().idleMinutes;
    } finally {
      vi.useRealTimers();
      idle.touch();
    }
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it("looking doesn't keep the machine on, doing does", async () => {
    const get = (url: string, headers = auth(DEVICE)) => idleAfter(() => app.inject({ url, headers }));
    for (const url of ["/status", "/bot/state", "/activity", "/settings", "/meetings/recent", "/meetings/m/files/a.jpg"]) expect(await get(url), url).toBe(10);
    expect(await get("/meetings/m/files/recording.mp4")).toBe(0);
    expect(await idleAfter(() => app.inject({ method: "POST", url: "/active", headers: auth(DEVICE) }))).toBe(0);
    expect(await idleAfter(() => app.inject({ method: "POST", url: "/active" }))).toBe(10); // no token
    const mcp = (method: string) =>
      idleAfter(() =>
        app.inject({ method: "POST", url: "/mcp", headers: { ...auth(DEVICE), accept: "application/json, text/event-stream" }, payload: { jsonrpc: "2.0", id: 1, method } }),
      );
    expect(await mcp("tools/list")).toBe(0);
    expect(await mcp("ping")).toBe(10);
  });

  it("an open terminal doesn't keep the machine on; typing does, and output for 2 hours after it", async () => {
    const ws = await app.injectWS(`/terminal?token=${DEVICE}`);
    await vi.waitFor(() => expect(shell.opened).toBe(true));
    expect(idle.status().holds).toEqual({});
    expect(await idleAfter(() => (ws.send(JSON.stringify({ t: "r", c: 80, r: 24 })), settle()))).toBe(10); // resizing isn't typing
    expect(await idleAfter(() => (ws.send(JSON.stringify({ t: "i", d: "ls" })), settle()))).toBe(0);
    expect(shell.typed).toEqual(["ls"]);
    expect(await idleAfter(() => shell.out("building…"))).toBe(0);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 119 * 60_000);
      shell.out("top");
      expect(idle.status().idleMinutes).toBe(0);
      vi.setSystemTime(Date.now() + 60 * 60_000);
      shell.out("top");
      expect(idle.status().idleMinutes).toBe(60);
    } finally {
      vi.useRealTimers();
      ws.terminate();
    }
  });

  it("ends a live takeover with the meeting, and never holds the machine on itself", async () => {
    bot.busy = true;
    const ws = await app.injectWS(`/live?token=${DEVICE}`);
    await vi.waitFor(() => expect(bot.listenerCount("state")).toBe(1));
    expect(idle.status().holds).toEqual({});
    const closed = new Promise((r) => ws.once("close", r));
    bot.emit("state", bot.state);
    expect(ws.readyState).toBe(1);
    bot.busy = false;
    bot.emit("state", bot.state);
    expect(await closed).toBe(1000);
  });

  it("sends a finished meeting again with its own delivery choices while its files exist", async () => {
    const again = (id: string) => app.inject({ method: "POST", url: `/meetings/${id}/deliver`, headers: auth(DEVICE) });
    const m = { id: "mtg_old", title: "Old", delivery: { drive: true, email: false } };
    expect((await again("mtg_old")).statusCode).toBe(404); // no files
    await mkdir(join(home, "meetings", "mtg_old"), { recursive: true });
    expect((await again("mtg_old")).json().error).toMatch(/deleted/); // files from before meeting.json, and not in the schedule
    await writeFile(join(home, "meetings", "mtg_old", "meeting.json"), JSON.stringify(m));
    const r = await again("mtg_old");
    expect(r.statusCode).toBe(200);
    expect(r.json().holds).toEqual({ delivery: 1 }); // a long upload can't be cut off by the idle stop
    expect(idle.status().holds).toEqual({});
    expect(deliver.mock.lastCall![0].meeting).toEqual(m);
    // The control plane still knows it: its current choices win over the copy.
    const find = vi.spyOn(control, "findMeeting").mockResolvedValueOnce({ ...m, delivery: { drive: false, email: true } } as never);
    await again("mtg_old");
    expect(deliver.mock.lastCall![0].meeting.delivery).toEqual({ drive: false, email: true });
    find.mockRestore();
    Object.assign(bot, { busy: true, state: { phase: "in-meeting", meetingId: "mtg_old" } });
    expect((await again("mtg_old")).statusCode).toBe(409);
    Object.assign(bot, { busy: false, state: { phase: "idle", meetingId: null } });
  });

  it("speaks MCP and lists tools for an mcp-scoped token (header or path)", async () => {
    // Several permissions, as "Share URL" makes them: longer than Fastify's default 100-character limit.
    const t = await signToken(KEY, { id: "a1b2c3d4e5f6", expiresAt: 4e9, scopes: ["machine", "meetings", "view", "terminal", "files", "mcp"] });
    expect(t.length).toBeGreaterThan(100);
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
    expect(r.headers.location).toBe("https://box.example.com:8443/?resize=scale&kasmvnc_mode_preference=image&video_rendering_mode=canvas2d");
    const c = String(r.headers["set-cookie"]).split(";")[0]!;
    expect(c).not.toContain(DEVICE.slice(0, 20));
    expect((await app.inject({ url: "/auth/desktop", headers: { cookie: "cp_desktop=forged" } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/auth/desktop", headers: { cookie: c } })).statusCode).toBe(200);
    expect(await idleAfter(() => app.inject({ url: "/auth/desktop", headers: { cookie: c } }))).toBe(0);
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

describe("AI commands and the idle stop", () => {
  it("holds the machine on while a command runs, at most for the command's own time limit", async () => {
    const { buildMcpServer } = await import("./mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const w = new IdleWatch(20, async () => undefined, async () => 0);
    const start = async () => {
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { end: () => undefined }, kill: () => true });
      aiProcess.current = proc;
      const server = buildMcpServer({ sandbox: { user: "", home: dir }, fqdn: "x", onActivity: () => w.touch(), hold: () => w.hold("ai-command") });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "t", version: "1" });
      await Promise.all([server.connect(a), client.connect(b)]);
      const call = client.callTool({ name: "run_command", arguments: { command: "make", timeout_seconds: 1500 } }).catch(() => undefined);
      await vi.waitFor(() => expect(w.status().holds).toEqual({ "ai-command": 1 }));
      return { proc, call };
    };
    try {
      const quiet = await start();
      expect(await w.check(Date.now() + 21 * 60_000)).toBe(false); // silent for 21 minutes, still working
      quiet.proc.emit("close", 0);
      await quiet.call;
      expect(w.status().holds).toEqual({});
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await start(); // leaves a background process behind, so it never reports "close"
      await vi.advanceTimersByTimeAsync(1500_000);
      expect(w.status().holds).toEqual({ "ai-command": 1 });
      await vi.advanceTimersByTimeAsync(16_000);
      expect(w.status().holds).toEqual({});
    } finally {
      vi.useRealTimers();
      aiProcess.current = null;
    }
  });
});

describe("the bot's Chrome", () => {
  it("is launched once, even when asked twice at once", async () => {
    const { BotRunner } = await import("./bot/runner.js");
    const bot = new BotRunner({ display: ":9" } as never, {} as never, (async () => ({})) as never);
    const launch = vi.fn(async () => ({}));
    Object.assign(bot, { launch });
    await Promise.all([bot.browser(), bot.browser()]);
    expect(launch).toHaveBeenCalledTimes(1);
  });
});

describe("meeting photo", async () => {
  const { BotRunner } = await import("./bot/runner.js");
  const setup = async (o: { photo?: boolean; camera?: boolean | null; stuck?: boolean; presence?: string } = {}) => {
    const file = join(dir, "presence.png");
    await writeFile(file, "png");
    const site = { camera: o.camera === undefined ? false : o.camera, mic: false, toggles: 0, shown: [] as unknown[] };
    const bot = new BotRunner({ display: ":9", dataDir: dir } as never, {} as never, async () => Settings.parse({ staticImageFile: o.photo === false ? undefined : file }));
    Object.assign(bot, {
      state: { ...bot.state, phase: "in-meeting", meetingId: "m" },
      meeting: { id: "m", presence: o.presence ?? "camera-off" },
      page: { bringToFront: async () => undefined, mouse: { move: async () => undefined }, evaluate: async (_f: unknown, arg: unknown) => void site.shown.push(arg) },
      adapter: {
        isCameraOn: async () => site.camera,
        isMicOn: async () => site.mic,
        // The site's button changes a moment after the key press.
        toggleCamera: async () => {
          site.toggles++;
          if (!o.stuck) setTimeout(() => (site.camera = !site.camera), 50);
        },
        toggleMic: async () => void (site.mic = !site.mic),
      },
    });
    return { bot, site };
  };
  const photo = { type: "camera", mode: "static-image" } as const;

  it("switching to Photo mid-meeting loads the picture and turns the camera on once", async () => {
    const { bot, site } = await setup();
    await Promise.all([bot.command(photo), bot.command(photo)]); // an impatient double tap
    expect(site.shown[0]).toEqual([`data:image/png;base64,${Buffer.from("png").toString("base64")}`]);
    expect(site).toMatchObject({ camera: true, toggles: 1 });
    expect(bot.state.camera).toBe("static-image");
  });

  it("never turns off a camera that is already on", async () => {
    const { bot, site } = await setup({ camera: true });
    await bot.command(photo);
    expect(site).toMatchObject({ camera: true, toggles: 0 });
  });

  it("says why when there is no photo or the camera won't turn on, and doesn't claim it is showing", async () => {
    const none = await setup({ photo: false });
    await expect(none.bot.command(photo)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/No photo saved/) });
    expect(none.site.toggles).toBe(0);
    const stuck = await setup({ stuck: true });
    await expect(stuck.bot.command(photo)).rejects.toThrow(/didn't turn on/);
    expect(stuck.site.toggles).toBe(1);
    expect([none.bot.state.camera, stuck.bot.state.camera]).toEqual(["off", "off"]);
  }, 15_000);

  it("goes back to the photo when going live ends, also when told twice", async () => {
    const { bot, site } = await setup({ camera: true, presence: "static-image" });
    site.mic = true;
    await Promise.all([bot.endLive(), bot.endLive()]);
    expect(site).toMatchObject({ camera: true, mic: false, toggles: 0 });
    expect(bot.state).toMatchObject({ camera: "static-image", mic: "muted" });
  });

  it("shows the photo on reaching the meeting, and keeps the meeting's details with its files", async () => {
    const { bot, site } = await setup();
    const page = { ...(bot as unknown as { page: object }).page, goto: async () => undefined, isClosed: () => false, close: async () => undefined };
    const adapter = { ...(bot as unknown as { adapter: object }).adapter, name: "X", joinUrl: (u: string) => u, join: async () => undefined, where: async () => "in-meeting", participants: async () => null, leave: async () => undefined };
    const { meet } = await import("./bot/adapters/meet.js");
    const real = { ...meet };
    Object.assign(meet, adapter);
    Object.assign(bot, { state: { ...bot.state, phase: "idle" }, idle: new IdleWatch(20), browser: async () => ({ newPage: async () => page }) });
    const m = { id: "photo_1", title: "T", url: "https://meet.google.com/x", platform: "meet", presence: "static-image", record: false, screenshots: { enabled: false }, leaveWhenAloneMinutes: 0, overrunMinutes: 0, endAt: "2099-01-01T00:00:00Z", joinNowAt: null };
    try {
      const done = bot.join({ ...m, joinAs: "profile" } as never);
      await vi.waitFor(() => expect(bot.state.camera).toBe("static-image"), 8000);
      expect(site).toMatchObject({ camera: true, toggles: 1 });
      expect(JSON.parse(await readFile(join(dir, "meetings", "photo_1", "meeting.json"), "utf8"))).toMatchObject(m);
      await bot.command({ type: "leave" });
      await done;
    } finally {
      Object.assign(meet, real);
    }
  }, 20_000);
});

describe("stopping the machine during or after a meeting", async () => {
  const { saveBeforeExit } = await import("./shutdown.js");
  /** A control plane that answers slowly, the first update slowest. */
  const slowControl = () => {
    const control = new ControlLink({} as never);
    const saved: string[] = [];
    let wait = 60;
    Object.assign(control, {
      call: async (_p: string, init: { body: string }) => {
        const ms = wait;
        wait = 5;
        await new Promise((r) => setTimeout(r, ms));
        saved.push((JSON.parse(init.body) as { status: string }).status);
      },
    });
    return { control, saved };
  };
  const fakeBot = (over: object) => Object.assign(new EventEmitter(), { busy: true, state: { meetingId: "m", phase: "in-meeting" }, ...over }) as never;

  it("waits for the last status, which always arrives last", async () => {
    const { control, saved } = slowControl();
    void control.patchMeeting("m", { status: "live" });
    void control.patchMeeting("m", { status: "done" }); // the meeting has just ended
    await saveBeforeExit(fakeBot({ busy: false }), control);
    expect(saved).toEqual(["live", "done"]);
  });

  it("leaves a running meeting first", async () => {
    const { control, saved } = slowControl();
    const bot = new EventEmitter();
    bot.on("finished", () => void control.patchMeeting("m", { status: "done" }));
    Object.assign(bot, { busy: true, state: { meetingId: "m", phase: "in-meeting" }, command: async () => void setTimeout(() => bot.emit("finished"), 30) });
    await saveBeforeExit(bot as never, control);
    expect(saved).toEqual(["done"]);
  });

  it("saves the status itself when leaving takes too long, and never hangs", async () => {
    const { control, saved } = slowControl();
    await saveBeforeExit(fakeBot({ command: async () => undefined }), control, 20, 500);
    expect(saved).toEqual(["done"]);
    const dead = { patchMeeting: async () => undefined, updatesSent: () => new Promise<void>(() => undefined) };
    await saveBeforeExit(fakeBot({ command: async () => undefined }), dead, 20, 20);
  });
});
