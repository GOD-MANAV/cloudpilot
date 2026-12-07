import { ACCENTS, VM_SIZES, hoursLeftAt, type AgentSettings, type VmSize } from "@cloudpilot/shared";
import * as Clipboard from "expo-clipboard";
import * as ImagePicker from "expo-image-picker";
import { router } from "expo-router";
import QRCode from "qrcode";
import { useEffect, useState, type ReactNode } from "react";
import { Alert, Linking, Pressable, ScrollView, StyleSheet, TextInput, View, type TextInputProps } from "react-native";
import { SvgXml } from "react-native-svg";
import { CreditCard } from "../src/credit";
import { useAction, usePoll } from "../src/hooks";
import { Cols, MaxWidth } from "../src/layout";
import { useSession } from "../src/session";
import { BUILD_SHA, checkForUpdate, downloadAndInstall, isDownloaded, shortSha, type UpdateInfo } from "../src/update";
import { Btn, Card, Chip, Empty, F, Icon, KeyboardSafeArea, Row, Seg, T, Toggle } from "../src/ui";

/** A titled part of the screen; its cards sit closer together than the parts do. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={{ gap: 14 }}>
      <T v="h2">{title}</T>
      {children}
    </View>
  );
}

/** A card of rows; the rows bring their own spacing and dividers. */
function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card style={{ gap: 0 }}>
      <T v="label" style={{ marginBottom: 4 }}>
        {title}
      </T>
      {children}
    </Card>
  );
}

function Field({ label, ...props }: { label: string } & TextInputProps) {
  const { c } = useSession();
  return (
    <View style={{ gap: 6 }}>
      <T v="sub">{label}</T>
      <TextInput
        accessibilityLabel={label}
        placeholderTextColor={c.textSubtle}
        autoCapitalize="none"
        style={{ minHeight: 48, borderRadius: 14, borderWidth: 1, borderColor: c.borderStrong, color: c.text, paddingHorizontal: 12, fontFamily: F.medium }}
        {...props}
      />
    </View>
  );
}

