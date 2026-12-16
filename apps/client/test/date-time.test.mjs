import assert from "node:assert/strict";
import { test } from "node:test";
import { diaryDateAndTime, millisecondsToNextDiaryDay, previousDiaryDate, resolveDiaryTime } from "../src/date-time.ts";
import { isDiaryDate } from "../src/diary-routes.ts";

test("the diary uses the account-local day and an exact half-hour zone offset", () => {
  assert.deepEqual(diaryDateAndTime(new Date("2026-01-02T03:04:00Z"), "America/New_York"),
    { date: "2026-01-01", time: "22:04" });
  assert.deepEqual(resolveDiaryTime({ date: "2026-07-14", time: "00:15" }, "Asia/Kolkata"),
    { kind: "unique", instant: new Date("2026-07-13T18:45:00Z") });
});

test("a skipped hour is rejected and a repeated hour exposes both UTC candidates", () => {
  const zone = "America/New_York";
  assert.deepEqual(resolveDiaryTime({ date: "2026-03-08", time: "02:30" }, zone), { kind: "gap" });
  assert.deepEqual(resolveDiaryTime({ date: "2026-11-01", time: "01:30" }, zone), {
    kind: "ambiguous", first: new Date("2026-11-01T05:30:00Z"), last: new Date("2026-11-01T06:30:00Z"),
  });
  assert.deepEqual(resolveDiaryTime({ date: "2026-02-29", time: "23:59" }, zone), { kind: "invalid" });
});

test("previous diary dates cross calendar boundaries without timezone conversion", () => {
  assert.equal(previousDiaryDate("2026-01-01"), "2025-12-31");
  assert.equal(previousDiaryDate("2024-03-01"), "2024-02-29");
  assert.equal(isDiaryDate("2024-02-29"), true);
  for (const value of ["2026-02-29", "2024-02-29T00:00:00Z", "0000-01-01", ["2024-02-29"]]) {
    assert.equal(isDiaryDate(value), false);
  }
});

test("the live diary wakes at the first instant of the next account day", () => {
  for (const [zone, start, next] of [
    ["America/Los_Angeles", "2026-03-08T08:00:00Z", "2026-03-09T07:00:00Z"],
    ["America/Los_Angeles", "2026-11-01T07:00:00Z", "2026-11-02T08:00:00Z"],
    ["Asia/Kathmandu", "2026-01-01T18:14:59.950Z", "2026-01-01T18:15:00Z"],
    ["America/Santiago", "2026-09-05T23:55:00Z", "2026-09-06T04:00:00Z"], // No local 00:00.
  ]) {
    const now = new Date(start);
    assert.equal(now.getTime() + millisecondsToNextDiaryDay(now, zone), Date.parse(next), `${zone} at ${start}`);
  }
});
