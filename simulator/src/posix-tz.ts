/**
 * Minimal POSIX TZ parser supporting IEEE Std 1003.1-2024 Chapter 8 TZ strings
 * as referenced by docs/DEVICES.md §8.4 (e.g. "UTC0", "CET-1CEST,M3.5.0,M10.5.0/3",
 * "EST5EDT,M3.2.0,M11.1.0", "J120/02:00:00", numeric day-of-year).
 *
 * Sign convention: POSIX offsets are inverted relative to ISO 8601!
 *   "UTC0"  -> UTC+0 (offsetSeconds = 0)
 *   "EST5"  -> UTC-5 (offsetSeconds = -18000)
 *   "CET-1" -> UTC+1 (offsetSeconds = +3600)
 */

interface TzRule {
  kind: "M" | "J" | "D";
  month?: number; // 1..12
  week?: number; // 1..5 (5 = last)
  dow?: number; // 0=Sun..6=Sat
  day?: number; // 1..365 for J, 0..365 for D
  seconds: number; // local wall-clock seconds since midnight
}

export interface ParsedPosixTz {
  stdName: string;
  stdOffsetSec: number; // east of UTC (positive = ahead of UTC)
  dstName?: string;
  dstOffsetSec?: number; // east of UTC
  start?: TzRule;
  end?: TzRule;
}

