import { NEVER_EXPIRES_HOURS, type AccessTokenInfo, type ActivityEntry, type ActivityEvent, type TokenScope } from "@cloudpilot/shared";
import * as Clipboard from "expo-clipboard";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Alert, Pressable, ScrollView, Share, TextInput, View } from "react-native";
import { useAction, usePoll } from "../../src/hooks";
import { Cols, MaxWidth } from "../../src/layout";
import { useSession } from "../../src/session";
import { Btn, Card, Chip, Empty, F, Icon, KeyboardSafeArea, Seg, T } from "../../src/ui";

const SCOPES: { id: TokenScope; label: string }[] = [
  { id: "mcp", label: "MCP tools" },
  { id: "terminal", label: "Terminal" },
  { id: "files", label: "Files" },
  { id: "view", label: "Watch desktop" },
  { id: "machine", label: "Start/stop" },
];

const left = (iso: string) => {
  const h = (Date.parse(iso) - Date.now()) / 3600_000;
  if (h > 24 * 365 * 5) return "until revoked";
  return h >= 48 ? `${Math.round(h / 24)} days left` : h >= 1 ? `${Math.round(h)} h left` : `${Math.max(0, Math.round(h * 60))} min left`;
};

/** Live feed of what AI clients are doing on the machine, with stop / pause controls. */
function ActivityFeed() {
  const { client, c } = useSession();
  const [entries, setEntries] = useState<ActivityEntry[]>([]);
  const [paused, setPaused] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  /** Live updates flowing (websocket open). */
  const [connected, setConnected] = useState(false);
  /** The machine answered at least once (so it's on, even if live updates dropped). */
  const [reachable, setReachable] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { busy, run } = useAction();

  useFocusEffect(
    useCallback(() => {
      if (!client) return;
      let ws: WebSocket | null = null;
      let alive = true;
      let retry: ReturnType<typeof setTimeout> | null = null;
      const connect = async () => {
        try {
          const first = await client.activity();
          if (!alive) return;
          setReachable(true);
          setEntries(first.entries);
          setPaused(first.pausedUntil);
          ws = new WebSocket(await client.agentLink("/activity/stream", true));
          ws.onopen = () => setConnected(true);
          ws.onclose = () => {
            setConnected(false);
            // Live updates drop when the phone sleeps or the network blips: reconnect.
            if (alive) retry = setTimeout(() => void connect(), 5000);
          };
          ws.onmessage = (e) => {
            const ev = JSON.parse(String(e.data)) as ActivityEvent;
            setEntries((cur) => {
              if (ev.type === "start") return [ev.entry, ...cur].slice(0, 200);
              if (ev.type === "end") return cur.map((x) => (x.id === ev.entry.id ? ev.entry : x));
              if (ev.type === "output") return cur.map((x) => (x.id === ev.id ? { ...x, output: (x.output + ev.chunk).slice(-8000) } : x));
              return cur;
            });
            if (ev.type === "pause") setPaused(ev.pausedUntil);
          };
        } catch {
          if (!alive) return;
          setConnected(false);
          setReachable(false);
          retry = setTimeout(() => void connect(), 15000);
        }
      };
      void connect();
      return () => {
        alive = false;
        if (retry) clearTimeout(retry);
        ws?.close();
      };
    }, [client]),
  );
  const running = entries.filter((e) => e.status === "running").length;

  const tone = (s: ActivityEntry["status"]) => (s === "running" ? "accent" : s === "ok" ? "ok" : s === "blocked" || s === "killed" ? "warn" : "danger");

  return (
    <Card>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <T v="h3">Live activity</T>
        <Chip tone={connected ? "ok" : reachable ? "warn" : "neutral"} label={connected ? "Live" : reachable ? "Reconnecting…" : "Machine off"} />
      </View>
      <T v="sub">Every command an AI runs here, as it happens. Stop one, pause all AI access, or jump into the terminal or desktop.</T>
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        {paused ? (
          <Btn small label="Resume AI access" icon="power" busy={busy} onPress={() => run(async () => (await client!.pauseAi(0), setPaused(null)))} />
        ) : (
          <Btn
            small
            kind="danger"
            label="Pause AI access"
            disabled={!reachable}
            onPress={() =>
              Alert.alert("Pause AI access?", "Running AI commands are stopped and new ones are refused.", [
                { text: "Cancel", style: "cancel" },
                { text: "30 min", onPress: () => run(() => client!.pauseAi(30)) },
                { text: "Until I resume", style: "destructive", onPress: () => run(() => client!.pauseAi(24 * 60)) },
              ])
            }
          />
        )}
        <Btn small kind="secondary" icon="terminal" label="Terminal" disabled={!reachable} onPress={() => router.push("/terminal")} />
        <Btn small kind="secondary" icon="monitor" label="Desktop" disabled={!reachable} onPress={() => router.push("/desktop")} />
      </View>
      {paused && <Chip tone="warn" label={`AI access paused until ${new Date(paused).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`} />}
      {entries.length === 0 ? (
        <Empty text={reachable ? "Nothing yet. When Claude or another AI uses the machine, it shows up here live." : "Start the machine to watch AI activity."} />
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
          style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 12, borderRadius: 14, backgroundColor: c.surface2 }}
        >
          <View style={{ flex: 1 }}>
            <T style={{ fontFamily: F.semi }}>
              {entries.length} command{entries.length === 1 ? "" : "s"}
              {running ? ` · ${running} running` : ""}
            </T>
            {!expanded && (
              <T v="mono" numberOfLines={1} style={{ fontSize: 12 }}>
                {entries[0]!.tool === "run_command" ? `$ ${entries[0]!.summary}` : `${entries[0]!.tool}: ${entries[0]!.summary}`}
              </T>
            )}
          </View>
          <T v="sub">{expanded ? "Hide" : "Show"}</T>
        </Pressable>
      )}
      {expanded && entries.length > 0 && (
      <ScrollView style={{ height: 460, borderRadius: 14, borderWidth: 1, borderColor: c.border }} contentContainerStyle={{ padding: 10, gap: 10 }} nestedScrollEnabled>
      {entries.slice(0, 100).map((e) => (
        <Pressable key={e.id} onPress={() => setOpen(open === e.id ? null : e.id)} accessibilityRole="button" style={{ borderTopWidth: 1, borderTopColor: c.surface2, paddingTop: 10, gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Chip tone={tone(e.status)} label={e.status === "running" ? "Running" : e.status} />
            <T v="sub" style={{ flex: 1 }} numberOfLines={1}>
              {e.actor} · {new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
            </T>
            {e.status === "running" && <Btn small kind="danger" label="Stop" onPress={() => run(() => client!.killActivity(e.id))} />}
          </View>
          <T v="mono" color={c.text} numberOfLines={open === e.id ? undefined : 2}>
            {e.tool === "run_command" ? `$ ${e.summary}` : `${e.tool}: ${e.summary}`}
          </T>
          {(open === e.id || e.status === "running") && e.output ? (
            <ScrollView style={{ maxHeight: 220, backgroundColor: "#05070f", borderRadius: 12, padding: 10 }} nestedScrollEnabled>
              <T v="mono" color="#C3C9DA" style={{ fontSize: 11 }}>
                {e.output.slice(-3000)}
              </T>
            </ScrollView>
          ) : null}
        </Pressable>
      ))}
      </ScrollView>
      )}
    </Card>
  );
}

export default function Ai() {
  const { client, c, session } = useSession();
  const tokens = usePoll(() => client!.listTokens(), 30_000);
  const vm = usePoll(() => client!.vmStatus(), 60_000);
  const { busy, run } = useAction();
  const [label, setLabel] = useState("Claude Code");
  const [scopes, setScopes] = useState<TokenScope[]>(["mcp"]);
  const [ttl, setTtl] = useState<"1" | "24" | "168" | "custom">("24");
  const [customUnit, setCustomUnit] = useState<"hours" | "days" | "never">("days");
  const [customN, setCustomN] = useState("");
  const ttlHours: number | null =
    ttl !== "custom"
      ? Number(ttl)
      : customUnit === "never"
        ? NEVER_EXPIRES_HOURS
        : Number(customN) >= 1
          ? Math.min(NEVER_EXPIRES_HOURS, Number(customN) * (customUnit === "days" ? 24 : 1))
          : null;
  const [created, setCreated] = useState<string | null>(null);
  const [createdCanStart, setCreatedCanStart] = useState(false);

  const fqdn = vm.data?.fqdn ?? "<your-machine>.cloudapp.azure.com";
  const cmd = created ? `claude mcp add --transport http cloudpilot https://${fqdn}/mcp --header "Authorization: Bearer ${created}"` : "";
  // A stopped machine can't answer MCP, so starting goes through the always-on control service.
  const startCmd = created ? `curl -sS -X POST ${session?.controlUrl}/vm/start -H "Authorization: Bearer ${created}" -H "Content-Type: application/json" -d "{}"` : "";
  const active = (tokens.data ?? []).filter((t: AccessTokenInfo) => !t.revoked && Date.parse(t.expiresAt) > Date.now());
  const devices = active.filter((t) => t.id.startsWith("dev_"));
  const links = active.filter((t) => !t.id.startsWith("dev_"));

  // An AI uses Start/stop through the MCP tools, so a link never gets Start/stop alone.
  const toggleScope = (id: TokenScope) =>
    setScopes(
      scopes.includes(id)
        ? scopes.filter((x) => x !== id && !(id === "mcp" && x === "machine"))
        : [...new Set<TokenScope>([...scopes, id, ...(id === "machine" ? (["mcp"] as const) : [])])],
    );

  const tokenRow = (t: AccessTokenInfo) => (
    <View key={t.id} style={{ flexDirection: "row", alignItems: "center", gap: 10, borderTopWidth: 1, borderTopColor: c.surface2, paddingTop: 10 }}>
      <View style={{ flex: 1 }}>
        <T style={{ fontFamily: F.semi }}>{t.label}</T>
        <T v="sub">
          {t.scopes.join(", ")} · {left(t.expiresAt)} · {t.lastUsedAt ? `used ${new Date(t.lastUsedAt).toLocaleString()}` : "never used"}
        </T>
      </View>
      <Btn small kind="danger" label="Revoke" onPress={() => run(async () => (await client!.revokeToken(t.id), tokens.reload()))} />
    </View>
  );

  return (
    <KeyboardSafeArea>
      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
        <MaxWidth>
          <T v="h1">AI access</T>
          <Cols>
            <ActivityFeed />
            <View style={{ gap: 14 }}>
              <Card>
                <T v="h3">New access link</T>
                <TextInput
                  value={label}
                  onChangeText={setLabel}
                  accessibilityLabel="Name"
                  style={{ height: 48, borderRadius: 14, borderWidth: 1, borderColor: c.borderStrong, color: c.text, paddingHorizontal: 12, fontFamily: F.medium }}
                />
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {SCOPES.map((s) => {
                    const on = scopes.includes(s.id);
                    return <Btn key={s.id} small kind={on ? "primary" : "secondary"} label={s.label} onPress={() => toggleScope(s.id)} />;
                  })}
                </View>
                {scopes.includes("machine") && <T v="sub">Start/stop needs MCP tools, so both are on.</T>}
                <Seg
                  value={ttl}
                  onChange={setTtl}
                  options={[
                    { v: "1", label: "1 h" },
                    { v: "24", label: "1 day" },
                    { v: "168", label: "7 days" },
                    { v: "custom", label: "Custom" },
                  ]}
                />
                {ttl === "custom" && (
                  <View style={{ gap: 8 }}>
                    <Seg
                      value={customUnit}
                      onChange={setCustomUnit}
                      options={[
                        { v: "hours", label: "Hours" },
                        { v: "days", label: "Days" },
                        { v: "never", label: "Until I revoke" },
                      ]}
                    />
                    {customUnit !== "never" ? (
                      <TextInput
                        value={customN}
                        onChangeText={(t) => setCustomN(t.replace(/[^0-9]/g, "").slice(0, 4))}
                        keyboardType="number-pad"
                        placeholder={customUnit === "days" ? "Number of days (1–3650)" : "Number of hours"}
                        placeholderTextColor={c.textSubtle}
                        style={{ height: 48, borderRadius: 14, borderWidth: 1, borderColor: c.borderStrong, color: c.text, paddingHorizontal: 12, fontFamily: F.medium }}
                      />
                    ) : (
                      <T v="sub">Works until you tap Revoke. Anyone with the link has these permissions, so revoke it when you're done.</T>
                    )}
                  </View>
                )}
                <Btn
                  label="Create link"
                  busy={busy}
                  disabled={!scopes.length || !label.trim() || ttlHours === null}
                  onPress={() => run(async () => (setCreated((await client!.createToken({ label: label.trim(), scopes, ttlHours: ttlHours! })).token), setCreatedCanStart(scopes.includes("machine")), tokens.reload()))}
                />
                {created && (
                  <View style={{ gap: 8, backgroundColor: c.bg, borderRadius: 14, padding: 12 }}>
                    <T v="label">Shown once</T>
                    <T v="mono">{cmd}</T>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                      <Btn style={{ flexGrow: 1 }} small kind="secondary" icon="copy" label="Copy command" onPress={() => void Clipboard.setStringAsync(cmd)} />
                      <Btn style={{ flexGrow: 1 }} small kind="secondary" icon="link" label="Share URL" onPress={() => void Share.share({ message: `https://${fqdn}/mcp/${created}` })} />
                    </View>
                    {createdCanStart && (
                      <>
                        <T v="sub">The AI can stop the machine by itself. To let it start one that's off, also paste this command into its chat:</T>
                        <Btn small kind="secondary" icon="power" label="Copy start command" onPress={() => void Clipboard.setStringAsync(startCmd)} />
                      </>
                    )}
                  </View>
                )}
              </Card>
              <Card>
                <T v="h3">Access links · {links.length}</T>
                {links.length ? links.map(tokenRow) : <T v="sub">No active links.</T>}
              </Card>
              <Card>
                <T v="h3">Signed-in devices · {devices.length}</T>
                {devices.map(tokenRow)}
              </Card>
            </View>
          </Cols>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="key" size={16} color={c.textSubtle} />
            <T v="sub" style={{ flex: 1 }}>
              Links are signed and expire on their own. Revoking takes effect on the machine within 30 seconds.
            </T>
          </View>
        </MaxWidth>
      </ScrollView>
    </KeyboardSafeArea>
  );
}
