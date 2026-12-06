import assert from "node:assert/strict";
import { test } from "node:test";
import { diaryDateAndTime, resolveDiaryTime } from "../src/date-time.ts";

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
