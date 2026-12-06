import { useEffect, useMemo, useRef } from "react";
import { PanResponder, View, type GestureResponderEvent } from "react-native";

/** Messages the machine understands on /desktop/input (see packages/agent/src/bot/x11.ts). */
export type PointerMsg =
  | { t: "move"; x: number; y: number }
  | { t: "down" | "up"; b: 1 | 2 | 3 }
  | { t: "click"; b: 1 | 2 | 3; n?: number }
  | { t: "scroll"; dx?: number; dy?: number };

/**
 * Laptop-touchpad control, like the remote-desktop phone apps' "mouse mode":
 * 1 finger slides the pointer · tap = click · double-tap = double-click · tap then slide = drag
 * · hold = right-click · 2-finger tap = right-click · 2-finger slide = scroll · pinch = zoom.
 */
export function Trackpad({
  send,
  screen,
  onCursor,
  onZoom,
}: {
  send: (m: PointerMsg) => void;
  /** Desktop size and the pointer's last known spot (from the machine's hello). */
  screen: { w: number; h: number; x: number; y: number };
  onCursor: (x: number, y: number) => void;
  onZoom: (factor: number) => void;
}) {
  const cur = useRef({ x: screen.x, y: screen.y });
  useEffect(() => {
    cur.current = { x: screen.x, y: screen.y };
  }, [screen]);

  const g = useRef({
    start: 0,
    maxTouches: 0,
    moved: false,
    last: { x: 0, y: 0, n: 0 },
    lastTapAt: 0,
    dragArmed: false,
    dragging: false,
    consumed: false,
    scrollAcc: 0,
    pinchStart: 0,
    pinched: false,
    scrolled: false,
    hold: null as ReturnType<typeof setTimeout> | null,
  });

  const responder = useMemo(() => {
    const avg = (e: GestureResponderEvent) => {
      const ts = e.nativeEvent.touches;
      const n = ts.length || 1;
      let x = 0;
      let y = 0;
      for (const t of ts) ((x += t.pageX), (y += t.pageY));
      return { x: x / n, y: y / n, n: ts.length };
    };
    const spread = (e: GestureResponderEvent) => {
      const [a, b] = e.nativeEvent.touches;
      return a && b ? Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY) : 0;
    };
    const clearHold = () => {
      if (g.current.hold) clearTimeout(g.current.hold);
      g.current.hold = null;
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => {
        const s = g.current;
        const p = avg(e);
        Object.assign(s, {
          start: Date.now(),
          maxTouches: p.n,
          moved: false,
          last: p,
          dragArmed: p.n === 1 && Date.now() - s.lastTapAt < 350,
          dragging: false,
          consumed: false,
          scrollAcc: 0,
          pinchStart: 0,
          pinched: false,
          scrolled: false,
        });
        clearHold();
        s.hold = setTimeout(() => {
          if (!s.moved && s.maxTouches === 1 && !s.dragArmed) {
            s.consumed = true;
            send({ t: "click", b: 3 });
          }
        }, 650);
      },
      // A second finger that lands without moving still makes a 2-finger tap.
      onPanResponderStart: (e) => {
        g.current.maxTouches = Math.max(
          g.current.maxTouches,
          e.nativeEvent.touches.length,
        );
        g.current.last = avg(e);
      },
      onPanResponderMove: (e) => {
        const s = g.current;
        const p = avg(e);
        if (p.n > s.maxTouches) s.maxTouches = p.n;
        if (p.n !== s.maxTouches || p.n !== s.last.n) {
          s.last = p; // a finger landed or lifted: don't jump
          return;
        }
        const dx = p.x - s.last.x;
        const dy = p.y - s.last.y;
        if (!s.moved && Math.hypot(dx, dy) < 4) return;
        s.moved = true;
        clearHold();
        s.last = p;
        if (p.n >= 2) {
          const d = spread(e);
          if (!s.pinchStart) s.pinchStart = d;
          if (!s.scrolled && Math.abs(d - s.pinchStart) > 40) s.pinched = true;
          if (s.pinched) {
            onZoom(d / s.pinchStart);
            s.pinchStart = d;
            return;
          }
          // Natural scrolling, like a phone: drag content up to go down.
          s.scrollAcc += dy;
          const steps = Math.trunc(s.scrollAcc / 18);
          if (steps) {
            s.scrolled = true;
            s.scrollAcc -= steps * 18;
            send({ t: "scroll", dy: -steps });
          }
          return;
        }
        if (s.dragArmed && !s.dragging) {
          s.dragging = true;
          send({ t: "down", b: 1 });
        }
        // Slow moves are precise, fast flicks cover the screen.
        const speed = 1.4 * (1 + Math.min(Math.hypot(dx, dy), 30) / 12);
        const c = cur.current;
        c.x = Math.max(0, Math.min(screen.w - 1, c.x + dx * speed));
        c.y = Math.max(0, Math.min(screen.h - 1, c.y + dy * speed));
        send({ t: "move", x: Math.round(c.x), y: Math.round(c.y) });
        onCursor(c.x, c.y);
      },
      onPanResponderRelease: () => {
        const s = g.current;
        clearHold();
        if (s.dragging) return send({ t: "up", b: 1 });
        if (s.consumed || s.moved || Date.now() - s.start > 600) return;
        if (s.maxTouches === 2) return send({ t: "click", b: 3 });
        if (s.maxTouches === 1) {
          send({ t: "click", b: 1 });
          s.lastTapAt = Date.now();
        }
      },
      onPanResponderTerminate: () => {
        clearHold();
        if (g.current.dragging) send({ t: "up", b: 1 });
      },
    });
  }, [send, screen, onCursor, onZoom]);

  return (
    <View
      {...responder.panHandlers}
      style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }}
    />
  );
}

