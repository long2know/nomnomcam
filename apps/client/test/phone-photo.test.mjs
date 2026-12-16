import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { connectToLocalServices } from "./e2e-helpers.mjs";
import { holdPhotoDecode, motionPhoto, phoneFile } from "./phone-fixtures.mjs";
import { gpsJpeg, gpsStill } from "./location-fixtures.mjs";

let syntheticPhotoSession;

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
    const previous = await preview.getAttribute("src");
    await upload(file);
    await page.getByText("Preparing the photo on this device…", { exact: true }).waitFor({ state: "hidden" });
    await page.getByRole("alert").getByText(message).waitFor();
    assert.equal(await preview.getAttribute("src"), previous, "rejecting a replacement preserves the valid still");
    assert.deepEqual(await page.evaluate(() => [...window.phoneUrls]), [previous], "invalid bytes own no URL");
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

  // A press begun on one image must not analyze its successor on release.
  await button("Analyze photo").hover();
  await page.mouse.down();
  await pick(() => upload(plain), [32, 48], key);
  await page.mouse.up();
  assert.ok(await picker.isEnabled(), "a release on a different photo cannot start an inference request");
  for (const action of ["cancel", "switch"]) {
    const previous = await preview.getAttribute("src");
    const release = await holdPhotoDecode(page, () => upload(photo));
    if (action === "cancel") await picker.dispatchEvent("cancel");
    else { await button("Manual entry").click(); await button("Meal photo").click(); }
    await release();
    await page.waitForFunction(() => window.phoneUrls.size === 1);
    assert.equal(await preview.getAttribute("src"), previous);
    assert.ok(await button("Analyze photo").isEnabled());
    assert.ok(await button("Analysis workflow").isEnabled());
  }
  for (const action of ["clear", "replace", "close"]) {
    const release = await holdPhotoDecode(page, () => upload(photo));
    if (action === "replace") await pick(() => upload(plain), [32, 48], key);
    else await button(action === "clear" ? "Clear photo" : "Close photo").click();
    await release();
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
  const apply = button("Apply to draft");
  await apply.waitFor();
  const release = await holdPhotoDecode(page, () => upload(plain));
  assert.ok(await apply.isDisabled());
  assert.ok(await button("Compare with another model").isDisabled());
  // The editor dialog disables the picker, aborting the read even before decode returns.
  await button("Discard draft").click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  assert.ok(await apply.isEnabled(), "the original signed review is usable again after cancellation");
  await release();
  await apply.click();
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
  syntheticPhotoSession = await page.context().cookies(`${api}/auth/session`);
  assert.deepEqual(errors, []);
});

function assertClean(bytes) {
  for (const marker of ["Exif\0", "synthetic-only-exif", "ns.adobe.com", "MotionPhoto", "aecDebug", "ftyp", "mdat"])
    assert.ok(!bytes.includes(Buffer.from(marker)), `the still must not include ${marker.replace("\0", "")}`);
}