const OFFSET_RE = /^([+-]?)(?:(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?)$/;
const TZ_NAME_RE = /^(?:<([^>]+)>|([A-Za-z]{3,}))/;

function parseName(input: string, pos: number): { name: string; next: number } | null {
  const m = TZ_NAME_RE.exec(input.slice(pos));
  if (!m) return null;
  const name = m[1] ?? m[2] ?? "";
  if (name.length === 0) return null;
  return { name, next: pos + m[0].length };
}

function parseOffsetSeconds(input: string, pos: number): { offsetSec: number; next: number } | null {
  const rest = input.slice(pos);
  const m = /^([+-]?)(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?/.exec(rest);
  if (!m) return null;
  const sign = m[1] === "-" ? -1 : 1;
  const hours = Number(m[2]);
  const minutes = m[3] ? Number(m[3]) : 0;
  const seconds = m[4] ? Number(m[4]) : 0;
  if (hours > 24 || minutes > 59 || seconds > 59) return null;
  // POSIX sign is reversed relative to east-of-UTC.
  const posixSec = sign * (hours * 3600 + minutes * 60 + seconds);
  return { offsetSec: -posixSec, next: pos + m[0].length };
}

function parseTimeSeconds(input: string): number | null {
  const m = OFFSET_RE.exec(input);
  if (!m) return null;
  const sign = m[1] === "-" ? -1 : 1;
  const hours = Number(m[2]);
  const minutes = m[3] ? Number(m[3]) : 0;
  const seconds = m[4] ? Number(m[4]) : 0;
  if (hours > 167 || minutes > 59 || seconds > 59) return null;
  return sign * (hours * 3600 + minutes * 60 + seconds);
}

function parseRule(part: string): TzRule | null {
  const [datePart, timePart] = part.split("/");
  if (!datePart) return null;
  const seconds = timePart !== undefined ? parseTimeSeconds(timePart) : 2 * 3600;
  if (seconds === null) return null;

  if (datePart.startsWith("M")) {
    const m = /^M(\d{1,2})\.(\d)\.(\d)$/.exec(datePart);
    if (!m) return null;
    const month = Number(m[1]);
    const week = Number(m[2]);
    const dow = Number(m[3]);
    if (month < 1 || month > 12 || week < 1 || week > 5 || dow < 0 || dow > 6) return null;
    return { kind: "M", month, week, dow, seconds };
  }
  if (datePart.startsWith("J")) {
    const m = /^J(\d{1,3})$/.exec(datePart);
    if (!m) return null;
    const day = Number(m[1]);
    if (day < 1 || day > 365) return null;
    return { kind: "J", day, seconds };
  }
  const m = /^(\d{1,3})$/.exec(datePart);
  if (!m) return null;
  const day = Number(m[1]);
  if (day < 0 || day > 365) return null;
  return { kind: "D", day, seconds };
}

export function parsePosixTz(tz: string): ParsedPosixTz | null {
  if (tz.length < 3 || tz.length > 64) return null;
  const stdName = parseName(tz, 0);
  if (!stdName) return null;
  const stdOff = parseOffsetSeconds(tz, stdName.next);
  if (!stdOff) return null;

  if (stdOff.next === tz.length) {
    return { stdName: stdName.name, stdOffsetSec: stdOff.offsetSec };
  }

  const dstName = parseName(tz, stdOff.next);
  if (!dstName) return null;
  let pos = dstName.next;
  let dstOffsetSec = stdOff.offsetSec + 3600;
  if (pos < tz.length && tz[pos] !== ",") {
    const dstOff = parseOffsetSeconds(tz, pos);
    if (!dstOff) return null;
    dstOffsetSec = dstOff.offsetSec;
    pos = dstOff.next;
  }

  if (pos === tz.length) {
    return null; // DST specified without transition rules is not supported cleanly
  }
  if (tz[pos] !== ",") return null;
  const parts = tz.slice(pos + 1).split(",");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const start = parseRule(parts[0]);
  const end = parseRule(parts[1]);
  if (!start || !end) return null;

  return {
    stdName: stdName.name,
    stdOffsetSec: stdOff.offsetSec,
    dstName: dstName.name,
    dstOffsetSec,
    start,
    end,
  };
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function ruleDayUtcMidnightMs(year: number, rule: TzRule): number {
  if (rule.kind === "D") {
    return Date.UTC(year, 0, 1 + (rule.day ?? 0));
  }
  if (rule.kind === "J") {
    const day = rule.day ?? 1;
    const extra = isLeapYear(year) && day >= 60 ? 1 : 0;
    return Date.UTC(year, 0, day + extra);
  }
  const monthIdx = (rule.month ?? 1) - 1;
  const week = rule.week ?? 1;
  const dow = rule.dow ?? 0;
  const firstOfMonth = new Date(Date.UTC(year, monthIdx, 1));
  const firstDow = firstOfMonth.getUTCDay();
  const offsetDays = (dow - firstDow + 7) % 7;
  let dayOfMonth = 1 + offsetDays + (week - 1) * 7;
  const daysInMonth = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
  if (dayOfMonth > daysInMonth) {
    dayOfMonth -= 7;
  }
  return Date.UTC(year, monthIdx, dayOfMonth);
}

/** Returns east-of-UTC offset in seconds at the given UTC epoch milliseconds. */
export function getOffsetSeconds(tz: ParsedPosixTz, utcMs: number): number {
  if (tz.dstOffsetSec === undefined || !tz.start || !tz.end) {
    return tz.stdOffsetSec;
  }
  const year = new Date(utcMs).getUTCFullYear();
  const startUtcMs = ruleDayUtcMidnightMs(year, tz.start) + tz.start.seconds * 1000 - tz.stdOffsetSec * 1000;
  const endUtcMs = ruleDayUtcMidnightMs(year, tz.end) + tz.end.seconds * 1000 - tz.dstOffsetSec * 1000;

  if (startUtcMs < endUtcMs) {
    // Northern hemisphere DST
    return utcMs >= startUtcMs && utcMs < endUtcMs ? tz.dstOffsetSec : tz.stdOffsetSec;
  }
  // Southern hemisphere DST
  return utcMs >= endUtcMs && utcMs < startUtcMs ? tz.stdOffsetSec : tz.dstOffsetSec;
}

export interface LocalDateTime {
  date: string; // YYYY-MM-DD
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
}

export function utcToLocal(tz: ParsedPosixTz, utcMs: number): LocalDateTime {
  const offsetSec = getOffsetSeconds(tz, utcMs);
  const d = new Date(utcMs + offsetSec * 1000);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${year}-${pad(month)}-${pad(day)}`,
    year,
    month,
    day,
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

/**
 * Resolves a local date + HH:MM in POSIX TZ to a UTC epoch ms following §8.4:
 * - Ambiguous (DST fall-back) time -> first occurrence.
 * - Skipped (DST spring-forward gap) time -> exact UTC instant where the gap ends
 *   ("runs right after the gap").
 */
export function resolveScheduledUtcMs(
  tz: ParsedPosixTz,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number {
  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  if (tz.dstOffsetSec === undefined || !tz.start || !tz.end) {
    return naiveUtcMs - tz.stdOffsetSec * 1000;
  }

  const candStd = naiveUtcMs - tz.stdOffsetSec * 1000;
  const candDst = naiveUtcMs - tz.dstOffsetSec * 1000;
  const stdValid = getOffsetSeconds(tz, candStd) === tz.stdOffsetSec;
  const dstValid = getOffsetSeconds(tz, candDst) === tz.dstOffsetSec;

  if (stdValid && dstValid) {
    // Ambiguous (fall-back): pick the first occurrence (earlier UTC instant).
    return Math.min(candStd, candDst);
  }
  if (stdValid) return candStd;
  if (dstValid) return candDst;

  // Gap (spring-forward): pick the transition that jumps from lower offset to higher offset.
  // For standard DST (dst > std, e.g. CET-1CEST) that is `start`; for negative DST
  // (std > dst, e.g. IST-1GMT0 in Dublin) that is `end`.
  if (tz.dstOffsetSec > tz.stdOffsetSec) {
    return ruleDayUtcMidnightMs(year, tz.start) + tz.start.seconds * 1000 - tz.stdOffsetSec * 1000;
  }
  return ruleDayUtcMidnightMs(year, tz.end) + tz.end.seconds * 1000 - tz.dstOffsetSec * 1000;
}

export function shiftCalendarDate(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
): { year: number; month: number; day: number; date: string } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const da = d.getUTCDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  return { year: y, month: m, day: da, date: `${y}-${pad(m)}-${pad(da)}` };
}
