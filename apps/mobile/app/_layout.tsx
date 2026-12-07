import { Inter_400Regular, Inter_500Medium, Inter_600SemiBold } from "@expo-google-fonts/inter";
import { JetBrainsMono_400Regular } from "@expo-google-fonts/jetbrains-mono";
import { SpaceGrotesk_600SemiBold, SpaceGrotesk_700Bold } from "@expo-google-fonts/space-grotesk";
import { useFonts } from "expo-font";
import * as LocalAuthentication from "expo-local-authentication";
import { Redirect, Stack, useSegments } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import * as SystemUI from "expo-system-ui";
import { useEffect, useRef, useState } from "react";
import { Alert, AppState, Platform, View } from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { SessionProvider, useSession } from "../src/session";
import { checkForUpdate, downloadAndInstall, shortSha } from "../src/update";
import { Btn, Logo, T } from "../src/ui";

void SplashScreen.preventAutoHideAsync();

/** Fingerprint / face lock on launch and after 5 minutes in the background. */
function LockGate({ children }: { children: React.ReactNode }) {
  const { prefs, session, c } = useSession();
  const [unlocked, setUnlocked] = useState(false);
  const bgAt = useRef<number | null>(null);
  const needLock = prefs.biometricLock && !!session;

  const unlock = async () => {
    const has = (await LocalAuthentication.hasHardwareAsync()) && (await LocalAuthentication.isEnrolledAsync());
    if (!has) return setUnlocked(true);
    const r = await LocalAuthentication.authenticateAsync({ promptMessage: "Unlock CloudPilot", fallbackLabel: "Use PIN" });
    if (r.success) setUnlocked(true);
  };

  useEffect(() => {
    if (needLock && !unlocked) void unlock();
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "background") bgAt.current = Date.now();
      if (s === "active" && bgAt.current && Date.now() - bgAt.current > 5 * 60_000) {
        bgAt.current = null;
        setUnlocked(false);
      }
    });
    return () => sub.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needLock, unlocked]);

  if (!needLock || unlocked) return <>{children}</>;
  return (
    <View style={{ flex: 1, backgroundColor: c.bg, alignItems: "center", justifyContent: "center", gap: 18, padding: 24 }}>
      <Logo size={64} />
      <T v="h2">CloudPilot is locked</T>
      <Btn label="Unlock" icon="key" onPress={() => void unlock()} />
    </View>
  );
}

/** When was the last automatic update check (once per 6 h, on launch and when the app returns). */
let lastUpdateCheck = 0;

/** Offers a newer app build when one is published (Settings → App updates turns this off). */
function useAutoUpdateCheck() {
  const { session, prefs } = useSession();
  useEffect(() => {
    if (Platform.OS !== "android" || !session || !prefs.autoUpdateCheck) return;
    const check = async () => {
      if (Date.now() - lastUpdateCheck < 6 * 3600_000) return;
      lastUpdateCheck = Date.now();
      const u = await checkForUpdate().catch(() => null);
      if (!u?.available || !u.apkUrl) return;
      Alert.alert("Update available", `A newer CloudPilot (${shortSha(u.latestSha)}) is ready. Download and install it now? Your sign-in stays.`, [
        { text: "Later", style: "cancel" },
        {
          text: "Install",
          onPress: () => {
            Alert.alert("Getting the update…", "Android's installer opens when it's ready. Tap Install there. If you cancel, Settings → App updates reopens it without downloading again.");
            void downloadAndInstall(u).catch((e: Error) => Alert.alert("Update failed", e.message));
          },
        },
      ]);
    };
    void check();
    const sub = AppState.addEventListener("change", (s) => s === "active" && void check());
    return () => sub.remove();
  }, [session, prefs.autoUpdateCheck]);
}

function Root() {
  const { ready, session, c, dark } = useSession();
  useAutoUpdateCheck();
  const segments = useSegments();
  const insets = useSafeAreaInsets();
  // Screens outside the tabs: keep their bottom bars above the phone's navigation buttons.
  const pad = { contentStyle: { backgroundColor: c.bg, paddingBottom: insets.bottom } };
  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(c.bg);
  }, [c.bg]);
  if (!ready) return null;
  const onPair = segments[0] === "pair";
  if (!session && !onPair) return <Redirect href="/pair" />;
  return (
    <LockGate>
      <StatusBar style={dark ? "light" : "dark"} />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: c.bg },
          headerTintColor: c.text,
          headerTitleStyle: { fontFamily: "SpaceGrotesk_600SemiBold" },
          headerShadowVisible: false,
          contentStyle: { backgroundColor: c.bg },
        }}
      >
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="pair" options={{ headerShown: false }} />
        <Stack.Screen name="meeting-new" options={{ title: "New meeting", presentation: "modal", ...pad }} />
        <Stack.Screen name="notes" options={{ title: "Meeting notes", ...pad }} />
        <Stack.Screen name="desktop" options={{ title: "Live desktop", ...pad }} />
        <Stack.Screen name="files" options={{ title: "Files", ...pad }} />
        <Stack.Screen name="terminal" options={{ title: "Terminal", ...pad }} />
        <Stack.Screen name="accounts" options={{ title: "Meeting accounts", ...pad }} />
        <Stack.Screen name="settings" options={{ headerShown: false }} />
      </Stack>
    </LockGate>
  );
}

export default function Layout() {
  const [loaded] = useFonts({
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
    SpaceGrotesk_600SemiBold,
    SpaceGrotesk_700Bold,
    JetBrainsMono_400Regular,
  });
  useEffect(() => {
    if (loaded) void SplashScreen.hideAsync();
  }, [loaded]);
  if (!loaded) return null;
  return (
    <SafeAreaProvider>
      <SessionProvider>
        <Root />
      </SessionProvider>
    </SafeAreaProvider>
  );
}
