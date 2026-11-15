// S4-04a; brief §8/§9; Q-44 (a): local date/time <-> UTC helpers. The zone is a parameter (no
// fixed offset, no clock), so DST zones work. Repeated from index.ts (DISPLAY_TIME_ZONE) to
// avoid an import cycle through the barrel.
const DEFAULT_ZONE = 'Asia/Ho_Chi_Minh';
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export interface LocalDateTime {
  date: string;
  minutes: number;
  /** 1 = Monday ... 7 = Sunday. */
  isoWeekday: number;
}

/** 'HH:mm' (00:00-23:59) -> minutes from midnight; anything else throws RangeError. */
export function parseHm(text: string): number {
  const m = HM_RE.exec(text);
  if (!m) throw new RangeError(`invalid HH:mm: ${text}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

function parseDate(date: string): [number, number, number] {
  const m = DATE_RE.exec(date);
  if (!m) throw new RangeError(`invalid date: ${date}`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    throw new RangeError(`date does not exist: ${date}`);
  }
  return [y, mo, d];
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      throw new RangeError(`invalid time zone: ${timeZone}`);
    }
    formatters.set(timeZone, f);
  }
  return f;
}

/** Wall-clock parts of an instant in `timeZone`, as a UTC-based "fake" epoch ms (minute precision). */
function wallClockMs(ms: number, timeZone: string): number {
  if (!Number.isFinite(ms)) throw new RangeError(`invalid time stamp: ${ms}`);
  const parts: Record<string, number> = {};
  for (const p of formatterFor(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!);
}

export function utcMsToLocal(ms: number, timeZone: string = DEFAULT_ZONE): LocalDateTime {
  const wall = new Date(wallClockMs(ms, timeZone));
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
  const dow = wall.getUTCDay();
  return {
    date: `${pad(wall.getUTCFullYear(), 4)}-${pad(wall.getUTCMonth() + 1)}-${pad(wall.getUTCDate())}`,
    minutes: wall.getUTCHours() * 60 + wall.getUTCMinutes(),
    isoWeekday: dow === 0 ? 7 : dow,
  };
}

/** Local date + minutes from midnight -> UTC ms. In a DST gap the result is the instant after the gap. */
export function localDateTimeToUtcMs(
  date: string,
  minutesFromMidnight: number,
  timeZone: string = DEFAULT_ZONE,
): number {
  const [y, mo, d] = parseDate(date);
  if (
    !Number.isInteger(minutesFromMidnight) ||
    minutesFromMidnight < 0 ||
    minutesFromMidnight >= 1440
  ) {
    throw new RangeError(`invalid minutes from midnight: ${minutesFromMidnight}`);
  }
  const wanted = Date.UTC(y, mo - 1, d) + minutesFromMidnight * MINUTE_MS;
  // Two passes of offset correction converge for every real zone, DST edges included.
  let guess = wanted;
  for (let i = 0; i < 2; i++) guess = wanted - (wallClockMs(guess, timeZone) - guess);
  return guess;
}

/** [startMs, endMs) of a local calendar day; 23h or 25h on DST change days. */
export function localDayUtcRange(date: string, timeZone: string = DEFAULT_ZONE): [number, number] {
  const [y, mo, d] = parseDate(date);
  const next = new Date(Date.UTC(y, mo - 1, d) + DAY_MS);
  const nextDate = `${String(next.getUTCFullYear()).padStart(4, '0')}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
  return [localDateTimeToUtcMs(date, 0, timeZone), localDateTimeToUtcMs(nextDate, 0, timeZone)];
}

/** 'YYYY-MM' of the UTC month (partition key), not the local month. */
export function utcMonthKey(ms: number): string {
  if (!Number.isFinite(ms)) throw new RangeError(`invalid time stamp: ${ms}`);
  const d = new Date(ms);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
