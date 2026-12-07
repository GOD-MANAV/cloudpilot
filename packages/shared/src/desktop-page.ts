/**
 * Runs inside the KasmVNC page in the app's WebView and turns it into a laptop-style trackpad.
 * Touches become mouse events on KasmVNC's own canvas, so the pointer uses the picture's
 * connection and is drawn on the phone straight away (no second, late pointer in the picture).
 *
 * 1 finger slides the pointer · tap = click · double-tap = double-click · tap then slide = drag
 * · hold, or 2-finger tap = right-click · 3-finger tap = middle-click · 2-finger slide = scroll
 * · pinch = zoom at the pointer · 3-finger swipe = the app's keyboard (up) or buttons (down).
 *
 * Typing goes the same way, through KasmVNC's own hidden keyboard and clipboard boxes.
 *
 * App → page: __cp.pad(on), __cp.zoom(z), __cp.prefs({speed, reverse}), __cp.hold(on),
 * __cp.type(text, backspaces), __cp.key(name, mods), __cp.copy(), __cp.paste(text).
 * Page → app (postMessage): {t:"up"}, {t:"down"}, {t:"zoom",z}, {t:"copied",text}, {t:"swipe",up}, {t:"held",on},
 * {t:"tick"} (vibrate), and {t:"active"} at most once a minute while the desktop is being used.
 */
