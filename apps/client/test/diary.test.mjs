import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { appearanceButton, assertAppearance, assertBuildStamp, assertReadable, assertVisibleFocus, launchTestBrowser } from "./browser-helpers.mjs";
import { apiResponse, connectToLocalServices, localServiceUrl, runLive } from "./e2e-helpers.mjs";

test("the private browser diary drafts, logs, corrects and deletes against the real API", {
  skip: !runLive && "set W3_URL and W3_MAILPIT_URL for the local live services",
  timeout: 100_000,
}, async (t) => {
  const { app, prefix, browser, engine, getCode } = await connectToLocalServices(t);
  const context = await browser.newContext({ viewport: { width: 320, height: 740 }, locale: "en-US", timezoneId: "America/Los_Angeles", colorScheme: "light" });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const main = page.getByRole("main");
  const nav = page.getByRole("navigation", { name: "Primary" });
  const api = (path, method, status) => apiResponse(page, app, prefix, path, method, status);
  const button = (name) => main.getByRole("button", { name, exact: true });
  const field = (name) => main.getByLabel(name, { exact: true });
  const heading = async (name) => {
    await main.getByRole("heading", { name, exact: true, level: 1 }).waitFor();
    await assertBuildStamp(page);
  };
  const errors = [];
  const requests = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => requests.push(request));

  await page.goto(`${app.origin}${prefix}/account`);
  const email = `${randomUUID()}@example.test`;
  await field("Email address").fill(email);
  await button("Request email code").click();
  await field("Six-digit code").fill((await getCode(email)).code);
  const verified = api("/auth/verify", "POST", 200);
  await button("Verify and sign in").click();
  const verification = await verified;
  if (app.protocol === "https:") {
    assert.equal(verification.headers()["cache-control"], "private, no-store");
    const name = "__Secure-NomNomCam.Session.v1";
    const raw = (await verification.headerValues("set-cookie")).find(value => value.startsWith(`${name}=`));
    assert.ok(raw && !/;\s*domain=/i.test(raw), "TLS sign-in must set a host-only session cookie");
    const cookie = (await context.cookies(`${app.origin}${prefix}/api/v1/auth/session`)).find(value => value.name === name);
    assert.ok(cookie?.secure && cookie.httpOnly && cookie.sameSite === "Lax" &&
      cookie.path === `${prefix}/api` && cookie.domain === app.hostname, "the browser must accept the scoped secure session");
    assert.ok(!(await context.cookies(`${app.origin}${prefix}/history`)).some(value => value.name === name),
      "the browser must not send the API session to the SPA path");
  }
  let releaseDay;
  const heldDay = new Promise((resolve) => { releaseDay = resolve; });
  await page.route(`${app.origin}${prefix}/api/v1/diary`, async (route) => {
    await heldDay;
    await route.abort("internetdisconnected");
  }, { times: 1 });
  try {
    await main.getByRole("link", { name: "Open diary" }).click();
    await heading("Today");
    await main.getByRole("status").getByText("Loading diary…").waitFor();
    for (const name of ["Add from photo", "Add manually"]) {
      await main.getByRole("link", { name }).waitFor();
    }
  } finally {
    releaseDay();
  }
  await main.getByRole("heading", { name: "Diary unavailable" }).waitFor();
  assert.equal(await main.getByTestId("confirmed-totals").count(), 0, "an unavailable diary must not show zero totals");
  await button("Try again").click();
  await main.getByRole("heading", { name: "No meals to show" }).waitFor();
  assert.equal(await main.getByText("Guest example", { exact: true }).count(), 0);

  await nav.getByRole("link", { name: "Add Meal" }).click();
  await heading("Add Meal");
  await appearanceButton(page, "Dark").click();
  await assertAppearance(page, "Dark", "dark");
  const assistant = main.getByTestId("draft-tools");
  await assertReadable(assistant.getByRole("heading", { name: "Add from a photo" }), "dark");
  await assistant.getByLabel("Meal photo file").setInputFiles({
    name: "wrong-format.txt", mimeType: "text/plain", buffer: Buffer.from("Not a photo"),
  });
  const photoError = assistant.getByRole("alert").getByText(/Choose JPEG, PNG, WebP or GIF/);
  await photoError.waitFor();
  await assertReadable(photoError, "dark");
  assert.equal(await field("Food name").inputValue(), "");
  const day = await field("Eaten date").inputValue();
  await field("Meal name").fill("Notebook bowl");
  await field("Food name").fill("Olive dressing");
  await field("Calories (kcal)").fill("80");
  await field("Carbs (g)").fill("0");
  await field("Fat (g)").fill("8");
  await field("Protein (g)").fill("100001");
  await button("Log meal").click();
  await main.getByRole("alert").getByText(/nutrition must be between 0 and 100,000/).waitFor();
  assert.equal(requests.filter((request) => request.method() === "POST" && request.url().endsWith("/api/v1/drafts")).length, 0);
  await field("Protein (g)").fill("");
  const created = api("/drafts", "POST", 201);
  await button("Save unlogged draft").click();
  const incomplete = await (await created).json();
  assert.deepEqual(incomplete.document.totals, { kcalMilli: 80_000, carbsMg: 0, proteinMg: null, fatMg: 8_000 });
  await main.getByTestId("draft-totals").getByText("Unknown", { exact: true }).waitFor();
  await page.waitForURL((url) => url.searchParams.get("draft") === incomplete.draftId);
  await page.reload();
  await button("Edit item: Olive dressing").press("Enter");
  await field("Food name").waitFor();
  await assertAppearance(page, "Dark", "dark");
  await assertReadable(field("Food name"), "dark");
  assert.equal(await field("Protein (g)").inputValue(), "");
  assert.equal(await field("Carbs (g)").inputValue(), "0");

  await button("Add item").click();
  await button("Food lookup").nth(1).click();
  await field("Catalog food name").fill("cooked rice");
  await button("Search foods").click();
  const rice = button("Rice, white, long-grain, regular, enriched, cooked");
  await rice.waitFor();
  assert.ok(await main.evaluate((element) => element.scrollWidth <= element.clientWidth &&
    document.documentElement.scrollWidth <= window.innerWidth), "long catalog food names must fit the 320px editor");
  await rice.click();
  await button("Cup of cooked rice").click();

  const confirmationPath = `/drafts/${incomplete.draftId}/confirm`;
  let firstConfirmation;
  await page.route(`${app.origin}${prefix}/api/v1${confirmationPath}`, async (route) => {
    const acknowledgement = await route.fetch();
    firstConfirmation = { status: acknowledgement.status(), key: route.request().headers()["idempotency-key"] };
    await route.abort("connectionreset");
  }, { times: 1 });
  await button("Log meal").click();
  await button("Retry confirmation").waitFor();
  await main.getByRole("heading", { name: "Confirmation pending", exact: true }).waitFor();
  assert.equal(firstConfirmation?.status, 200, "the actual server accepted the first attempt but the browser lost the response");
  assert.ok(firstConfirmation.key);
  assert.equal(await main.getByText("Confirmed meal", { exact: true }).count(), 0);
  const acknowledged = api(confirmationPath, "POST", 200);
  await button("Retry confirmation").click();
  const response = await acknowledged;
  assert.equal(response.request().headers()["idempotency-key"], firstConfirmation.key);
  const { mealId, version } = await response.json();
  assert.equal(version, 1);
  await heading("Notebook bowl");
  await main.getByTestId("meal-totals").getByRole("heading", { name: "Incomplete: Protein", exact: true }).waitFor();
  await main.getByText("Protein: Unknown", { exact: true }).waitFor();
  await main.getByTestId("meal-totals").getByText("285.4").waitFor();
  if (app.protocol === "https:") {
    assert.equal(new URL(page.url()).pathname, `${prefix}/meal/${mealId}`);
    await page.reload();
    await heading("Notebook bowl");
    await main.getByTestId("meal-totals").getByText("285.4").waitFor();
  }
  await nav.getByRole("link", { name: "Today" }).click();
  await main.getByTestId("confirmed-totals").getByRole("heading", { name: "Incomplete: Protein", exact: true }).waitFor();
  await main.getByTestId("confirmed-totals").getByText("285.4").waitFor();
  await assertBuildStamp(page);
  assert.equal(await main.getByRole("link", { name: "Notebook bowl", exact: true }).count(), 1);
  await visual(page, engine, "private-today-320");

  await nav.getByRole("link", { name: "History" }).click();
  await heading("History");
  await button("Date range").click();
  await field("From date").fill(day);
  await field("To date").fill(day);
  await button("Apply dates").click();
  await page.waitForURL((url) => url.searchParams.get("from") === day && url.searchParams.get("to") === day);
  await main.getByText("Incomplete: Protein", { exact: true }).waitFor();
  await main.getByRole("link", { name: "Notebook bowl", exact: true }).click();
  await heading("Notebook bowl");
  const openCorrection = async () => {
    const draftResponse = api(`/meals/${mealId}/edit-draft`, "POST", 201);
    await button("Edit meal").click();
    const draft = await (await draftResponse).json();
    await heading("Edit meal");
    return draft;
  };
  const discarded = await openCorrection();
  await main.getByLabel("Quantity", { exact: true }).nth(1).fill("0.5");
  await button("Discard draft").click();
  await page.getByRole("dialog", { name: "Discard this draft?" }).getByRole("button", { name: "Cancel" }).click();
  assert.equal(await main.getByLabel("Quantity", { exact: true }).nth(1).inputValue(), "0.5");
  await button("Discard draft").click();
  const discard = api(`/drafts/${discarded.draftId}?expectedRevision=${discarded.revision}`, "DELETE", 204);
  await page.getByRole("dialog", { name: "Discard this draft?" }).getByRole("button", { name: "Discard draft" }).click();
  await discard;
  await heading("Notebook bowl");
  await main.getByTestId("meal-totals").getByText("285.4").waitFor();

  const secondTab = await context.newPage();
  secondTab.setDefaultTimeout(10_000);
  await secondTab.goto(page.url());
  const competingEdit = apiResponse(secondTab, app, prefix, `/meals/${mealId}/edit-draft`, "POST", 201);
  await secondTab.getByRole("button", { name: "Edit meal", exact: true }).click();
  const competingDraft = await (await competingEdit).json();
  await secondTab.getByRole("heading", { name: "Edit meal", level: 1 }).waitFor();
  await secondTab.getByLabel("Quantity", { exact: true }).nth(1).fill("0.75");

  const correction = await openCorrection();
  await field("Protein (g)").fill("0");
  await main.getByLabel("Quantity", { exact: true }).nth(1).fill("0.5");
  const updated = api(`/drafts/${correction.draftId}`, "PATCH", 200);
  const corrected = api(`/drafts/${correction.draftId}/confirm`, "POST", 200);
  await button("Save correction").click();
  const saved = await (await updated).json();
  assert.equal(saved.document.items[0].id, correction.document.items[0].id);
  assert.deepEqual(saved.document.items[0].nutrition, { ...correction.document.items[0].nutrition, proteinMg: 0 },
    "filling the unknown keeps the dressing's other nutrients");
  assert.equal(saved.document.items[1].portion.quantity, 0.5);
  assert.deepEqual(await (await corrected).json(), { mealId, version: 2 });
  await heading("Notebook bowl");
  await main.getByTestId("meal-totals").getByRole("heading", { name: "Meal totals" }).waitFor();
  await main.getByTestId("meal-totals").getByText("182.7").waitFor();
  const correctedDay = await (await context.request.get(`${app.origin}${prefix}/api/v1/diary?date=${day}`)).json();
  assert.equal(correctedDay.mealCount, 1);
  assert.equal(correctedDay.totals.kcalMilli, 182_700, "correction replaces, not adds to, the original day contribution");
  const stale = apiResponse(secondTab, app, prefix, `/drafts/${competingDraft.draftId}/confirm`, "POST", 409);
  await secondTab.getByRole("button", { name: "Save correction", exact: true }).click();
  assert.equal((await (await stale).json()).code, "meal_version_conflict");
  await secondTab.getByRole("alert").getByText(/changed elsewhere/).waitFor();
  assert.equal(await secondTab.getByLabel("Quantity", { exact: true }).nth(1).inputValue(), "0.75");
  await secondTab.close();

  await main.getByRole("link", { name: "Back to history" }).click();
  assert.equal(await field("From date").inputValue(), day);
  assert.equal(await field("To date").inputValue(), day);
  await main.getByRole("link", { name: "Notebook bowl", exact: true }).click();

  await button("Delete meal").click();
  await page.getByRole("dialog", { name: "Delete this meal?" }).getByRole("button", { name: "Cancel" }).click();
  await main.getByTestId("meal-totals").getByText("182.7").waitFor();
  await button("Delete meal").click();
  const removed = api(`/meals/${mealId}?expectedVersion=2`, "DELETE", 204);
  await page.getByRole("dialog", { name: "Delete this meal?" }).getByRole("button", { name: "Delete meal" }).click();
  await removed;
  await heading("History");
  await main.getByRole("heading", { name: "No meals to show" }).waitFor();
  assert.equal(await field("From date").inputValue(), day);

  // Real recorded dates cross UTC midnight and remain stable after changing the account zone.
  const apiBase = `${app.origin}${prefix}/api/v1`;
  const { csrfToken } = await (await context.request.get(`${apiBase}/auth/session`)).json();
  assert.ok(csrfToken);
  const headers = { origin: app.origin, "x-csrf-token": csrfToken };
  const setZone = async (timeZone) => {
    const changed = await context.request.patch(`${apiBase}/account/preferences`, { headers, data: { timeZone } });
    assert.equal(changed.status(), 200);
  };
  const seedMeal = async (title, diaryDate, eatenAtUtc) => {
    const created = await context.request.post(`${apiBase}/drafts`, { headers, data: {
      title, diaryDate, eatenAtUtc, items: [{ name: "Illustrative toast", included: true, portion: { quantity: 1, unit: "portion" },
        manualPerUnit: { kcalMilli: 80_000, carbsMg: 12_000, proteinMg: 2_000, fatMg: 2_000 } }],
    } });
    assert.equal(created.status(), 201);
    const draft = await created.json();
    assert.equal(draft.document.diaryDate, diaryDate);
    const confirmed = await context.request.post(`${apiBase}/drafts/${draft.draftId}/confirm`, {
      headers: { ...headers, "idempotency-key": randomUUID() }, data: { expectedRevision: draft.revision },
    });
    assert.equal(confirmed.status(), 200);
  };
  const from = "2026-01-01";
  const to = "2026-01-02";
  await setZone("Pacific/Kiritimati");
  await seedMeal("Toast after midnight", to, "2026-01-01T10:15:00Z");
  await seedMeal("Second toast", to, "2026-01-01T10:05:00Z");
  await seedMeal("Earlier toast", from, "2025-12-31T10:20:00Z");
  await setZone("America/Los_Angeles");
  await page.route((url) => url.pathname === `${prefix}/api/v1/meals`, async (route) => {
    const url = new URL(route.request().url());
    assert.equal(url.searchParams.get("from"), from);
    assert.equal(url.searchParams.get("to"), to);
    url.searchParams.set("limit", 1);
    await route.fulfill({ response: await route.fetch({ url: url.href }) });
  });
  await page.goto(`${app.origin}${prefix}/history?diary=1&from=${from}&to=${to}`);
  const newestDate = "Friday, January 2, 2026";
  const olderDate = "Thursday, January 1, 2026";
  const newest = main.getByRole("list", { name: newestDate });
  const toast = newest.getByRole("link", { name: "Toast after midnight", exact: true });
  await toast.waitFor();
  await newest.getByText(/12:15\s*AM · Pacific\/Kiritimati/).waitFor();
  await button("Load more").click();
  await newest.getByRole("link", { name: "Second toast", exact: true }).waitFor();
  assert.equal(await main.getByRole("heading", { name: newestDate, exact: true }).count(), 1, "a continued date gets no duplicate heading");
  await button("Load more").click();
  await main.getByRole("list", { name: olderDate }).getByRole("link", { name: "Earlier toast", exact: true }).waitFor();
  assert.ok(await main.evaluate((element) => element.scrollWidth <= element.clientWidth &&
    document.documentElement.scrollWidth <= window.innerWidth), "grouped history fits mobile");
  await visual(page, engine, "history-320");
  await page.setViewportSize({ width: 1440, height: 900 });
  await visual(page, engine, "history-desktop");
  await page.setViewportSize({ width: 320, height: 740 });
  await toast.focus();
  await assertVisibleFocus(toast);
  await page.keyboard.press("Enter");
  await heading("Toast after midnight");
  await main.getByText(new RegExp(`${newestDate} · 12:15\\s*AM · Pacific/Kiritimati`)).waitFor();
  await visual(page, engine, "meal-320");
  await main.getByRole("link", { name: "Back to history" }).click();
  await toast.waitFor();
  assert.equal(await field("From date").inputValue(), from);
  assert.equal(await field("To date").inputValue(), to);

  const beforeGuest = requests.length;
  await page.goto(`${app.origin}${prefix}/sample?diary=1`);
  await heading("Guest sample");
  await button("Apply rice correction").click();
  await main.getByTestId("sample-totals").getByText("375").waitFor();
  assert.deepEqual(requests.slice(beforeGuest).filter((request) => new URL(request.url()).pathname.startsWith(`${prefix}/api/`)), []);
  assert.deepEqual(errors, []);
});

