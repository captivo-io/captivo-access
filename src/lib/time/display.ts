/**
 * How the consoles print a moment for people (the Captivo consoles' shared
 * format): day, abbreviated month, year, 24-hour time and the zone's offset,
 * "3 Dec 2026, 10:06 GMT+3". The console is English only, so the locale is
 * fixed to en-GB whatever the browser's own language; the machine-readable
 * ISO value stays in <time dateTime>. Data, exports, APIs and logs keep their
 * own formats: this is display only.
 */
export const DISPLAY_LOCALE = "en-GB";

// UTC itself is "GMT" in some runtimes and "GMT+0" in others (Node and Chrome
// differ). A page is written by both, so one form is kept.
const oneGmt = (s: string) => s.replace(/GMT[+-]0(?![\d:])/, "GMT");

export type DisplayMode = "datetime" | "time" | "date" | "short" | "shortdate" | "full";

const DAY: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" };
const HM: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };

export const DISPLAY_MODES: Record<DisplayMode, Intl.DateTimeFormatOptions> = {
  // "3 Dec 2026, 10:06 GMT+3"
  datetime: { ...DAY, ...HM, timeZoneName: "shortOffset" },
  // "10:06"
  time: HM,
  // "3 Dec 2026"
  date: DAY,
  // Compact, for table cells: "3 Dec, 10:06" (the cell's title carries the full value).
  short: { day: "numeric", month: "short", ...HM },
  // "3 Dec 2026"
  shortdate: DAY,
  // A single record, to the second: "3 Dec 2026, 10:06:07 GMT+3".
  full: { ...DAY, ...HM, second: "2-digit", timeZoneName: "shortOffset" },
};

/**
 * `at` in the console format. `timeZone` is the display zone (an IANA name);
 * null or undefined is the runtime's own zone (the browser's, client-side).
 */
export function formatDisplay(at: Date | string | number, mode: DisplayMode = "datetime", timeZone?: string | null): string {
  const d = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return oneGmt(new Intl.DateTimeFormat(DISPLAY_LOCALE, timeZone ? { ...DISPLAY_MODES[mode], timeZone } : DISPLAY_MODES[mode]).format(d));
}

/** The zone's offset at `at` in the console style: "GMT+3", "GMT-3:30"; UTC is "GMT". */
export function offsetName(timeZone: string | null | undefined, at: Date | number = Date.now()): string {
  const p = new Intl.DateTimeFormat(DISPLAY_LOCALE, timeZone ? { timeZone, timeZoneName: "shortOffset" } : { timeZoneName: "shortOffset" }).formatToParts(new Date(at));
  return oneGmt(p.find((x) => x.type === "timeZoneName")?.value ?? "GMT");
}

/** The zone's offset from UTC at `at`, in minutes (east positive). */
export function offsetMinutes(timeZone: string | null | undefined, at: Date | number = Date.now()): number {
  const m = /^GMT(?:([+-])(\d{1,2})(?::(\d{2}))?)?$/.exec(offsetName(timeZone, at));
  if (!m || !m[1]) return 0;
  const v = Number(m[2]) * 60 + Number(m[3] ?? 0);
  return m[1] === "-" ? -v : v;
}

/** A clock time with its offset, "14:30 GMT+3": for a moment shown without its date. */
export function formatClock(at: Date | string | number, timeZone?: string | null): string {
  const d = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return `${formatDisplay(d, "time", timeZone)} ${offsetName(timeZone, d)}`;
}

/**
 * A workspace-owned moment for mail and stored text: in the workspace's zone
 * with its offset, or, without a zone, in UTC labelled "UTC" (not "GMT+0").
 */
export function formatWorkspaceTime(at: Date | string | number, mode: DisplayMode, timeZone: string | null | undefined): string {
  if (timeZone && timeZone !== "UTC") return formatDisplay(at, mode, timeZone);
  return formatDisplay(at, mode, "UTC").replace(/GMT(?:\+0)?$/, "UTC");
}
