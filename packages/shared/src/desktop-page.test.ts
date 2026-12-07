import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_PAGE_JS, typedChange } from "./desktop-page.js";

/** Just enough of a page: a 360x225 canvas showing a 1280x800 desktop, in a 360x530 window. */
function page() {
  const sent: { type: string; x: number; y: number; button: number; deltaY?: number }[] = [];
  const posts: { t: string; z?: number; text?: string; up?: boolean; on?: boolean }[] = [];
  const typed: string[] = [];
  const clip = { value: "", dispatchEvent: () => typed.push(`clip:${clip.value}`) };
  const keyboard = {
    dispatchEvent: (e: { type: string; code?: string; data?: string; ctrlKey?: boolean }) =>
      typed.push(e.type === "input" ? `text:${e.data}` : `${e.type.slice(3)}:${e.ctrlKey ? "^" : ""}${e.code}`),
  };
  const handlers: Record<string, (e: unknown) => void> = {};
  const box = { style: {} as Record<string, string> };
  const canvas = {
    offsetWidth: 360,
    offsetHeight: 225,
    width: 1280,
    isConnected: true,
    style: {},
    parentElement: box,
    getBoundingClientRect: () => ({ left: 0, top: 152.5, width: 360, height: 225 }),
    dispatchEvent(e: { type: string; clientX: number; clientY: number; button: number; deltaY?: number }) {
      // What KasmVNC does: position on the canvas, as a desktop pixel.
      const r = canvas.getBoundingClientRect();
      sent.push({ type: e.type, x: Math.round(((e.clientX - r.left) / 360) * 1280), y: Math.round(((e.clientY - r.top) / 225) * 800), button: e.button, deltaY: e.deltaY });
    },
  };
  const el = () => ({ style: {}, dataset: {}, addEventListener: (t: string, f: (e: unknown) => void) => (handlers[t] = f) });
  class Ev {
    constructor(public type: string, o: object) {
      Object.assign(this, o);
    }
  }
  const win: Record<string, unknown> = { ReactNativeWebView: { postMessage: (m: string) => posts.push(JSON.parse(m)) } };
  const doc = {
    readyState: "complete",
    documentElement: { classList: { contains: (c: string) => c === "noVNC_connected" } },
    head: { appendChild() {} },
    body: { appendChild() {} },
    createElement: el,
    addEventListener() {},
    querySelectorAll: () => [canvas],
    getElementById: (id: string) => ({ noVNC_keyboardinput: keyboard, noVNC_clipboard_text: clip })[id],
  };
  const names = ["window", "document", "localStorage", "innerWidth", "innerHeight", "MouseEvent", "WheelEvent", "KeyboardEvent", "InputEvent", "Event", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame"];
  new Function(...names, DESKTOP_PAGE_JS)(win, doc, { setItem() {} }, 360, 530, Ev, Ev, Ev, Ev, Ev, class { observe() {} }, (f: () => void) => setTimeout(f, 16), clearTimeout);
  const touch = (type: string, ...pts: [number, number][]) =>
    handlers[type]!({ type, preventDefault() {}, touches: pts.map(([clientX, clientY]) => ({ clientX, clientY })) });
  vi.advanceTimersByTime(400); // it places the pointer once, right after connecting
  sent.length = 0;
  type Cp = { hold(on: boolean): void; prefs(p: object): void; type(t: string, back: number): void; key(k: string, m?: object): void; copy(): void; paste(t: string): void };
  return { sent, posts, touch, box, typed, clip, cp: win.__cp as Cp, types: () => sent.map((s) => s.type + s.button) };
}

describe("phone trackpad in the desktop page", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const tap = (p: ReturnType<typeof page>) => {
    p.touch("touchstart", [100, 100]);
    vi.advanceTimersByTime(60);
    p.touch("touchend");
  };

  it("says when the picture is up, and a tap is one left click", () => {
    const p = page();
    expect(p.posts).toEqual([{ t: "up" }]);
    tap(p);
    expect(p.types()).toEqual(["mousedown0", "mouseup0"]);
    expect(p.sent[0]).toMatchObject({ x: 640, y: 400 });
  });

  it("a quick tap with a finger that rolls a little still clicks, where the pointer was", () => {
    const p = page();
    p.touch("touchstart", [100, 100]);
    for (let i = 1; i <= 3; i++) {
      vi.advanceTimersByTime(25);
      p.touch("touchmove", [100 + i * 3, 100]);
    }
    p.touch("touchend");
    expect(p.types().slice(-2)).toEqual(["mousedown0", "mouseup0"]);
    expect(p.sent.at(-2)).toMatchObject({ x: 640, y: 400 });
    // The same small distance, slowly, is someone aiming.
    p.sent.length = 0;
    vi.advanceTimersByTime(1000);
    p.touch("touchstart", [100, 100]);
    for (let i = 1; i <= 3; i++) {
      vi.advanceTimersByTime(150);
      p.touch("touchmove", [100 + i * 3, 100]);
    }
    p.touch("touchend");
    expect(new Set(p.types())).toEqual(new Set(["mousemove0"]));
  });

  it("holding, or tapping with two fingers, right-clicks once", () => {
    const p = page();
    p.touch("touchstart", [100, 100]);
    vi.advanceTimersByTime(700);
    p.touch("touchend");
    expect(p.types()).toEqual(["mousedown2", "mouseup2"]);
    p.touch("touchstart", [100, 100]);
    p.touch("touchstart", [100, 100], [150, 100]);
    p.touch("touchend", [100, 100]);
    p.touch("touchend");
    expect(p.types().slice(2)).toEqual(["mousedown2", "mouseup2"]);
  });

  it("sliding moves without clicking; tap then slide drags and always lets go", () => {
    const p = page();
    const slide = (end: string) => {
      p.touch("touchstart", [100, 100]);
      for (let i = 1; i <= 5; i++) {
        vi.advanceTimersByTime(16);
        p.touch("touchmove", [100 + i * 8, 100]);
      }
      p.touch(end);
    };
    slide("touchend");
    expect(new Set(p.types())).toEqual(new Set(["mousemove0"]));
    expect(p.sent.at(-1)!.x).toBeGreaterThan(700);
    vi.advanceTimersByTime(1000);
    p.sent.length = 0;
    tap(p);
    slide("touchcancel"); // e.g. a phone call arrives mid-drag
    expect(p.types().slice(0, 3)).toEqual(["mousedown0", "mouseup0", "mousedown0"]);
    expect(p.types().at(-1)).toBe("mouseup0");
  });

  it("pinching zooms, and clicks still land on the same desktop pixel", () => {
    const p = page();
    p.touch("touchstart", [100, 100]);
    p.touch("touchstart", [100, 100], [160, 100]);
    for (let i = 1; i <= 6; i++) p.touch("touchmove", [100 - i * 10, 100], [160 + i * 10, 100]);
    p.touch("touchend");
    expect(p.posts.at(-1)!.z).toBeGreaterThan(1.5);
    expect(p.box.style.transform).toMatch(/^scale/);
    expect(p.sent).toEqual([]);
    tap(p);
    expect(p.sent[0]).toMatchObject({ type: "mousedown", x: 640, y: 400 });
  });

  it("two-finger scrolling follows the fingers and glides to a stop", () => {
    const p = page();
    p.touch("touchstart", [100, 300]);
    p.touch("touchstart", [100, 300], [150, 300]);
    for (let i = 1; i <= 8; i++) {
      vi.advanceTimersByTime(16);
      p.touch("touchmove", [100, 300 - i * 10], [150, 300 - i * 10]);
    }
    const during = p.sent.length;
    p.touch("touchend");
    vi.advanceTimersByTime(5000);
    expect(p.sent.every((s) => s.type === "wheel" && s.deltaY! > 0)).toBe(true);
    expect(p.sent.length).toBeGreaterThan(during);
    const stopped = p.sent.length;
    vi.advanceTimersByTime(5000);
    expect(p.sent.length).toBe(stopped);
  });

  it("a second finger that lands late scrolls instead of moving the pointer", () => {
    const p = page();
    p.touch("touchstart", [100, 300]);
    p.touch("touchmove", [100, 290]); // already sliding
    p.touch("touchstart", [100, 290], [150, 290]);
    p.sent.length = 0;
    for (let i = 1; i <= 4; i++) p.touch("touchmove", [100, 290 - i * 10], [150, 290 - i * 10]);
    expect(new Set(p.sent.map((s) => s.type))).toEqual(new Set(["wheel"]));
    const down = p.sent.at(-1)!.deltaY!;
    p.cp.prefs({ speed: 1, reverse: true });
    p.touch("touchmove", [100, 240], [150, 240]);
    expect(Math.sign(p.sent.at(-1)!.deltaY!)).toBe(-Math.sign(down));
  });

  it("three fingers: a tap middle-clicks, a swipe opens the keyboard and clicks nothing", () => {
    const p = page();
    const three = (y: number): [number, number][] => [[80, y], [120, y], [160, y]];
    p.touch("touchstart", ...three(300));
    vi.advanceTimersByTime(60);
    p.touch("touchend");
    expect(p.types()).toEqual(["mousedown1", "mouseup1"]);
    p.sent.length = 0;
    p.touch("touchstart", ...three(300));
    for (const y of [280, 255, 230, 200]) p.touch("touchmove", ...three(y));
    p.touch("touchend");
    expect(p.posts.filter((m) => m.t === "swipe")).toEqual([{ t: "swipe", up: true }]);
    expect(p.sent).toEqual([]);
  });

  it("drag lock holds the button across slides until a tap", () => {
    const p = page();
    p.cp.hold(true);
    for (let i = 0; i < 2; i++) {
      p.touch("touchstart", [100, 100]);
      for (const x of [110, 120, 130]) p.touch("touchmove", [x, 100]);
      p.touch("touchend");
      vi.advanceTimersByTime(700);
    }
    expect(p.types().filter((t) => t !== "mousemove0")).toEqual(["mousedown0"]);
    tap(p);
    expect(p.types().filter((t) => t !== "mousemove0")).toEqual(["mousedown0", "mouseup0"]);
    expect(p.posts.at(-1)).toEqual({ t: "held", on: false });
  });

  it("types with corrections, holds Ctrl around a key and always lets it go", () => {
    const p = page();
    p.cp.type("lo", 1);
    expect(p.typed).toEqual(["down:Backspace", "up:Backspace", "text:lo"]);
    p.typed.length = 0;
    p.cp.key("l", { ctrl: true });
    expect(p.typed).toEqual(["down:^ControlRight", "down:^KeyL", "up:^KeyL", "up:ControlRight"]);
    expect(p.posts.filter((m) => m.t === "active").length).toBe(1);
  });

  it("copies to the phone (also the same text again) and pastes from it", () => {
    const p = page();
    p.cp.copy();
    p.clip.value = "hello"; // arrives from the desktop
    vi.advanceTimersByTime(2000);
    expect(p.posts.at(-1)).toEqual({ t: "copied", text: "hello" });
    p.cp.copy();
    vi.advanceTimersByTime(2000);
    expect(p.posts.at(-1)).toEqual({ t: "copied", text: "hello" });
    p.typed.length = 0;
    p.cp.paste("₹5");
    vi.advanceTimersByTime(200);
    expect(p.typed.slice(0, 2)).toEqual(["clip: ", "clip:₹5"]);
    expect(p.typed).toContain("down:^KeyV");
  });
});

describe("typedChange", () => {
  it("sends only what changed, also when the keyboard rewrites a word", () => {
    expect(typedChange("", "h")).toEqual({ back: 0, add: "h" });
    expect(typedChange("helo", "hello")).toEqual({ back: 1, add: "lo" });
    expect(typedChange("teh ", "the ")).toEqual({ back: 3, add: "he " });
    expect(typedChange("a😀", "a")).toEqual({ back: 1, add: "" });
  });
});
