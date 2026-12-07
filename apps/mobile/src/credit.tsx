import { formatUsd, parseUsd, type CostMonth } from "@cloudpilot/shared";
import { useState } from "react";
import { Alert, Linking, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { useAction, usePoll } from "./hooks";
import { useSession } from "./session";
import { Btn, Card, F, T } from "./ui";

const BALANCE_PAGE = "https://www.microsoftazuresponsorships.com/Balance";
const utc = (date: string, o: Intl.DateTimeFormatOptions) => new Date(date).toLocaleDateString([], { timeZone: "UTC", ...o });
const monthName = (m: string) => utc(`${m}-01`, { month: "long", year: "numeric" });
const hoursOn = (h: number) => (h < 0.05 ? "Off, only the disk" : `Machine on ${h.toFixed(1)} h`);

function Line({ title, sub, usd, strong }: { title: string; sub?: string; usd: number; strong?: boolean }) {
  const { c } = useSession();
  const font = { fontFamily: strong ? F.semi : F.body };
  return (
    <View accessible style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border }}>
      <View style={{ flex: 1 }}>
        <T style={font}>{title}</T>
        {sub ? <T v="sub">{sub}</T> : null}
      </View>
      <T style={font}>{formatUsd(usd)}</T>
    </View>
  );
}

/** The months scroll inside their own box, and older ones load only when you get there. */
function History() {
  const { client } = useSession();
  const current = usePoll(() => client!.costs(), 60_000);
  const [older, setOlder] = useState<CostMonth[]>([]);
  const { busy, run } = useAction();
  const months = current.data ? [current.data, ...older.filter((m) => m.month < current.data!.month)] : [];
  const next = months.at(-1)?.earlier;
  const more = () => {
    if (next && !busy) void run(async () => {
      const m = await client!.costs(next);
      setOlder((o) => [...o.filter((x) => x.month !== m.month), m]);
    });
  };
  if (!current.data) return <T v="sub">{current.error ?? "Loading…"}</T>;
  return (
    <ScrollView
      nestedScrollEnabled
      style={{ maxHeight: 340 }}
      scrollEventThrottle={200}
      onScroll={({ nativeEvent: e }) => e.contentOffset.y > 0 && e.contentOffset.y + e.layoutMeasurement.height > e.contentSize.height - 40 && more()}
    >
      {months.map((m) => (
        <View key={m.month}>
          <Line strong title={monthName(m.month)} sub={`Machine on ${m.hours.toFixed(1)} h in all`} usd={m.usd} />
          {m.days.map((d) => (
            <Line key={d.date} title={utc(d.date, { weekday: "short", day: "numeric", month: "short" })} sub={hoursOn(d.hours)} usd={d.usd} />
          ))}
          {m.undatedUsd >= 0.005 && <Line title="Before daily history began" usd={m.undatedUsd} />}
        </View>
      ))}
      {next ? <Btn small kind="secondary" label={`Show ${monthName(next)}`} busy={busy} onPress={more} /> : <T v="sub" style={{ textAlign: "center", paddingVertical: 10 }}>That's everything</T>}
    </ScrollView>
  );
}

/** Settings → Azure credit: what's left, and what it went on. */
export function CreditCard() {
  const { client, c } = useSession();
  const credit = usePoll(() => client!.credit(), 60_000);
  const { busy, run } = useAction();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const left = credit.data?.leftUsd ?? null;
  const save = () => {
    const usd = parseUsd(text);
    if (usd === null) return Alert.alert("That isn't an amount", "Type it like 62.10");
    void run(async () => {
      await client!.setCredit(usd);
      await credit.reload();
      setEditing(false);
      setText("");
    });
  };
  return (
    <Card>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View style={{ flex: 1 }}>
          <T v="label">Azure credit left</T>
          <T v="h1">{left !== null ? formatUsd(left) : "—"}</T>
        </View>
        <Btn small kind="secondary" label={open ? "History ▴" : "History ▾"} a11y={open ? "Hide the history" : "Show what the money was used for"} onPress={() => setOpen(!open)} />
      </View>
      {open && <History />}
      {!credit.data ? (
        <T v="sub">{credit.error ? `Couldn't load it: ${credit.error}` : "Loading…"}</T>
      ) : left === null || editing ? (
        <>
          <T v="sub">Microsoft doesn't let apps read a student balance. Open its page, then type the amount left here. CloudPilot counts down from there.</T>
          <Btn small kind="secondary" label="Open Microsoft's balance page" onPress={() => void Linking.openURL(BALANCE_PAGE)} />
          <TextInput
            accessibilityLabel="Credit left, in dollars"
            placeholder="Credit left in dollars, like 62.10"
            placeholderTextColor={c.textSubtle}
            keyboardType="decimal-pad"
            value={text}
            onChangeText={setText}
            onSubmitEditing={save}
            style={{ minHeight: 48, borderRadius: 14, borderWidth: 1, borderColor: c.borderStrong, color: c.text, paddingHorizontal: 12, fontFamily: F.medium }}
          />
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Btn small label="Save" busy={busy} onPress={save} />
            {editing && <Btn small kind="secondary" label="Cancel" onPress={() => setEditing(false)} />}
          </View>
        </>
      ) : (
        <>
          <T v="sub">
            Estimate, updated every 5 minutes. It counts what CloudPilot costs since {new Date(credit.data.setAt!).toLocaleDateString([], { day: "numeric", month: "short" })}, not other things in your Azure account.
          </T>
          <Btn small kind="secondary" label="Correct the amount" onPress={() => setEditing(true)} />
        </>
      )}
    </Card>
  );
}
