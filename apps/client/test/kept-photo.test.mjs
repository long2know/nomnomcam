import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { appearanceButton, assertReadable, assertVisibleFocus } from "./browser-helpers.mjs";
import { apiResponse, connectToLocalServices } from "./e2e-helpers.mjs";
import { holdPhotoDecode } from "./phone-fixtures.mjs";

test("kept photos need explicit consent and remain private across sessions and changes", { timeout: 125_000 }, async (t) => {
  const { base, api, open, signIn, response } = await fixture(t);
  const { page, context, main, button, field, heading, writes } = await open();
  await page.goto(`${base}/add-meal`);
  await heading("Take or upload a meal photo").waitFor();
  assert.equal(await button("Upload photo").count(), 0);
  assert.equal(await field("Keep photo with logged meal").count(), 0);
  assert.deepEqual(writes, [], "guest Add Meal never writes");

  const address = `${randomUUID()}@example.test`;
  const signedIn = await signIn(page, address);
  const title = "Synthetic private tray";
  await openManual(page, base, title);
  const original = await makePhoto(page, 96, 48, "#ad5242");
  const replacement = await makePhoto(page, 64, 90, "#2c7d80");
  const choose = (file) => field("Meal photo file").setInputFiles(file);
  const keep = field("Keep photo with logged meal");
  const selected = main.getByRole("img", { name: "Selected meal photo" });
  const saved = main.getByRole("img", { name: "Saved meal photo" });
  const writesBefore = writes.length;
  await appearanceButton(page, "Dark").click();
  await choose(replacement);
  const localUrl = await assertImage(selected, replacement);
  assert.ok(!(await keep.isChecked()), "a new selection is off by default");
  await keep.focus();
  await assertVisibleFocus(keep);
  await assertReadable(main.getByText("Keep photo with logged meal", { exact: true }), "dark");
  await keep.press("Space");
  assert.ok(await keep.isChecked());
  await button("Clear photo").click();
  assert.equal(await keep.count(), 0);
  await assertReleased(page, localUrl);
  await choose(replacement);
  const previousUrl = await assertImage(selected, replacement);
  assert.ok(!(await keep.isChecked()), "clearing and reselecting never carries consent");
  await keep.check();
  const release = await holdPhotoDecode(page, () => choose(original));
  try {
    assert.equal(await assertImage(selected, replacement), previousUrl, "the previous preview stays visible during validation");
  } finally {
    await release();
  }
  const switched = selected.and(page.locator(`img[src]:not([src="${previousUrl}"])`));
  const selectedUrl = await assertImage(switched, original);
  assert.ok(!(await keep.isChecked()), "replacing never carries consent to different bytes");
  await assertReleased(page, previousUrl);

  await keep.check();
  await choose({ ...replacement, buffer: replacement.buffer.subarray(0, -4) });
  await main.getByRole("alert").getByText(/previous photo is still selected/).waitFor();
  assert.equal(await assertImage(selected, original), selectedUrl, "an invalid replacement preserves the original attachment");
  assert.ok(!(await keep.isChecked()), "even a failed replacement revokes consent");
  assert.equal(writes.length, writesBefore, "selecting, clearing, and checking alone never uploads");
  assert.deepEqual(await listMeals(context, api), [], "there is no persisted photo or meal before Log");
  await keep.check();
  await button("Recipe").click();
  assert.equal(await field("Meal photo file").count(), 0, "recipe mode owns the only active picker");
  await field("Recipe photo file").setInputFiles(replacement);
  const recipeUrl = await assertImage(main.getByRole("img", { name: "Selected recipe photo" }), replacement);
  assert.ok(await keep.isChecked(), "the recipe photo doesn’t change consent for the separate meal attachment");
  await button("Meal photo").click();
  assert.equal(await selected.getAttribute("src"), selectedUrl, "the meal attachment survives a scan-mode switch");
  await assertReleased(page, recipeUrl);
  assert.equal(writes.length, writesBefore, "switching scan modes and choosing a recipe photo does not upload");

  const confirms = `${api}/drafts/*/confirm`;
  const first = page.waitForResponse((response) =>
    response.url().startsWith(`${api}/drafts/`) && response.url().endsWith("/confirm") && response.request().method() === "POST");
  await page.evaluate(() => { window.testPausePhotoConfirm = true; });
  const draftCreated = response(page, "/drafts", "POST", 201);
  await button("Log meal").click();
  const { draftId, revision } = await (await draftCreated).json();
  const acknowledged = await first;
  assert.equal(acknowledged.status(), 200, "the real app committed before the wait was stopped");
  const request = acknowledged.request();
  const receipt = await page.evaluate(() => window.testHeldReceipt);
  assert.equal(receipt.version, 1);
  const photoConfirm = `/drafts/${draftId}/confirm`;
  const firstForm = await upload(page, request, 0);
  assert.equal(request.url(), `${api}${photoConfirm}`);
  assert.equal(firstForm.revision, String(revision));
  assert.equal(firstForm.image, digest(original));
  assert.ok(firstForm.key);
  await button("Stop waiting").click();
  await button("Retry confirmation").waitFor();
  assert.ok(await keep.isDisabled());
  assert.equal(await button("Log without photo").count(), 0);
  assert.equal(await selected.getAttribute("src"), selectedUrl, "cancelling the wait doesn’t discard the retry target");

  // Exercise an upload rejected by the proxy before the receipt lookup on retry.
  await page.route(confirms, (route) => route.fulfill({ status: 413 }), { times: 1 });
  const rejectedReplay = response(page, photoConfirm, "POST", 413);
  await button("Retry confirmation").click();
  assert.deepEqual(await upload(page, (await rejectedReplay).request(), 1), firstForm);
  await button("Retry confirmation").waitFor();
  assert.equal(await button("Log without photo").count(), 0, "a later 413 cannot settle a lost earlier response");

  const replay = response(page, photoConfirm, "POST", 200);
  const photoPath = `/meals/${receipt.mealId}/photo`;
  const requested = response(page, photoPath, "GET", 200);
  await button("Retry confirmation").click();
  const delivered = await replay;
  assert.deepEqual(await upload(page, delivered.request(), 2), firstForm);
  assert.deepEqual(await delivered.json(), receipt);
  await assertJpeg(await requested);
  await heading(title).waitFor();
  const savedUrl = await assertImage(saved, original);
  await assertReleased(page, selectedUrl);
  assert.deepEqual((await listMeals(context, api)).map(({ mealId, hasPhoto }) => [mealId, hasPhoto]), [[receipt.mealId, true]]);
  assert.ok(!writes.some(({ path }) => /\/(?:inference|analyze|chat)(?:\/|$)/.test(path)), "keeping a manual photo never calls the model");

  const detail = `${base}/meal/${receipt.mealId}`;
  const other = await open();
  await other.page.goto(detail);
  await other.main.getByText("Sign in to open your private diary.").waitFor();
  assert.equal(await other.main.getByRole("img", { name: "Saved meal photo" }).count(), 0);
  assert.equal((await other.context.request.get(`${api}${photoPath}`)).status(), 401);
  await signIn(other.page, `${randomUUID()}@example.test`);
  assert.equal((await other.context.request.get(`${api}${photoPath}`)).status(), 404, "another owner has no photo access");

  const writesAfterLog = writes.length;
  await button("Replace photo").click();
  await choose(replacement);
  const replacementUrl = await assertImage(selected, replacement);
  assert.equal(writes.length, writesAfterLog, "choosing a replacement only previews it");
  assert.equal(await saved.getAttribute("src"), savedUrl);
  const put = response(page, photoPath, "PUT", 204);
  const revalidated = response(page, photoPath, "GET", 200);
  await button("Replace saved photo").click();
  const replaceForm = await upload(page, (await put).request(), 3);
  assert.deepEqual(replaceForm.keys, ["image"], "confirmed detail PUT has no draft revision");
  assert.equal(replaceForm.image, digest(replacement));
  await assertJpeg(await revalidated);
  await assertImage(saved, replacement);
  await assertReleased(page, savedUrl);
  await assertReleased(page, replacementUrl);

  const updatedUrl = await saved.getAttribute("src");
  const thumb = main.getByRole("img", { name: `Meal photo: ${title}` });
  const revealRow = () => main.getByRole("link", { name: title }).evaluate((row) => row.scrollIntoView({ block: "center" }));
  await main.getByRole("link", { name: "Back to history" }).click();
  await revealRow();
  assert.equal(await thumb.getAttribute("loading"), "lazy");
  const thumbUrl = await assertImage(thumb, replacement);
  await assertReleased(page, updatedUrl);
  await field("Search saved dishes").fill("synthetic tray");
  const filtered = response(page, "/meals?query=synthetic+tray", "GET", 200);
  await button("Search").click();
  assert.equal((await (await filtered).json()).meals[0].hasPhoto, true);
  await revealRow();
  const filteredUrl = await assertImage(thumb, replacement);
  await assertReleased(page, thumbUrl);

  // Email sign-in enforces one code per address per minute across browser contexts.
  await delay(Math.max(0, signedIn.requestedAt + 61_000 - Date.now()));
  const second = await open();
  await signIn(second.page, address, signedIn.messageId);
  await second.page.goto(detail);
  await assertImage(second.main.getByRole("img", { name: "Saved meal photo" }), replacement);
  const repeated = response(second.page, `/meals/${receipt.mealId}/repeat-draft`, "POST", 201);
  await second.button("Use again").click();
  await repeated;
  await second.heading("Add Meal").waitFor();
  assert.equal(await second.field("Keep photo with logged meal").count(), 0);
  assert.equal(await second.main.getByRole("img", { name: "Selected meal photo" }).count(), 0);
  await second.page.goBack();
  const lastSavedUrl = await assertImage(second.main.getByRole("img", { name: "Saved meal photo" }), replacement);
  await second.button("Remove photo").click();
  const modal = second.page.getByRole("dialog");
  await modal.getByRole("button", { name: "Cancel", exact: true }).click();
  await assertImage(second.main.getByRole("img", { name: "Saved meal photo" }), replacement);
  await second.button("Remove photo").click();
  const removed = response(second.page, photoPath, "DELETE", 204);
  await modal.getByRole("button", { name: "Remove photo", exact: true }).click();
  await removed;
  await second.button("Attach photo").waitFor();
  await assertReleased(second.page, lastSavedUrl);
  assert.equal(await second.main.getByRole("img", { name: "Saved meal photo" }).count(), 0);
  assert.equal((await second.context.request.get(`${api}${photoPath}`)).status(), 404);
  await second.main.getByRole("link", { name: "Back to history" }).click();
  await second.main.getByRole("link", { name: title }).waitFor();
  assert.equal(await second.main.getByRole("img", { name: `Meal photo: ${title}` }).count(), 0);

  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Account" }).click();
  await button("Sign out").click();
  await heading("Sign in with email").waitFor();
  await assertReleased(page, filteredUrl);
  await page.goto(detail);
  await main.getByText("Sign in to open your private diary.").waitFor();
  assert.equal(await saved.count(), 0);
});

