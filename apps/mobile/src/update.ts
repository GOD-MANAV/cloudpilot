import Constants from "expo-constants";
import * as FS from "expo-file-system/legacy";
import * as IntentLauncher from "expo-intent-launcher";
import { Platform } from "react-native";

/**
 * In-app updates from the GitHub release "android-latest" (built by .github/workflows/android.yml).
 * Android never lets an app install itself silently: we download the APK and open the system
 * installer, and the user taps Install once (the first time Android also asks to allow
 * CloudPilot to install apps).
 */

/** GitHub repo the APK is published from; forks set expo.extra.updateRepo in app.json. */
const REPO = (Constants.expoConfig?.extra?.updateRepo as string | undefined) ?? "GOD-MANAV/cloudpilot";
/** Commit this build was made from. CI sets it; local/dev builds leave it empty. */
export const BUILD_SHA = process.env.EXPO_PUBLIC_BUILD_SHA ?? "";

export interface UpdateInfo {
  /** A newer build than this one is published. */
  available: boolean;
  /** Commit of the published build. */
  latestSha: string | null;
  apkUrl: string | null;
  apkBytes: number | null;
  publishedAt: string | null;
}

export async function checkForUpdate(): Promise<UpdateInfo> {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/tags/android-latest`, {
    headers: { accept: "application/vnd.github+json" },
  });
  if (!res.ok) throw new Error(`Couldn't check for updates (GitHub answered ${res.status}).`);
  const r = (await res.json()) as { body?: string; assets?: { name: string; browser_download_url: string; size: number; updated_at: string }[] };
  // The release text names the commit: "Latest Android build from `<sha>`".
  const latestSha = /`([0-9a-f]{40})`/.exec(r.body ?? "")?.[1] ?? null;
  const apk = (r.assets ?? []).find((a) => a.name === "CloudPilot.apk") ?? null;
  return {
    // A build without its own commit (a local one) can't tell, so it always offers the download.
    available: !!apk && !!latestSha && latestSha !== BUILD_SHA,
    latestSha,
    apkUrl: apk?.browser_download_url ?? null,
    apkBytes: apk?.size ?? null,
    publishedAt: apk?.updated_at ?? null,
  };
}

/** Download the APK (reporting 0..1 progress) and hand it to Android's installer. */
export async function downloadAndInstall(apkUrl: string, onProgress?: (fraction: number) => void): Promise<void> {
  if (Platform.OS !== "android") throw new Error("Updates install on Android only.");
  const target = `${FS.cacheDirectory}CloudPilot-update.apk`;
  await FS.deleteAsync(target, { idempotent: true });
  const dl = FS.createDownloadResumable(apkUrl, target, {}, (p) => {
    if (p.totalBytesExpectedToWrite > 0) onProgress?.(p.totalBytesWritten / p.totalBytesExpectedToWrite);
  });
  const done = await dl.downloadAsync();
  if (!done || done.status !== 200) throw new Error("The download didn't finish. Check your connection and try again.");
  const contentUri = await FS.getContentUriAsync(done.uri);
  await IntentLauncher.startActivityAsync("android.intent.action.VIEW", {
    data: contentUri,
    type: "application/vnd.android.package-archive",
    flags: 1, // FLAG_GRANT_READ_URI_PERMISSION: let the installer read our file
  });
}

export const shortSha = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : "unknown");
