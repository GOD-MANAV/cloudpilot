import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * Tracks activity (actions, terminal use, AI commands, the desktop's mouse, meetings, CPU load) and
 * deallocates the VM through its managed identity once idle for long enough.
 */
export class IdleWatch {
  private lastActivity = Date.now();
  private holds = new Map<string, number>(); // reason → count
  private timer: NodeJS.Timeout | null = null;
  /** Epoch ms until which the user asked to keep the machine on. */
  keepOnUntil = 0;

  constructor(
    public idleMinutes: number,
    private readonly onIdle: () => Promise<void> = deallocateSelf,
    private readonly loadAvg: () => Promise<number> = currentLoad,
  ) {}

  touch() {
    this.lastActivity = Date.now();
  }

  /** Prevent idling while something is running (e.g. a meeting, an AI command). Returns a release fn. */
  hold(reason: string): () => void {
    this.holds.set(reason, (this.holds.get(reason) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (this.holds.get(reason) ?? 1) - 1;
      if (n <= 0) this.holds.delete(reason);
      else this.holds.set(reason, n);
      this.touch();
    };
  }

  status() {
    const idleMs = Date.now() - this.lastActivity;
    return {
      idleMinutes: Math.floor(idleMs / 60_000),
      shutdownInMinutes: ((limit) => (limit > 0 ? Math.max(0, limit - Math.floor(idleMs / 60_000)) : null))(
        Date.now() < this.keepOnUntil ? this.keepOnIdleMinutes : this.idleMinutes,
      ),
      holds: Object.fromEntries(this.holds),
      keepOnUntil: Number.isFinite(this.keepOnUntil) && this.keepOnUntil > Date.now() ? new Date(this.keepOnUntil).toISOString() : null,
      /** Kept on until someone presses Stop. */
      keepOnForever: this.keepOnUntil === Number.POSITIVE_INFINITY,
    };
  }

  /**
   * While "kept on", the machine still turns off after this many idle minutes, so a
   * forgotten keep-on can't run for days (0 = never). Set from Settings; default 60.
   */
  keepOnIdleMinutes = 60;

  /**
   * Where the desktop's mouse pointer is. A live desktop open in a browser tab talks to the
   * desktop directly, so a pointer that moved since the last check is the only sign of its user.
   */
  pointer: () => Promise<string | null> = async () => null;
  private lastPointer: string | null = null;

  /** Exposed for tests. */
  async check(now = Date.now()): Promise<boolean> {
    const at = await this.pointer().catch(() => null);
    if (at && this.lastPointer && at !== this.lastPointer) this.lastActivity = now;
    this.lastPointer = at ?? this.lastPointer;
    const keptOn = now < this.keepOnUntil;
    const limit = keptOn ? this.keepOnIdleMinutes : this.idleMinutes;
    if (limit <= 0) return false;
    // Busy compiles/tests count as activity even with nobody connected.
    if ((await this.loadAvg()) > 0.6) {
      this.lastActivity = now;
      return false;
    }
    if (now - this.lastActivity < limit * 60_000) return false;
    if (this.holds.size > 0) return false; // checked last, so a meeting that started during the waits above counts
    await this.onIdle();
    return true;
  }

  private keepOnFile: string | null = null;

  /** Load a keep-on saved before the agent restarted, and save future ones there. */
  restoreKeepOn(file: string) {
    this.keepOnFile = file;
    try {
      const v = readFileSync(file, "utf8").trim();
      this.keepOnUntil = v === "forever" ? Number.POSITIVE_INFINITY : Number(v) || 0;
    } catch {
      /* nothing saved */
    }
  }

  /** Keep the machine on until `until` (epoch ms; Infinity = until stopped; 0 = cancel). */
  setKeepOn(until: number) {
    this.keepOnUntil = until;
    this.touch();
    if (this.keepOnFile) {
      try {
        writeFileSync(this.keepOnFile, until === Number.POSITIVE_INFINITY ? "forever" : String(until), { mode: 0o600 });
      } catch (e) {
        console.warn("couldn't save keep-on", (e as Error).message);
      }
    }
  }

  /** Stop (deallocate) the machine right away. */
  stopNow(): Promise<void> {
    return this.onIdle();
  }

  start() {
    this.timer = setInterval(() => void this.check().catch((e) => console.error("idle check", e)), 60_000);
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
  }
}

async function currentLoad(): Promise<number> {
  const { loadavg, cpus } = await import("node:os");
  return loadavg()[0]! / Math.max(1, cpus().length);
}

/** Deallocate this VM using the instance metadata service + managed identity. */
export async function deallocateSelf(): Promise<void> {
  const imds = "http://169.254.169.254/metadata";
  const h = { Metadata: "true" };
  const tok = (await (
    await fetch(`${imds}/identity/oauth2/token?api-version=2018-02-01&resource=https://management.azure.com/`, {
      headers: h,
    })
  ).json()) as { access_token: string };
  const inst = (await (await fetch(`${imds}/instance/compute?api-version=2021-02-01`, { headers: h })).json()) as {
    resourceId: string;
  };
  console.log("Idle: deallocating", inst.resourceId);
  // Flush disks before the platform stops us.
  await exec("sync").catch(() => undefined);
  const res = await fetch(`https://management.azure.com${inst.resourceId}/deallocate?api-version=2024-07-01`, {
    method: "POST",
    headers: { authorization: `Bearer ${tok.access_token}` },
  });
  if (!res.ok && res.status !== 202) throw new Error(`deallocate failed: ${res.status} ${await res.text()}`);
}