test("a rejected photo can be dropped explicitly, and attaching later needs its own save", { timeout: 40_000 }, async (t) => {
  const { base, api, open, signIn, response } = await fixture(t);
  const { page, context, main, button, field, heading, writes } = await open();
  await signIn(page, `${randomUUID()}@example.test`);
  const title = "Synthetic no-photo meal";
  await openManual(page, base, title);
  const photo = await makePhoto(page, 94, 72, "#455889");
  // An ordinary still with intact container boundaries but unreadable compressed pixels.
  // It passes client preflight unchanged; the real server must reject it without logging.
  const corrupt = { ...photo, buffer: Buffer.from(photo.buffer) };
  corrupt.buffer[corrupt.buffer.indexOf("IDAT") + 4] = 0;
  await field("Meal photo file").setInputFiles(corrupt);
  await field("Keep photo with logged meal").check();
  const reject = () => page.waitForResponse((result) =>
    result.url().startsWith(`${api}/drafts/`) && result.url().endsWith("/confirm") && result.status() === 422);
  const first = reject();
  await button("Log meal").click();
  const invalid = await first;
  assert.equal((await invalid.json()).code, "invalid_image");
  const target = await upload(page, invalid.request(), 0);
  assert.equal(target.image, digest(corrupt));
  await main.getByText(/The meal wasn’t logged/).waitFor();
  assert.deepEqual(await listMeals(context, api), [], "an actual sanitizer rejection never logs the meal");
  const rejectedAgain = reject();
  await button("Retry confirmation").click();
  assert.deepEqual(await upload(page, (await rejectedAgain).request(), 1), target);
  const confirmed = response(page, invalid.url().slice(api.length), "POST", 200);
  await button("Log without photo").click();
  const acknowledgement = await confirmed;
  assert.deepEqual(acknowledgement.request().postDataJSON(), { expectedRevision: Number(target.revision) });
  assert.notEqual(acknowledgement.request().headers()["idempotency-key"], target.key, "the explicit no-photo choice is a new intent");
  const { mealId } = await acknowledgement.json();
  const photoPath = `/meals/${mealId}/photo`;
  const saved = main.getByRole("img", { name: "Saved meal photo" });
  await heading(title).waitFor();
  await button("Attach photo").waitFor();
  assert.equal(await saved.count(), 0);
  assert.equal((await context.request.get(`${api}${photoPath}`)).status(), 404);

  const writesBeforeAttach = writes.length;
  await button("Attach photo").click();
  await field("Meal photo file").setInputFiles(photo);
  const chosen = main.getByRole("img", { name: "Selected meal photo" });
  const cancelled = await assertImage(chosen, photo);
  await button("Cancel photo change").click();
  await assertReleased(page, cancelled);
  assert.equal(writes.length, writesBeforeAttach);
  await button("Attach photo").click();
  await field("Meal photo file").setInputFiles(photo);
  await assertImage(chosen, photo);
  const loaded = response(page, photoPath, "GET", 200);
  await button("Save photo").click();
  await assertJpeg(await loaded);
  const savedUrl = await assertImage(saved, photo);
  await button("Delete meal").click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete meal" }).click();
  await main.getByText("No confirmed meals match these dates.").waitFor();
  await assertReleased(page, savedUrl);
  assert.equal((await context.request.get(`${api}${photoPath}`)).status(), 404);
});

