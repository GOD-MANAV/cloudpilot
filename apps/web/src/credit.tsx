import { formatUsd, parseUsd, type CostMonth } from "@cloudpilot/shared";
import { useState } from "react";
import { useAction, useApi, usePoll } from "./api";

const utc = (date: string, o: Intl.DateTimeFormatOptions) => new Date(date).toLocaleDateString([], { timeZone: "UTC", ...o });
const monthName = (m: string) => utc(`${m}-01`, { month: "long", year: "numeric" });
const hoursOn = (h: number) => (h < 0.05 ? "Off, only the disk" : `Machine on ${h.toFixed(1)} h`);

function Line({ title, sub, usd, strong }: { title: string; sub?: string; usd: number; strong?: boolean }) {
  return (
    <div style={{ display: "flex", gap: 12, alignItems: "center", padding: "8px 0", borderTop: "1px solid var(--surface2)", fontWeight: strong ? 600 : 400 }}>
      <span style={{ flex: 1 }}>{title}</span>
      {sub && <span className="sub">{sub}</span>}
      <span style={{ minWidth: 60, textAlign: "right" }}>{formatUsd(usd)}</span>
    </div>
  );
}

/** The months scroll inside their own box, and older ones load only when you get there. */
function History() {
  const { client } = useApi();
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
  if (!current.data) return <span className="sub">{current.error ?? "Loading…"}</span>;
  return (
    <div
      tabIndex={0}
      role="region"
      aria-label="What the money was used for"
      style={{ maxHeight: 340, overflowY: "auto", paddingRight: 8 }}
      onScroll={({ currentTarget: e }) => e.scrollTop > 0 && e.scrollTop + e.clientHeight > e.scrollHeight - 40 && more()}
    >
      {months.map((m) => (
        <div key={m.month}>
          <Line strong title={monthName(m.month)} sub={`Machine on ${m.hours.toFixed(1)} h in all`} usd={m.usd} />
          {m.days.map((d) => (
            <Line key={d.date} title={utc(d.date, { weekday: "short", day: "numeric", month: "short" })} sub={hoursOn(d.hours)} usd={d.usd} />
          ))}
          {m.undatedUsd >= 0.005 && <Line title="Before daily history began" usd={m.undatedUsd} />}
        </div>
      ))}
      {next ? (
        <button className="btn btn-secondary btn-sm" disabled={busy} onClick={more}>
          Show {monthName(next)}
        </button>
      ) : (
        <span className="sub">That's everything</span>
      )}
    </div>
  );
}

/** Settings → Azure credit: what's left, and what it went on. */
export function CreditCard() {
  const { client, toast } = useApi();
  const credit = usePoll(() => client!.credit(), 60_000);
  const { busy, run } = useAction();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const left = credit.data?.leftUsd ?? null;
  return (
    <section className="card">
      <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
        <div style={{ flex: 1 }}>
          <h2>Azure credit left</h2>
          <div className="big">{left !== null ? formatUsd(left) : "—"}</div>
        </div>
        <button className="btn btn-secondary btn-sm" aria-expanded={open} onClick={() => setOpen(!open)}>
          History {open ? "▴" : "▾"}
        </button>
      </div>
      {open && <History />}
      {!credit.data ? (
        <span className="sub">{credit.error ? `Couldn't load it: ${credit.error}` : "Loading…"}</span>
      ) : left === null || editing ? (
        <form
          style={{ display: "grid", gap: 10 }}
          onSubmit={(e) => {
            e.preventDefault();
            const usd = parseUsd(String(new FormData(e.currentTarget).get("left")));
            if (usd === null) return toast("Type the amount like 62.10");
            void run(async () => {
              await client!.setCredit(usd);
              credit.reload();
              setEditing(false);
            }, "Saved");
          }}
        >
          <span className="sub">
            Microsoft doesn't let apps read a student balance. Open{" "}
            <a href="https://www.microsoftazuresponsorships.com/Balance" target="_blank" rel="noopener noreferrer">
              its balance page
            </a>
            , then type the amount left here. CloudPilot counts down from there.
          </span>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <label className="field">
              <span>Credit left, in dollars</span>
              <input name="left" inputMode="decimal" placeholder="62.10" required />
            </label>
            <button className="btn btn-primary" disabled={busy}>
              Save
            </button>
            {editing && (
              <button type="button" className="btn btn-secondary" onClick={() => setEditing(false)}>
                Cancel
              </button>
            )}
          </div>
        </form>
      ) : (
        <>
          <span className="sub">
            Estimate, updated every 5 minutes. It counts what CloudPilot costs since {new Date(credit.data.setAt!).toLocaleDateString([], { day: "numeric", month: "short" })}, not other things in your Azure account.
          </span>
          <button className="btn btn-secondary btn-sm" style={{ alignSelf: "flex-start" }} onClick={() => setEditing(true)}>
            Correct the amount
          </button>
        </>
      )}
    </section>
  );
}
