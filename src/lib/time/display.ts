/**
 * How the consoles print a moment for people (the Captivo consoles' shared
 * format): day, abbreviated month, year, 24-hour time and the zone's offset,
 * "3 Dec 2026, 10:06 GMT+3". The console is English only, so the locale is
 * fixed to en-GB whatever the browser's own language; the machine-readable
 * ISO value stays in <time dateTime>. Data, exports, APIs and logs keep their
 * own formats: this is display only.
 */
export const DISPLAY_LOCALE = "en-GB";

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
  return new Intl.DateTimeFormat(DISPLAY_LOCALE, timeZone ? { ...DISPLAY_MODES[mode], timeZone } : DISPLAY_MODES[mode]).format(d);
}
