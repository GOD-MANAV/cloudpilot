import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  formatUsd,
  parseUsd,
  ControlSettings,
  Meeting,
  MeetingInput,
  affordableHoursPerMonth,
  dHashFromGray9x8,
  detectPlatform,
  extractMeetingUrl,
  hammingHex,
  parseCalendar,
  parseIcs,
  parsePatch,
  randomDelayMs,
} from "./index.js";

describe("detectPlatform", () => {
  it.each([
    ["https://meet.google.com/abc-defg-hij", "meet"],
    ["https://us02web.zoom.us/j/123456789?pwd=x", "zoom"],
    ["https://teams.microsoft.com/l/meetup-join/19%3ameeting", "teams"],
    ["https://teams.live.com/meet/9876", "teams"],
    ["https://example.com/x", "other"],
    ["not a url", "other"],
  ])("%s → %s", (url, p) => expect(detectPlatform(url)).toBe(p));
});

describe("extractMeetingUrl", () => {
  it("finds a Meet link in prose", () => {
    expect(extractMeetingUrl("Join here: https://meet.google.com/abc-defg-hij. Thanks")).toBe(
      "https://meet.google.com/abc-defg-hij",
    );
  });
  it("finds a Zoom link and trims trailing punctuation", () => {
    expect(extractMeetingUrl("(https://example.zoom.us/j/9988?pwd=abc).")).toBe("https://example.zoom.us/j/9988?pwd=abc");
  });
  it("returns null when nothing matches", () => expect(extractMeetingUrl("lunch at 1")).toBeNull());
});

describe("randomDelayMs", () => {
  it("stays within bounds and handles swapped bounds", () => {
    expect(randomDelayMs(3, 8, () => 0)).toBe(180_000);
    expect(randomDelayMs(3, 8, () => 1)).toBe(480_000);
    expect(randomDelayMs(8, 3, () => 0.5)).toBe(330_000);
  });
});

describe("budget", () => {
  it("fits >100 h/month of the default size in an $8.33 budget", () => {
    const h = affordableHoursPerMonth("Standard_B2als_v2", 100 / 12);
    expect(h).toBeGreaterThan(100);
    expect(h).toBeLessThan(200);
  });
});

describe("perceptual hash", () => {
  const flat = Array.from({ length: 72 }, () => 128);
  const ramp = Array.from({ length: 72 }, (_, i) => 255 - (i % 9) * 20);
  it("is stable and detects change", () => {
    const a = dHashFromGray9x8(flat);
    const b = dHashFromGray9x8(ramp);
    expect(a).toBe("0000000000000000");
    expect(b).toBe("ffffffffffffffff");
    expect(hammingHex(a, a)).toBe(0);
    expect(hammingHex(a, b)).toBe(64);
  });
});