/**
 * Runs inside the KasmVNC page: draws the pointer (VNC viewers only show the pointer where
 * a real mouse is) and zooms around it. Only cosmetic; control works without it.
 */
export const PAGE_JS = `
try { localStorage.setItem('resize', 'scale'); } catch (e) {}
/* KasmVNC's own menu covers most of a phone screen; the app has its own buttons. */
window.__cpHide = function () {
  if (document.getElementById('cp-css')) return;
  var s = document.createElement('style');
  s.id = 'cp-css';
  s.textContent = '#noVNC_control_bar_anchor{display:none!important}';
  document.head.appendChild(s);
};
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', window.__cpHide);
else window.__cpHide();
window.__cp = function (x, y, w, h, z) {
  var cs = Array.prototype.slice.call(document.querySelectorAll('canvas')).filter(function (c) { return c.offsetWidth > 0; });
  if (!cs.length) return;
  cs.sort(function (a, b) { return b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight; });
  var c = cs[0], box = c.parentElement;
  box.style.transform = '';
  var r = c.getBoundingClientRect(), br = box.getBoundingClientRect();
  var px = r.left + x * r.width / w, py = r.top + y * r.height / h;
  box.style.transformOrigin = (px - br.left) + 'px ' + (py - br.top) + 'px';
  box.style.transform = z > 1 ? 'scale(' + z + ')' : '';
  var d = document.getElementById('cp-cur');
  if (!d) {
    d = document.createElement('div');
    d.id = 'cp-cur';
    d.innerHTML = '<svg width="20" height="28" viewBox="0 0 20 28"><path d="M1 1 L1 22 L6.5 17 L10 26 L13.5 24.5 L10 16 L18 16 Z" fill="#fff" stroke="#000" stroke-width="1.5"/></svg>';
    d.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;margin:0;padding:0';
    document.body.appendChild(d);
  }
  d.style.left = px + 'px';
  d.style.top = py + 'px';
};
true;
`;