test("private photo matching is explicit, falls back safely, and reuses the current owned meal", { timeout: 45_000 }, async (t) => {
  const { base, api, open, signIn, response } = await fixture(t);
  const { page, context, main, button, field, heading, writes } = await open();
  await signIn(page, `${randomUUID()}@example.test`);
  const title = "Synthetic possible repeat";
  await openManual(page, base, title);
  const photo = await makePhoto(page, 168, 112, "#38745a");
  const find = button("Find similar saved meals");
  const selected = main.getByRole("img", { name: "Selected meal photo" });
  const matchPath = "/meals/photo-matches";
  const select = async () => {
    const previous = writes.length;
    await field("Meal photo file").setInputFiles(photo);
    const url = await assertImage(selected, photo);
    assert.equal(writes.length, previous, "selecting a matching input does not upload");
    return url;
  };
  await select();
  const empty = response(page, matchPath, "POST", 200);
  await find.click();
  const noMatches = await empty;
  assert.deepEqual(await noMatches.json(), { candidates: [] });
  const query = await upload(page, noMatches.request(), 0, ["image"]);
  assert.equal(query.image, digest(photo));
  assert.equal(query.revision, null);
  assert.equal(noMatches.headers()["cache-control"], "private, no-store");
  await main.getByText(/No close visual matches among your indexed photos/).waitFor();
  assert.ok(await field("Food name").isEditable());
  assert.deepEqual(await listMeals(context, api), [], "matching alone never creates a confirmed meal");

  await field("Keep photo with logged meal").check();
  const logged = waitForLog(page, api);
  await button("Log meal").click();
  const { mealId, version } = await (await logged).json();
  await heading(title).waitFor();
  const detail = `${base}/meal/${mealId}`;
  const originalMeal = (await listMeals(context, api))[0];
  assert.ok(originalMeal.hasPhoto);

  await page.goto(`${base}/add-meal?diary=1`);
  const originalUrl = await select();
  await page.route(`${api}${matchPath}`, (route) => route.fulfill({
    status: 503, contentType: "application/problem+json",
    body: JSON.stringify({ code: "photo_matches_unavailable", detail: "private-problem-marker" }),
  }), { times: 1 });
  const unavailable = response(page, matchPath, "POST", 503);
  await find.click();
  await unavailable;
  await main.getByRole("alert").getByText(/Local photo matching is unavailable/).waitFor();
  assert.equal(await main.getByText(/private-problem-marker/).count(), 0);
  assert.equal(await selected.getAttribute("src"), originalUrl);
  assert.ok(await button("Analyze photo").isEnabled());
  assert.ok(await field("Food name").isEditable());

  const found = response(page, matchPath, "POST", 200);
  await find.click();
  const matched = await found;
  assert.deepEqual(await matched.json(), { candidates: [{ mealId, title, diaryDate: originalMeal.diaryDate }] });
  assert.equal((await upload(page, matched.request(), 1, ["image"])).image, digest(photo));
  const results = main.getByTestId("private-photo-matches");
  const date = new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeZone: "UTC" })
    .format(new Date(`${originalMeal.diaryDate}T00:00:00Z`));
  await results.getByText(`Possible repeat · ${date}`, { exact: true }).waitFor();
  const openMeal = results.getByRole("link", { name: `Open meal: ${title}` });
  assert.equal(await openMeal.getAttribute("href"), new URL(detail).pathname);
  await openMeal.evaluate((link) => link.scrollIntoView({ block: "center" }));
  await assertImage(results.getByRole("img", { name: `Meal photo: ${title}` }), photo);
  assert.equal(await selected.getAttribute("src"), originalUrl, "matching preserves the selected original photo");
  assert.equal(await field("Keep photo with logged meal").isChecked(), false);
  assert.equal((await listMeals(context, api)).length, 1, "suggesting a match does not log or copy anything");

  const updated = await context.newPage();
  await updated.goto(detail);
  await updated.getByRole("button", { name: "Edit meal", exact: true }).click();
  await updated.getByLabel("Meal name", { exact: true }).fill("Updated synthetic plate");
  const correction = waitForLog(updated, api);
  await updated.getByRole("button", { name: "Save correction", exact: true }).click();
  assert.deepEqual(await (await correction).json(), { mealId, version: version + 1 });
  await updated.close();

  const current = response(page, `/meals/${mealId}`, "GET", 200);
  const repeat = response(page, `/meals/${mealId}/repeat-draft`, "POST", 201);
  await results.getByRole("button", { name: `Use again: ${title}` }).click();
  assert.equal((await (await current).json()).version, version + 1);
  const opened = await repeat;
  assert.deepEqual(opened.request().postDataJSON(), { expectedVersion: version + 1 });
  const { draftId } = await opened.json();
  await page.waitForURL((url) => url.searchParams.get("draft") === draftId);
  await heading("Add Meal").waitFor();
  assert.equal(await field("Meal name").inputValue(), "Updated synthetic plate");
  await button("Edit item: Synthetic item").click();
  assert.equal(await field("Food name").inputValue(), "Synthetic item");
  assert.equal(await field("Quantity").inputValue(), "1");
  assert.equal(await selected.count(), 0, "the repeat does not copy the query photo or the kept source photo");
  assert.deepEqual((await listMeals(context, api)).map(({ mealId }) => mealId), [mealId], "the repeat is still an unlogged draft");
  assert.ok(!writes.some(({ path }) => /\/(?:inference|analyze|chat)(?:\/|$)/.test(path)), "matching never calls Ollama");
});