describe("parseIcs", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:evt-1",
    "SUMMARY:Operations Management\\, Lecture 7",
    "DTSTART:20261115T043000Z",
    "DTEND:20261115T060000Z",
    "DESCRIPTION:Join with Google Meet: https://meet.google.com/abc-defg-hij\\nOr dial",
    " in by phone",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:evt-2",
    "SUMMARY:Standup",
    "DTSTART;TZID=Asia/Kolkata:20261116T100000",
    "DTEND;TZID=Asia/Kolkata:20261116T101500",
    "LOCATION:https://teams.microsoft.com/l/meetup-join/19%3aabc",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  it("parses UTC + TZID events and extracts links", () => {
    const [a, b] = parseIcs(ics);
    expect(a!.title).toBe("Operations Management, Lecture 7");
    expect(a!.start.toISOString()).toBe("2026-11-15T04:30:00.000Z");
    expect(a!.meetingUrl).toBe("https://meet.google.com/abc-defg-hij");
    // 10:00 IST = 04:30 UTC
    expect(b!.start.toISOString()).toBe("2026-11-16T04:30:00.000Z");
    expect(b!.meetingUrl).toContain("teams.microsoft.com");
  });

  const cal = (...lines: string[]) => ["BEGIN:VCALENDAR", ...lines, "END:VCALENDAR"].join("\r\n");
  const week = { from: new Date("2026-12-07T00:00:00Z"), to: new Date("2026-12-21T00:00:00Z") };
  const starts = (text: string) => parseIcs(text, week).map((e) => e.start.toISOString()).sort();

  it("expands weekly classes, minus skipped, moved and cancelled dates", () => {
    const t = cal(
      "BEGIN:VEVENT", "UID:c", "SUMMARY:Class", "DTSTART;TZID=India Standard Time:20240902T100000", "DTEND;TZID=India Standard Time:20240902T110000",
      "RRULE:FREQ=WEEKLY;BYDAY=MO,WE", "EXDATE;TZID=India Standard Time:20261209T100000", "DESCRIPTION:https://zoom.us/j/1234",
      "BEGIN:VALARM", "DESCRIPTION:This is an event reminder", "END:VALARM", "END:VEVENT",
      "BEGIN:VEVENT", "UID:c", "SUMMARY:Class", "RECURRENCE-ID;TZID=India Standard Time:20261214T100000",
      "DTSTART;TZID=India Standard Time:20261215T150000", "DTEND;TZID=India Standard Time:20261215T160000", "END:VEVENT",
      "BEGIN:VEVENT", "UID:c", "RECURRENCE-ID;TZID=India Standard Time:20261216T100000", "STATUS:CANCELLED", "DTSTART;TZID=India Standard Time:20261216T100000", "END:VEVENT",
    );
    expect(starts(t)).toEqual(["2026-12-07T04:30:00.000Z", "2026-12-15T09:30:00.000Z"]);
    expect(parseIcs(t, week).find((e) => e.start.toISOString().startsWith("2026-12-07"))).toMatchObject({ meetingUrl: "https://zoom.us/j/1234", end: new Date("2026-12-07T05:30:00Z") });
  });

  it("expands monthly and yearly meetings", () => {
    const on = (start: string, rule: string) => starts(cal("BEGIN:VEVENT", "UID:m", `DTSTART:${start}T090000Z`, `RRULE:${rule}`, "END:VEVENT")).map((s) => s.slice(0, 10));
    expect(on("20260115", "FREQ=MONTHLY")).toEqual(["2026-12-15"]);
    expect(on("20260131", "FREQ=MONTHLY")).toEqual([]);
    expect(on("20260108", "FREQ=MONTHLY;BYDAY=2TU")).toEqual(["2026-12-08"]); // Google
    expect(on("20260113", "FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2")).toEqual(["2026-12-08"]); // Outlook
    expect(on("20260115", "FREQ=MONTHLY;BYMONTHDAY=-15")).toEqual(["2026-12-17"]);
    expect(on("20261115", "FREQ=MONTHLY;INTERVAL=2")).toEqual([]);
    expect(on("20261015", "FREQ=MONTHLY;COUNT=2")).toEqual([]);
    expect(on("20241210", "FREQ=YEARLY")).toEqual(["2026-12-10"]);
    const december = { from: new Date("2026-12-25T00:00:00Z"), to: new Date("2027-01-02T00:00:00Z") };
    const last = cal("BEGIN:VEVENT", "UID:l", "DTSTART:20260130T090000Z", "RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1", "END:VEVENT");
    expect(parseIcs(last, december).map((e) => e.start.toISOString().slice(0, 10))).toEqual(["2026-12-31"]);
  });

  it("respects INTERVAL, COUNT and UNTIL, and survives an unreadable entry", () => {
    const ev = (uid: string, start: string, rule: string) => ["BEGIN:VEVENT", `UID:${uid}`, `DTSTART:${start}`, `RRULE:${rule}`, "END:VEVENT"];
    expect(starts(cal(...ev("a", "20261201T090000Z", "FREQ=WEEKLY;INTERVAL=2")))).toEqual(["2026-12-15T09:00:00.000Z"]);
    expect(starts(cal(...ev("b", "20261206T090000Z", "FREQ=DAILY;COUNT=3")))).toEqual(["2026-12-07T09:00:00.000Z", "2026-12-08T09:00:00.000Z"]);
    expect(starts(cal(...ev("c", "20261207T090000Z", "FREQ=DAILY;UNTIL=20261208")))).toEqual(["2026-12-07T09:00:00.000Z", "2026-12-08T09:00:00.000Z"]);
    expect(starts(cal("BEGIN:VEVENT", "UID:x", "DTSTART;TZID=Nowhere Time:20261208T090000", "END:VEVENT", "BEGIN:VEVENT", "UID:y", "DTSTART:20261209T090000Z", "END:VEVENT"))).toEqual(["2026-12-09T09:00:00.000Z"]);
  });
});

