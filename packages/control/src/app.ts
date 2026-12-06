import {
  CreateTokenInput,
  Meeting,
  MeetingInput,
  PUBLIC_IP_USD_PER_HOUR,
  VM_SIZES,
  VmSize,
  StartPurpose,
  ControlSettings,
  type VmProfiles,
  authenticate,
  detectPlatform,
  hasScope,
  newId,
  parseIcs,
  sha256Hex,
  safeEqual,
  signToken,
  totpStep,
  type AccessTokenInfo,
  type AuthResult,
  type TokenScope,
  type UsageSummary,
  type VmStatus,
} from "@cloudpilot/shared";
import { z } from "zod";
import type { VmController } from "./azure.js";
import type { Store } from "./store.js";

export interface AppDeps {
  store: Store;
  vm: VmController;
  ownerTokenSha256: string;
  signingKey: string;
  /** Base32 TOTP secret; when set, device login requires a 6-digit authenticator code. */
  totpSecret?: string;
  budgetUsd: number;
  prejoinMinutes: number;
  now?: () => Date;
  fetch?: typeof fetch;
  /** Probe https://<fqdn>/health. */
  probeAgent?: (fqdn: string) => Promise<boolean>;
}

/** HTTP methods the Function host routes to the app. Keep in sync with what the client sends (tested). */
export const API_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

