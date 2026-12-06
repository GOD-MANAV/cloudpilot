import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Locator, Page } from "playwright-core";
import { z } from "zod";

const exec = promisify(execFile);

/**
 * Real X11 input via xdotool. Google Meet (and sometimes Teams) refuse joins
 * driven purely through CDP; a genuine OS-level click on the Join button works.
 */
export class X11 {
  constructor(private readonly display: string) {}

  private run(args: string[]) {
    return exec("xdotool", args, { env: { ...process.env, DISPLAY: this.display } });
  }

  async click(x: number, y: number) {
    await this.run(["mousemove", "--sync", String(Math.round(x)), String(Math.round(y))]);
    await sleep(80 + Math.random() * 120);
    await this.run(["click", "1"]);
  }

  /** One pointer action from the phone's trackpad. */
  async pointer(p: Pointer) {
    await this.run(pointerArgs(p));
  }

  /** Screen size and where the pointer is now. */
  async where(): Promise<{ w: number; h: number; x: number; y: number }> {
    const [g, m] = await Promise.all([this.run(["getdisplaygeometry"]), this.run(["getmouselocation", "--shell"])]);
    const [w, h] = g.stdout.trim().split(/\s+/).map(Number);
    const num = (k: string) => Number(new RegExp(`^${k}=(\\d+)`, "m").exec(m.stdout)?.[1] ?? 0);
    return { w: w || 1280, h: h || 800, x: num("X"), y: num("Y") };
  }

  /** Is a browser or terminal window showing? (The taskbar alone doesn't count.) */
  async hasWindow(): Promise<boolean> {
    const r = await this.run(["search", "--onlyvisible", "--class", "chrome|xterm"]).catch((e) => e as { stdout?: string });
    return !!r.stdout?.trim();
  }

  async key(combo: string) {
    await this.run(["key", "--clearmodifiers", combo]);
  }

  async type(text: string) {
    await this.run(["type", "--delay", "35", text]);
  }

  /** Click a Playwright locator with a real mouse. Falls back to Playwright's click. */
  async clickLocator(page: Page, loc: Locator) {
    const box = await loc.boundingBox();
    if (!box) return loc.click();
    const off = await page.evaluate(() => ({
      x: window.screenX + (window.outerWidth - window.innerWidth) / 2,
      y: window.screenY + (window.outerHeight - window.innerHeight),
    }));
    try {
      await this.click(off.x + box.x + box.width / 2, off.y + box.y + box.height / 2);
    } catch {
      await loc.click();
    }
  }
}

/** Trackpad messages: move to a desktop point, press/release/click a button, or scroll. */
export const Pointer = z.discriminatedUnion("t", [
  z.object({ t: z.literal("move"), x: z.number().min(0).max(10_000), y: z.number().min(0).max(10_000) }),
  z.object({ t: z.enum(["down", "up"]), b: z.union([z.literal(1), z.literal(2), z.literal(3)]) }),
  z.object({ t: z.literal("click"), b: z.union([z.literal(1), z.literal(2), z.literal(3)]), n: z.number().int().min(1).max(3).default(1) }),
  z.object({ t: z.literal("scroll"), dx: z.number().int().min(-20).max(20).default(0), dy: z.number().int().min(-20).max(20).default(0) }),
]);
export type Pointer = z.infer<typeof Pointer>;

export function pointerArgs(p: Pointer): string[] {
  switch (p.t) {
    case "move":
      return ["mousemove", String(Math.round(p.x)), String(Math.round(p.y))];
    case "down":
      return ["mousedown", String(p.b)];
    case "up":
      return ["mouseup", String(p.b)];
    case "click":
      return ["click", "--repeat", String(p.n), "--delay", "80", String(p.b)];
    case "scroll": {
      // X11 wheel: 4 up, 5 down, 6 left, 7 right.
      const a: string[] = [];
      if (p.dy) a.push("click", "--repeat", String(Math.abs(p.dy)), p.dy < 0 ? "4" : "5");
      if (p.dx) a.push("click", "--repeat", String(Math.abs(p.dx)), p.dx < 0 ? "6" : "7");
      return a.length ? a : ["getmouselocation"];
    }
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