test("Only an explicit photo venue search uses embedded coordinates and a chosen menu serving replaces one food", { timeout: 100_000 }, async (t) => {
  const control = process.env.W5_FIXTURE_CONTROL;
  assert.ok(control);
  const mode = value => writeFile(join(control, "mode"), value);
  await mode("meal-chat"); t.after(() => mode("ready"));
  const { browser, app, getCode } = await connectToLocalServices(t, { appVariable: "W5_URL", mailVariable: "W5_MAILPIT_URL" });
  const session = await browser.newContext({ viewport: { width: 320, height: 760 } });
  const page = await session.newPage();
  page.setDefaultTimeout(7500);
  const api = `${app}/api/v1`, button = n => page.getByRole("button", { name: n, exact: true }), field = n => page.getByLabel(n, { exact: true });
  const post = (suffix, method = "POST") => page.waitForResponse(r => r.url().startsWith(api) && r.url().endsWith(suffix) && r.request().method() === method);
  const traffic = [], external = [], errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", r => {
    if (/^https?:/.test(r.url()) && new URL(r.url()).origin !== app.origin) external.push(r.url());
    if (r.url().startsWith(api)) traffic.push(r);
  });
  await page.addInitScript(() => {
    const fetch = window.fetch;
    window.uploadedStills = [];
    window.fetch = (input, opts) => {
      if (opts?.body instanceof FormData) window.uploadedStills.push(opts.body.get("image"));
      return fetch(input, opts);
    };
  });
  if (syntheticPhotoSession) {
    await session.addCookies(syntheticPhotoSession);
    await page.goto(`${app}/add-meal?diary=1`);
  } else {
    await page.goto(`${app}/account?next=meal-photo`);
    const address = `${randomUUID()}@example.test`;
    await field("Email address").fill(address); await button("Request email code").click();
    await field("Six-digit code").fill((await getCode(address)).code); await button("Verify and sign in").click();
  }
  const picker = field("Meal photo file"), near = button("Near this photo"), picture = page.getByRole("img", { name: "Selected meal photo" });
  await picker.waitFor({ state: "attached" });
  const before = traffic.length, grid = await gpsJpeg();
  const select = async (file) => {
    const old = await picture.count() && await picture.getAttribute("src");
    await picker.setInputFiles(file);
    await page.waitForFunction(old => {
      const img = document.querySelector('img[alt="Selected meal photo"]');
      return img?.complete && img.naturalWidth && img.src !== old;
    }, old);
  };
  await select(await phoneFile("cover.jpg", "image/jpeg")); assert.equal(await near.count(), 0);
  await select(await gpsJpeg({ invalid: "denominator" })); assert.equal(await near.count(), 0, "invalid GPS does not reject the food photo");
  for (const format of ["png", "webp"]) {
    await select(await gpsStill(format)); await near.waitFor();
    const safe = Buffer.from(await picture.evaluate(async img => [...new Uint8Array(await (await fetch(img.src)).arrayBuffer())]));
    assert.ok(!safe.includes(Buffer.from("eXIf")) && !safe.includes(Buffer.from("EXIF")));
    assert.deepEqual(await picture.evaluate(img => [img.naturalWidth, img.naturalHeight]), format === "png" ? [32, 48] : [24, 40]);
  }
  await select(grid); await near.waitFor();
  const key = [[16, 10, [210, 26, 34, 255]], [16, 35, [25, 45, 217, 255]]];
  await pixels(picture, [32, 48], key);
  const bytes = Buffer.from(await picture.evaluate(async img => [...new Uint8Array(await (await fetch(img.src)).arrayBuffer())]));
  assertClean(bytes);
  await field("Food name").fill("My unsaved sandwich"); await field("Quantity").fill("1.5");
  await button("Dish, restaurant and description").click();
  await field("Short meal description").fill("My lunch note");
  await button("Dish, restaurant and description").click();
  await button("Find a venue").click(); await field("Filter by restaurant name").fill("Starbucks");
  assert.equal(traffic.length, before, "selecting, decoding, opening and typing do not search or contact a model");
  const [nearResponse] = await Promise.all([post("/venues/search"), near.click()]);
  assert.equal(nearResponse.status(), 200);
  const input = nearResponse.request().postDataJSON(), nearby = await nearResponse.json();
  assert.equal(nearResponse.url(), `${api}/venues/search`);
  assert.deepEqual(Object.keys(input).sort(), ["name", "point"]); assert.equal(input.name, "Starbucks");
  assert.ok(Math.abs(input.point.latitude - 47.382) < 1e-8 && Math.abs(input.point.longitude + 122.234) < 1e-8);
  assert.ok(nearby.venues.length >= 2 && nearby.venues.length <= 12);
  const list = page.getByRole("group", { name: "Public venue matches" });
  await list.getByRole("link", { name: "© OpenStreetMap contributors" }).waitFor();
  await list.getByText(nearby.venues[0].publicAddress, { exact: true }).waitFor();
  await list.getByText(/Within about/).first().waitFor();
  await button("Show local pins").click();
  const diagram = list.getByRole("img", { name: /Local diagram of/ });
  await diagram.waitFor();
  const [a, b] = await Promise.all(["1", "2"].map(n => diagram.getByText(n, { exact: true }).boundingBox()));
  assert.ok(a && b);
  const [first, second] = nearby.venues;
  assert.equal(Math.sign(a.x - b.x), Math.sign(first.publicPoint.longitude - second.publicPoint.longitude), "east follows public longitude");
  assert.equal(Math.sign(a.y - b.y), Math.sign(second.publicPoint.latitude - first.publicPoint.latitude), "north follows public latitude");
  const marker = await diagram.getByTestId("approximate-photo-marker").boundingBox();
  assert.ok(marker);
  const fraction = (value, axis) => (value - first.publicPoint[axis]) / (second.publicPoint[axis] - first.publicPoint[axis]);
  const expectedX = a.x + a.width / 2 + (b.x + b.width / 2 - a.x - a.width / 2) * fraction(-122.234, "longitude");
  const expectedY = a.y + a.height / 2 + (b.y + b.height / 2 - a.y - a.height / 2) * fraction(47.382, "latitude");
  assert.ok(Math.abs(marker.x + marker.width / 2 - expectedX) < 3, "the capture marker shares the numbered venues' relative scale");
  assert.ok(Math.abs(marker.y + marker.height / 2 - expectedY) < 3, "the marker is at the capture area's latitude, not the diagram's center");
  assert.ok(await list.getByText(/dashed square P marks the approximate photo area/).isVisible());
  assert.doesNotMatch(await list.innerText(), /47\.382|-122\.23/);
  await button("Hide local pins").click(); assert.equal(await diagram.count(), 0);
  await button("Show local pins").click();
  const chooser = page.getByRole("group", { name: "Optional venue and menu" });
  const changeBranch = button("Change branch"), area = field("City, area or ZIP");
  const checkChoice = async hit => {
    await changeBranch.waitFor();
    assert.deepEqual(await Promise.all(["Meal restaurant name", "Meal locality", "Filter by restaurant name", "City, area or ZIP"]
      .map(n => field(n).inputValue())), [hit.venue.label, hit.venue.locality, hit.venue.label, hit.venue.locality]);
    await chooser.getByRole("status").getByText(`Selected: ${hit.venue.label} · ${hit.venue.locality}${hit.publicAddress ? ` · ${hit.publicAddress}` : ""}`, { exact: true }).waitFor();
    assert.equal(await list.count(), 0);
    assert.equal(await page.getByRole("img", { name: /Local diagram of/ }).count(), 0);
  };
  await list.getByRole("button", { name: /^Choose Starbucks/ }).nth(1).press("Enter");
  await checkChoice(second);
  assert.ok(await changeBranch.evaluate(el => el === document.activeElement));
  assert.equal(traffic.length, before + 1);
  await changeBranch.press("Enter");
  await list.getByRole("button", { name: /^Choose Starbucks/ }).first().waitFor();
  assert.equal(await area.inputValue(), second.venue.locality);
  assert.equal(await field("Filter by restaurant name").inputValue(), second.venue.label);
  await button("None of these").click(); assert.equal(await list.count(), 0);
  await area.fill("");
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(release.resolve);
  await page.route(`${api}/venues/search`, async route => {
    const reply = await route.fetch(); arrived.resolve(); await release.promise;
    await route.fulfill({ response: reply }).catch(() => undefined);
  }, { times: 1 });
  await near.click(); await arrived.promise;
  await area.fill("Renton, Washington"); release.resolve();
  assert.equal(await near.count(), 0);
  await field("Filter by restaurant name").fill("Red Robin");
  const [inTown] = await Promise.all([post("/venues/search"), button("Search this area").click()]);
  assert.deepEqual(inTown.request().postDataJSON(), { area: "Renton, Washington", name: "Red Robin" });
  const renton = (await inTown.json()).venues.find(hit => hit.venue.placeId === "osm:way:222980659");
  assert.ok(renton && renton.approximateDistanceMeters === undefined);
  const beforeTypedPins = traffic.length;
  await button("Show local pins").click(); await list.getByText(/typed-area search has no photo marker/).waitFor();
  assert.equal(await list.getByTestId("approximate-photo-marker").count(), 0);
  await list.getByRole("button", { name: /^Choose Red Robin/ }).click();
  await checkChoice(renton);
  assert.deepEqual(await Promise.all(["Food name", "Quantity", "Short meal description"].map(n => field(n).inputValue())),
    ["My unsaved sandwich", "1.5", "My lunch note"]);
  await changeBranch.click();
  assert.equal(traffic.length, beforeTypedPins);
  await field("Filter by restaurant name").fill("Synthetic absent cafe");
  const [unlisted] = await Promise.all([post("/venues/search"), button("Search this area").click()]);
  assert.equal((await unlisted.json()).status, "no_match");
  await page.getByText(/No matching restaurant in this local snapshot/).waitFor();
  await area.fill("Outsideville, ZZ"); assert.equal(await list.count(), 0);
  const [outside] = await Promise.all([post("/venues/search"), button("Search this area").click()]);
  assert.equal((await outside.json()).status, "outside_coverage");
  await page.getByText(/outside the installed coverage/).waitFor();
  await area.fill(""); await field("Filter by restaurant name").fill("Starbucks");
  await Promise.all([post("/venues/search"), near.click()]); await button("Show local pins").click();
  await list.getByTestId("approximate-photo-marker").waitFor();
  const beforeReplacement = traffic.length;
  await select(await phoneFile("cover.jpg", "image/jpeg"));
  assert.equal(await list.count(), 0); assert.equal(await page.getByTestId("approximate-photo-marker").count(), 0);
  assert.equal(traffic.length, beforeReplacement, "a replacement neither inherits the capture marker nor launches a search");
  await button("Clear photo").click(); assert.equal(await near.count(), 0); assert.equal(await diagram.count(), 0);
  await button("Discard draft").click();
  await page.getByRole("dialog").getByRole("button", { name: "Discard draft", exact: true }).click();
  assert.equal(traffic.some(r => r.url().includes("/drafts") && r.method() !== "GET"), false, "local selections never created a draft");
  await select(grid); await near.waitFor();
  const [created, analyzed] = await Promise.all([post("/drafts"), post("/analyze"), button("Analyze photo").click()]);
  const draft = await created.json(), photo = await analyzed.json(), path = `/drafts/${draft.draftId}`;
  assert.ok(photo.proposalToken && photo.preview.items.length);
  const read = async () => (await page.request.get(`${api}${path}`)).json();
  const beforeLookups = traffic.length;
  await button("Restaurant").click();
  await field("Restaurant or dish from restaurant").fill("Cheeseburger Protein Style from In-N-Out");
  await button("Find restaurant nutrition").click();
  await button("Select Cheeseburger Protein Style").click();
  await field("Listed servings eaten").fill("1");
  await page.getByText(/choose Apply or Dismiss before adding or replacing/).waitFor();
  assert.ok(await button("Add as a new food").isDisabled());
  await button("Menu photo or text").click();
  await field("Menu dish name").fill("Pad Thai with chicken");
  await button("Search menu names").click();
  await button("Select Pad Thai with chicken").click();
  await field("Menu amount eaten").fill("140");
  await page.getByText(/choose Apply or Dismiss before adding or replacing/).waitFor();
  assert.ok(await button("Add as a new food").isDisabled() && await button("Log meal").isDisabled());
  await button("Meal photo").click();
  await button("Apply to draft").waitFor();
  assert.deepEqual(traffic.slice(beforeLookups).map(r => r.url()), [
    `${api}/restaurants/lookup`, `${api}/foods/references?query=Pad+Thai+with+chicken&limit=30`,
  ], "browsing never invokes another model, changes the working preview or writes the meal");
  assert.deepEqual(await read(), draft);
  await button("Check a published menu").click();
  await field("Meal food to match").selectOption(photo.preview.items[0].id);
  await field("Restaurant or dish from restaurant").fill("Old menu search");
  await field("Printed dish name and size").fill("Keep this printed dish");
  const [photoSearch] = await Promise.all([post("/venues/search"), near.click()]);
  const signedHit = (await photoSearch.json()).venues[1];
  const held = Promise.withResolvers(), resume = Promise.withResolvers();
  t.after(resume.resolve);
  await page.route(`${api}${path}/venue`, async route => {
    held.resolve(); await resume.promise; await route.continue();
  }, { times: 1 });
  const beforeReview = traffic.length, venueAnswer = post("/venue");
  await list.getByRole("button", { name: /^Choose / }).nth(1).click();
  await held.promise;
  await checkChoice(signedHit);
  assert.ok(!await field("Meal locality").isEditable() && await button("Log meal").isDisabled());
  assert.equal(await field("Restaurant or dish from restaurant").inputValue(), signedHit.venue.label);
  assert.equal(await field("Printed dish name and size").inputValue(), "Keep this printed dish");
  resume.resolve();
  const venueResponse = await venueAnswer, signed = await venueResponse.json();
  assert.deepEqual(venueResponse.request().postDataJSON(), { baseRevision: draft.revision, placeId: signedHit.venue.placeId,
    useVenueDetails: true, sourceProposal: { document: photo.document, proposalToken: photo.proposalToken } });
  assert.deepEqual(signed.preview.items, photo.preview.items);
  assert.deepEqual(signed.preview.metadata, { restaurantName: signedHit.venue.label, locality: signedHit.venue.locality, venue: signedHit.venue });
  await changeBranch.click();
  await area.fill("Renton"); await field("Filter by restaurant name").fill("Red Robin");
  await Promise.all([post("/venues/search"), button("Search this area").click()]);
  const [replacement] = await Promise.all([post("/venue"), list.getByRole("button", { name: /^Choose Red Robin/ }).click()]);
  assert.equal(replacement.status(), 200);
  assert.deepEqual(replacement.request().postDataJSON(), { baseRevision: draft.revision, placeId: renton.venue.placeId,
    useVenueDetails: true, sourceProposal: { document: photo.document, proposalToken: photo.proposalToken } });
  await checkChoice(renton);
  await button("Dismiss").click();
  await page.getByText("Place or meal details dismissed. The previous signed food preview is still here.").waitFor();
  assert.equal(await field("Meal restaurant name").inputValue(), "");
  assert.equal(await field("Meal locality").inputValue(), "");
  assert.deepEqual(traffic.slice(beforeReview).map(r => r.url()), [`${api}${path}/venue`, `${api}/venues/search`, `${api}${path}/venue`]);
  assert.deepEqual(await read(), draft);
  await button("Check a published menu").click();
  await button("Meal photo").click();
  // The actual saved parent is a blank photo draft. In another editor the Manual launcher
  // must accept an initial description without uploading the photo or creating a second parent.
  const other = await page.context().newPage();
  await other.goto(`${app}/add-meal?diary=1&entry=manual&draft=${draft.draftId}`);
  const otherTool = n => other.getByRole("button", { name: n, exact: true });
  assert.equal(draft.document.title, "Meal from photo");
  await otherTool("Meal photo").click();
  await other.getByLabel("Meal photo file").setInputFiles(grid);
  await otherTool("Near this photo").waitFor();
  await otherTool("Manual entry").click();
  const otherPosts = [];
  other.on("request", r => { if (r.url().startsWith(api) && r.method() !== "GET") otherPosts.push(r.url()); });
  await otherTool("Describe meal in chat").click();
  await other.getByText("Not sent with chat", { exact: true }).waitFor();
  const description = "I had a Royal Burger, steak fries and a tablespoon of ranch at Red Robin in Kent, WA.";
  await mode("manual-meal-chat");
  await other.getByLabel("Meal message", { exact: true }).fill(description);
  const [blankReply] = await Promise.all([
    other.waitForResponse(r => r.url() === `${api}${path}/meal-chat`), otherTool("Send").click(),
  ]);
  assert.deepEqual(blankReply.request().postDataJSON(), { mode: "initial", baseRevision: draft.revision, message: description });
  assert.equal(blankReply.status(), 200);
  const blank = await blankReply.json();
  assert.deepEqual([blank.preview.title, blank.preview.items.length], ["Meal from photo", 3]);
  await otherTool("Use suggested portions").click(); await otherTool("Use stated portions only").click();
  await other.getByText(/Unstated amounts remain unknown/).waitFor();
  assert.deepEqual(otherPosts, [`${api}${path}/meal-chat`], "a selected attachment on a saved blank photo parent is neither a prerequisite nor chat input");
  const proof = r => ({ document: r.document, proposalToken: r.proposalToken });
  const otherField = n => other.getByLabel(n, { exact: true });
  const refine = async (message, basis) => {
    await otherField("Meal message").fill(message);
    const [received] = await Promise.all([other.waitForResponse(r => r.url() === `${api}${path}/meal-chat`), otherTool("Send").click()]);
    assert.equal(received.status(), 200);
    assert.deepEqual(received.request().postDataJSON(), { mode: "conversation", message, baseRevision: draft.revision, sourceProposal: proof(basis) });
    return received.json();
  };
  const targetId = blank.preview.items[1].id;
  const partial = await refine("Actually Renton, and half the fries.", blank);
  assert.match(partial.preview.metadata.locality, /Renton/i);
  assert.deepEqual(partial.preview.items, blank.preview.items, "half of an unknown serving is not a measurement");
  const pending = partial.proposal.portionReview;
  assert.deepEqual([pending.status, pending.itemId, pending.question.itemId, pending.question.code], ["needsPortion", targetId, targetId, "need_portion"]);
  const partialTurn = other.getByRole("log").getByTestId("meal-chat-assistant").last();
  await partialTurn.getByText(pending.question.message, { exact: false }).waitFor();
  await partialTurn.getByText(/Stated locality: Kent.*→ Renton/).waitFor();
  assert.equal(await otherField("Measured quantity").inputValue(), "");
  assert.ok(await otherTool("Review this amount").isDisabled());
  await otherField("Measured quantity").fill("100"); await otherField("Measured unit").selectOption("g");
  const [measured] = await Promise.all([other.waitForResponse(r => r.url() === `${api}${path}/chat`), otherTool("Review this amount").click()]);
  assert.equal(measured.status(), 200);
  assert.deepEqual(measured.request().postDataJSON(), { baseRevision: draft.revision, message: "100", sourceProposal: proof(partial),
    context: { selectedItemId: targetId, intent: "setPortion", portion: { quantity: 100, unit: "g" } } });
  const withAmount = await measured.json();
  assert.deepEqual(withAmount.preview.items[1].portion, { quantity: 100, unit: "g" });
  assert.deepEqual(withAmount.preview.metadata, partial.preview.metadata, "the targeted answer does not lose the place correction");
  const mixed = await refine("Actually Kent, and half the fries.", withAmount);
  assert.match(mixed.preview.metadata.locality, /Kent/i);
  assert.deepEqual(mixed.proposal.portionReview, { status: "changed", itemId: targetId, portion: { quantity: 50, unit: "g" } });
  assert.deepEqual(mixed.preview.items[1].portion, mixed.proposal.portionReview.portion);
  assert.deepEqual(mixed.preview.items.filter(r => r.id !== targetId), withAmount.preview.items.filter(r => r.id !== targetId));
  await other.getByRole("log").getByText(/100 g → 50 g/).waitFor();
  await other.getByRole("heading", { name: "Review meal details and portion" }).waitFor();
  assert.deepEqual(otherPosts, ["meal-chat", "meal-chat", "chat", "meal-chat"].map(route => `${api}${path}/${route}`), "nothing was applied or logged");
  await otherTool("Dismiss").click(); await other.close();
  assert.deepEqual(await read(), draft);
  await button("Back to chat").click();
  const statement = "This was a Cheeseburger Protein Style at In-N-Out in Kent, WA.";
  await field("Meal message").fill(statement);
  const [contextTurn] = await Promise.all([post("/meal-chat"), button("Send").click()]);
  const context = await contextTurn.json();
  assert.deepEqual(context.preview.items, photo.preview.items);
  assert.match(context.preview.metadata.locality, /Kent/i);
  assert.deepEqual(contextTurn.request().postDataJSON(), { mode: "conversation", baseRevision: draft.revision, message: statement,
    sourceProposal: { document: photo.document, proposalToken: photo.proposalToken } });
  assert.equal(traffic.filter(r => r.url().endsWith("/venues/search")).length, 8, "photo and chat do not auto-search places");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async text => { window.copiedVenueTurn = text; },
  } }));
  await page.getByRole("log").getByRole("button", { name: "Copy assistant message", exact: true }).last().press("Enter");
  await page.waitForFunction(() => !!window.copiedVenueTurn);
  assert.doesNotMatch(await page.evaluate(() => window.copiedVenueTurn), /47\.382|-122\.23|latitude|longitude/i);
  await button("Apply to draft").click();
  await page.getByText("Applied to the draft. Nothing has been logged.", { exact: true }).waitFor();
  await button("Check a published menu").click();
  const original = photo.preview.items.find(i => i.included);
  await field("Meal food to match").selectOption(original.id);
  const restaurant = field("Restaurant or dish from restaurant"), dish = field("Printed dish name and size");
  await restaurant.fill("Red Robin"); await dish.fill("Royal Burger");
  const [missing] = await Promise.all([post("/restaurants/lookup"), button("Find restaurant nutrition").click()]);
  assert.equal((await missing.json()).match, "no_match");
  await page.getByText(/No published match in this snapshot/).waitFor();
  assert.equal(await field("Local food name").inputValue(), "Royal Burger");
  await restaurant.fill("In-N-Out"); await dish.fill("Cheeseburger Protein Style");
  const [published] = await Promise.all([post("/restaurants/lookup"), button("Find restaurant nutrition").click()]);
  const [food] = (await published.json()).foods;
  await button("Select Cheeseburger Protein Style").click();
  const replace = button("Replace this food with listed serving");
  assert.ok(await replace.isDisabled()); await field("Listed servings eaten").fill("0.5");
  await replace.click();
  assert.deepEqual((await read()).document.items, photo.preview.items, "menu selection is an unsaved hand edit");
  await field("Keep photo with logged meal").check();
  const [saved, receipt] = await Promise.all([post(path, "PATCH"), post("/confirm"), button("Log meal").click()]);
  const { document } = await saved.json();
  assert.equal(document.items.length, photo.preview.items.length);
  assert.deepEqual(document.items.map(i => i.id), photo.preview.items.map(i => i.id));
  const changed = document.items.find(i => i.id === original.id);
  assert.deepEqual([changed.food.foodId, changed.portion], [food.foodId, { quantity: 0.5, unit: "listed_serving" }]);
  assert.deepEqual([changed.groupId, changed.groupRole, changed.included], [original.groupId, original.groupRole, original.included]);
  assert.deepEqual(document.items.filter(i => i.id !== original.id), photo.preview.items.filter(i => i.id !== original.id));
  assert.equal(traffic.filter(r => r.url().endsWith("/confirm")).length, 1);
  assert.equal(receipt.status(), 200);
  const logged = await receipt.json();
  const kept = await page.request.get(`${api}/meals/${logged.mealId}/photo`);
  assert.equal(kept.headers()["content-type"], "image/jpeg"); assertClean(await kept.body());
  const uploads = await page.evaluate(async () => Promise.all(window.uploadedStills.map(async b => [...new Uint8Array(await b.arrayBuffer())])));
  assert.deepEqual(uploads.map(b => Buffer.from(b)), [bytes, bytes], "only stripped, correctly oriented pixels go to Analyze and Keep");
  const store = await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));
  assert.doesNotMatch(store + JSON.stringify(document) + JSON.stringify(logged) + traffic.map(r => r.url()).join(" "), /47\.382|-122\.23|"latitude"|"longitude"/);
  assert.deepEqual([external, errors], [[], []]);
});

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