export const DESKTOP_PAGE_JS = `
(function () {
  if (window.__cp) return;
  var D = document;
  /* KasmVNC's "custom" quality: up to 60 pictures a second, never shrunk to a blurry half size. */
  var want = {
    resize: 'scale', video_quality: 10, framerate: 60, framerate_image_mode: 60, framerate_streaming_mode: 60,
    dynamic_quality_min: 4, dynamic_quality_max: 8, treat_lossless: 8, jpeg_video_quality: 6, webp_video_quality: 6,
    video_time: 5, video_area: 65, video_out_time: 1, video_scaling: 0, max_video_resolution_x: 1280, max_video_resolution_y: 800,
    /* Pictures, not H.265 video: on 2 cores that's smoother and takes far less of the machine. */
    fallback_image_mode: true, video_rendering_mode: 'canvas2d',
  };
  try { for (var w in want) localStorage.setItem(w, want[w]); } catch (e) {}
  function post(m) { if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(m)); }

  /* Where the pointer is (0..1 of the desktop) and how far we're zoomed in. */
  var fx = 0.5, fy = 0.5, z = 1, on = true, buttons = 0;
  var cv = null, box = null, rect = null, key = '';
  function view() {
    if (!cv || !cv.isConnected) {
      cv = [].slice.call(D.querySelectorAll('canvas')).filter(function (c) { return c.offsetWidth > 0 && !/fixed|absolute/.test(c.style.position); })
        .sort(function (a, b) { return b.offsetWidth - a.offsetWidth; })[0];
      if (!cv) return false;
      box = cv.parentElement;
      key = '';
      /* KasmVNC works out positions from this; it must not see our zoom. */
      var real = cv.getBoundingClientRect;
      cv.getBoundingClientRect = function () {
        var k = [cv.offsetWidth, cv.offsetHeight, innerWidth, innerHeight].join();
        if (k !== key) {
          var t = box.style.transform;
          box.style.transform = '';
          rect = real.call(cv);
          box.style.transform = t;
          key = k;
        }
        return rect;
      };
    }
    cv.getBoundingClientRect();
    return rect.width > 0;
  }
  function at() { return { x: rect.left + fx * rect.width, y: rect.top + fy * rect.height }; }
  function show() {
    if (!view()) return;
    var p = at();
    box.style.transformOrigin = p.x + 'px ' + p.y + 'px';
    box.style.transform = z > 1 ? 'scale(' + z + ')' : '';
  }
  function fire(type, button, extra) {
    if (!view()) return;
    var p = at(), o = { bubbles: true, cancelable: true, view: window, clientX: p.x, clientY: p.y, button: button || 0, buttons: buttons };
    for (var k in extra) o[k] = extra[k];
    var e = type === 'wheel' ? new WheelEvent(type, o) : new MouseEvent(type, o);
    /* Browsers round these to whole phone pixels, which are 3 desktop pixels wide. */
    Object.defineProperties(e, { clientX: { value: p.x }, clientY: { value: p.y } });
    cv.dispatchEvent(e);
  }
  function press(b) { buttons = [1, 4, 2][b]; fire('mousedown', b); }
  function release(b) { buttons = 0; fire('mouseup', b); }
  function click(b) { if (locked) hold(false); else { press(b); release(b); } }
  /* Keeps the left button down between slides, for a drag longer than the screen. Any tap lets go. */
  var locked = false;
  function hold(v) {
    if (v === locked) return;
    locked = v;
    if (v) press(0); else release(0);
    post({ t: 'held', on: v });
  }
  function move(dx, dy) {
    if (!view()) return;
    fx = Math.max(0, Math.min(0.9995, fx + dx / rect.width / z));
    fy = Math.max(0, Math.min(0.9995, fy + dy / rect.height / z));
    fire('mousemove');
    if (z > 1) show();
  }
  function zoom(v) { z = Math.max(1, Math.min(5, v)); show(); }

  /* ---- fingers ---- */
  var n = 0, last = null, start = null, t0 = 0, lastTap = 0, mode = '', canDrag = false, longPress = 0, spread = 0, vel = 0, glide = 0;
  var speed = 0, most = 0, touching = false, from = [0, 0], prefs = { speed: 1, reverse: false };
  /* When the finger moved, not when we heard of it: a busy phone delivers touches unevenly. */
  function when(e) { return e.timeStamp || Date.now(); }
  function mid(e) {
    var ts = e.touches, x = 0, y = 0;
    for (var i = 0; i < ts.length; i++) { x += ts[i].clientX; y += ts[i].clientY; }
    return { x: x / ts.length, y: y / ts.length, t: when(e) };
  }
  function gap(ts) { return ts.length > 1 ? Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY) : 0; }
  function down(e) {
    e.preventDefault();
    cancelAnimationFrame(glide);
    clearTimeout(longPress);
    var c = e.touches.length, now = Date.now();
    /* Several fingers can land in one event, so a new gesture doesn't always start with one. */
    if (c === 1 || !touching) {
      touching = true;
      n = 0; mode = ''; t0 = now; vel = speed = most = 0; from = [fx, fy];
      canDrag = now - lastTap < 300 && !locked;
      if (c === 1 && !canDrag && !locked) longPress = setTimeout(function () { if (!mode) { mode = 'held'; click(2); post({ t: 'tick' }); } }, 550);
    } else if (mode === 'move' || mode === 'drag') {
      /* The second finger often lands a moment late: still a scroll or pinch, but no longer a tap. */
      if (mode === 'drag') release(0);
      mode = ''; t0 = 0;
    }
    n = Math.max(n, c);
    start = last = mid(e);
    spread = gap(e.touches);
  }
  function slide(e) {
    e.preventDefault();
    var p = mid(e), dx = p.x - last.x, dy = p.y - last.y, far = Math.hypot(p.x - start.x, p.y - start.y), g = gap(e.touches);
    if (e.touches.length !== n || mode === 'held' || mode === 'swipe') { last = p; return; }
    most = Math.max(most, far);
    if (!mode) {
      if (n === 1 && far > 5) {
        mode = canDrag ? 'drag' : 'move';
        if (canDrag) { press(0); post({ t: 'tick' }); }
      } else if (n === 2 && Math.abs(g - spread) > 24) mode = 'pinch';
      else if (n === 2 && far > 8) mode = 'scroll';
      else if (n === 3 && Math.abs(p.y - start.y) > 40) { mode = 'swipe'; post({ t: 'swipe', up: p.y < start.y }); }
      else return;
      clearTimeout(longPress);
      last = p;
      return;
    }
    var ms = Math.max(4, p.t - last.t);
    if (mode === 'pinch') { zoom(z * g / spread); spread = g; }
    else if (mode === 'scroll') { wheel(dx, dy); vel = 0.6 * vel + 0.4 * dy / ms; }
    else {
      /* Slow is precise, a flick crosses the screen. */
      speed += (1 - Math.exp(-ms / 25)) * (Math.hypot(dx, dy) / ms - speed);
      var k = prefs.speed * Math.min(2.6, 0.8 + 1.2 * speed);
      move(dx * k, dy * k);
    }
    last = p;
  }
  /* 120 units scroll Chrome by 53 desktop pixels: make the page follow the fingers. */
  function wheel(dx, dy) {
    if (!view()) return;
    var k = cv.width / rect.width / z * 120 / 53 * (prefs.reverse ? -1 : 1);
    fire('wheel', 0, { deltaX: -dx * k, deltaY: -dy * k });
  }
  function up(e) {
    e.preventDefault();
    if (e.touches.length) { last = mid(e); return; }
    touching = false;
    clearTimeout(longPress);
    var cancelled = e.type === 'touchcancel';
    /* A real finger rolls a little while it taps: click where the pointer was. */
    if (mode === 'move' && n === 1 && most < 12 && Date.now() - t0 < 250) { fx = from[0]; fy = from[1]; move(0, 0); mode = ''; }
    if (mode === 'drag') release(0);
    else if (mode === 'pinch') post({ t: 'zoom', z: z });
    else if (mode === 'scroll' && !cancelled && when(e) - last.t < 60) coast();
    else if (!mode && !cancelled && Date.now() - t0 < 500) {
      if (n === 3 && most < 15) click(1);
      else if (n === 2) click(2);
      else if (n === 1) { click(0); lastTap = Date.now(); }
    }
    mode = '';
  }
  /* Keep scrolling a little after a flick, like any phone app. */
  function coast() {
    var t = Date.now();
    (function step() {
      glide = requestAnimationFrame(function () {
        var now = Date.now(), ms = Math.min(50, now - t);
        t = now;
        vel *= Math.pow(0.996, ms);
        if (Math.abs(vel) < 0.04) return;
        wheel(0, vel * ms);
        step();
      });
    })();
  }

  var pad = D.createElement('div');
  pad.id = 'cp-pad';
  pad.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483000;touch-action:none';
  pad.addEventListener('touchstart', down, { passive: false });
  pad.addEventListener('touchmove', slide, { passive: false });
  pad.addEventListener('touchend', up, { passive: false });
  pad.addEventListener('touchcancel', up, { passive: false });

  /* ---- keyboard and clipboard ---- */
  function el(id) { return D.getElementById('noVNC_' + id); }
  function send(type, name, code, m) {
    var k = el('keyboardinput');
    if (k) k.dispatchEvent(new KeyboardEvent(type, { key: name, code: code, ctrlKey: !!m.ctrl, altKey: !!m.alt, bubbles: true, cancelable: true }));
  }
  function tapKey(name, m) {
    m = m || {};
    active();
    var code = /^[a-z]$/i.test(name) ? 'Key' + name.toUpperCase() : /^[0-9]$/.test(name) ? 'Digit' + name : name.length > 1 ? name : '';
    /* The desktop needs the Ctrl and Alt keys themselves, not only a mark on the letter. Right Ctrl: on Windows the left one waits for AltGr. */
    if (m.ctrl) send('keydown', 'Control', 'ControlRight', m);
    if (m.alt) send('keydown', 'Alt', 'AltLeft', m);
    send('keydown', name, code, m);
    send('keyup', name, code, m);
    if (m.alt) send('keyup', 'Alt', 'AltLeft', {});
    if (m.ctrl) send('keyup', 'Control', 'ControlRight', {});
  }
  function type(text, back) {
    active();
    for (; back > 0; back--) tapKey('Backspace');
    var k = el('keyboardinput');
    if (text && k) k.dispatchEvent(new InputEvent('input', { data: text, inputType: 'insertText', bubbles: true }));
  }
  function paste(text) {
    var c = el('clipboard_text');
    if (!c) return;
    /* KasmVNC skips a text it sent before, even if the desktop's clipboard has changed since: send a blank one first. */
    [' ', text].forEach(function (v) { c.value = v; c.dispatchEvent(new Event('change')); });
    setTimeout(function () { tapKey('v', { ctrl: 1 }); }, 150);
  }
  /* Ctrl+C on the desktop, then hand the app what arrives in its clipboard. */
  function copy() {
    var c = el('clipboard_text'), tries = 0;
    if (!c) return;
    var before = c.value;
    c.value = '';
    tapKey('c', { ctrl: 1 });
    (function look() {
      if (!c.value && ++tries <= 15) return setTimeout(look, 100);
      /* Nothing new arrives when the same text is copied again. */
      c.value = c.value || before;
      post({ t: 'copied', text: c.value });
    })();
  }

  var seen = 0;
  function active() {
    if (Date.now() - seen < 60000) return;
    seen = Date.now();
    post({ t: 'active' });
  }

  window.__cp = {
    pad: function (v) { on = v; pad.style.display = v ? '' : 'none'; if (!v) { zoom(1); hold(false); } },
    prefs: function (p) { prefs = p; },
    zoom: zoom, hold: hold, type: type, key: tapKey, copy: copy, paste: paste,
  };

  function ready() {
    /* KasmVNC's own menu covers most of a phone screen; the app has its own buttons. */
    var s = D.createElement('style');
    s.textContent = '#noVNC_control_bar_anchor,#noVNC_notification_overlay{display:none!important}#noVNC_container>div{background:#000!important}' +
      /* KasmVNC's WebGL picture sits in the top corner while the screen itself is centred, so every click missed. */
      '#noVNC_container canvas[style*="absolute"]{inset:0!important;margin:auto!important}';
    D.head.appendChild(s);
    D.body.appendChild(pad);

    /* The desktop's pointer is drawn at desktop size, too small for a phone: enlarge it around its tip. */
    new MutationObserver(function (ms) {
      var c = ms[0].target;
      if (!on || c.tagName !== 'CANVAS' || c.style.position !== 'fixed' || !rect) return;
      var p = at(), o = Math.round(p.x - parseFloat(c.style.left)) + 'px ' + Math.round(p.y - parseFloat(c.style.top)) + 'px';
      if (c.dataset.o === o) return;
      c.dataset.o = o;
      c.style.transformOrigin = o;
      c.style.transform = 'scale(1.6)';
    }).observe(D.body, { subtree: true, attributes: true, attributeFilter: ['style'] });

    var was = '', R = D.documentElement;
    function state() {
      var s = R.classList.contains('noVNC_connected') ? 'up' : R.classList.contains('noVNC_disconnected') ? 'down' : '';
      if (!s || s === was) return;
      was = s;
      post({ t: s });
      if (s === 'up') setTimeout(function () { if (on) move(0, 0); }, 300);
    }
    new MutationObserver(state).observe(R, { attributes: true, attributeFilter: ['class'] });
    state();

    D.addEventListener('touchstart', active, { capture: true, passive: true });
  }
  if (D.readyState === 'loading') D.addEventListener('DOMContentLoaded', ready);
  else ready();
})();
true;
`;

/** What to send when the phone's text box changes: swipe typing, suggestions and corrections rewrite whole words. */
export function typedChange(before: string, after: string): { back: number; add: string } {
  const a = [...before];
  const b = [...after];
  let same = 0;
  while (same < a.length && a[same] === b[same]) same++;
  return { back: a.length - same, add: b.slice(same).join("") };
}
