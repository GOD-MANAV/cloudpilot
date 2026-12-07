import {
  CreateTokenInput,
  FIXED_MONTHLY_USD,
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
  parseCalendar,
  parsePatch,
  sha256Hex,
  safeEqual,
  signToken,
  totpStep,
  type AccessTokenInfo,
  type AuthResult,
  type CostMonth,
  type Credit,
  type IcsEvent,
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
/** How long a start may take, trying several sizes. Azure says "deallocated" for part of it. */
const STARTING_MS = 10 * 60_000;
/** Calendars are imported this far ahead. */
const ICS_AHEAD_MS = 14 * 24 * 3600_000;
/** How long after "Join now" the machine may still be on its way to the meeting. */
const JOIN_NOW_MS = 15 * 60_000;
const joinPending = (m: Meeting, t: number) => !!m.joinNowAt && t - Date.parse(m.joinNowAt) < JOIN_NOW_MS;
const monthOf =(d: Date) => d.toISOString().slice(0, 7);
/** The month `n` after (or before) "2026-12". */
const addMonths = (month: string, n: number) => monthOf(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 1 + n, 1)));
const FIXED_USD_PER_HOUR = Object.values(FIXED_MONTHLY_USD).reduce((a, b) => a + b, 0) / 730;

/** Meetings the VM should be on for, right now. */
export function dueMeetings(meetings: Meeting[], now: Date, prejoinMinutes: number): Meeting[] {
  const t = now.getTime();
  return meetings.filter((m) => {
    if (m.status === "cancelled" || m.status === "done" || m.status === "failed") return false;
    if (joinPending(m, t)) return true;
    if (!m.autoJoin) return false;
    const start = Date.parse(m.startAt) - prejoinMinutes * 60_000;
    const end = Date.parse(m.endAt) + m.overrunMinutes * 60_000;
    return t >= start && t < end;
  });
}

/** The bot leaves a "Join now" meeting after this long, whatever its end time (agent: bot/runner.ts). */
const JOIN_NOW_MAX_MS = 4 * 3600_000;
/** Room for booting before the bot gets in, and for saving the recording after it leaves. */
const LIVE_GRACE_MS = 30 * 60_000;

/**
 * Meetings the bot may really be in. If the machine dies mid-meeting the status stays "live" for
 * good, so it stops counting once the bot would have left by itself.
 */
