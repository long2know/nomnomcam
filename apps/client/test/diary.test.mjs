import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { apiResponse, connectToLocalServices, runLive } from "./e2e-helpers.mjs";

test("the private browser diary drafts, logs, corrects and deletes against the real API", {
  skip: !runLive && "set W3_URL and W3_MAILPIT_URL for the local live services",
  timeout: 100_000,
}, async (t) => {
  const { app, prefix, browser, getCode } = await connectToLocalServices(t);
  const context = await browser.newContext({ viewport: { width: 320, height: 740 }, locale: "en-US", timezoneId: "America/Los_Angeles" });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const main = page.getByRole("main");
  const nav = page.getByRole("navigation", { name: "Primary" });
  const api = (path, method, status) => apiResponse(page, app, prefix, path, method, status);
  const button = (name) => main.getByRole("button", { name, exact: true });
  const field = (name) => main.getByLabel(name, { exact: true });
  const heading = (name) => main.getByRole("heading", { name, exact: true, level: 1 }).waitFor();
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
  await main.getByRole("link", { name: "Open diary" }).click();
  await heading("Today");
  await main.getByRole("heading", { name: "No meals to show" }).waitFor();
  assert.equal(await main.getByText("Guest example", { exact: true }).count(), 0);

  await nav.getByRole("link", { name: "Add Meal" }).click();
  await heading("Add Meal");
  assert.equal(await field("Food name").inputValue(), "");
  const day = await field("Eaten date").inputValue();
  await field("Meal name").fill("Notebook bowl");
  await field("Food name").fill("Olive dressing");
  await field("Calories (kcal)").fill("80");
  await field("Carbs (g)").fill("0");
  await field("Fat (g)").fill("8");
  await button("Log meal").click();
  await main.getByRole("alert").getByText(/Enter all nutrition values/).waitFor();
  assert.equal(requests.filter((request) => request.method() === "POST" && request.url().endsWith("/api/v1/drafts")).length, 0);
  const created = api("/drafts", "POST", 201);
  await button("Save unlogged draft").click();
  const incomplete = await (await created).json();
  assert.deepEqual(incomplete.document.totals, { kcalMilli: 80_000, carbsMg: 0, proteinMg: null, fatMg: 8_000 });
  await main.getByTestId("draft-totals").getByText("Unknown", { exact: true }).waitFor();
  await page.waitForURL((url) => url.searchParams.get("draft") === incomplete.draftId);
  await page.reload();
  await field("Food name").waitFor();
  assert.equal(await field("Protein (g)").inputValue(), "");
  assert.equal(await field("Carbs (g)").inputValue(), "0");

  await field("Protein (g)").fill("0");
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
  await main.getByTestId("meal-totals").getByText("285.4").waitFor();
  if (app.protocol === "https:") {
    assert.equal(new URL(page.url()).pathname, `${prefix}/meal/${mealId}`);
    await page.reload();
    await heading("Notebook bowl");
    await main.getByTestId("meal-totals").getByText("285.4").waitFor();
  }
  await nav.getByRole("link", { name: "Today" }).click();
  await main.getByTestId("confirmed-totals").getByText("285.4").waitFor();
  assert.equal(await main.getByRole("heading", { name: "Notebook bowl", exact: true }).count(), 1);

  await nav.getByRole("link", { name: "History" }).click();
  await field("From date").fill(day);
  await field("To date").fill(day);
  await button("Apply dates").click();
  await page.waitForURL((url) => url.searchParams.get("from") === day && url.searchParams.get("to") === day);
  await main.getByRole("link", { name: "View Notebook bowl" }).click();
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
  await main.getByLabel("Quantity", { exact: true }).nth(1).fill("0.5");
  const updated = api(`/drafts/${correction.draftId}`, "PATCH", 200);
  const corrected = api(`/drafts/${correction.draftId}/confirm`, "POST", 200);
  await button("Save correction").click();
  const saved = await (await updated).json();
  assert.deepEqual(saved.document.items[0].nutrition, correction.document.items[0].nutrition, "the correction must leave dressing unchanged");
  assert.equal(saved.document.items[1].portion.quantity, 0.5);
  assert.deepEqual(await (await corrected).json(), { mealId, version: 2 });
  await heading("Notebook bowl");
  await main.getByTestId("meal-totals").getByText("182.7").waitFor();
  const stale = apiResponse(secondTab, app, prefix, `/drafts/${competingDraft.draftId}/confirm`, "POST", 409);
  await secondTab.getByRole("button", { name: "Save correction", exact: true }).click();
  assert.equal((await (await stale).json()).code, "meal_version_conflict");
  await secondTab.getByRole("alert").getByText(/changed elsewhere/).waitFor();
  assert.equal(await secondTab.getByLabel("Quantity", { exact: true }).nth(1).inputValue(), "0.75");
  await secondTab.close();

  await main.getByRole("link", { name: "Back to history" }).click();
  assert.equal(await field("From date").inputValue(), day);
  assert.equal(await field("To date").inputValue(), day);
  await main.getByRole("link", { name: "View Notebook bowl" }).click();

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

  const beforeGuest = requests.length;
  await page.goto(`${app.origin}${prefix}/sample?diary=1`);
  await heading("Guest sample");
  await button("Apply rice correction").click();
  await main.getByTestId("sample-totals").getByText("375").waitFor();
  assert.deepEqual(requests.slice(beforeGuest).filter((request) => new URL(request.url()).pathname.startsWith(`${prefix}/api/`)), []);
  assert.deepEqual(errors, []);
});