export interface Req {
  method: string;
  path: string; // without /api prefix, e.g. "/vm/status"
  headers: Record<string, string | undefined>;
  body?: unknown;
}
export interface Res {
  status: number;
  body?: unknown;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const PAIR_CODE_MS = 10 * 60_000;
/** How long a size Azure had no room for is tried last. */
const FULL_FOR_MS = 6 * 3600_000;

/**
 * `want` first, then sizes with the same vCPUs and memory (so never pricier tiers), cheapest first.
 * A size we have no data for (as deployed) falls back to the 2-vCPU sizes.
 */
export function fallbackSizes(want: string, cpu: ControlSettings["cpu"] = "any"): string[] {
  const w = VM_SIZES[want as VmSize] ?? { vcpu: 2, ramGb: 4 };
  const alts = (Object.keys(VM_SIZES) as VmSize[])
    .filter((k) => k !== want && VM_SIZES[k].vcpu === w.vcpu && VM_SIZES[k].ramGb === w.ramGb)
    .sort((a, b) => VM_SIZES[a].ramGb - VM_SIZES[b].ramGb || VM_SIZES[a].usdPerHour - VM_SIZES[b].usdPerHour);
  const all = [want, ...alts];
  if (cpu === "any") return all;
  // A preference, not a lock: the preferred maker's sizes first, then the other maker's.
  const maker = (k: string) => VM_SIZES[k as VmSize]?.cpu;
  return all.sort((a, b) => Number(maker(a) !== cpu) - Number(maker(b) !== cpu));
}
const monthOf =(d: Date) => d.toISOString().slice(0, 7);

/** Meetings the VM should be on for, right now. */
export function dueMeetings(meetings: Meeting[], now: Date, prejoinMinutes: number): Meeting[] {
  const t = now.getTime();
  return meetings.filter((m) => {
    if (m.status === "cancelled" || m.status === "done" || m.status === "failed") return false;
    if (m.joinNowAt && t - Date.parse(m.joinNowAt) < 15 * 60_000) return true;
    if (!m.autoJoin) return false;
    const start = Date.parse(m.startAt) - prejoinMinutes * 60_000;
    const end = Date.parse(m.endAt) + m.overrunMinutes * 60_000;
    return t >= start && t < end;
  });
}

export function createApp(deps: AppDeps) {
  const now = deps.now ?? (() => new Date());
  const { store, vm } = deps;

  async function revokedIds(): Promise<Set<string>> {
    return new Set((await store.listTokens()).filter((t) => t.revoked).map((t) => t.id));
  }

  async function auth(req: Req): Promise<AuthResult> {
    const h = req.headers["authorization"] ?? req.headers["Authorization"];
    const bearer = h?.startsWith("Bearer ") ? h.slice(7).trim() : null;
    // One read of the links per request (the app asks every few seconds).
    const tokens = bearer?.startsWith("cpt_") ? await store.listTokens() : [];
    const revoked = new Set(tokens.filter((t) => t.revoked).map((t) => t.id));
    // With an authenticator configured, the owner key alone is never enough: sign in at /auth/login.
    const a = await authenticate(bearer, deps.ownerTokenSha256, deps.signingKey, (id) => revoked.has(id), !deps.totpSecret, now().getTime() / 1000);
    if (a?.kind === "scoped") {
      // "Last used" to the nearest 5 minutes is enough, and saves a write on almost every request.
      const t = tokens.find((x) => x.id === a.claims.id);
      if (t && (!t.lastUsedAt || now().getTime() - Date.parse(t.lastUsedAt) > 5 * 60_000))
        await store.putToken({ ...t, lastUsedAt: now().toISOString() });
    }
    return a;
  }

  function need(a: AuthResult, scope: TokenScope) {
    if (!a) throw new HttpError(401, "Missing or invalid token");
    if (!hasScope(a, scope)) throw new HttpError(403, `Token lacks scope "${scope}"`);
  }

  async function fullStatus(): Promise<VmStatus> {
    const s = await vm.status();
    let agentHealthy = false;
    if (s.power === "running" && s.fqdn && deps.probeAgent) agentHealthy = await deps.probeAgent(s.fqdn);
    return { ...s, agentHealthy };
  }

  async function usage(): Promise<UsageSummary> {
    const d = now();
    const u = await store.getUsage(monthOf(d));
    const dayOfMonth = d.getUTCDate() + d.getUTCHours() / 24;
    const daysInMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    return {
      monthToDateHours: round(u.hours),
      monthToDateUsd: round(u.usd),
      budgetUsd: deps.budgetUsd,
      projectedUsd: round((u.usd / Math.max(dayOfMonth, 1)) * daysInMonth),
    };
  }

  async function overBudget(): Promise<boolean> {
    const d = now();
    const u = await store.getUsage(monthOf(d));
    const override = await store.getFlag("budget-override");
    return deps.budgetUsd > 0 && u.usd >= deps.budgetUsd && override !== monthOf(d);
  }

  async function controlSettings(): Promise<ControlSettings> {
    const saved = ControlSettings.safeParse(JSON.parse((await store.getFlag("control-settings")) ?? "{}"));
    return saved.success ? saved.data : ControlSettings.parse({});
  }

  /** Per-purpose sizes; unset ones mean "the size the machine was deployed with". */
  async function profiles(): Promise<VmProfiles> {
    let deployed = await store.getFlag("vm-deployed-size");
    if (!deployed) {
      deployed = (await vm.status()).size;
      await store.setFlag("vm-deployed-size", deployed);
    }
    const saved = ProfilesPatch.safeParse(JSON.parse((await store.getFlag("vm-profiles")) ?? "{}"));
    const p = saved.success ? saved.data : {};
    return { dev: p.dev ?? deployed, meetings: p.meetings ?? deployed, deployed };
  }

  /**
   * Starts the machine at the size chosen for `purpose`. A running machine keeps its size:
   * the new size applies from the next start. If Azure refuses a meeting size (quota), the
   * meeting still starts at the current size; for dev the error is reported.
   */
  async function startVm(purpose: StartPurpose): Promise<VmStatus> {
    if (await overBudget()) throw new HttpError(402, "Monthly budget reached. Override it in Settings to start anyway.");
    const s = await vm.status();
    if (s.power === "running" || s.power === "starting") return { ...s, agentHealthy: false };
    const want = (await profiles())[purpose];
    // When Azure is out of a size in this region, try the same shape on other hardware.
    // Sizes that were full in the last few hours go last, so the next start doesn't wait on them again.
    const full = JSON.parse((await store.getFlag("sizes-full")) ?? "{}") as Record<string, number>;
    const recent = (size: string) => now().getTime() - (full[size] ?? 0) < FULL_FOR_MS;
    const candidates = fallbackSizes(want, (await controlSettings()).cpu).sort((a, b) => Number(recent(a)) - Number(recent(b)));
    let size = s.size;
    let lastError = "";
    for (const next of candidates.slice(0, 4)) {
      if (size !== next) {
        try {
          await vm.resize(next);
          size = next;
        } catch (e) {
          console.error(e);
          lastError = `Azure couldn't switch to ${next}. Your subscription may not have quota for it; pick another size under Settings → Advanced.`;
          if (purpose === "meetings") {
            // A meeting shouldn't be missed over a size change: start at the size it has.
            try {
              await vm.start();
              lastError = "";
            } catch (e2) {
              lastError = (e2 as Error).message;
            }
            break;
          }
          continue;
        }
      }
      try {
        await vm.start();
        lastError = "";
        break;
      } catch (e) {
        console.error(e);
        lastError = (e as Error).message;
        if (!/AllocationFailed|capacity/i.test(lastError)) break; // not a "region is full" problem: don't hop sizes
        full[next] = now().getTime();
        await store.setFlag("sizes-full", JSON.stringify(full));
        await vm.deallocate(true); // a failed start leaves it half-allocated; resizing needs it fully off
      }
    }
    if (lastError) {
      if (lastError.startsWith("Azure couldn't switch")) throw new HttpError(409, lastError);
      if (/AllocationFailed|capacity/i.test(lastError))
        throw new HttpError(503, `Azure has no free machines of this kind in your region right now (tried ${candidates.slice(0, 4).join(", ")}). Try again in a while.`);
      throw new HttpError(502, `Azure didn't start the machine: ${lastError}`.slice(0, 400));
    }
    await store.setFlag("running-since", String(now().getTime())); // the safety-stop clock
    const after = await vm.status();
    // Azure can still report "deallocated" for a few seconds after accepting the start.
    const power = after.power === "deallocated" || after.power === "stopped" ? "starting" : after.power;
    return { ...after, power, agentHealthy: false };
  }

  /**
   * Finishes a "restart at this size": once the machine has stopped, start it again for
   * the saved purpose (which resizes it). Called from status polls and the timer.
   * Returns true if it started the machine.
   */
  async function finishRestart(): Promise<boolean> {
    const pending = StartPurpose.safeParse(await store.getFlag("restart-for"));
    if (!pending.success) return false;
    const s = await vm.status();
    if (s.power !== "deallocated" && s.power !== "stopped") return false;
    await store.setFlag("restart-for", null);
    try {
      await startVm(pending.data);
      return true;
    } catch (e) {
      console.error("restart at new size failed", e);
      return false;
    }
  }

  async function routes(req: Req): Promise<Res> {
    const { method, path } = req;
    const seg = path.split("/").filter(Boolean);

    if (method === "GET" && path === "/health") return { status: 200, body: { ok: true, totp: !!deps.totpSecret } };
    if (method === "POST" && path === "/auth/login") return login(req.body, clientKey(req));

    const a = await auth(req);

    // "Add a device": a one-time code that stands in for the owner key at sign-in, for 10 minutes.
    if (method === "POST" && path === "/auth/pair-code") {
      need(a, "owner");
      const code = "cpp_" + Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
      const expiresAt = new Date(now().getTime() + PAIR_CODE_MS);
      await store.setFlag("pair-code", `${await sha256Hex(code)}@${expiresAt.getTime()}`);
      return ok({ code, expiresAt: expiresAt.toISOString() });
    }

    // ---------------- machine
    if (seg[0] === "vm") {
      need(a, "machine");
      if (method === "GET" && seg[1] === "status") {
        await finishRestart();
        return ok(await fullStatus());
      }
      if (method === "POST" && seg[1] === "keep-on") {
        // The safety stop leaves the machine alone while you've asked to keep it on.
        const { hours } = z.object({ hours: z.union([z.number().min(0).max(24), z.literal("forever")]) }).parse(req.body);
        await store.setFlag("keep-on-until", hours === "forever" ? "forever" : hours > 0 ? String(now().getTime() + hours * 3600_000) : null);
        return { status: 204 };
      }
      if (method === "POST" && seg[1] === "restart") {
        need(a, "owner");
        const { purpose } = z.object({ purpose: StartPurpose.default("dev") }).parse(req.body ?? {});
        const live = (await store.listMeetings()).some((m) => m.status === "live" || m.status === "joining");
        if (live) throw new HttpError(409, "A meeting is running. Restart after it ends.");
        const s = await vm.status();
        if (s.power !== "running" && s.power !== "starting") return ok(await startVm(purpose));
        await store.setFlag("restart-for", purpose);
        await vm.deallocate();
        return ok({ ...(await vm.status()), agentHealthy: false });
      }
      if (method === "POST" && seg[1] === "start") {
        const { purpose } = z.object({ purpose: StartPurpose.default("dev") }).parse(req.body ?? {});
        return ok(await startVm(purpose));
      }
      if (seg[1] === "profiles" && seg.length === 2) {
        if (method === "GET") return ok(await profiles());
        if (method === "PUT") {
          need(a, "owner");
          const patch = ProfilesPatch.parse(req.body);
          const cur = await profiles();
          for (const size of Object.values(patch))
            if (size && size !== cur.deployed && !VmSize.safeParse(size).success) throw new HttpError(400, `Unknown size ${size}`);
          const next = { dev: cur.dev, meetings: cur.meetings, ...stripUndefined(patch) };
          await store.setFlag("vm-profiles", JSON.stringify(next));
          return ok({ ...next, deployed: cur.deployed });
        }
      }
      if (method === "POST" && seg[1] === "stop") {
        await store.setFlag("restart-for", null); // a plain stop cancels a pending restart
        await store.setFlag("keep-on-until", null); // …and any "keep on"
        await vm.deallocate();
        return ok({ ...(await vm.status()), agentHealthy: false });
      }
      if (method === "POST" && seg[1] === "resize") {
        const { size } = z.object({ size: VmSize }).parse(req.body);
        const s = await vm.status();
        if (s.power !== "deallocated" && s.power !== "stopped")
          throw new HttpError(409, "Stop the machine before changing its size.");
        await vm.resize(size);
        return ok({ ...(await vm.status()), agentHealthy: false });
      }
    }
    if (path === "/settings") {
      if (method === "GET") {
        need(a, "meetings");
        return ok(await controlSettings());
      }
      if (method === "PUT") {
        need(a, "owner");
        const patch = ControlSettings.partial().parse(req.body);
        const next = ControlSettings.parse({ ...(await controlSettings()), ...stripUndefined(patch) });
        await store.setFlag("control-settings", JSON.stringify(next));
        return ok(next);
      }
    }
    if (method === "GET" && path === "/usage") {
      need(a, "machine");
      return ok(await usage());
    }
    if (method === "POST" && path === "/budget/override") {
      need(a, "owner");
      await store.setFlag("budget-override", monthOf(now()));
      return { status: 204 };
    }

    // ---------------- connected calendars
    if (seg[0] === "calendars") {
      need(a, "owner");
      const list = await Promise.all((await calendars()).map(async (url) => ({ id: await shortHash(url), host: new URL(url).hostname, url })));
      if (method === "GET" && seg.length === 1) return ok(list.map(({ id, host }) => ({ id, host })));
      if (method === "DELETE" && seg.length === 2) {
        const keep = list.filter((x) => x.id !== seg[1]).map((x) => x.url);
        await store.setFlag("ics-url", keep.length ? keep.join("\n") : null);
        return { status: 204 };
      }
    }

    // ---------------- meetings
    if (seg[0] === "meetings") {
      need(a, "meetings");
      if (method === "GET" && seg.length === 1) {
        const list = await store.listMeetings();
        return ok(list.sort((x, y) => x.startAt.localeCompare(y.startAt)));
      }
      if (method === "POST" && seg.length === 1) {
        const input = MeetingInput.parse(req.body);
        // Not said either way: use your default (off unless you changed it).
        const given = (req.body as { autoJoin?: unknown } | undefined)?.autoJoin;
        if (typeof given !== "boolean") input.autoJoin = (await controlSettings()).autoStartNewMeetings;
        if (Date.parse(input.endAt) <= Date.parse(input.startAt)) throw new HttpError(400, "endAt must be after startAt");
        const m: Meeting = Meeting.parse({
          ...input,
          id: newId("mtg"),
          platform: detectPlatform(input.url),
          status: "scheduled",
          createdAt: now().toISOString(),
          source: "manual",
        });
        await store.putMeeting(m);
        return { status: 201, body: m };
      }
      if (method === "POST" && seg[1] === "import-ics") {
        const { icsUrl } = z.object({ icsUrl: IcsUrl }).parse(req.body);
        return ok(await importIcs(icsUrl));
      }
      const id = seg[1];
      if (!id) throw new HttpError(404, "Not found");
      const existing = await store.getMeeting(id);
      if (!existing) throw new HttpError(404, "Meeting not found");
      if (method === "PATCH" && seg.length === 2) {
        const patch = MeetingInput.partial()
          .extend({ status: Meeting.shape.status.optional(), note: z.string().nullable().optional() })
          .parse(req.body);
        const merged = Meeting.parse({ ...existing, ...stripUndefined(patch) });
        merged.platform = detectPlatform(merged.url);
        await store.putMeeting(merged);
        return ok(merged);
      }
      if (method === "DELETE" && seg.length === 2) {
        await store.deleteMeeting(id);
        return { status: 204 };
      }
      if (method === "POST" && seg[2] === "join-now") {
        const m = { ...existing, joinNowAt: now().toISOString(), status: "scheduled" as const };
        await store.putMeeting(m);
        await startVm("meetings");
        return ok(m);
      }
    }

    // ---------------- tokens
    if (seg[0] === "tokens") {
      need(a, "owner");
      if (method === "GET" && seg.length === 1)
        return ok((await store.listTokens()).sort((x, y) => y.createdAt.localeCompare(x.createdAt)));
      if (method === "POST" && seg.length === 1) {
        const input = CreateTokenInput.parse(req.body);
        const created = now();
        const expires = new Date(created.getTime() + input.ttlHours * 3600_000);
        const info: AccessTokenInfo = {
          id: newId(),
          label: input.label,
          scopes: input.scopes,
          createdAt: created.toISOString(),
          expiresAt: expires.toISOString(),
          lastUsedAt: null,
          revoked: false,
        };
        const token = await signToken(deps.signingKey, {
          id: info.id,
          expiresAt: Math.floor(expires.getTime() / 1000),
          scopes: info.scopes,
        });
        await store.putToken(info);
        return { status: 201, body: { info, token } };
      }
      if (method === "DELETE" && seg[1]) {
        const t = (await store.listTokens()).find((x) => x.id === seg[1]);
        if (!t) throw new HttpError(404, "Token not found");
        await store.putToken({ ...t, revoked: true });
        return { status: 204 };
      }
    }

    // ---------------- agent sync (the VM polls this)
    if (method === "GET" && path === "/agent/sync") {
      need(a, "meetings");
      const t = now().getTime();
      const meetings = (await store.listMeetings()).filter(
        (m) => Date.parse(m.endAt) + m.overrunMinutes * 60_000 > t && Date.parse(m.startAt) - t < 24 * 3600_000,
      );
      return ok({
        meetings,
        due: dueMeetings(meetings, now(), 1).map((m) => m.id),
        revoked: [...(await revokedIds())],
        tokenLabels: Object.fromEntries((await store.listTokens()).map((t) => [t.id, t.label])),
        serverTime: now().toISOString(),
      });
    }

    throw new HttpError(404, "Not found");
  }

  /** Owner key + authenticator code → revocable device session token. */
  /**
   * Lockouts are per client address, so someone hammering the login can't lock *you*
   * out. Brute force stays infeasible: the owner key is 256 bits and needs a fresh code.
   */
  function clientKey(req: Req): string {
    const h = (k: string) => req.headers[k] ?? req.headers[k.toLowerCase()];
    // App Service sets X-Client-IP; X-Forwarded-For's last hop is the one Azure added.
    let ip = (h("x-client-ip") ?? h("x-forwarded-for")?.split(",").pop() ?? "unknown").trim();
    ip = ip.replace(/^\[([^\]]+)\](:\d+)?$/, "$1").replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, "$1");
    return ip;
  }

  async function login(body: unknown, client = "unknown"): Promise<Res> {
    const input = z
      .object({
        ownerToken: z.string().min(8).max(200),
        code: z.string().max(10).default(""),
        deviceName: z.string().min(1).max(60),
        kind: z.enum(["phone", "web"]),
      })
      .parse(body);
    const who = await shortHash(client);
    const lockKey = `login-lock-${who}`;
    const failKey = `login-fails-${who}`;
    const lockUntil = Number((await store.getFlag(lockKey)) ?? 0);
    if (now().getTime() < lockUntil) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");
    if (lockUntil) await store.setFlag(lockKey, null); // expired: don't keep the record
    const given = await sha256Hex(input.ownerToken);
    const [pairSha, pairUntil] = ((await store.getFlag("pair-code")) ?? "@0").split("@");
    const byPairCode = !!pairSha && now().getTime() < Number(pairUntil) && safeEqual(given, pairSha);
    const keyOk = byPairCode || safeEqual(given, deps.ownerTokenSha256.toLowerCase());
    const step = deps.totpSecret ? await totpStep(deps.totpSecret, input.code, now().getTime()) : 0;
    const lastStep = Number((await store.getFlag("totp-last-step")) ?? -1);
    const codeOk = step !== null && (!deps.totpSecret || step > lastStep); // each code works once
    if (!keyOk || !codeOk) {
      // "count@firstFailMs": failures more than 15 minutes old don't add up toward a lock.
      const [n, first] = ((await store.getFlag(failKey)) ?? "0@0").split("@").map(Number) as [number, number];
      const fresh = now().getTime() - (first || 0) < 15 * 60_000;
      const fails = (fresh ? n || 0 : 0) + 1;
      await store.setFlag(failKey, `${fails}@${fresh ? first : now().getTime()}`);
      if (fails >= 5) {
        await store.setFlag(lockKey, String(now().getTime() + 15 * 60_000));
        await store.setFlag(failKey, null);
      }
      // Same message either way, so a guess never learns which half was right.
      throw new HttpError(401, "Wrong owner key or authenticator code (each code works once).");
    }
    await store.setFlag(failKey, null);
    if (byPairCode) await store.setFlag("pair-code", null); // works once
    if (deps.totpSecret) await store.setFlag("totp-last-step", String(step));
    const created = now();
    const ttlHours = input.kind === "phone" ? 24 * 30 : 12;
    const expires = new Date(created.getTime() + ttlHours * 3600_000);
    const info: AccessTokenInfo = {
      id: newId("dev"),
      label: `${input.kind === "phone" ? "Phone" : "Browser"} · ${input.deviceName}`,
      scopes: ["owner"],
      createdAt: created.toISOString(),
      expiresAt: expires.toISOString(),
      lastUsedAt: null,
      revoked: false,
    };
    const token = await signToken(deps.signingKey, { id: info.id, expiresAt: Math.floor(expires.getTime() / 1000), scopes: ["owner"] });
    await store.putToken(info);
    return { status: 201, body: { info, token } };
  }

  async function importIcs(icsUrl: string): Promise<Meeting[]> {
    if (!IcsUrl.safeParse(icsUrl).success) throw new HttpError(400, "Calendar link must be a public https:// URL");
    const f = deps.fetch ?? fetch;
    const res = await f(icsUrl, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new HttpError(400, `Couldn't fetch calendar (${res.status})`);
    const body = await res.text();
    if (body.length > 5_000_000) throw new HttpError(400, "Calendar file is too large");
    if (!body.includes("BEGIN:VCALENDAR")) throw new HttpError(400, "That link isn't a calendar. Copy the iCal/ICS address, not the calendar's web page.");
    const events = parseIcs(body, { from: now(), to: new Date(now().getTime() + 14 * 24 * 3600_000) });
    const out: Meeting[] = [];
    for (const e of events) {
      if (!e.meetingUrl) continue;
      const id = "ics_" + (await shortHash(`${e.uid}|${e.start.toISOString()}`));
      const prev = await store.getMeeting(id);
      const m = Meeting.parse({
        ...(prev ?? {}),
        title: e.title,
        url: e.meetingUrl,
        startAt: e.start.toISOString(),
        endAt: e.end.toISOString(),
        id,
        platform: detectPlatform(e.meetingUrl),
        status: prev?.status ?? "scheduled",
        createdAt: prev?.createdAt ?? now().toISOString(),
        source: "ics",
        autoJoin: prev?.autoJoin ?? false, // imported meetings are opt-in
      });
      await store.putMeeting(m);
      out.push(m);
    }
    const urls = await calendars();
    if (!urls.includes(icsUrl)) await store.setFlag("ics-url", [...urls, icsUrl].join("\n"));
    return out;
  }

  /** Saved calendar links, one per line. They are secrets: the API never returns them. */
  const calendars = async () => ((await store.getFlag("ics-url")) ?? "").split("\n").filter(Boolean);

  /**
   * Runs every 5 minutes: meter usage, release idle public IP, enforce budget,
   * and wake the VM for upcoming meetings.
   */
  async function tick(): Promise<string[]> {
    const log: string[] = [];
    const d = now();
    const s = await vm.status();

    // 1. usage metering
    const u = await store.getUsage(monthOf(d));
    if (s.power === "running" || s.power === "starting") {
      const last = u.lastSampleAt ? Date.parse(u.lastSampleAt) : d.getTime() - 5 * 60_000;
      const hours = Math.min(Math.max(0, d.getTime() - last), 10 * 60_000) / 3600_000;
      const rate = (VM_SIZES[s.size as VmSize]?.usdPerHour ?? 0.05) + PUBLIC_IP_USD_PER_HOUR;
      u.hours += hours;
      u.usd += hours * rate;
    }
    u.lastSampleAt = d.toISOString();
    await store.putUsage(u);

    // A "restart at this size" whose machine has now stopped: start it again (resized).
    if (await finishRestart()) {
      log.push("restarted at the new size");
      return log;
    }

    // 2. release the public IP once deallocated
    if ((s.power === "deallocated" || s.power === "stopped") && s.publicIp) {
      if (await vm.releasePublicIp()) log.push("released public IP");
    }

    // 3. budget guard (never interrupts a live meeting)
    const meetings = await store.listMeetings();
    const live = meetings.some((m) => m.status === "live" || m.status === "joining");
    if (s.power === "running" && !live && (await overBudget())) {
      await vm.deallocate();
      log.push("budget reached: deallocating");
      return log;
    }

    // 3b. safety stop: nothing should keep the machine on for hours by accident
    //     (a stuck build keeps the CPU busy, which the on-machine idle check counts as work).
    if (s.power === "running" || s.power === "starting") {
      const since = Number((await store.getFlag("running-since")) ?? 0);
      if (!since) await store.setFlag("running-since", String(d.getTime()));
      const { maxRunHours } = await controlSettings();
      const keep = await store.getFlag("keep-on-until");
      const keptOn = keep === "forever" || (!!keep && d.getTime() < Number(keep));
      if (since && maxRunHours > 0 && !live && !keptOn && d.getTime() - since >= maxRunHours * 3600_000) {
        await store.setFlag("running-since", null);
        await vm.deallocate();
        log.push(`safety stop after ${maxRunHours} h`);
        return log;
      }
    } else if (s.power === "deallocated" || s.power === "stopped") {
      await store.setFlag("running-since", null);
      await store.setFlag("keep-on-until", null); // keep-on lasts for one run only
    }

    // 4. wake for meetings
    const due = dueMeetings(meetings, d, deps.prejoinMinutes);
    if (due.length && (s.power === "deallocated" || s.power === "stopped")) {
      if (await overBudget()) log.push("meeting due but budget reached");
      else {
        await startVm("meetings");
        log.push(`starting for ${due.map((m) => m.id).join(",")}`);
      }
    }

    // 5. refresh ICS once an hour
    for (const icsUrl of d.getUTCMinutes() < 5 ? await calendars() : []) {
      try {
        await importIcs(icsUrl);
        log.push("ics refreshed");
      } catch (e) {
        log.push(`ics refresh failed: ${(e as Error).message}`);
      }
    }
    return log;
  }

  async function handle(req: Req): Promise<Res> {
    try {
      return await routes(req);
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.message } };
      if (e instanceof z.ZodError) return { status: 400, body: { error: z.prettifyError(e) } };
      console.error(e);
      return { status: 500, body: { error: "Internal error" } };
    }
  }

  return { handle, tick };
}

const ok = (body: unknown): Res => ({ status: 200, body });

/** Calendar links are fetched by the control plane, so only allow public https hosts (no SSRF into Azure internals). */
const IcsUrl = z
  .string()
  .url()
  .refine((u) => {
    const { protocol, hostname } = new URL(u);
    if (protocol !== "https:") return false;
    const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (h === "localhost" || h.endsWith(".internal") || h.endsWith(".local") || !h.includes(".") && !h.includes(":")) return false;
    if (/^(0|10|127|169\.254|172\.(1[6-9]|2\d|3[01])|192\.168|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(h + ".")) return false;
    if (h.includes(":")) return false; // IPv6 literals: not needed for calendars
    return true;
  }, "Calendar link must be a public https:// URL");
const ProfilesPatch = z.object({ dev: z.string().max(64).optional(), meetings: z.string().max(64).optional() });
const round = (n: number) => Math.round(n * 100) / 100;
function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
async function shortHash(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return Array.from(d.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}
