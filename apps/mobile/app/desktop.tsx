import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState, KeyboardAvoidingView, ScrollView, TextInput, View } from "react-native";
import { WebView } from "react-native-webview";
import { useAction } from "../src/hooks";
import { useSession } from "../src/session";
import { PAGE_JS, Trackpad, type PointerMsg } from "../src/trackpad";
import { Btn, Empty, F, T } from "../src/ui";

type Key = Parameters<NonNullable<ReturnType<typeof useSession>["client"]>["desktopKey"]>[0];

/**
 * The machine's real desktop (KasmVNC) — exactly what Teams shows, with sound — and
 * you can take control with touch. The keyboard bar types into whatever field is
 * focused on the machine (handy for sign-in pages); nothing typed there is stored.
 */
export default function Desktop() {
  const { client, c } = useSession();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gen, setGen] = useState(0);
  const [text, setText] = useState("");
  const [hide, setHide] = useState(false);
  const [kb, setKb] = useState(true);
  const { busy, run } = useAction();
  const [pad, setPad] = useState(true);
  const [screen, setScreen] = useState<{ w: number; h: number; x: number; y: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const ws = useRef<WebSocket | null>(null);
  const web = useRef<{ injectJavaScript(js: string): void } | null>(null);
  const view = useRef({ x: 0, y: 0, z: 1, timer: null as ReturnType<typeof setTimeout> | null });

  // A desktop link works once, so reconnecting always fetches a new one.
  const reconnect = useCallback(() => {
    setError(null);
    setUrl(null);
    setScreen(null);
    setGen((g) => g + 1);
  }, []);

  // Trackpad channel to the machine. If it drops (phone locked, network change), the
  // picture has dropped too: reconnect both, once the app is back on screen.
  useEffect(() => {
    if (!client || !url) return;
    let closed = false;
    let sock: WebSocket | null = null;
    let ready = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let wake: { remove(): void } | undefined;
    client.agentLink("/desktop/input", true).then(
      (u) => {
        if (closed) return;
        sock = new WebSocket(u);
        ws.current = sock;
        sock.onmessage = (m) => {
          const d = JSON.parse(String(m.data));
          if (d.t === "hello") {
            ready = true;
            view.current.x = d.x;
            view.current.y = d.y;
            setScreen({ w: d.w, h: d.h, x: d.x, y: d.y });
          }
        };
        sock.onclose = () => {
          if (closed || !ready) return;
          if (AppState.currentState === "active") retry = setTimeout(reconnect, 2000);
          else wake = AppState.addEventListener("change", (s) => s === "active" && reconnect());
        };
      },
      () => undefined,
    );
    return () => {
      closed = true;
      clearTimeout(retry);
      wake?.remove();
      sock?.close();
      ws.current = null;
    };
  }, [client, url, gen, reconnect]);

  const send = useCallback((m: PointerMsg) => {
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(m));
  }, []);
  // Redraw the pointer (and zoom) in the page at most ~30 times a second.
  const paint = useCallback(() => {
    const v = view.current;
    if (v.timer || !screen) return;
    v.timer = setTimeout(() => {
      v.timer = null;
      web.current?.injectJavaScript(`window.__cp&&window.__cp(${v.x},${v.y},${screen.w},${screen.h},${v.z});true;`);
    }, 33);
  }, [screen]);
  const onCursor = useCallback(
    (x: number, y: number) => {
      view.current.x = x;
      view.current.y = y;
      paint();
    },
    [paint],
  );
  const onZoom = useCallback(
    (f: number) => {
      view.current.z = Math.max(1, Math.min(4, view.current.z * f));
      setZoom(view.current.z);
      paint();
    },
    [paint],
  );
  const zoomTo = (z: number) => {
    view.current.z = z;
    setZoom(z);
    paint();
  };

  useEffect(() => {
    client
      ?.desktopUrl()
      .then(setUrl)
      .catch((e: Error) => setError(e.message));
  }, [client, gen]);

  if (error)
    return (
      <View style={{ flex: 1, backgroundColor: c.bg, padding: 20, gap: 12 }}>
        <Empty text={`Can't open the desktop: ${error}`} />
        <Btn label="Try again" onPress={reconnect} />
      </View>
    );
  if (!url)
    return (
      <View style={{ flex: 1, backgroundColor: c.bg, alignItems: "center", justifyContent: "center", gap: 10 }}>
        <ActivityIndicator color={c.accentText} />
        <T v="sub">Connecting to the desktop…</T>
      </View>
    );

  const key = (k: Key) => run(() => client!.desktopKey(k));

  return (
    <KeyboardAvoidingView behavior="height" style={{ flex: 1, backgroundColor: "#000" }}>
      <View key={gen} style={{ flex: 1 }}>
        <WebView
          ref={web as never}
          source={{ uri: url }}
          // Android can miss the early run, so it runs again after loading (safe to repeat).
          injectedJavaScriptBeforeContentLoaded={PAGE_JS}
          injectedJavaScript={PAGE_JS}
          onLoadEnd={(): void => {
            setTimeout(paint, 1500);
          }}
          style={{ flex: 1, backgroundColor: "#000" }}
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          mediaPlaybackRequiresUserAction={false}
          allowsInlineMediaPlayback
          javaScriptEnabled
          domStorageEnabled
          setSupportMultipleWindows={false}
          onError={(e) => setError(e.nativeEvent.description)}
        />
        {pad && screen && <Trackpad send={send} screen={screen} onCursor={onCursor} onZoom={onZoom} />}
      </View>
      <View style={{ backgroundColor: c.surface, padding: 8, gap: 8, borderTopWidth: 1, borderTopColor: c.border }}>
        {kb && (
          <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
            <TextInput
              value={text}
              onChangeText={setText}
              placeholder="Type here, then Send (goes to the focused field)"
              placeholderTextColor={c.textSubtle}
              secureTextEntry={hide}
              autoCapitalize="none"
              autoCorrect={false}
              style={{ flex: 1, height: 44, borderRadius: 12, borderWidth: 1, borderColor: c.borderStrong, color: c.text, paddingHorizontal: 12, fontFamily: F.medium }}
            />
            <Btn small label="Send" busy={busy} disabled={!text} onPress={() => run(async () => (await client!.desktopType(text), setText("")))} />
          </View>
        )}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }} keyboardShouldPersistTaps="always">
          <Btn small kind="secondary" label="Open browser" busy={busy} onPress={() => run(() => client!.botSignIn("https://www.google.com/"))} />
          <Btn small kind={pad ? "primary" : "secondary"} label={pad ? "Trackpad" : "Touch"} onPress={() => setPad(!pad)} />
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
                    "Works like a laptop touchpad. Turn the phone sideways for a bigger screen.",
                    "",
                    "• Slide 1 finger: move the pointer",
                    "• Tap: click · double-tap: double-click",
                    "• Tap, then slide: drag (select text, move windows)",
                    "• Hold, or tap with 2 fingers: right-click",
                    "• Slide 2 fingers: scroll",
                    "• Pinch: zoom in around the pointer",
                    "",
                    "Switch to Touch to tap things directly instead.",
                  ].join("\n"),
                )
              }
            />
          )}
          {zoom > 1 && <Btn small kind="secondary" label="Zoom 1×" onPress={() => zoomTo(1)} />}
          <Btn small kind={kb ? "primary" : "secondary"} label="Keyboard" onPress={() => setKb(!kb)} />
          <Btn small kind="secondary" label={hide ? "Show text" : "Hide text"} onPress={() => setHide(!hide)} />
          <Btn small kind="secondary" label="Enter" onPress={() => key("Return")} />
          <Btn small kind="secondary" label="Tab" onPress={() => key("Tab")} />
          <Btn small kind="secondary" label="⌫" a11y="Backspace" onPress={() => key("BackSpace")} />
          <Btn small kind="secondary" label="Esc" onPress={() => key("Escape")} />
          <Btn small kind="secondary" label="Reload page" onPress={() => key("F5")} />
          <Btn small kind="ghost" label="Reconnect" onPress={reconnect} />
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );
}
