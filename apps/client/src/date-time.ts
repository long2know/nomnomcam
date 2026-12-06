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
