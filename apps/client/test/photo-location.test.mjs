import assert from "node:assert/strict";
import { test } from "node:test";
import { photoGps } from "../src/photo-bytes.ts";
import { gpsExif } from "./location-fixtures.mjs";

test("embedded photo coordinates require complete bounded DMS and explicit hemispheres", () => {
  for (const [little, lat, lon, ns, ew] of [[true, "N", "W", 1, -1], [false, "S", "E", -1, 1]]) {
    const data = gpsExif({ little, lat, lon });
    for (const bytes of [data, data.subarray(6)]) {
      const { strip, point } = photoGps(bytes);
      assert.equal(strip, true);
      assert.ok(Math.abs(point.latitude - ns * 47.382) < 1e-8);
      assert.ok(Math.abs(point.longitude - ew * 122.234) < 1e-8);
    }
  }
  for (const invalid of ["offset", "denominator", "latitude", "minutes", "partial"])
    assert.deepEqual(photoGps(gpsExif({ invalid })), { strip: true });
  assert.deepEqual(photoGps(gpsExif({ lat: "E" })), { strip: true });
  assert.deepEqual(photoGps(gpsExif().subarray(0, 40)), { strip: true });
  assert.deepEqual(photoGps(gpsExif({ invalid: "missing" })), { strip: false });
});