function waitForLog(page, api) {
  return page.waitForResponse((response) =>
    response.url().startsWith(`${api}/drafts/`) && response.url().endsWith("/confirm") &&
    response.request().method() === "POST" && response.status() === 200);
}

async function fixture(t) {
  const { app, prefix, browser, getCode } = await connectToLocalServices(t, {
    appVariable: "W5_URL", mailVariable: "W5_MAILPIT_URL",
  });
  assert.ok(prefix, "run against a mounted notebook, not a root or a public gallery");
  const base = `${app.origin}${prefix}`;
  const api = `${base}/api/v1`;
  const open = async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "en-US", timezoneId: "UTC" });
    const page = await context.newPage();
    page.setDefaultTimeout(9_000);
    await page.addInitScript(() => {
      // Browser automation doesn't consistently report files inside multipart request bodies.
      const fetch = window.fetch;
      window.testUploads = [];
      window.fetch = (input, options) => {
        const send = fetch(input, options);
        const form = options?.body;
        if (form instanceof FormData) {
          const image = form.get("image");
          window.testUploads.push(image.arrayBuffer().then((bytes) => crypto.subtle.digest("SHA-256", bytes)).then((hash) => ({
            path: new URL(input).pathname, key: new Headers(options.headers).get("Idempotency-Key"),
            keys: [...form.keys()], revision: form.get("baseRevision"),
            image: Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join(""),
          })));
          if (window.testPausePhotoConfirm && new URL(input).pathname.endsWith("/confirm")) {
            window.testPausePhotoConfirm = false;
            // Hold delivery to the editor without re-encoding a real browser upload.
            const signal = options.signal;
            window.testHeldReceipt = send.then((response) => response.json());
            return window.testHeldReceipt.then(() => new Promise((_, reject) => {
              if (signal.aborted) reject(signal.reason);
              else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            }));
          }
        }
        return send;
      };
    });
    const main = page.getByRole("main");
    const writes = [];
    page.on("request", (request) => {
      if (request.url().startsWith(`${api}/`) && request.method() !== "GET") writes.push({ path: new URL(request.url()).pathname });
    });
    return {
      page, context, main, writes,
      button: (name) => main.getByRole("button", { name, exact: true }),
      field: (name) => main.getByLabel(name, { exact: true }),
      heading: (name) => main.getByRole("heading", { name, exact: true }),
    };
  };
  const signIn = async (page, address, earlierMessageId) => {
    await page.goto(`${base}/account`);
    await page.getByLabel("Email address", { exact: true }).fill(address);
    const requestedAt = Date.now();
    await page.getByRole("button", { name: "Request email code", exact: true }).click();
    const { code, id } = await getCode(address, earlierMessageId);
    await page.getByLabel("Six-digit code", { exact: true }).fill(code);
    await page.getByRole("button", { name: "Verify and sign in", exact: true }).click();
    await page.getByRole("heading", { name: "Signed in", exact: true }).waitFor();
    return { requestedAt, messageId: id };
  };
  return { base, api, open, signIn, response: (page, ...args) => apiResponse(page, app, prefix, ...args) };
}

