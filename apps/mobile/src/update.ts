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
  // Up to date: the downloaded file did its job. Otherwise keep only the current build's file.
  void cleanDownloads(latestSha && latestSha !== BUILD_SHA ? latestSha : null);
  return {
    // A build without its own commit (a local one) can't tell, so it always offers the download.
    available: !!apk && !!latestSha && latestSha !== BUILD_SHA,
    latestSha,
    apkUrl: apk?.browser_download_url ?? null,
    apkBytes: apk?.size ?? null,
    publishedAt: apk?.updated_at ?? null,
  };
}

/** One file per build, so a cancelled install can be retried without downloading again. */
const apkPath = (sha: string) => `${FS.cacheDirectory}CloudPilot-${sha.slice(0, 12)}.apk`;

/** True when this update's APK is already fully downloaded. */
export async function isDownloaded(info: UpdateInfo): Promise<boolean> {
  if (!info.latestSha || !info.apkBytes) return false;
  const f = await FS.getInfoAsync(apkPath(info.latestSha));
  return f.exists && !f.isDirectory && f.size === info.apkBytes;
}

/** Delete downloaded APKs except the one for `keepSha` (none once the update is installed). */
export async function cleanDownloads(keepSha?: string | null): Promise<void> {
  if (!FS.cacheDirectory) return;
  const names = await FS.readDirectoryAsync(FS.cacheDirectory).catch(() => [] as string[]);
  const keep = keepSha ? apkPath(keepSha).split("/").pop() : null;
  for (const n of names)
    if (/^CloudPilot-.*\.apk$/.test(n) && n !== keep) await FS.deleteAsync(FS.cacheDirectory + n, { idempotent: true });
}

/**
 * Download the APK once (reporting 0..1 progress) and hand it to Android's installer.
 * If the installer was cancelled, calling this again reopens it with the same file.
 */
export async function downloadAndInstall(info: UpdateInfo, onProgress?: (fraction: number) => void): Promise<void> {
  if (Platform.OS !== "android") throw new Error("Updates install on Android only.");
  if (!info.apkUrl || !info.latestSha) throw new Error("No update to install.");
  const target = apkPath(info.latestSha);
  if (!(await isDownloaded(info))) {
    await cleanDownloads(); // older builds and half-finished downloads
    const dl = FS.createDownloadResumable(info.apkUrl, target, {}, (p) => {
      if (p.totalBytesExpectedToWrite > 0) onProgress?.(p.totalBytesWritten / p.totalBytesExpectedToWrite);
    });
    const done = await dl.downloadAsync();
    if (!done || done.status !== 200) {
      await FS.deleteAsync(target, { idempotent: true });
      throw new Error("The download didn't finish. Check your connection and try again.");
    }
  }
  onProgress?.(1);
  const contentUri = await FS.getContentUriAsync(target);
  await IntentLauncher.startActivityAsync("android.intent.action.VIEW", {
    data: contentUri,
    type: "application/vnd.android.package-archive",
    flags: 1, // FLAG_GRANT_READ_URI_PERMISSION: let the installer read our file
  });
}

export const shortSha = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : "unknown");
