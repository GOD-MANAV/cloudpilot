import { DESKTOP_PAGE_JS, typedChange } from "@cloudpilot/shared";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { router, useNavigation } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useRef, useState, type ComponentRef } from "react";
import { ActivityIndicator, Alert, AppState, Keyboard, KeyboardAvoidingView, ScrollView, TextInput, ToastAndroid, useWindowDimensions, View } from "react-native";
import { WebView } from "react-native-webview";
import { useAction } from "../src/hooks";
import { useSession } from "../src/session";
import { Btn, Empty, F, T } from "../src/ui";

/** Buttons for keys a phone keyboard doesn't have: what's written on them, the key, and its spoken name. */
const KEYS = [
  ["Esc", "Escape", "Escape"],
  ["Tab", "Tab", "Tab"],
  ["←", "ArrowLeft", "Left"],
  ["↑", "ArrowUp", "Up"],
  ["↓", "ArrowDown", "Down"],
  ["→", "ArrowRight", "Right"],
  ["Del", "Delete", "Delete"],
  ["Home", "Home", "Home"],
  ["End", "End", "End"],
  ["PgUp", "PageUp", "Page up"],
  ["PgDn", "PageDown", "Page down"],
] as const;

const SPEEDS = { Slow: 0.7, Normal: 1, Fast: 1.5 };
const NEXT_SPEED = { Slow: "Normal", Normal: "Fast", Fast: "Slow" } as const;

/**
 * The machine's real desktop (KasmVNC) — exactly what Teams shows, with sound — and
 * you can take control with touch. What you type in the box appears on the desktop as you
 * type, in whatever has focus there; nothing typed is stored.
 */
