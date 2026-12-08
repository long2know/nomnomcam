import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { connectToLocalServices } from "./e2e-helpers.mjs";
import { motionPhoto, phoneFile } from "./phone-fixtures.mjs";

test("phone containers preview one local still and send only that still for matching, signed analysis and explicit keeping", { timeout: 65_000 }, async (t) => {
  const control = process.env.W5_FIXTURE_CONTROL;
  assert.ok(control, "Use only the disposable W5 synthetic provider");
  await writeFile(join(control, "mode"), "meal-chat");
  t.after(() => writeFile(join(control, "mode"), "ready"));
  const { browser, app, getCode } = await connectToLocalServices(t, { appVariable: "W5_URL", mailVariable: "W5_MAILPIT_URL" });
  const page = await browser.newPage();
  page.setDefaultTimeout(7500);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const field = (name) => page.getByLabel(name, { exact: true });
  const preview = page.getByRole("img", { name: "Selected meal photo" });
  const keep = field("Keep photo with logged meal");
  const api = `${app}/api/v1`;
  const traffic = [], errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => { if (r.url().startsWith(api)) traffic.push([r.method(), r.url().slice(api.length)]); });
  await page.addInitScript(() => {
    Object.defineProperty(window, "ImageDecoder", { configurable: true, value: undefined });
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    window.phoneUrls = new Set();
    window.phoneHeicInputs = 0;
    URL.createObjectURL = (b) => {
      if (b.type === "image/heic") window.phoneHeicInputs++;
      const url = create(b); window.phoneUrls.add(url); return url;
    };
    URL.revokeObjectURL = (url) => { window.phoneUrls.delete(url); revoke(url); };
    const fetch = window.fetch;
    window.phoneUploads = [];
    window.fetch = (input, options) => {
      if (options?.body instanceof FormData) window.phoneUploads.push(options.body.get("image"));
      return fetch(input, options);
    };
  });
  await page.goto(`${app}/account?next=meal-photo`);
  const email = `${randomUUID()}@example.test`;
  await field("Email address").fill(email);
  await button("Request email code").click();
  await field("Six-digit code").fill((await getCode(email)).code);
  await button("Verify and sign in").click();
  const picker = field("Meal photo file");
  await picker.waitFor({ state: "attached" });
  const before = traffic.length;
  const plain = await phoneFile("cover.jpg", "image/jpeg");
  const photo = await motionPhoto({ gain: true, padding: 8 });
  const apng = await phoneFile("poster.png", "image/apng");
  const red = [210, 26, 34, 255], blue = [25, 45, 217, 255], green = [34, 196, 60, 255], clear = [0, 0, 0, 0];
  const key = [[16, 10, red], [16, 35, blue]];
  const upload = (file) => picker.setInputFiles(file);
  const pick = async (select, size, samples) => {
    const old = await preview.count() ? await preview.getAttribute("src") : null;
    await select();
    await page.waitForFunction((old) => {
      const img = document.querySelector('img[alt="Selected meal photo"]');
      return img?.complete && img.naturalWidth && img.src !== old;
    }, old);
    await pixels(preview, size, samples);
    assert.equal(await page.evaluate(() => window.phoneUrls.size), 1, "only the visible attachment owns a URL");
    return Buffer.from(await preview.evaluate(async (img) => [...new Uint8Array(await (await fetch(img.src)).arrayBuffer())]));
  };
  const plainBytes = await pick(() => upload(plain), [32, 48], key);
  assert.deepEqual(plainBytes, plain.buffer, "ordinary JPEG behavior stays byte-for-byte unchanged");
  const poster = [[0, 0, clear], [10, 13, [242, 206, 16, 255]]];
  const still = await pick(() => field("Meal photo camera").setInputFiles(apng), [48, 32], poster);
  assert.ok(!still.includes(Buffer.from("acTL")) && !still.includes(Buffer.from("fdAT")), "the separate PNG poster is static");
  const mid = [[0, 0, clear], [10, 13, red], [32, 13, green]];
  for (const [name, mimeType] of [["delta.webp", "image/webp"], ["delta.gif", "image/gif"]]) {
    const file = await phoneFile(name, mimeType);
    const bytes = await pick(() => page.evaluate(({ mimeType, name, data }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], name, { type: mimeType }));
      document.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
    }, { name, mimeType, data: file.buffer.toString("base64") }), [48, 32], mid);
    assert.equal(bytes.subarray(1, 4).toString(), "PNG", "a full frozen composite, not an animation rectangle");
    await pixels(preview, [48, 32], mid);
  }
  await pick(() => phoneFile("restore.gif", "image/gif").then(upload), [48, 32], [[0, 0, clear], [10, 13, blue], [32, 13, red]]);
  await pick(() => phoneFile("blank-middle.webp", "image/webp").then(upload), [48, 32], [[32, 13, green]]);
  const heic = await phoneFile("primary.heic", "image/heic");
  const nativeHeic = await page.evaluate(async (s) => {
    const i = new Image(); i.src = `data:image/heic;base64,${s}`;
    try { await i.decode(); return true; } catch { return false; }
  }, heic.buffer.toString("base64"));
  if (nativeHeic) await pick(() => upload(heic), [48, 32], [[10, 13, red], [32, 13, blue]]);
  else { await upload(heic); await page.getByRole("alert").getByText(/HEIC\/HEIF.*key photo.*JPEG/).waitFor(); }
  assert.equal(await page.evaluate(() => window.phoneHeicInputs), 1, "the validated HEIC reached the real native image decoder");
  t.diagnostic(`Native HEIC still decoder: ${nativeHeic ? "available and checked" : "unavailable; key-photo export guidance checked"}`);

  const invalid = async (file, message) => {
    await upload(file);
    await page.getByText("Preparing the photo on this device…", { exact: true }).waitFor({ state: "hidden" });
    await page.getByRole("alert").getByText(message).waitFor();
    assert.equal(await preview.count(), 0);
  };
  const oversized = Buffer.from(apng.buffer); oversized.writeUInt32BE(6001, 16); oversized.writeUInt32BE(4000, 20);
  await invalid({ ...apng, buffer: oversized }, /24 megapixels/);
  const giantHeic = Buffer.from(heic.buffer), ispe = giantHeic.indexOf("ispe");
  assert.ok(ispe > 0);
  giantHeic.writeUInt32BE(6001, ispe + 8); giantHeic.writeUInt32BE(4000, ispe + 12);
  await invalid({ ...heic, buffer: giantHeic }, /24 megapixels/);
  assert.equal(await page.evaluate(() => window.phoneHeicInputs), 1, "oversized HEIC properties fail before native decode");
  await invalid({ ...apng, buffer: apng.buffer.subarray(0, -4) }, /intact supported photo/);
  await invalid({ ...plain, buffer: Buffer.concat([plain.buffer, plain.buffer]) }, /unrecognized attachment/);
  const clip = await phoneFile("green.mp4", "video/mp4");
  await invalid({ ...plain, buffer: Buffer.concat([plain.buffer, clip.buffer]) }, /unrecognized attachment/);
  await invalid(await motionPhoto({ tail: Buffer.from("not a movie in this marked JPEG") }), /intact supported photo|unrecognized attachment/);
  const records = Buffer.from("aecDebug\x02\x08\x01afDebugfixture-focus-recordawbDebug\x02\x08\x02", "latin1");
  assertClean(await pick(() => motionPhoto({ records }).then(upload), [32, 48], key));
  await invalid(await motionPhoto({ records: Buffer.concat([records, Buffer.from("unlisted")]) }), /unrecognized attachment/);
  await invalid(await motionPhoto({ records: Buffer.from("unlisted before a real movie") }), /unrecognized attachment/);
  await invalid(await motionPhoto({ records: Buffer.concat([records.subarray(0, 25), plain.buffer, records.subarray(25)]) }), /unrecognized attachment/);
  await invalid({ ...plain, mimeType: "image/png" }, /intact supported photo/);
  await invalid(clip, /video, not the still/);
  const legacy = await motionPhoto({ legacy: true });
  await pick(() => upload(legacy), [32, 48], key);
  await keep.check();

  // Hold a real decoder's completion (not its pixels), then clear/reselect/unmount.
  await page.evaluate(() => {
    const decode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = async function () {
      await decode.call(this);
      if (window.phoneHold) {
        window.phoneHold = false;
        await new Promise((resolve) => { window.resumePhone = resolve; });
      }
    };
  });
  for (const action of ["clear", "replace", "close"]) {
    await page.evaluate(() => { window.resumePhone = null; window.phoneHold = true; });
    await upload(photo);
    await page.waitForFunction(() => !!window.resumePhone);
    if (action === "replace") await pick(() => upload(plain), [32, 48], key);
    else await button(action === "clear" ? "Clear photo" : "Close photo").click();
    await page.evaluate(() => window.resumePhone());
    await page.waitForFunction((n) => window.phoneUrls.size === n, action === "replace" ? 1 : 0);
    if (action === "close") await button("Meal photo").click();
    if (action !== "replace") assert.equal(await preview.count(), 0, "a late completion must not reattach the photo");
  }
  const selected = await pick(() => upload(photo), [32, 48], key);
  assertClean(selected);
  assert.ok(!await keep.isChecked(), "replacement drops earlier retention consent");
  assert.deepEqual(traffic.slice(before), [], "all selection, conversion, cancel and paste paths stay local");
  const meals = async () => (await (await page.request.get(`${api}/meals`)).json()).meals;
  assert.deepEqual(await meals(), []);
  await field("Meal name").fill("Synthetic primary photo");
  const result = (suffix) => page.waitForResponse((r) => r.url().startsWith(api) && r.url().endsWith(suffix) && r.request().method() === "POST");
  const [matching] = await Promise.all([result("/photo-matches"), button("Find similar saved meals").click()]);
  assert.equal(matching.status(), 200);
  const [analyzed] = await Promise.all([result("/analyze"), button("Analyze photo").click()]);
  assert.equal(analyzed.status(), 200);
  const reply = await analyzed.json();
  assert.equal(reply.decision, "proposal");
  assert.ok(reply.proposalToken && reply.document.items.length);
  assert.deepEqual(await meals(), []);
  await button("Apply to draft").click();
  await keep.check();
  assert.deepEqual(await meals(), [], "Apply and choosing to keep do not log or persist the photo");
  const [confirmed] = await Promise.all([result("/confirm"), button("Log meal").click()]);
  assert.equal(confirmed.status(), 200);
  const { mealId } = await confirmed.json();
  assert.deepEqual((await meals()).map((x) => [x.mealId, x.hasPhoto]), [[mealId, true]]);
  const bodies = await page.evaluate(async () => Promise.all(window.phoneUploads.map(async (b) => [...new Uint8Array(await b.arrayBuffer())])));
  assert.deepEqual(bodies.map((b) => Buffer.from(b)), [selected, selected, selected], "match, signed Analyze and Log use the exact preview bytes");
  assert.equal(traffic.filter(([, path]) => path.endsWith("/analyze")).length, 1);
  const kept = await page.request.get(`${api}/meals/${mealId}/photo`);
  assert.equal(kept.headers()["content-type"], "image/jpeg");
  assertClean(await kept.body());
  await pixels(page.getByRole("img", { name: "Saved meal photo", exact: true }), [32, 48], key);
  assert.deepEqual(errors, []);
});

function assertClean(bytes) {
  for (const marker of ["Exif\0", "synthetic-only-exif", "ns.adobe.com", "MotionPhoto", "aecDebug", "ftyp", "mdat"])
    assert.ok(!bytes.includes(Buffer.from(marker)), `the still must not include ${marker.replace("\0", "")}`);
}

async function pixels(locator, size, samples) {
  await locator.waitFor();
  const observed = await locator.evaluate(async (img, samples) => {
    await img.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: img.naturalWidth, height: img.naturalHeight });
    const ctx = canvas.getContext("2d"); ctx.drawImage(img, 0, 0);
    return { size: [canvas.width, canvas.height], colors: samples.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data]) };
  }, samples);
  assert.deepEqual(observed.size, size, "the preview has the displayed dimensions, including orientation");
  samples.forEach(([x, y, expected], i) => assert.ok(expected.every((v, j) => Math.abs(v - observed.colors[i][j]) < 12),
    `pixel ${x},${y}: expected ${expected}, got ${observed.colors[i]}`));
}
