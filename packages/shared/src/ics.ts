import { extractMeetingUrl } from "./util.js";

export interface IcsEvent {
  uid: string;
  title: string;
  start: Date;
  end: Date;
  /** Meeting link found in LOCATION / URL / DESCRIPTION / X-GOOGLE-CONFERENCE, if any. */
  meetingUrl: string | null;
}

/** Unfold RFC 5545 folded lines (CRLF followed by space/tab). */
function unfold(text: string): string[] {
  return text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
}

function unescape(v: string): string {
  return v.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

/** Outlook names zones its own way. shortcut: common ones only; events in other such zones are skipped. */
const WINDOWS_ZONES: Record<string, string> = {
  "India Standard Time": "Asia/Kolkata",
  "Singapore Standard Time": "Asia/Singapore",
  "Arabian Standard Time": "Asia/Dubai",
  "GMT Standard Time": "Europe/London",
  "W. Europe Standard Time": "Europe/Berlin",
  "Romance Standard Time": "Europe/Paris",
  "Eastern Standard Time": "America/New_York",
  "Central Standard Time": "America/Chicago",
  "Pacific Standard Time": "America/Los_Angeles",
};

/**
 * Parse an ICS date value. Supports UTC ("...Z"), floating local time,
 * all-day (VALUE=DATE) and TZID parameters (resolved via Intl).
 */
export function parseIcsDate(value: string, params: Record<string, string>): Date {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value.trim());
  if (!m) throw new Error(`Bad ICS date: ${value}`);
  const [, y, mo, d, h = "0", mi = "0", s = "0", z] = m;
  const parts = [+y!, +mo! - 1, +d!, +h, +mi, +s] as const;
  if (z) return new Date(Date.UTC(...parts));
  if (!params["TZID"]) return new Date(...parts); // floating → local
  const tz = WINDOWS_ZONES[params["TZID"]] ?? params["TZID"];
  // Interpret wall-clock time in `tz`: guess as UTC, then correct by the zone offset.
  const guess = Date.UTC(...parts);
  const offset = tzOffsetMs(new Date(guess), tz);
  const first = guess - offset;
  // Re-check across DST boundaries.
  const offset2 = tzOffsetMs(new Date(first), tz);
  return new Date(guess - offset2);
}

function tzOffsetMs(date: Date, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p = Object.fromEntries(dtf.formatToParts(date).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
  return asUtc - date.getTime();
}

type Prop = { value: string; params: Record<string, string> };
const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const DAY_MS = 86_400_000;

/**
 * Start times of a repeating event up to `to`. Steps through calendar days in the event's
 * own time zone, so a 10:00 class stays at 10:00 across clock changes.
 * shortcut: daily and weekly rules only; monthly/yearly ones give just their first date.
 */
function occurrences(start: Prop, rrule: string, from: Date, to: Date): Date[] {
  const first = parseIcsDate(start.value, start.params);
  const r = Object.fromEntries(rrule.split(";").map((p) => p.split("=") as [string, string]));
  if (r.FREQ !== "DAILY" && r.FREQ !== "WEEKLY") return [first];
  const v = start.value.trim();
  const day0 = Date.UTC(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6, 8));
  const dow0 = new Date(day0).getUTCDay();
  const every = Math.max(1, Number(r.INTERVAL) || 1);
  const byDay = r.BYDAY ? r.BYDAY.split(",") : r.FREQ === "WEEKLY" ? [DAYS[dow0]!] : DAYS;
  const weekStart = Math.max(0, DAYS.indexOf(r.WKST ?? "MO"));
  const intoWeek = (dow0 - weekStart + 7) % 7;
  const until = r.UNTIL ? parseIcsDate(r.UNTIL, start.params).getTime() + (r.UNTIL.includes("T") ? 0 : DAY_MS - 1) : Infinity;
  const count = Number(r.COUNT) || Infinity;
  const out: Date[] = [];
  for (let i = 0, n = 0; n < count && day0 + i * DAY_MS <= to.getTime() + DAY_MS; i++) {
    const day = new Date(day0 + i * DAY_MS);
    const inStep = r.FREQ === "DAILY" ? i % every === 0 : Math.floor((i + intoWeek) / 7) % every === 0;
    if (!inStep || !byDay.includes(DAYS[day.getUTCDay()]!)) continue;
    n++;
    // Time zone maths is slow, so not for years of past dates.
    if (day.getTime() < from.getTime() - 2 * DAY_MS) continue;
    const at = parseIcsDate(day.toISOString().slice(0, 10).replace(/-/g, "") + v.slice(8), start.params);
    if (at.getTime() > until) break;
    out.push(at);
  }
  return out;
}