describe("parseCalendar", () => {
  const week = { from: new Date("2026-12-07T00:00:00Z"), to: new Date("2026-12-21T00:00:00Z") };
  it("gives the calendar's name, each date's planned time, and what it couldn't read", () => {
    const c = parseCalendar(
      [
        "BEGIN:VCALENDAR", "X-WR-CALNAME;VALUE=TEXT:Classes\\, term 2",
        "BEGIN:VEVENT", "UID:s", "DTSTART:20261207T090000Z", "RRULE:FREQ=WEEKLY", "END:VEVENT",
        "BEGIN:VEVENT", "UID:s", "RECURRENCE-ID:20261214T090000Z", "DTSTART:20261215T150000Z", "END:VEVENT",
        "BEGIN:VEVENT", "UID:later", "DTSTART:20270301T090000Z", "END:VEVENT",
        "BEGIN:VEVENT", "UID:gone", "STATUS:CANCELLED", "DTSTART:20261208T090000Z", "END:VEVENT",
        "BEGIN:VEVENT", "UID:odd", "DTSTART;TZID=Nowhere Time:20261208T090000", "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
      week,
    );
    expect(c).toMatchObject({ name: "Classes, term 2", entries: 4, unreadable: new Set(["odd"]) });
    const slots = c.events.map((e) => [e.uid, e.slot, e.start.toISOString()]);
    expect(slots).toContainEqual(["s", "2026-12-07T09:00:00.000Z", "2026-12-07T09:00:00.000Z"]);
    expect(slots).toContainEqual(["s", "2026-12-14T09:00:00.000Z", "2026-12-15T15:00:00.000Z"]);
    expect(slots).toContainEqual(["later", null, "2027-03-01T09:00:00.000Z"]);
    expect(parseCalendar("BEGIN:VCALENDAR\nEND:VCALENDAR", week)).toMatchObject({ name: null, entries: 0 });
  });
});

describe("parsePatch", () => {
  it("keeps only the fields that were sent, and still checks them", () => {
    expect(parsePatch(ControlSettings, { cpu: "amd" })).toEqual({ cpu: "amd" });
    expect(parsePatch(MeetingInput, { autoJoin: false, nonsense: 1 })).toEqual({ autoJoin: false });
    expect(parsePatch(MeetingInput, {})).toEqual({});
    expect(() => parsePatch(ControlSettings, { maxRunHours: 99 })).toThrow(z.ZodError);
    expect(() => parsePatch(ControlSettings, undefined)).toThrow(z.ZodError);
  });
});

describe("MeetingInput", () => {
  it("still reads imported meetings stored before their calendar was remembered", () => {
    const old = { title: "x", url: "https://zoom.us/j/1", startAt: "2026-11-15T10:00:00Z", endAt: "2026-11-15T11:00:00Z", id: "ics_1", platform: "zoom", status: "scheduled", createdAt: "", source: "ics" };
    expect(Meeting.parse(old).ics).toBeNull();
  });
  it("applies sensible defaults", () => {
    const m = MeetingInput.parse({
      title: "Class",
      url: "https://meet.google.com/abc-defg-hij",
      startAt: "2026-11-15T10:00:00+05:30",
      endAt: "2026-11-15T11:00:00+05:30",
    });
    expect(m.presence).toBe("camera-off");
    expect(m.screenshots.randomMinMinutes).toBe(3);
    expect(m.delivery.keepOnVm).toBe(true);
  });
  it("rejects a pre-recorded-video presence mode", () => {
    expect(() =>
      MeetingInput.parse({
        title: "x",
        url: "https://meet.google.com/abc-defg-hij",
        startAt: "2026-11-15T10:00:00+05:30",
        endAt: "2026-11-15T11:00:00+05:30",
        presence: "recorded-video",
      }),
    ).toThrow();
  });
});

describe("money", () => {
  it("reads amounts the way people type them", () => {
    expect(["62.10", "$62.10", " 62 ", "1,062.50", "$1,000,000"].map(parseUsd)).toEqual([62.1, 62.1, 62, 1062.5, 1000000]);
    expect(["", "62,10", "-5", "abc", "1.2.3", "."].map(parseUsd)).toEqual([null, null, null, null, null, null]);
    expect([0, 0.004, 62.1].map(formatUsd)).toEqual(["$0.00", "<$0.01", "$62.10"]);
  });
});