export function runningMeetings(meetings: Meeting[], now: Date): Meeting[] {
  const t = now.getTime();
  return meetings.filter((m) => {
    if (m.status !== "live" && m.status !== "joining") return false;
    const end = Date.parse(m.endAt) + m.overrunMinutes * 60_000 + LIVE_GRACE_MS;
    if (!m.joinNowAt) return t < end;
    if (t < Date.parse(m.joinNowAt) + JOIN_NOW_MAX_MS + LIVE_GRACE_MS) return true;
    // "Join now" was pressed long before the start, and the bot joined again at the scheduled time.
    const start = Date.parse(m.startAt);
    return t >= start - LIVE_GRACE_MS && t < Math.max(end, start + JOIN_NOW_MAX_MS + LIVE_GRACE_MS);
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

  /** Everything counted from the start of `month` until now. */
  async function costSince(month: string): Promise<number> {
    let usd = 0;
    for (let m = month; m <= monthOf(now()); m = addMonths(m, 1)) {
      const u = await store.getUsage(m);
      usd += u.usd + (u.fixedUsd ?? 0);
    }
    return usd;
  }

  /** Microsoft has no way to read a student balance, so the owner gives it once and we count down from there. */
  async function credit(): Promise<Credit> {
    const saved = JSON.parse((await store.getFlag("credit")) ?? "null") as { leftUsd: number; setAt: string; counted: number } | null;
    if (!saved) return { leftUsd: null, setAt: null };
    const spent = (await costSince(monthOf(new Date(saved.setAt)))) - saved.counted;
    return { leftUsd: Math.max(0, saved.leftUsd - spent), setAt: saved.setAt };
  }

  async function costMonth(month: string): Promise<CostMonth> {
    const u = await store.getUsage(month);
    const usd = u.usd + (u.fixedUsd ?? 0);
    const days = Object.entries(u.days ?? {}).map(([date, d]) => ({ date, ...d }));
    const before = addMonths(month, -1);
    return {
      month,
      usd,
      hours: u.hours,
      days: days.sort((a, b) => b.date.localeCompare(a.date)),
      undatedUsd: Math.max(0, usd - days.reduce((sum, d) => sum + d.usd, 0)),
      earlier: (await store.getUsage(before)).lastSampleAt ? before : null,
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
    await store.setFlag("starting-at", String(now().getTime())); // the timer must leave the public IP alone meanwhile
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
        if (runningMeetings(await store.listMeetings(), now()).length) throw new HttpError(409, "A meeting is running. Restart after it ends.");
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
        const patch = parsePatch(ControlSettings, req.body);
        const next = ControlSettings.parse({ ...(await controlSettings()), ...stripUndefined(patch) });
        await store.setFlag("control-settings", JSON.stringify(next));
        return ok(next);
      }
    }
    if (method === "GET" && path === "/usage") {
      need(a, "machine");
      return ok(await usage());
    }
    if (seg[0] === "credit") {
      need(a, "owner");
      if (method === "GET" && seg.length === 1) return ok(await credit());
      if (method === "PUT" && seg.length === 1) {
        const { leftUsd } = z.object({ leftUsd: z.number().min(0).max(1_000_000) }).parse(req.body);
        await store.setFlag("credit", JSON.stringify({ leftUsd, setAt: now().toISOString(), counted: await costSince(monthOf(now())) }));
        return ok(await credit());
      }
      if (method === "GET" && seg.length === 2 && /^20\d\d-(0[1-9]|1[0-2])$/.test(seg[1]!)) return ok(await costMonth(seg[1]!));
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
      if (method === "GET" && seg.length === 1)
        return ok(await Promise.all(list.map(async ({ id, host }) => ({ id, host, name: (await calendarInfo(id)).name ?? null }))));
      if (method === "DELETE" && seg.length === 2) {
        const id = seg[1]!;
        const keep = list.filter((x) => x.id !== id).map((x) => x.url);
        await store.setFlag("ics-url", keep.length ? keep.join("\n") : null);
        await store.setFlag(`ics-info-${id}`, null);
        // Meetings imported before calendars were remembered: theirs is known only if it was the last one.
        for (const m of await store.listMeetings())
          if (m.source === "ics" && (m.ics ? m.ics.calendars.includes(id) : !keep.length)) await dropFromCalendar(m.id, id);
        return { status: 204 };
      }
    }

    // ---------------- meetings
    if (seg[0] === "meetings") {
      need(a, "meetings");
      if (method === "GET" && seg.length === 1) {
        const list = (await store.listMeetings()).filter((m) => !(m.source === "ics" && m.status === "cancelled"));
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
        return ok(await importIcs(icsUrl, true));
      }
      const id = seg[1];
      if (!id) throw new HttpError(404, "Not found");
      const existing = await store.getMeeting(id);
      if (!existing) throw new HttpError(404, "Meeting not found");
      if (method === "PATCH" && seg.length === 2) {
        const patch = parsePatch(MeetingInput.extend({ status: Meeting.shape.status, note: z.string().nullable() }), req.body);
        const merged = Meeting.parse({ ...existing, ...stripUndefined(patch) });
        merged.platform = detectPlatform(merged.url);
        await store.putMeeting(merged);
        return ok(merged);
      }
      if (method === "DELETE" && seg.length === 2) {
        // The stops leave the machine alone because of this meeting, so it can't vanish while the bot is in it.
        if (runningMeetings([existing], now()).length && (await vm.status()).power === "running")
          throw new HttpError(409, "CloudPilot is in this meeting. Leave it first, then delete it.");
        // Still in your calendar: remember that you removed it, or the next hourly check adds it again.
        if (existing.ics && Date.parse(existing.endAt) > now().getTime()) await store.putMeeting({ ...existing, status: "cancelled", autoJoin: false, joinNowAt: null });
        else await store.deleteMeeting(id);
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
      const all = await store.listMeetings();
      const running = runningMeetings(all, now());
      const meetings = all.filter(
        (m) =>
          (Date.parse(m.endAt) + m.overrunMinutes * 60_000 > t && Date.parse(m.startAt) - t < 24 * 3600_000) ||
          // "Join now" counts whatever the planned time, or the machine starts and nobody joins.
          joinPending(m, t) ||
          running.includes(m),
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

  /**
   * Brings the next 14 days of a calendar in line with its feed: new events are added, moved ones
   * keep your choices, and upcoming meetings that left the feed go. `adding`: connect it too.
   */
  async function importIcs(icsUrl: string, adding: boolean): Promise<Meeting[]> {
    if (!IcsUrl.safeParse(icsUrl).success) throw new HttpError(400, "Calendar link must be a public https:// URL");
    const f = deps.fetch ?? fetch;
    const res = await f(icsUrl, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new HttpError(400, `Couldn't fetch calendar (${res.status})`);
    const body = await res.text();
    if (body.length > 5_000_000) throw new HttpError(400, "Calendar file is too large");
    if (!body.includes("BEGIN:VCALENDAR")) throw new HttpError(400, "That link isn't a calendar. Copy the iCal/ICS address, not the calendar's web page.");
    // Half a calendar would look like the other half was cancelled.
    if (!body.trimEnd().endsWith("END:VCALENDAR")) throw new HttpError(400, "The calendar download was cut short. Try again.");
    const urls = await calendars();
    if (!adding && !urls.includes(icsUrl)) return []; // removed while it was downloading

    const calId = await shortHash(icsUrl);
    const t = now().getTime();
    const to = t + ICS_AHEAD_MS;
    const cal = parseCalendar(body, { from: new Date(t), to: new Date(to) });
    const stored = (await store.listMeetings()).filter((m) => m.source === "ics").sort((a, b) => b.startAt.localeCompare(a.startAt));
    const uids = new Set(stored.map((m) => m.ics?.uid));
    // Past the 14 days only to follow a meeting we already have; nothing new is added there.
    const events = cal.events.filter((e) => e.end.getTime() >= t && (e.start.getTime() <= to || uids.has(e.uid)));
    for (const e of events) e.title = e.title.slice(0, 200) || "(untitled)"; // one odd title shouldn't fail the refresh

    // 1. Find the meeting each event already has.
    const left = new Set(stored);
    const found = new Map<IcsEvent, Meeting>();
    const again = new Map<IcsEvent, Meeting>(); // held before and moved to a new time: a new meeting with the same choices
    const ids = new Map<IcsEvent, string>();
    const claim = (e: IcsEvent, m: Meeting) => (found.set(e, m), left.delete(m));
    const canMove = (m: Meeting) => (m.status === "scheduled" || m.status === "cancelled") && Date.parse(m.endAt) > t;
    for (const e of events) {
      const id = "ics_" + (await shortHash(`${e.uid}|${e.start.toISOString()}`));
      ids.set(e, id);
      // Imported before the event was remembered: its id still says which one it is.
      const same = [...left].filter((m) => (m.ics ? m.ics.uid === e.uid && m.ics.slot === e.slot : m.id === id));
      const m =
        same.find((x) => !x.ics || Date.parse(x.startAt) === e.start.getTime()) ??
        same.find(canMove) ??
        same.find((x) => (x.status === "live" || x.status === "joining") && e.start.getTime() <= Date.parse(x.endAt));
      if (m) claim(e, m);
      else if (same[0]) again.set(e, same[0]);
    }

    // 2. A whole series that moved (or an event deleted and made again) has new identities: pair what
    //    disappeared with the nearest that appeared. A date that only just came within 14 days didn't move.
    const others = await Promise.all(urls.filter((u) => u !== icsUrl).map(async (u) => calendarInfo(await shortHash(u))));
    // A meeting without a known calendar may be any calendar's until each has been read once.
    const ours = (m: Meeting) => (m.ics ? m.ics.calendars.includes(calId) : others.every((o) => o.checkedAt));
    const alike = (m: Meeting, e: IcsEvent) => m.ics?.uid === e.uid || (m.title === e.title && m.url === e.meetingUrl);
    const lastTo = ((await calendarInfo(calId)).checkedAt ?? t - 3600_000) + ICS_AHEAD_MS;
    const gap = ([e, m]: [IcsEvent, Meeting]) => Math.abs(e.start.getTime() - Date.parse(m.startAt));
    const movable = [...left].filter((m) => canMove(m) && ours(m));
    const pairs = events
      .filter((e) => !found.has(e) && !again.has(e) && e.start.getTime() <= lastTo)
      .flatMap((e) => movable.filter((m) => alike(m, e)).map((m): [IcsEvent, Meeting] => [e, m]))
      .sort((a, b) => gap(a) - gap(b));
    for (const [e, m] of pairs) if (!found.has(e) && left.has(m)) claim(e, m);

    // 3. Save.
    const out: Meeting[] = [];
    for (const e of events) {
      const was = found.get(e);
      const prev = was ? await store.getMeeting(was.id) : null; // fresh: the bot or you may have just changed it
      const like = prev ?? again.get(e);
      const url = e.meetingUrl ?? like?.url;
      const ahead = e.start.getTime() > to;
      if (!url || (ahead && !prev)) continue;
      const id = ids.get(e)!;
      const m = Meeting.parse({
        ...(prev ?? (like && { ...like, joinNowAt: null, note: null })),
        title: e.title,
        url,
        startAt: e.start.toISOString(),
        endAt: e.end.toISOString(),
        // A moved meeting keeps its id, so the id for this time may be taken by another date of the series.
        id: prev?.id ?? (stored.some((x) => x.id === id) ? newId("ics") : id),
        platform: detectPlatform(url),
        status: prev?.status ?? "scheduled",
        createdAt: prev?.createdAt ?? now().toISOString(),
        source: "ics",
        ics: { calendars: [...new Set([...(prev?.ics?.calendars ?? []), calId])], uid: e.uid, slot: e.slot },
        autoJoin: like?.autoJoin ?? false, // imported meetings are opt-in
        // On, like the "new meeting" screens. Older imports had both off with no way to change it.
        delivery: like?.ics ? like.delivery : { ...like?.delivery, drive: true, email: true },
      });
      await store.putMeeting(m);
      if (!ahead && m.status !== "cancelled") out.push(m);
    }

    // 4. Remove what left the feed. An empty or unreadable feed says nothing about what was cancelled.
    if (cal.entries)
      for (const m of left) {
        if (!ours(m) || Date.parse(m.startAt) > to) continue;
        if (m.ics ? cal.unreadable.has(m.ics.uid) : !events.some((e) => alike(m, e))) continue;
        await dropFromCalendar(m.id, calId);
      }

    await store.setFlag(`ics-info-${calId}`, JSON.stringify({ name: cal.name, checkedAt: t }));
    const connected = await calendars();
    if (adding && !connected.includes(icsUrl)) await store.setFlag("ics-url", [...connected, icsUrl].join("\n"));
    return out;
  }

  /** A calendar no longer has this meeting. Deletes it if it's still to come and in no other calendar. */
  async function dropFromCalendar(id: string, calId: string) {
    const m = await store.getMeeting(id);
    const t = now().getTime();
    if (!m || (m.status !== "scheduled" && m.status !== "cancelled") || Date.parse(m.startAt) <= t || joinPending(m, t)) return;
    const calendars = m.ics?.calendars.filter((c) => c !== calId) ?? [];
    if (m.ics && calendars.length) await store.putMeeting({ ...m, ics: { ...m.ics, calendars } });
    else await store.deleteMeeting(id);
  }

  /** Saved calendar links, one per line. They are secrets: the API never returns them. */
  const calendars = async () => ((await store.getFlag("ics-url")) ?? "").split("\n").filter(Boolean);
  /** What the last successful read of a calendar told us. Nothing yet for one connected before this was kept. */
  const calendarInfo = async (id: string) =>
    JSON.parse((await store.getFlag(`ics-info-${id}`)) ?? "{}") as { name?: string | null; checkedAt?: number };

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
    const since = Math.max(0, d.getTime() - (u.lastSampleAt ? Date.parse(u.lastSampleAt) : d.getTime() - 5 * 60_000));
    const fixed = (since / 3600_000) * FIXED_USD_PER_HOUR;
    u.fixedUsd = (u.fixedUsd ?? 0) + fixed;
    const day = ((u.days ??= {})[d.toISOString().slice(0, 10)] ??= { hours: 0, usd: 0 });
    day.usd += fixed;
    if (s.power === "running" || s.power === "starting") {
      const hours = Math.min(since, 10 * 60_000) / 3600_000;
      const rate = (VM_SIZES[s.size as VmSize]?.usdPerHour ?? 0.05) + PUBLIC_IP_USD_PER_HOUR;
      u.hours += hours;
      u.usd += hours * rate;
      day.hours += hours;
      day.usd += hours * rate;
    }
    u.lastSampleAt = d.toISOString();
    await store.putUsage(u);

    // A "restart at this size" whose machine has now stopped: start it again (resized).
    if (await finishRestart()) {
      log.push("restarted at the new size");
      return log;
    }

    // 2. release the public IP once deallocated, but not in the middle of a start
    if ((s.power === "deallocated" || s.power === "stopped") && s.publicIp) {
      const starting = d.getTime() - Number((await store.getFlag("starting-at")) ?? 0) < STARTING_MS;
      if (!starting && (await vm.releasePublicIp())) log.push("released public IP");
    } else if (s.power === "running" && !s.publicIp) {
      // Started outside the app, or the release above crossed a start: without it nobody can reach the machine.
      try {
        await vm.ensurePublicIp();
        log.push("put the public IP back");
      } catch (e) {
        console.error("public IP", e); // the stops below matter more
      }
    }

    // 3. budget guard (never interrupts a live meeting)
    const meetings = await store.listMeetings();
    const live = runningMeetings(meetings, d).length > 0;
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
        await importIcs(icsUrl, false);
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