/**
 * Minimal, dependency-free VEVENT parser. With `window`, returns only events overlapping it,
 * with repeating events expanded (and their moved, skipped or cancelled dates respected).
 */
export function parseIcs(text: string, window?: { from: Date; to: Date }): IcsEvent[] {
  const events: IcsEvent[] = [];
  const replaced = new Set<string>(); // "uid|time" of occurrences that have their own entry
  const repeating: { event: IcsEvent; start: Prop; rrule: string; skip: Set<number> }[] = [];
  let cur: Record<string, Prop> | null = null;
  let exdates: Prop[] = [];
  let nested = 0; // inside VALARM, whose DESCRIPTION is not the event's
  for (const line of unfold(text)) {
    if (cur && line.startsWith("BEGIN:")) {
      nested++;
      continue;
    }
    if (nested) {
      if (line.startsWith("END:")) nested--;
      continue;
    }
    if (line === "BEGIN:VEVENT") {
      cur = {};
      exdates = [];
      continue;
    }
    if (line === "END:VEVENT") {
      // One entry we can't read (an unknown time zone, say) shouldn't lose the whole calendar.
      try {
        if (!cur?.DTSTART) throw new Error("no start");
        const start = parseIcsDate(cur.DTSTART.value, cur.DTSTART.params);
        const end = cur.DTEND ? parseIcsDate(cur.DTEND.value, cur.DTEND.params) : new Date(start.getTime() + 3600_000);
        const haystack = ["X-GOOGLE-CONFERENCE", "URL", "LOCATION", "DESCRIPTION"]
          .map((k) => (cur![k] ? unescape(cur![k]!.value) : ""))
          .join("\n");
        const event: IcsEvent = {
          uid: cur.UID?.value ?? `${start.toISOString()}-${cur.SUMMARY?.value ?? ""}`,
          title: cur.SUMMARY ? unescape(cur.SUMMARY.value) : "(untitled)",
          start,
          end,
          meetingUrl: extractMeetingUrl(haystack),
        };
        const id = cur["RECURRENCE-ID"];
        if (id) replaced.add(`${event.uid}|${parseIcsDate(id.value, id.params).getTime()}`);
        if (cur.STATUS?.value !== "CANCELLED") {
          if (window && cur.RRULE) {
            const skip = new Set(exdates.flatMap((x) => x.value.split(",").map((d) => parseIcsDate(d, x.params).getTime())));
            repeating.push({ event, start: cur.DTSTART, rrule: cur.RRULE.value, skip });
          } else events.push(event);
        }
      } catch {
        /* skip it */
      }
      cur = null;
      continue;
    }
    if (!cur) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const [name, ...rawParams] = line.slice(0, idx).split(";");
    const params: Record<string, string> = {};
    for (const p of rawParams) {
      const [k, v] = p.split("=");
      if (k && v) params[k.toUpperCase()] = v.replace(/^"|"$/g, "");
    }
    const prop = { value: line.slice(idx + 1), params };
    if (name!.toUpperCase() === "EXDATE") exdates.push(prop); // may appear many times
    else cur[name!.toUpperCase()] = prop;
  }
  if (!window) return events;
  for (const { event, start, rrule, skip } of repeating) {
    const length = event.end.getTime() - event.start.getTime();
    for (const at of occurrences(start, rrule, new Date(window.from.getTime() - length), window.to))
      if (!skip.has(at.getTime()) && !replaced.has(`${event.uid}|${at.getTime()}`))
        events.push({ ...event, start: at, end: new Date(at.getTime() + length) });
  }
  return events.filter((e) => e.end >= window.from && e.start <= window.to);
}