export default function Desktop() {
  const headerHeight = useHeaderHeight();
  const { client, c, prefs, setPrefs } = useSession();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gen, setGen] = useState(0);
  const [text, setText] = useState("");
  const [hide, setHide] = useState(false);
  const [kb, setKb] = useState(true);
  const [typing, setTyping] = useState(false);
  const [mods, setMods] = useState({ ctrl: false, alt: false });
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  // What's in the box right now: fast typing changes it again before React has redrawn.
  const typed = useRef("");
  const setBox = (t: string) => {
    typed.current = t;
    setText(t);
  };
  const { busy, run } = useAction();
  const [pad, setPad] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [held, setHeld] = useState(false);
  // Sideways, the title and buttons would take most of the height, so it starts in full screen.
  const { width, height } = useWindowDimensions();
  const sideways = width > height;
  const [full, setFull] = useState(sideways);
  useEffect(() => setFull(sideways), [sideways]);
  const immersive = (full || sideways) && !!url && !error;
  const nav = useNavigation();
  useEffect(() => nav.setOptions({ headerShown: !immersive }), [nav, immersive]);
  const web = useRef<{ injectJavaScript(js: string): void } | null>(null);
  const inPage = (js: string) => web.current?.injectJavaScript(`window.__cp&&window.__cp.${js};true;`);

  const padPrefs = `prefs(${JSON.stringify({ speed: SPEEDS[prefs.pointerSpeed], reverse: prefs.reverseScroll })})`;
  useEffect(() => inPage(padPrefs), [padPrefs]);
  const openKeyboard = () => {
    setFull(false);
    setKb(true);
    setTimeout(() => input.current?.focus(), 100);
  };

  // A desktop link works once, so reconnecting always fetches a new one.
  const link = useRef({ up: false, touched: Date.now(), retry: undefined as ReturnType<typeof setTimeout> | undefined, wake: undefined as { remove(): void } | undefined });
  const reconnect = useCallback((byUser: boolean) => {
    if (byUser) link.current.touched = Date.now();
    setError(null);
    setUrl(null);
    setZoom(1);
    setHeld(false);
    setGen((g) => g + 1);
  }, []);

  useEffect(() => {
    const l = link.current;
    l.up = false;
    return () => {
      clearTimeout(l.retry);
      l.wake?.remove();
    };
  }, [gen]);
  // What the page tells us (see packages/shared/src/desktop-page.ts).
  const onPage = (data: string) => {
    const l = link.current;
    const m = JSON.parse(data) as { t: "up" | "down" | "active" | "tick" } | { t: "zoom"; z: number } | { t: "copied"; text: string } | { t: "swipe"; up: boolean } | { t: "held"; on: boolean };
    if (m.t === "zoom") setZoom(m.z);
    if (m.t === "tick") void Haptics.selectionAsync();
    if (m.t === "held") setHeld(m.on);
    if (m.t === "swipe") {
      if (m.up) openKeyboard();
      else {
        Keyboard.dismiss();
        setFull(!full);
      }
    }
    if (m.t === "copied") {
      if (m.text) void Clipboard.setStringAsync(m.text);
      ToastAndroid.show(m.text ? "Copied to your phone" : "Nothing copied. Select something on the desktop first.", ToastAndroid.SHORT);
    }
    if (m.t === "up") {
      l.up = true;
      inPage(`pad(${pad})`);
      inPage(padPrefs);
    }
    if (m.t === "active") {
      l.touched = Date.now();
      client?.stillHere().catch(() => undefined);
    }
    if (m.t === "down") {
      if (!l.up) return setError("The machine's screen didn't answer. If it has just started, give it a minute.");
      // Reconnecting counts as use, so a screen left open and forgotten must not do it by itself.
      if (Date.now() - l.touched > 15 * 60_000) return setError("Disconnected because it wasn't used for a while.");
      if (AppState.currentState === "active") l.retry = setTimeout(() => reconnect(false), 1500);
      else l.wake = AppState.addEventListener("change", (s) => s === "active" && reconnect(true));
    }
  };

  useEffect(() => {
    client
      ?.desktopUrl()
      .then(setUrl)
      .catch((e: Error) => setError(`Can't open the desktop: ${e.message}`));
  }, [client, gen]);

  if (error)
    return (
      <View style={{ flex: 1, backgroundColor: c.bg, padding: 20, gap: 12 }}>
        <Empty text={error} />
        <Btn label="Connect again" onPress={() => reconnect(true)} />
      </View>
    );
  if (!url)
    return (
      <View style={{ flex: 1, backgroundColor: c.bg, alignItems: "center", justifyContent: "center", gap: 10 }}>
        <ActivityIndicator color={c.accentText} />
        <T v="sub">Connecting to the desktop…</T>
      </View>
    );

  const key = (name: string, m = mods) => {
    inPage(`key(${JSON.stringify(name)},${JSON.stringify(m)})`);
    if (m.ctrl || m.alt) setMods({ ctrl: false, alt: false });
    // The cursor moved, so the box no longer matches what's before it.
    setBox(name === "Backspace" ? [...typed.current].slice(0, -1).join("") : "");
  };
  const onType = (next: string) => {
    const { back, add } = typedChange(typed.current, next);
    if ((mods.ctrl || mods.alt) && add) return key([...add][0]!);
    inPage(`type(${JSON.stringify(add)},${back})`);
    setBox(next);
  };
  const paste = () => run(async () => inPage(`paste(${JSON.stringify(await Clipboard.getStringAsync())})`));
  // Sideways with the phone's keyboard open there's only room for the box itself.
  const tight = sideways && typing;

  return (
    <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={headerHeight} style={{ flex: 1, backgroundColor: "#000" }}>
      {immersive && <StatusBar hidden />}
      <View key={gen} style={{ flex: 1 }}>
        <WebView
          ref={web as never}
          source={{ uri: url }}
          // Android can miss the early run, so it runs again after loading (safe to repeat).
          injectedJavaScriptBeforeContentLoaded={DESKTOP_PAGE_JS}
          injectedJavaScript={DESKTOP_PAGE_JS}
          onMessage={(e) => onPage(e.nativeEvent.data)}
          style={{ flex: 1, backgroundColor: "#000" }}
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          mediaPlaybackRequiresUserAction={false}
          allowsInlineMediaPlayback
          javaScriptEnabled
          domStorageEnabled
          setSupportMultipleWindows={false}
          onError={(e) => setError(`Can't open the desktop: ${e.nativeEvent.description}`)}
          onHttpError={(e) => setError(`Can't open the desktop (error ${e.nativeEvent.statusCode}).`)}
        />
      </View>
      {full && (
        <View style={{ position: "absolute", top: 8, right: 8, flexDirection: "row", gap: 8, opacity: 0.6 }}>
          <Btn small kind="secondary" icon="keyboard" label="" a11y="Type" onPress={openKeyboard} style={{ minWidth: 44 }} />
          <Btn small kind="secondary" label="⋯" a11y="Show the buttons" onPress={() => setFull(false)} style={{ minWidth: 44 }} />
        </View>
      )}
      <View style={{ display: full ? "none" : "flex", backgroundColor: c.surface, padding: 8, gap: 8, borderTopWidth: 1, borderTopColor: c.border }}>
        {kb && (
          <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
            <TextInput
              ref={input}
              value={text}
              onChangeText={onType}
              onKeyPress={(e) => e.nativeEvent.key === "Backspace" && !typed.current && key("Backspace")}
              onSubmitEditing={() => key("Enter")}
              submitBehavior="submit"
              onFocus={() => setTyping(true)}
              onBlur={() => (setTyping(false), setBox(""))}
              placeholder="Type here: it appears on the desktop"
              placeholderTextColor={c.textSubtle}
              secureTextEntry={hide}
              autoCapitalize="none"
              autoCorrect={false}
              style={{ flex: 1, height: 44, borderRadius: 12, borderWidth: 1, borderColor: c.borderStrong, color: c.text, paddingHorizontal: 12, fontFamily: F.medium }}
            />
            <Btn small kind="secondary" label="⌫" a11y="Backspace" onPress={() => key("Backspace")} style={{ minWidth: 44 }} />
            <Btn small label="Enter" onPress={() => key("Enter")} />
          </View>
        )}
        {kb && !tight && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }} keyboardShouldPersistTaps="always">
            <Btn small kind="secondary" icon="copy" label="Copy" onPress={() => inPage("copy()")} />
            <Btn small kind="secondary" label="Paste" onPress={paste} />
            {(["ctrl", "alt"] as const).map((m) => (
              <Btn key={m} small kind={mods[m] ? "primary" : "secondary"} label={m === "ctrl" ? "Ctrl" : "Alt"} a11y={`${m}, held for the next key`} onPress={() => setMods({ ...mods, [m]: !mods[m] })} />
            ))}
            {KEYS.map(([label, k, spoken]) => (
              <Btn key={k} small kind="secondary" label={label} a11y={spoken} onPress={() => key(k)} style={{ minWidth: 44 }} />
            ))}
          </ScrollView>
        )}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ display: tight ? "none" : "flex" }} contentContainerStyle={{ gap: 6 }} keyboardShouldPersistTaps="always">
          <Btn small kind="secondary" label="Open browser" busy={busy} onPress={() => run(() => client!.botSignIn("https://www.google.com/"))} />
          <Btn small kind="secondary" label="Show desktop" a11y="Show the desktop, or bring the windows back" onPress={() => key("d", { ctrl: true, alt: true })} />
          <Btn small kind="secondary" label="Full screen" onPress={() => setFull(true)} />
          <Btn small kind={pad ? "primary" : "secondary"} label={pad ? "Trackpad" : "Touch"} onPress={() => (setPad(!pad), setZoom(1), inPage(`pad(${!pad})`))} />
          {pad && (
            <Btn
              small
              kind="secondary"
              label="?"
              a11y="Trackpad gestures"
              onPress={() =>
                Alert.alert(
                  "Trackpad",
                  [
                    "Works like a laptop touchpad. Turn the phone sideways for a bigger, full-screen view; ⋯ brings the buttons back.",
                    "",
                    "• Slide 1 finger: move the pointer",
                    "• Tap: click · double-tap: double-click",
                    "• Tap, then slide: drag (select text, move windows)",
                    "• Hold, or tap with 2 fingers: right-click",
                    "• Slide 2 fingers: scroll (flick to keep going)",
                    "• Pinch: zoom in around the pointer",
                    "• Tap with 3 fingers: middle-click (opens a link in a new tab)",
                    "• Swipe 3 fingers up: keyboard · down: show or hide the buttons",
                    "• Show desktop: hides the windows, so you can reach the icons at the bottom; press again to bring them back",
                    "• Hold drag: keeps the mouse button down for a long drag; tap to let go",
                    "",
                    "Typing appears on the desktop straight away. Copy and Paste share text between it and your phone; tap Ctrl or Alt, then a key, for shortcuts.",
                    "",
                    "Switch to Touch to tap things directly instead.",
                  ].join("\n"),
                )
              }
            />
          )}
          {pad && (
            <>
              <Btn small kind={held ? "primary" : "secondary"} label={held ? "Let go" : "Hold drag"} a11y={held ? "Let go of the mouse button" : "Keep the mouse button down"} onPress={() => inPage(`hold(${!held})`)} />
              <Btn small kind="secondary" label={`Speed: ${prefs.pointerSpeed}`} a11y={`Pointer speed: ${prefs.pointerSpeed}. Tap to change.`} onPress={() => setPrefs({ pointerSpeed: NEXT_SPEED[prefs.pointerSpeed] })} />
              <Btn small kind={prefs.reverseScroll ? "primary" : "secondary"} label="Reverse scroll" onPress={() => setPrefs({ reverseScroll: !prefs.reverseScroll })} />
            </>
          )}
          <Btn small kind="secondary" icon="file" label="Files" onPress={() => router.push("/files")} />
          {zoom > 1 && <Btn small kind="secondary" label="Zoom 1×" onPress={() => (setZoom(1), inPage("zoom(1)"))} />}
          <Btn small kind={kb ? "primary" : "secondary"} label="Keyboard" onPress={() => setKb(!kb)} />
          <Btn small kind="secondary" label={hide ? "Show text" : "Hide text"} onPress={() => setHide(!hide)} />
          <Btn small kind="secondary" label="Reload page" onPress={() => key("F5")} />
          <Btn small kind="ghost" label="Reconnect" onPress={() => reconnect(true)} />
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );
}