test("private History searches and reuses a saved dish without logging until confirmation", {
  skip: !runLive && "set W3_URL and W3_MAILPIT_URL for the local live services",
  timeout: 100_000,
}, async (t) => {
  const { app, prefix, browser, getCode } = await connectToLocalServices(t);
  const context = await browser.newContext({ viewport: { width: 320, height: 740 }, locale: "en-US" });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const main = page.getByRole("main");
  const button = (name) => main.getByRole("button", { name, exact: true });
  const field = (name) => main.getByLabel(name, { exact: true });
  const heading = (name) => main.getByRole("heading", { name, level: 1, exact: true }).waitFor();
  const api = (path, method, status) => apiResponse(page, app, prefix, path, method, status);
  const requests = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));

  const root = `${app.origin}${prefix}`;
  await page.goto(`${root}/account`);
  const email = `${randomUUID()}@example.test`;
  await field("Email address").fill(email);
  await button("Request email code").click();
  await field("Six-digit code").fill((await getCode(email)).code);
  await button("Verify and sign in").click();
  await main.getByRole("link", { name: "Open diary" }).waitFor();

  const apiBase = `${root}/api/v1`;
  const read = async (path) => {
    const response = await context.request.get(`${apiBase}${path}`);
    assert.equal(response.status(), 200);
    return response.json();
  };
  const { csrfToken } = await read("/auth/session");
  assert.ok(csrfToken);
  const headers = { origin: app.origin, "x-csrf-token": csrfToken };
  const zone = "Pacific/Kiritimati";
  const zoneChange = await context.request.patch(`${apiBase}/account/preferences`, { headers, data: { timeZone: zone } });
  assert.equal(zoneChange.status(), 200);
  const confirm = async (draft) => {
    const response = await context.request.post(`${apiBase}/drafts/${draft.draftId}/confirm`, {
      headers: { ...headers, "idempotency-key": randomUUID() }, data: { expectedRevision: draft.revision },
    });
    assert.equal(response.status(), 200);
    return response.json();
  };
  const seed = async (title, diaryDate, eatenAtUtc, name = "Garlic") => {
    const response = await context.request.post(`${apiBase}/drafts`, { headers, data: {
      title, diaryDate, eatenAtUtc, items: [{ name, included: true, portion: { quantity: 1, unit: "portion" },
        manualPerUnit: { kcalMilli: 120_000, carbsMg: 18_000, proteinMg: 5_000, fatMg: 4_000 } }],
    } });
    assert.equal(response.status(), 201);
    return confirm(await response.json());
  };
  const oldDay = "2026-01-01";
  const recentDay = "2026-01-02";
  const olderTitle = "Sésame Noodles";
  const newerTitle = "Sesame, noodles!";
  const older = await seed(olderTitle, oldDay, "2026-01-01T04:30:00Z");
  const newer = await seed(newerTitle, recentDay, "2026-01-02T03:30:00Z");
  await seed("Olive toast", recentDay, "2026-01-02T03:00:00Z", "Olives");

  await page.goto(`${root}/history?diary=1&from=${oldDay}&to=${recentDay}`);
  const search = field("Search saved dishes");
  await main.getByRole("link", { name: "Olive toast" }).waitFor();
  const terms = "NOODLES garlic";
  await search.fill(terms);
  await search.focus();
  await assertVisibleFocus(search);
  const searched = api(`/meals?from=${oldDay}&to=${recentDay}&query=NOODLES+garlic`, "GET", 200);
  await page.keyboard.press("Enter");
  assert.deepEqual((await (await searched).json()).meals.map(({ mealId }) => mealId), [newer.mealId, older.mealId]);
  assert.equal(await main.getByRole("link", { name: "Olive toast" }).count(), 0);
  assert.equal(new URL(page.url()).searchParams.has("query"), false);
  await main.getByRole("link", { name: newerTitle, exact: true }).click();
  await heading(newerTitle);
  const similar = main.getByRole("list", { name: "Similar saved dishes" });
  await similar.getByRole("link", { name: olderTitle, exact: true }).click();
  await heading(olderTitle);
  await main.getByRole("link", { name: "Back to history" }).click();
  assert.equal(await search.inputValue(), terms);
  assert.equal(await field("From date").inputValue(), oldDay);
  assert.equal(await field("To date").inputValue(), recentDay);
  await main.getByRole("link", { name: olderTitle, exact: true }).click();
  await heading(olderTitle);

  const correction = await context.request.post(`${apiBase}/meals/${older.mealId}/edit-draft`, {
    headers, data: { expectedVersion: older.version },
  });
  assert.equal(correction.status(), 201);
  assert.deepEqual(await confirm(await correction.json()), { mealId: older.mealId, version: 2 });
  const source = await read(`/meals/${older.mealId}`);
  const repeat = `/meals/${source.mealId}/repeat-draft`;
  const conflict = api(repeat, "POST", 409);
  await button("Use again").click();
  assert.equal((await (await conflict).json()).code, "meal_version_conflict");
  await main.getByRole("alert").getByText(/changed elsewhere/).waitFor();
  assert.ok(await button("Use again").isDisabled());
  const reloaded = api(`/meals/${older.mealId}`, "GET", 200);
  await button("Reload meal").click();
  assert.equal((await (await reloaded).json()).version, 2);
  const useAgain = main.getByRole("button", { name: "Use again", exact: true, disabled: false });
  await useAgain.waitFor();
  await heading(olderTitle);
  const originallyToday = await read("/diary");
  assert.equal(originallyToday.mealCount, 0);

  const atReuse = requests.length;
  await useAgain.focus();
  // React applies the focus outline after the native focus event.
  await page.waitForFunction((element) => {
    const style = getComputedStyle(element);
    return element === document.activeElement && style.outlineStyle !== "none" && parseFloat(style.outlineOffset) > 0;
  }, await useAgain.elementHandle());
  await assertVisibleFocus(useAgain);
  const opened = api(repeat, "POST", 201);
  await page.keyboard.press("Enter");
  const response = await opened;
  assert.deepEqual(response.request().postDataJSON(), { expectedVersion: 2 });
  const draft = await response.json();
  assert.equal(draft.correction, null);
  assert.equal(draft.document.entryTimeZone, zone);
  assert.equal(draft.document.diaryDate, originallyToday.diaryDate);
  assert.deepEqual(draft.document.totals, source.document.totals);
  assert.notEqual(draft.document.items[0].id, source.document.items[0].id);
  await heading("Add Meal");
  assert.equal(await field("Eaten date").inputValue(), originallyToday.diaryDate);
  await main.getByText("Draft saved. No meal has been logged by this draft.", { exact: true }).waitFor();
  await button("Edit item: Garlic").click();
  assert.equal(await field("Quantity").inputValue(), "1");
  await field("Quantity").fill("0.5");
  const saved = api(`/drafts/${draft.draftId}`, "PATCH", 200);
  await button("Save unlogged draft").click();
  const adjusted = await (await saved).json();
  assert.equal(adjusted.document.items[0].id, draft.document.items[0].id);
  assert.deepEqual(adjusted.document.items[0].portion, { quantity: 0.5, unit: "portion" });
  assert.equal(adjusted.document.totals.kcalMilli, 60_000);
  assert.equal((await read("/diary")).mealCount, 0);
  assert.deepEqual(await read(`/meals/${older.mealId}`), source);

  const logged = api(`/drafts/${draft.draftId}/confirm`, "POST", 200);
  await button("Log meal").click();
  assert.notEqual((await (await logged).json()).mealId, source.mealId);
  await heading(olderTitle);
  const today = await read("/diary");
  assert.equal(today.mealCount, 1);
  assert.equal(today.totals.kcalMilli, 60_000);
  assert.equal((await read(`/diary?date=${oldDay}`)).totals.kcalMilli, 120_000);
  assert.deepEqual(requests.slice(atReuse).filter((path) => /\/(?:inference\/|analyze$|chat$|photo$)/.test(path)), []);
});