function Stepper({ value, options, onChange, fmt, label, sub }: { value: number; options: number[]; onChange: (n: number) => void; fmt: (n: number) => string; label: string; sub?: string }) {
  const { c } = useSession();
  return (
    // Label on its own line, choices underneath: side by side, a long label got squeezed
    // into a column a few letters wide on phones. Choices wrap, so none is off-screen.
    <View style={{ gap: 8, paddingVertical: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border }}>
      <T>{label}</T>
      {sub ? <T v="sub">{sub}</T> : null}
      <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {options.map((o) => (
          <Pressable
            key={o}
            accessibilityRole="radio"
            accessibilityState={{ checked: o === value }}
            accessibilityLabel={`${label}: ${fmt(o)}`}
            onPress={() => onChange(o)}
            style={{ minHeight: 44, minWidth: 44, paddingHorizontal: 12, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: o === value ? c.accent : c.surface2 }}
          >
            <T style={{ fontFamily: F.semi, fontSize: 14, color: o === value ? c.onAccent : c.textMuted }}>{fmt(o)}</T>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

function SizePicker({ label, value, deployed, disabled, onChange }: { label: string; value: string; deployed: string; disabled: boolean; onChange: (s: string) => void }) {
  const { c } = useSession();
  const options: [string, string, string][] = [
    ...(deployed in VM_SIZES ? [] : [[deployed, `As set up (${deployed})`, ""] as [string, string, string]]),
    ...Object.entries(VM_SIZES).map(([k, v]) => [k, k === deployed ? `${v.label} · as set up` : v.label, `$${v.usdPerHour.toFixed(3)}/h`] as [string, string, string]),
  ];
  return (
    <View style={{ gap: 6 }} accessibilityRole="radiogroup" accessibilityLabel={label}>
      <T style={{ fontFamily: F.semi }}>{label}</T>
      {options.map(([k, name, price]) => (
        <Pressable
          key={k}
          disabled={disabled}
          accessibilityRole="radio"
          accessibilityState={{ checked: value === k }}
          onPress={() => value !== k && onChange(k)}
          style={{ flexDirection: "row", justifyContent: "space-between", gap: 8, padding: 12, borderRadius: 14, borderWidth: 1, borderColor: value === k ? c.accent : c.border }}
        >
          <T style={{ flex: 1 }}>{name}</T>
          <T v="sub">{price}</T>
        </Pressable>
      ))}
    </View>
  );
}

/** Settings → App updates: check GitHub for a newer build, download it and open Android's installer. */
function AppUpdates() {
  const { c, prefs, setPrefs } = useSession();
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [state, setState] = useState<"idle" | "checking" | "downloading" | "error">("idle");
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** The APK is already on the phone: Install reopens Android's installer without downloading. */
  const [ready, setReady] = useState(false);
  const check = async () => {
    setState("checking");
    setError(null);
    try {
      const u = await checkForUpdate();
      setInfo(u);
      setReady(u.available && (await isDownloaded(u)));
      setState("idle");
    } catch (e) {
      setError((e as Error).message);
      setState("error");
    }
  };
  const install = async () => {
    if (!info?.apkUrl) return;
    setState("downloading");
    setProgress(0);
    try {
      await downloadAndInstall(info, setProgress);
      setReady(true);
      setState("idle");
    } catch (e) {
      setError((e as Error).message);
      setState("error");
    }
  };
  return (
    <Group title="App updates">
      <T v="sub">This app: build {shortSha(BUILD_SHA)}</T>
      <Row
        first
        title="Check for updates automatically"
        sub="When the app opens, at most every 6 hours. It asks before installing."
        right={<Toggle value={prefs.autoUpdateCheck} onChange={(v) => setPrefs({ autoUpdateCheck: v })} label="Check for updates automatically" />}
      />
      <View style={{ gap: 8, paddingTop: 8 }}>
        {info && (
          <T v="sub" color={info.available ? c.okText : undefined}>
            {info.available
              ? `Update ready: build ${shortSha(info.latestSha)}${info.apkBytes ? ` · ${Math.round(info.apkBytes / 1e6)} MB` : ""}`
              : "You have the latest version."}
          </T>
        )}
        {ready && state !== "downloading" && <T v="sub">Cancelled by mistake? Tap Install again: it reopens Android's installer with the same file.</T>}
        {state === "downloading" && <T v="sub">Downloading… {Math.round(progress * 100)}%. Android's installer opens when it's done; tap Install there.</T>}
        {error && <T v="sub" color={c.dangerText}>{error}</T>}
        {info?.available ? (
          <Btn label={ready ? "Install update" : "Download and install"} icon="power" busy={state === "downloading"} onPress={() => void install()} />
        ) : (
          <Btn kind="secondary" label="Check for updates" busy={state === "checking"} onPress={() => void check()} />
        )}
        <T v="sub">The first time, Android asks to let CloudPilot install apps: allow it once. Your sign-in and settings stay.</T>
      </View>
    </Group>
  );
}

/** Settings → Add a device: a one-time QR (10 min) another phone scans; it still needs the authenticator code. */
function AddDevice() {
  const { client, c } = useSession();
  const [pair, setPair] = useState<{ uri: string; code: string; expiresAt: string; svg: string } | null>(null);
  const { busy, run } = useAction();
  const make = () =>
    run(async () => {
      const p = await client!.pairCode();
      setPair({ ...p, svg: await QRCode.toString(p.uri, { type: "svg", margin: 2 }) });
    });
  const until = pair && new Date(pair.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    <Card>
      <T v="label">Add a device</T>
      <T v="sub">Shows a QR code that works once, for 10 minutes. On the new phone, tap Scan pairing QR, then enter your authenticator code.</T>
      {pair && (
        <>
          <View style={{ alignSelf: "center", padding: 8, borderRadius: 12, backgroundColor: "#fff" }}>
            <SvgXml xml={pair.svg} width={220} height={220} />
          </View>
          <T v="sub">Valid until {until}. For a browser, paste this link on the sign-in page instead:</T>
          <Btn kind="secondary" icon="copy" label="Copy sign-in link" onPress={() => void Clipboard.setStringAsync(pair.uri)} />
        </>
      )}
      <Btn kind={pair ? "secondary" : "primary"} label={pair ? "New code" : "Show QR code"} busy={busy} onPress={make} />
      {pair && <T v="sub" color={c.textSubtle}>Making a new code cancels the old one.</T>}
    </Card>
  );
}

export default function Settings() {
  const { client, c, prefs, setPrefs, signOut } = useSession();
  const vm = usePoll(() => client!.vmStatus(), 20_000);
  const running = vm.data?.power === "running" && vm.data.agentHealthy;
  const profiles = usePoll(() => client!.vmProfiles(), 0);
  const usage = usePoll(() => client!.usage(), 60_000);
  const cs = usePoll(() => client!.controlSettings(), 0);
  const [advanced, setAdvanced] = useState(false);
  const [photoLink, setPhotoLink] = useState("");
  const remote = usePoll(running ? () => client!.getSettings() : null, 0, [running]);
  const google = usePoll(running ? () => client!.googleStatus() : null, 0, [running]);
  const [saved, setSaved] = useState<AgentSettings | null>(null);
  // These settings live on the machine, so they can only be changed while it's on.
  const s = running ? saved : null;
  const [gid, setGid] = useState("");
  const [gsec, setGsec] = useState("");
  const { busy, run } = useAction();
  useEffect(() => {
    setSaved(remote.data);
    setGid(remote.data?.google?.clientId ?? "");
  }, [remote.data]);

  const save = (patch: Partial<AgentSettings>) => run(async () => setSaved(await client!.putSettings(patch)));
  const notReady = (what: string) => (running ? (remote.error ?? "Loading…") : `Start the machine to ${what}.`);
  const al = s?.autoLeave;

  return (
    <KeyboardSafeArea edges={["top", "bottom"]}>
      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
        <MaxWidth>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Back"
              onPress={() => (router.canGoBack() ? router.back() : router.navigate("/"))}
              style={{ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: c.surface }}
            >
              <Icon name="back" color={c.text} size={20} />
            </Pressable>
            <T v="h1">Settings</T>
          </View>
          <Cols gap={28}>
            <View style={{ gap: 28 }}>
              <Section title="Money">
                <CreditCard />
              </Section>

              <Section title="Machine">
                <Group title="Turning on and off">
                  {cs.data && (
                    <Row
                      first
                      title="New meetings start the machine"
                      sub={cs.data.autoStartNewMeetings ? "On: new meetings wake the machine 8 min early" : "Off: meetings are only scheduled; tap Join now when you want"}
                      right={
                        <Toggle
                          value={cs.data.autoStartNewMeetings}
                          disabled={busy}
                          label="New meetings start the machine"
                          onChange={(v) => run(async () => (await client!.setControlSettings({ autoStartNewMeetings: v }), cs.reload()))}
                        />
                      }
                    />
                  )}
                  {s ? (
                    <>
                      <Stepper
                        label="Stop when idle after"
                        value={s.idleMinutes ?? 20}
                        options={[10, 20, 30, 60, 120, 0]}
                        fmt={(n) => (n === 0 ? "Never" : `${n} min`)}
                        onChange={(n) => save({ idleMinutes: n })}
                      />
                      <Stepper
                        label="When kept on, still stop after idle for"
                        value={s.keepOnIdleMinutes ?? 60}
                        options={[30, 60, 120, 240, 0]}
                        fmt={(n) => (n === 0 ? "Never" : n < 60 ? `${n} min` : `${n / 60} h`)}
                        onChange={(n) => save({ keepOnIdleMinutes: n })}
                      />
                    </>
                  ) : (
                    <Row title="Stop when idle" sub={notReady("change how long it waits")} />
                  )}
                  {cs.data && (
                    <Stepper
                      label="Safety stop after (never during a meeting)"
                      value={cs.data.maxRunHours}
                      options={[2, 4, 6, 8, 12, 24, 0]}
                      fmt={(n) => (n === 0 ? "No limit" : `${n} h`)}
                      onChange={(n) => run(async () => (await client!.setControlSettings({ maxRunHours: n }), cs.reload()))}
                    />
                  )}
                </Group>

                <Group title="Size and budget">
                  {vm.data && <T v="sub">Current size: {VM_SIZES[vm.data.size as VmSize]?.label ?? vm.data.size}</T>}
                  <Row
                    first
                    title="Advanced: machine size"
                    sub={advanced ? "Applies each time the machine starts" : "Separate sizes for your work and for meetings"}
                    onPress={() => setAdvanced(!advanced)}
                    right={<T v="sub">{advanced ? "Hide" : "Show"}</T>}
                  />
                  {advanced && profiles.data && (
                    <View style={{ gap: 14, paddingBottom: 16 }}>
                      {cs.data && (
                        <View style={{ gap: 6 }}>
                          <T style={{ fontFamily: F.semi }}>Processor to try first</T>
                          <Seg
                            value={cs.data.cpu}
                            onChange={(cpu) => run(async () => (await client!.setControlSettings({ cpu }), cs.reload()))}
                            options={[
                              { v: "any", label: "Any free" },
                              { v: "amd", label: "AMD" },
                              { v: "intel", label: "Intel" },
                            ]}
                          />
                          <T v="sub">Same speed and price. If Azure has no room for one, Start uses the other automatically.</T>
                        </View>
                      )}
                      <SizePicker
                        label="When you start it (AI links, terminal, builds)"
                        value={profiles.data.dev}
                        deployed={profiles.data.deployed}
                        disabled={busy}
                        onChange={(dev) => run(async () => (await client!.setVmProfiles({ dev }), profiles.reload()))}
                      />
                      {usage.data && hoursLeftAt(profiles.data.dev, usage.data) !== null && (
                        <T v="sub">At this size, the rest of this month's budget covers about {Math.floor(hoursLeftAt(profiles.data.dev, usage.data)!)} hours.</T>
                      )}
                      {vm.data?.power === "running" && vm.data.size !== profiles.data.dev && (
                        <Btn
                          small
                          label="Restart at this size"
                          busy={busy}
                          onPress={() =>
                            Alert.alert("Restart at your work size?", "Running commands and terminals stop. It's back in about 2 minutes.", [
                              { text: "Cancel", style: "cancel" },
                              { text: "Restart", onPress: () => run(async () => (await client!.vmRestart("dev"), vm.reload())) },
                            ])
                          }
                        />
                      )}
                      <SizePicker
                        label="For meetings (default: the size it was set up with)"
                        value={profiles.data.meetings}
                        deployed={profiles.data.deployed}
                        disabled={busy}
                        onChange={(meetings) => run(async () => (await client!.setVmProfiles({ meetings }), profiles.reload()))}
                      />
                      <T v="sub">
                        A running machine keeps its size until it next starts. Bigger sizes use the budget faster, and Azure for Students may refuse sizes above 4 vCPU; meetings then start at the current size.
                      </T>
                    </View>
                  )}
                  <Btn
                    small
                    kind="secondary"
                    label="Allow going over budget this month"
                    onPress={() =>
                      Alert.alert("Override budget?", "The machine will be allowed to start even though this month's budget is used up.", [
                        { text: "Cancel", style: "cancel" },
                        { text: "Allow", onPress: () => run(() => client!.overrideBudget()) },
                      ])
                    }
                  />
                </Group>
              </Section>

              <Section title="Meetings">
                <Card>
                  <T v="label">Photo shown when camera is on</T>
                  <T v="sub">Used when a meeting is set to “My photo”.</T>
                  {running ? (
                    <>
                      <Btn
                        icon="image"
                        label="Choose from this phone"
                        onPress={() =>
                          run(async () => {
                            const r = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], allowsEditing: true, aspect: [16, 9], quality: 0.85 });
                            const a = r.assets?.[0];
                            if (r.canceled || !a) return;
                            const blob = await (await fetch(a.uri)).blob();
                            await client!.uploadPresenceImage(blob, a.mimeType === "image/png" ? "image/png" : "image/jpeg");
                            Alert.alert("Photo saved");
                          })
                        }
                      />
                      <Field label="Or paste a link to a photo" placeholder="https://…" autoCorrect={false} keyboardType="url" value={photoLink} onChangeText={setPhotoLink} />
                      <T v="sub">A direct image link, or a Google Drive / Dropbox file shared as “Anyone with the link”.</T>
                      <Btn
                        kind="secondary"
                        label="Use this link"
                        disabled={!/^https:\/\/\S+$/.test(photoLink.trim())}
                        busy={busy}
                        onPress={() =>
                          run(async () => {
                            await client!.presenceImageFromLink(photoLink.trim());
                            setPhotoLink("");
                            Alert.alert("Photo saved", "Meetings set to “My photo” will show it.");
                          })
                        }
                      />
                    </>
                  ) : (
                    <T>Start the machine to choose the photo.</T>
                  )}
                </Card>

                {!s ? (
                  <Empty text={notReady("change meeting accounts, auto-leave and recording. They're saved on the machine")} />
                ) : (
                  <>
                    <Card>
                      <T v="label">Meeting accounts</T>
                      <T v="sub">Sign in to Microsoft Teams (and Zoom/Google) once on the machine so the bot joins as you. Your password goes only to Microsoft — never stored by CloudPilot.</T>
                      <Btn icon="key" label="Meeting accounts" onPress={() => router.push("/accounts")} />
                    </Card>

                    <Group title="Auto-leave">
                      <Row
                        first
                        title="Auto-leave when people go"
                        sub="CloudPilot always leaves when the call ends. This also leaves once only a few people remain, for when the host forgets to end it."
                        right={<Toggle value={al!.enabled} onChange={(v) => save({ autoLeave: { ...al!, enabled: v } })} label="Auto-leave when people go" />}
                      />
                      <View style={{ opacity: al!.enabled ? 1 : 0.5 }} pointerEvents={al!.enabled ? "auto" : "none"}>
                        <Stepper label="Leave when this many people or fewer remain" value={al!.minPeople} options={[1, 2, 3, 4, 5, 8, 10]} fmt={(n) => String(n)} onChange={(n) => save({ autoLeave: { ...al!, minPeople: n } })} />
                        <Stepper label="Or when only this share of people remains" value={al!.dropFraction} options={[0.1, 0.2, 0.25, 0.33, 0.5]} fmt={(n) => `${Math.round(n * 100)}%`} onChange={(n) => save({ autoLeave: { ...al!, dropFraction: n } })} />
                        <Stepper label="Wait this long before leaving" value={al!.graceMinutes} options={[1, 2, 3, 5, 10]} fmt={(n) => `${n} min`} onChange={(n) => save({ autoLeave: { ...al!, graceMinutes: n } })} />
                        <Stepper label="Ignore the first minutes (people still joining)" value={al!.warmupMinutes} options={[0, 5, 10, 15, 20]} fmt={(n) => `${n} min`} onChange={(n) => save({ autoLeave: { ...al!, warmupMinutes: n } })} />
                      </View>
                    </Group>

                    <Group title="Recording">
                      <Row
                        first
                        title="Tell participants in the meeting chat"
                        sub={`When recording starts, CloudPilot posts: “${s.recordingNotice}”`}
                        right={<Toggle value={s.announceRecording} onChange={(v) => save({ announceRecording: v })} label="Announce recording in chat" />}
                      />
                      <Stepper
                        label="Recording smoothness"
                        sub="Lower fps uses less CPU on the small machine; 8 fps is plenty for slides."
                        value={s.recordingFps}
                        options={[4, 8, 12, 15, 24]}
                        fmt={(n) => `${n} fps`}
                        onChange={(n) => save({ recordingFps: n })}
                      />
                      <Stepper
                        label="Delete the machine's copy after upload"
                        value={s.pruneAfterDays}
                        options={[0, 1, 3, 7, 30]}
                        fmt={(n) => (n === 0 ? "Never" : n === 1 ? "1 day" : `${n} days`)}
                        onChange={(n) => save({ pruneAfterDays: n })}
                      />
                    </Group>
                  </>
                )}
              </Section>
            </View>

            <View style={{ gap: 28 }}>
              <Section title="Google Drive and email">
                <Card>
                  <T v="label">Meeting screenshots in Drive</T>
                  <T v="sub">Screenshots go to a folder per meeting, named with date, time and title. You can move or rename the “CloudPilot” folder anywhere in My Drive.</T>
                  {google.data?.folderUrl ? (
                    <Btn icon="link" label="Open folder in Drive" onPress={() => void Linking.openURL(google.data!.folderUrl!)} />
                  ) : (
                    <T>
                      {!running
                        ? "Start the machine to open the folder from here. You can always open it in the Google Drive app."
                        : !google.data
                          ? (google.error ?? "Loading…")
                          : google.data.connected
                            ? "The folder appears after the next meeting is saved."
                            : "Connect Google below first."}
                    </T>
                  )}
                </Card>

                {!s ? (
                  <Empty text={notReady("connect Google or change where notes are emailed")} />
                ) : (
                  <Card>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <T v="label" style={{ flex: 1 }}>
                        Google Drive & Gmail
                      </T>
                      {google.data?.connected ? <Chip tone="ok" label="Connected" /> : <Chip label="Not connected" />}
                    </View>
                    <T v="sub">Your own OAuth client (Web application). Redirect URI:</T>
                    <T v="mono">{google.data?.redirectUri}</T>
                    <Field label="Client ID" value={gid} onChangeText={setGid} />
                    <Field label="Client secret" placeholder={s.google ? "Saved (unchanged)" : undefined} secureTextEntry value={gsec} onChangeText={setGsec} />
                    <View style={{ flexDirection: "row", gap: 8 }}>
                      <Btn style={{ flex: 1 }} kind="secondary" label="Save" disabled={!gid} onPress={() => save({ google: { clientId: gid.trim(), clientSecret: gsec.trim() || "••••" } })} />
                      {google.data?.connected ? (
                        <Btn style={{ flex: 1 }} kind="danger" label="Disconnect" onPress={() => run(async () => (await client!.googleDisconnect(), google.reload()))} />
                      ) : (
                        <Btn style={{ flex: 1 }} label="Connect" disabled={!s.google} onPress={() => run(async () => void Linking.openURL((await client!.googleConnect()).url))} />
                      )}
                    </View>
                    <Field
                      label="Email notes to"
                      placeholder={google.data?.email ?? "Your Google account"}
                      keyboardType="email-address"
                      defaultValue={s.emailTo ?? ""}
                      onEndEditing={(e) => e.nativeEvent.text !== (s.emailTo ?? "") && save({ emailTo: e.nativeEvent.text || undefined })}
                    />
                  </Card>
                )}
              </Section>

              <Section title="Notifications">
                {!s ? (
                  <Empty text={notReady("change notifications")} />
                ) : (
                  <>
                    <Group title="Phone notifications (ntfy)">
                      <Row
                        first
                        title="Send alerts to the ntfy app"
                        sub="Free, no account. Install “ntfy” from the Play Store, then tap Subscribe."
                        right={<Toggle value={s.ntfy.enabled} onChange={(v) => save({ ntfy: { ...s.ntfy, enabled: v } })} label="ntfy notifications" />}
                      />
                      {s.ntfy.topic ? <T v="mono">{s.ntfy.topic}</T> : null}
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 12 }}>
                        <Btn
                          style={{ flexGrow: 1 }}
                          small
                          label="Subscribe in ntfy"
                          disabled={!s.ntfy.topic}
                          onPress={() => void Linking.openURL(`ntfy://${new URL(s.ntfy.server).host}/${s.ntfy.topic}`).catch(() => Linking.openURL("https://play.google.com/store/apps/details?id=io.heckel.ntfy"))}
                        />
                        <Btn style={{ flexGrow: 1 }} small kind="secondary" label="Copy topic" disabled={!s.ntfy.topic} onPress={() => void Clipboard.setStringAsync(s.ntfy.topic ?? "")} />
                      </View>
                    </Group>

                    <Group title="Tell me when">
                      {(
                        [
                          ["joined", "Bot joined a meeting"],
                          ["waitingRoom", "Waiting to be admitted"],
                          ["finished", "Meeting finished + notes sent"],
                          ["aiActivity", "An AI started using the machine"],
                          ["machineOn", "Machine still on (every 2 hours)"],
                        ] as const
                      ).map(([k, label], i) => (
                        <Row key={k} first={i === 0} title={label} right={<Toggle value={s.notify[k]} onChange={(v) => save({ notify: { ...s.notify, [k]: v } })} label={label} />} />
                      ))}
                      <Row
                        title="Hide meeting titles in notifications"
                        sub="Notifications pass through ntfy.sh and Expo. When this is on, they only say what happened, not which meeting or command."
                        right={<Toggle value={s.privateNotifications} onChange={(v) => save({ privateNotifications: v })} label="Hide meeting titles in notifications" />}
                      />
                    </Group>
                  </>
                )}
              </Section>

              <Section title="This app">
                <Card>
                  <T v="label">Appearance</T>
                  <Seg
                    value={prefs.theme}
                    onChange={(theme) => setPrefs({ theme })}
                    options={[
                      { v: "system", label: "Auto" },
                      { v: "dark", label: "Dark" },
                      { v: "light", label: "Light" },
                      { v: "amoled", label: "AMOLED" },
                    ]}
                  />
                  <View style={{ flexDirection: "row", gap: 12 }} accessibilityRole="radiogroup">
                    {ACCENTS.map((a) => (
                      <Pressable
                        key={a.value}
                        accessibilityRole="radio"
                        accessibilityLabel={a.name}
                        accessibilityState={{ checked: prefs.accent === a.value }}
                        onPress={() => setPrefs({ accent: a.value })}
                        style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: a.value, borderWidth: 3, borderColor: prefs.accent === a.value ? c.text : c.surface }}
                      />
                    ))}
                  </View>
                </Card>

                <Group title="Security">
                  <Row first title="Fingerprint / face lock" sub="Ask on launch and after 5 min away" right={<Toggle value={prefs.biometricLock} onChange={(v) => setPrefs({ biometricLock: v })} label="Fingerprint lock" />} />
                  <Row title="Devices and access links" sub="See and revoke sessions" onPress={() => router.push("/ai")} />
                  <Row
                    title="Sign out of this phone"
                    onPress={() =>
                      Alert.alert("Sign out?", "To sign in again you'll need an authenticator code (and a new QR from Add a device if this phone was added with one).", [
                        { text: "Cancel", style: "cancel" },
                        { text: "Sign out", style: "destructive", onPress: () => void signOut() },
                      ])
                    }
                  />
                </Group>

                <AddDevice />

                <AppUpdates />
              </Section>
            </View>
          </Cols>
        </MaxWidth>
      </ScrollView>
    </KeyboardSafeArea>
  );
}