async function openManual(page, base, title) {
  await page.goto(`${base}/add-meal?diary=1&entry=manual`);
  const field = (name) => page.getByLabel(name, { exact: true });
  for (const [label, value] of Object.entries({
    "Meal name": title, "Food name": "Synthetic item", "Calories (kcal)": "90",
    "Carbs (g)": "10", "Protein (g)": "6", "Fat (g)": "3",
  })) await field(label).fill(value);
  await page.getByRole("button", { name: "Meal photo", exact: true }).click();
}

async function listMeals(context, api) {
  const response = await context.request.get(`${api}/meals`);
  assert.equal(response.status(), 200);
  return (await response.json()).meals;
}

async function assertJpeg(response) {
  const headers = response.headers();
  assert.equal(headers["content-type"], "image/jpeg");
  assert.equal(headers["cache-control"], "private, no-store");
  assert.equal(headers["x-content-type-options"], "nosniff");
  const data = await response.body();
  assert.ok(data.length <= 2 * 1024 * 1024);
  assert.deepEqual([...data.subarray(0, 3)], [255, 216, 255], "the mounted endpoint returned a bounded sanitized JPEG");
}

function digest({ buffer }) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function upload(page, request, index, fields = request.method() === "POST" ? ["baseRevision", "image"] : ["image"]) {
  assert.match(request.headers()["content-type"], /^multipart\/form-data; boundary=/);
  const entry = await page.evaluate((index) => window.testUploads[index], index);
  assert.equal(entry.path, new URL(request.url()).pathname);
  assert.equal(entry.key, request.headers()["idempotency-key"] ?? null);
  assert.deepEqual(entry.keys, fields);
  return entry;
}

async function assertImage(locator, { width, height }) {
  await locator.waitFor();
  const { url, size } = await locator.evaluate(async (image) => {
    await image.decode();
    return { url: image.currentSrc, size: [image.naturalWidth, image.naturalHeight] };
  });
  assert.deepEqual(size, [width, height], "the on-screen photo must be the expected image");
  assert.equal(await locator.getAttribute("src"), url, "the decoded photo must still be on screen");
  assert.match(url, /^blob:/, "media URL is a tab-local object URL, not a public image path");
  return url;
}

async function assertReleased(page, url) {
  await page.waitForFunction(async (url) => {
    try { await fetch(url); return false; } catch { return true; }
  }, url);
}

async function makePhoto(page, width, height, paint) {
  const png = await page.evaluate(({ width, height, paint }) => {
    const canvas = Object.assign(document.createElement("canvas"), { width, height });
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = paint;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "white";
    ctx.fillRect(10, 10, 16, 20);
    return canvas.toDataURL("image/png").split(",")[1];
  }, { width, height, paint });
  return { width, height, name: "synthetic.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") };
}
