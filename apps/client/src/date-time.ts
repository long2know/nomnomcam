export type EatenAtFields = { date: string; time: string };

export function localDateAndTime(now = new Date()): EatenAtFields {
  const twoDigits = (part: number) => String(part).padStart(2, "0");
  return {
    date: `${now.getFullYear()}-${twoDigits(now.getMonth() + 1)}-${twoDigits(now.getDate())}`,
    time: `${twoDigits(now.getHours())}:${twoDigits(now.getMinutes())}`,
  };
}

export function formatDiaryDate(date: Date, timeZone?: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeZone }).format(date);
}

export function formatStoredDiaryDate(date: string) {
  return formatDiaryDate(new Date(`${date}T00:00:00Z`), "UTC");
}

export function previousDiaryDate(date: string) {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

export function millisecondsToNextDiaryDay(now: Date, timeZone: string) {
  const format = calendar(timeZone);
  const today = wallTime(now, format).date;
  // Find the actual calendar boundary, even when the zone skips or repeats midnight.
  let start = now.getTime();
  let end = start + 48 * 60 * 60 * 1000;
  while (end - start > 1) {
    const middle = start + Math.floor((end - start) / 2);
    if (wallTime(new Date(middle), format).date === today) start = middle;
    else end = middle;
  }
  return end - now.getTime();
}

export function diaryDateAndTime(instant: Date, timeZone: string): EatenAtFields {
  const { date, time } = wallTime(instant, calendar(timeZone));
  return { date, time };
}

export type WallTimeResolution =
  | { kind: "invalid" | "gap" }
  | { kind: "unique"; instant: Date }
  | { kind: "ambiguous"; first: Date; last: Date };

export function resolveDiaryTime(local: EatenAtFields, timeZone: string): WallTimeResolution {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(local.date) || !/^\d{2}:\d{2}$/.test(local.time)) return { kind: "invalid" };
  const observed = `${local.date}T${local.time}:00`;
  const nominal = Date.parse(`${observed}Z`);
  if (!Number.isFinite(nominal) || new Date(nominal).toISOString().slice(0, 19) !== observed) return { kind: "invalid" };

  const format = calendar(timeZone);
  const offsets = new Set<number>();
  const day = 86_400_000;
  for (const shift of [-day, 0, day]) {
    const instant = nominal + shift;
    const { date, time, second } = wallTime(new Date(instant), format);
    offsets.add(Date.parse(`${date}T${time}:${second}Z`) - instant);
  }
  // Match round-trip wall times to distinguish a DST jump from a repeated hour.
  const matching = [...offsets].map((offset) => new Date(nominal - offset)).filter((instant) => {
    const { date, time, second } = wallTime(instant, format);
    return date === local.date && time === local.time && second === "00";
  }).sort((a, b) => a.getTime() - b.getTime());

  if (matching.length === 0) return { kind: "gap" };
  if (matching.length === 1) return { kind: "unique", instant: matching[0] };
  return { kind: "ambiguous", first: matching[0], last: matching[matching.length - 1] };
}

function calendar(timeZone: string) {
  return new Intl.DateTimeFormat("en-US", {
    calendar: "iso8601", numberingSystem: "latn", hourCycle: "h23", timeZone,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

function wallTime(instant: Date, format: Intl.DateTimeFormat) {
  const parts = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, value]));
  return { date: `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, second: parts.second };
}