const exportBase = new URL("../dist/build-base.json", import.meta.url);

test("everyday diary uses full server days, repeats without logging and copies only the current confirmed meal", {
  skip: !runLive && !existsSync(exportBase) && "export the web client first",
  timeout: 90_000,
}, async t => {
  const app = runLive ? localServiceUrl("W3_URL", ["http:", "https:"]) :
    new URL(JSON.parse(await readFile(exportBase, "utf8")).baseUrl, "https://diary.fixture.invalid");
  const prefix = app.pathname.replace(/\/$/, ""), root = app.origin + prefix;
  const browser = await launchTestBrowser(t, process.env.CHROMIUM_PATH);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: "en-US", timezoneId: "UTC", serviceWorkers: "block" });
  page.setDefaultTimeout(8_000);
  await page.clock.install({ time: new Date("2026-03-09T06:58:00Z") });
  const initial = "2026-03-08", tomorrow = "2026-03-09";
  let today = initial, timeZone = "America/Los_Angeles", version = 1;
  const mealId = randomUUID(), title = "Breakfast bowl", eatenAtUtc = "2026-03-08T15:30:00Z";
  const totals = { kcalMilli: 70000, carbsMg: 0, proteinMg: null, fatMg: null };
  const knownSubtotal = { ...totals, proteinMg: 0 };
  const summary = { mealId, version, title, diaryDate: initial, entryTimeZone: timeZone, eatenAtUtc, totals, knownSubtotal };
  const item = (name, nutrition, included = true) => ({
    id: randomUUID(), name, nutrition, included, portion: { quantity: 1, unit: "portion" }, food: null, manualPerUnit: nutrition,
    origins: Object.fromEntries(["name", "portion", "included", "group", ...Object.keys(nutrition)].map(key =>
      [key, { kind: nutrition[key] === null ? "unknown" : "manual", pinned: true }])),
  });
  const unmeasured = item("Mint leaves", { kcalMilli: null, carbsMg: null, proteinMg: null, fatMg: null }, false);
  unmeasured.portion.unit = "unspecified";
  const confirmed = { title, diaryDate: initial, eatenAtUtc, entryTimeZone: timeZone, totals, knownSubtotal,
    metadata: { locality: "Private place", description: "Private description" }, assumptions: ["Private note"], questions: ["Private reply"],
    items: [item("Egg", knownSubtotal), item("Tea", { ...totals, kcalMilli: 0 }), item("Excluded sauce", knownSubtotal, false), unmeasured] };
  const rice = item("Jasmine rice", knownSubtotal);
  rice.portion = { quantity: 0.5, unit: "cup_cooked" };
  rice.manualPerUnit = null;
  for (const key of ["portion", "kcalMilli", "carbsMg", "proteinMg"]) rice.origins[key] = { kind: "estimated", pinned: false };
  const saved = { draftId: randomUUID(), revision: 2, correction: null, expiresAtUtc: "2026-03-15T12:00:00Z",
    document: { ...confirmed, title: "Rice for lunch", items: [rice, confirmed.items[2]] } };
  const empty = { mealCount: 0, totals: { kcalMilli: 0, carbsMg: 0, proteinMg: 0, fatMg: 0 }, meals: [], nextCursor: null };
  const full = { mealCount: 21, meals: [summary], nextCursor: "next-page", totals: { ...totals, kcalMilli: 520500 },
    knownSubtotal: { ...knownSubtotal, kcalMilli: 520500 } };
  const errors = [], writes = [], days = [], history = [];
  let draft, changedInOtherTab = false;
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    window.copies = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => {
      if (window.denyCopy) throw new Error("Clipboard not permitted");
      window.copies.push(text);
    } } });
  });
  await page.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.slice(prefix.length);
    if (url.origin !== app.origin || !url.pathname.startsWith(prefix)) {
      errors.push("unexpected external request");
      return route.abort();
    }
    if (!path.startsWith("/api/")) {
      if (runLive) return route.continue();
      const file = path.startsWith("/_expo/") || path === "/favicon.ico" ? path.slice(1) : "index.html";
      return route.fulfill({ path: fileURLToPath(new URL(`../dist/${file}`, import.meta.url)) });
    }
    const endpoint = path.slice("/api/v1".length);
    if (request.method() === "GET") {
      if (endpoint === "/auth/session") return route.fulfill({ json: { authenticated: true, available: true, timeZone, csrfToken: "fixture" } });
      if (endpoint === "/diary") {
        const date = url.searchParams.get("date");
        days.push(date);
        const diaryDate = date ?? today;
        const corrected = { ...empty, mealCount: 1, totals: { ...empty.totals, kcalMilli: 91000 },
          meals: [{ ...summary, mealId: randomUUID(), diaryDate, title: "Other tab", totals: { ...empty.totals, kcalMilli: 91000 }, knownSubtotal: undefined }] };
        return route.fulfill({ json: { diaryDate, timeZone, ...(diaryDate === initial ? full : changedInOtherTab && diaryDate === tomorrow ? corrected : empty) } });
      }
      if (endpoint === "/meals") {
        history.push(url.searchParams);
        return route.fulfill({ json: { meals: [summary], nextCursor: null } });
      }
      if (endpoint === `/meals/${mealId}`) return route.fulfill({ json: { mealId, version, document: confirmed } });
      if (endpoint === `/meals/${mealId}/similar`) return route.fulfill({ json: { meals: [] } });
      if (draft && endpoint === `/drafts/${draft.draftId}`) return route.fulfill({ json: draft });
      if (endpoint === `/drafts/${saved.draftId}`) return route.fulfill({ json: saved });
      if (endpoint === "/drafts") return route.fulfill({ json: { drafts: [{ draftId: saved.draftId, title: saved.document.title,
        diaryDate: saved.document.diaryDate, expiresAtUtc: saved.expiresAtUtc, isCorrection: false }] } });
    } else {
      writes.push([endpoint, request.method(), request.postDataJSON()]);
      const repeat = endpoint === `/meals/${mealId}/repeat-draft`;
      if (repeat || endpoint === `/meals/${mealId}/edit-draft`) {
        draft = { draftId: randomUUID(), revision: 1, correction: repeat ? null : { mealId, expectedVersion: version },
          document: repeat ? { ...confirmed, items: confirmed.items.map(row => ({ ...row, id: randomUUID() })),
            metadata: undefined, diaryDate: today, entryTimeZone: timeZone, eatenAtUtc: "2026-03-09T07:01:00Z" } : confirmed };
        return route.fulfill({ status: 201, json: draft });
      }
    }
    errors.push(`${request.method()} ${endpoint}`);
    return route.abort();
  });
  const main = page.getByRole("main");
  const button = name => main.getByRole("button", { name, exact: true });
  const link = name => main.getByRole("link", { name, exact: true });
  const field = name => main.getByLabel(name, { exact: true });
  const nav = name => page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name, exact: true });
  const day = main.getByTestId("confirmed-totals");
  const checkFacts = async panel => {
    await panel.getByRole("heading", { name: "Incomplete: Protein, Fat", exact: true }).waitFor();
    await panel.getByTestId("summary-carbsMg").getByText("0 g", { exact: true }).waitFor();
    await panel.getByTestId("summary-proteinMg").getByText("0 g known", { exact: true }).waitFor();
    await panel.getByTestId("summary-fatMg").getByText("Unknown", { exact: true }).waitFor();
  };
  await page.goto(`${root}/?diary=1`);
  await day.getByText("21 meals").waitFor();
  await day.getByText("520.5 kcal").waitFor();
  await checkFacts(day);
  await link("See full day in history").waitFor();
  await link(title).waitFor();
  assert.equal(await main.getByText(timeZone).count(), 1, "the day names its zone once, not on each meal");
  assert.equal(history.length, 0, "a populated day already has recent meals and does not need History");
  await visual(page, browser.browserType().name(), "day-partial");
  today = tomorrow;
  await page.clock.fastForward(180_000);
  await day.getByText("0 meals").waitFor();
  await main.getByText("Monday, March 9, 2026", { exact: true }).waitFor();
  changedInOtherTab = true;
  timeZone = "Pacific/Kiritimati";
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await day.getByText("91 kcal").waitFor();
  await main.getByText(timeZone, { exact: true }).waitFor();
  await link("Add manually").click();
  await main.getByText(`Entry time zone: ${timeZone}`, { exact: true }).waitFor();
  assert.equal(await field("Eaten date").inputValue(), tomorrow, "a new draft uses the changed diary zone without resetting the session");
  await page.goBack();
  const recent = main.getByRole("list", { name: "Recent meals" });
  await recent.getByText("Protein: 0 g known", { exact: true }).waitFor();
  assert.equal(history.at(-1).get("to"), initial);
  const limit = Number(history.at(-1).get("limit"));
  assert.ok(limit > 0 && limit <= 3, "only request a few prior meals");
  assert.deepEqual(writes, []);
  await button(`Use again: ${title}`).press("Enter");
  await field("Meal name").waitFor();
  assert.equal(await field("Eaten date").inputValue(), tomorrow);
  assert.deepEqual(writes, [[`/meals/${mealId}/repeat-draft`, "POST", { expectedVersion: 1 }]]);
  const egg = main.getByTestId("draft-item-1"), tea = main.getByTestId("draft-item-2");
  const sauce = main.getByTestId("draft-item-3"), mint = main.getByTestId("draft-item-4");
  await egg.getByText("1 portion · Included", { exact: true }).waitFor();
  await sauce.getByText("1 portion · Excluded", { exact: true }).waitFor();
  await mint.getByText("amount unknown · Excluded", { exact: true }).waitFor();
  assert.equal(await field("Food name").count(), 0, "the repeated list starts compact");
  const editEgg = button("Edit item: Egg");
  assert.equal(await editEgg.getAttribute("aria-expanded"), "false");
  const last = await button("Edit item: Mint leaves").boundingBox();
  assert.ok(last.height >= 44 && last.y + last.height <= page.viewportSize().height && last.y + last.height <= (await button("Add item").boundingBox()).y,
    "the whole four-item scan fits on the phone before Add item");
  await visual(page, browser.browserType().name(), "repeat-portions");
  await editEgg.press("Enter");
  await page.keyboard.press("Tab");
  await egg.getByLabel("Quantity", { exact: true }).and(page.locator(":focus")).waitFor();
  assert.equal(await egg.getByLabel("Carbs (g)").inputValue(), "0");
  assert.equal(await egg.getByLabel("Fat (g)").inputValue(), "");
  await egg.getByLabel("Quantity", { exact: true }).fill("0.5");
  await button("Close item: Egg").click();
  await egg.getByText("0.5 portion · Included", { exact: true }).waitFor();
  await button("Edit item: Excluded sauce").click();
  await sauce.getByRole("button", { name: "Include item" }).click();
  await button("Close item: Excluded sauce").click();
  await sauce.getByText("1 portion · Included", { exact: true }).waitFor();
  await tea.getByText("1 portion · Included", { exact: true }).waitFor();
  await page.reload();
  await egg.getByText("1 portion · Included", { exact: true }).waitFor();
  await sauce.getByText("1 portion · Excluded", { exact: true }).waitFor();
  assert.equal(writes.length, 1, "expanding and adjusting a repeat never auto-saves or logs it");

  const noOverflow = async () => assert.ok(await main.evaluate(element =>
    element.scrollWidth <= element.clientWidth && document.documentElement.scrollWidth <= window.innerWidth));
  const first = main.getByTestId("draft-item-1"), second = main.getByTestId("draft-item-2");
  const checkResume = async () => {
    await first.waitFor();
    const controls = main.getByRole("group", { name: "Add items to this draft" });
    const [food, last, tools] = await Promise.all([first, second, controls].map(locator => locator.boundingBox()));
    assert.ok(food.y >= 0 && food.y + food.height <= last.y && last.y + last.height <= Math.min(tools.y, page.viewportSize().height),
      `saved foods must be on screen before capture tools, got rows ${food.y}–${last.y + last.height}, tools ${tools.y}`);
    const heading = await main.getByRole("heading", { name: saved.document.title, exact: true }).boundingBox();
    assert.ok(heading.y >= 0 && heading.y < food.y);
    await first.getByText("Estimated 0.5 cup cooked · Included", { exact: true }).waitFor();
    await first.getByText("AI estimate", { exact: true }).waitFor();
    await second.getByRole("heading", { name: "Excluded sauce" }).waitFor();
    await second.getByText("1 portion · Excluded", { exact: true }).waitFor();
    assert.equal(await button("Edit item: Jasmine rice").getAttribute("aria-expanded"), "false");
    assert.equal(await field("Meal photo file").count() + await field("Meal message").count(), 0);
    assert.equal(await field("Eaten date").inputValue(), initial);
    assert.equal(await field("Eaten time").inputValue(), "08:30");
    assert.ok(await button("Log meal").isEnabled());
    await noOverflow();
  };
  for (const [width, height] of [[320, 760], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await nav("Today").click();
    const expiry = main.getByRole("group", { name: "Saved drafts" }).getByText(/Expires/);
    assert.ok(await expiry.evaluate(el => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight)),
      "the saved day and expiry fit together on a phone");
    await link(`Resume unlogged meal: ${saved.document.title}`).press("Enter");
    await checkResume();
    await button("Edit item: Jasmine rice").click();
    assert.equal(await field("Quantity").inputValue(), "0.5");
    await field("Quantity").fill("1");
    await button("Exclude item").click();
    await button("Close item: Jasmine rice").click();
    await first.getByText("1 cup cooked · Excluded", { exact: true }).waitFor();
    await page.reload();
    await checkResume();
    await visual(page, browser.browserType().name(), `resume-${width}`);
  }
  await page.goto(`${root}/add-meal?diary=1&draft=${saved.draftId}&entry=photo`);
  await checkResume();
  assert.equal(writes.length, 1, "resuming, editing and reloading do not save, call a model or log");
  await button("Meal photo").click();
  await field("Meal photo file").waitFor({ state: "attached" });
  await button("Chat about this meal").click();
  await field("Meal message").and(page.locator(":focus")).waitFor();

  await page.goto(`${root}/add-meal?diary=1&draft=${draft.draftId}&date=${initial}&entry=chat`);
  assert.equal(await field("Eaten date").inputValue(), tomorrow, "a saved draft takes precedence over the link date");
  assert.equal(await field("Meal message").count(), 0);
  await editEgg.click();
  assert.equal(await egg.getByLabel("Food name").inputValue(), "Egg");
  await page.goto(`${root}/add-meal?diary=1&draft=${draft.draftId}&entry=manual`);
  assert.equal(await egg.getByLabel("Food name").inputValue(), "Egg", "an explicit manual link opens the full editor");
  assert.equal(await button("Manual entry").getAttribute("aria-pressed"), "true");

  await nav("Today").click();
  await button("Yesterday").click();
  await day.getByText("21 meals").waitFor();
  assert.equal(days.at(-1), initial);
  today = "2026-03-10";
  await page.clock.fastForward(3 * 60 * 60_000);
  const resumed = apiResponse(page, app, prefix, `/diary?date=${initial}`, "GET", 200);
  await page.evaluate(() => document.dispatchEvent(new Event("resume")));
  await resumed;
  assert.equal(new URL(page.url()).searchParams.get("date"), initial);
  for (const [name, entry] of [["Add manually", "manual"], ["Add from photo", "photo"], ["Describe", "chat"]]) {
    await link(name).click();
    assert.equal(await field("Eaten date").inputValue(), initial);
    assert.equal(new URL(page.url()).searchParams.get("entry"), entry);
    if (entry === "chat") await field("Meal message").and(page.locator(":focus")).waitFor();
    if (entry === "photo") await field("Meal photo file").waitFor({ state: "attached" });
    if (entry === "manual") {
      await field("Meal name").fill("Unsaved dinner");
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.clock.fastForward(1000);
      assert.equal(await field("Meal name").inputValue(), "Unsaved dinner");
    }
    await page.goBack();
    await day.getByText("21 meals").waitFor();
  }
  await button("Choose date").click();
  await field("Diary date").fill("2026-02-11");
  await button("View day").click();
  await day.getByText("0 meals").waitFor();
  assert.equal(days.at(-1), "2026-02-11");
  await button("Today").click();
  await main.getByText("Tuesday, March 10, 2026", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.has("date"), false);
  await nav("History").click();
  await page.setViewportSize({ width: 320, height: 760 });
  const historyDay = main.getByRole("list", { name: "Sunday, March 8, 2026", exact: true });
  await historyDay.getByText("Protein: 0 g known", { exact: true }).waitFor();
  await historyDay.getByText("Incomplete: Protein, Fat", { exact: true }).waitFor();
  await historyDay.getByText(/8:30\s*AM · America\/Los_Angeles/).waitFor();
  await noOverflow();
  await visual(page, browser.browserType().name(), "history-partial");
  await link("View this day").click();
  await day.getByText("520.5 kcal").waitFor();
  assert.equal(days.at(-1), initial);
  await main.getByRole("list", { name: "Confirmed meals" }).getByText(/8:30\s*AM · America\/Los_Angeles/).waitFor();
  await noOverflow();
  await link(title).click();
  await checkFacts(main.getByTestId("meal-totals"));
  await main.getByText("Protein: Unknown", { exact: true }).waitFor();
  await noOverflow();
  const firstFood = await main.getByRole("heading", { name: "Egg", exact: true }).boundingBox();
  assert.ok(firstFood.y + firstFood.height <= page.viewportSize().height && firstFood.y < (await button("Edit meal").boundingBox()).y,
    "on phones, food comes before the secondary controls");
  await visual(page, browser.browserType().name(), "confirmed-partial");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await checkFacts(main.getByTestId("meal-totals"));
  const totalsBox = await main.getByTestId("meal-totals").boundingBox();
  const edit = await button("Edit meal").boundingBox(), copy = await button("Copy totals").boundingBox();
  assert.ok(edit.y >= totalsBox.y + totalsBox.height && edit.y < totalsBox.y + totalsBox.height + edit.height * 2,
    "desktop editing follows the totals without waiting for the end of the item column");
  assert.ok(copy.x + copy.width <= totalsBox.x + totalsBox.width && copy.y > edit.y && copy.y + copy.height <= page.viewportSize().height,
    "desktop tracker controls stay within the visible totals column");
  await visual(page, browser.browserType().name(), "confirmed-desktop");
  await page.setViewportSize({ width: 320, height: 760 });
  await page.reload();
  await checkFacts(main.getByTestId("meal-totals"));
  assert.deepEqual(await page.evaluate(() => window.copies), []);
  await button("Copy foods & portions").click();
  await main.getByRole("status").getByText("Foods & portions copied.").waitFor();
  await button("Copy totals").click();
  await main.getByRole("status").getByText("Totals copied.").waitFor();
  const [foods, nutrition] = await page.evaluate(() => window.copies);
  assert.match(foods, /Egg: 1 portion/);
  assert.match(foods, /Tea: 1 portion/);
  assert.doesNotMatch(foods + nutrition, /Private|Excluded|Mint leaves|[a-f\d]{8}-[a-f\d-]{27}/);
  assert.match(nutrition, /Incomplete\nCalories: 70 kcal\nCarbs: 0 g\nProtein: 0 g known\nFat: Unknown/);
  await page.evaluate(() => { window.denyCopy = true; });
  await button("Copy totals").click();
  await main.getByRole("alert").getByText(/Couldn’t copy/).waitFor();
  const fallback = field("Totals to copy");
  await fallback.press("Control+a");
  assert.equal(await fallback.evaluate(input => input.value.slice(input.selectionStart, input.selectionEnd)), nutrition);
  version++;
  await button("Copy totals").click();
  await main.getByRole("alert").getByText(/changed elsewhere/).waitFor();
  assert.equal(await fallback.count(), 0, "no stale text is offered after a version change");
  assert.ok(await button("Copy foods & portions").isDisabled());
  await button("Reload meal").click();
  await button("Fill missing nutrition: Tea").click();
  const focused = tea.locator(":focus");
  await focused.waitFor();
  assert.equal(await tea.getByLabel("Food name").inputValue(), "Tea");
  assert.ok((await focused.boundingBox()).y >= 8, "the correction target has room for its focus ring");
  assert.deepEqual(writes.slice(1), [[`/meals/${mealId}/edit-draft`, "POST", { expectedVersion: 2 }]]);
  assert.deepEqual(errors, []);
});

async function visual(page, engine, name) {
  if (process.env.W3_SCREENSHOTS !== "1" || process.env.CI) return;
  const directory = new URL(`../.cache/screenshots/${engine}/`, import.meta.url);
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: fileURLToPath(new URL(`${name}.png`, directory)), animations: "disabled" });
}
