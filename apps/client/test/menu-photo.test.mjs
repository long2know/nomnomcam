import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { assertAppearance, assertReadable, assertVisibleFocus } from "./browser-helpers.mjs";
import { apiResponse, connectToLocalServices } from "./e2e-helpers.mjs";

test("Add Meal menu photo and ranked typed search review an unlogged reference", { timeout: 65_000 }, async (t) => {
  const control = process.env.W5_FIXTURE_CONTROL;
  assert.ok(control, "Set W5_FIXTURE_CONTROL to the isolated Ollama fixture");
  const mode = (value) => writeFile(join(control, "mode"), value);
  await mode("ready");
  t.after(() => mode("ready"));
  const { app, prefix, browser, getCode } = await connectToLocalServices(t, {
    appVariable: "W5_URL", mailVariable: "W5_MAILPIT_URL", temp: join(control, "browser-scratch"),
  });
  assert.equal(prefix, "/nomnomcam");
  const base = `${app.origin}${prefix}`;
  const context = await browser.newContext({ viewport: { width: 320, height: 780 }, colorScheme: "light", locale: "en-US", timezoneId: "UTC" });
  const page = await context.newPage();
  page.setDefaultTimeout(9_000);
  const main = page.getByRole("main");
  const row = main.getByTestId("draft-item-1");
  const button = (name, within = main) => within.getByRole("button", { name, exact: true });
  const field = (name, within = main) => within.getByLabel(name, { exact: true });
  const watch = [];
  let choosers = 0;
  page.on("filechooser", () => choosers++);
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === app.origin && url.pathname.startsWith(`${prefix}/api/v1/`))
      watch.push({ path: url.pathname.slice(`${prefix}/api/v1`.length), method: request.method() });
  });
  const posts = () => watch.filter(({ method, path }) => method !== "GET" && !path.startsWith("/auth/"));
  const menuPath = "/inference/menu-photo";
  const mealReads = () => posts().filter(({ path }) => path.endsWith("/analyze") || path.endsWith("/chat"));
  const response = (path, method, status) => apiResponse(page, app, prefix, path, method, status);
  const menuPreview = main.getByRole("img", { name: "Selected menu photo" });
  const mealPreview = main.getByRole("img", { name: "Selected meal photo" });

  await page.goto(`${base}/add-meal?diary=1`);
  assert.equal(await button("Menu photo or text").count(), 0, "guest does not have a private menu intake");
  await main.getByRole("link", { name: "Sign in for meal photos" }).click();
  await main.getByRole("heading", { name: "Sign in with email" }).waitFor();
  const address = `${randomUUID()}@example.test`;
  await field("Email address").fill(address);
  await button("Request email code").click();
  await field("Six-digit code").fill((await getCode(address)).code);
  await button("Verify and sign in").click();
  await field("Meal name").fill("Synthetic menu lunch");
  await assertAppearance(page, "System", "light");

  const menuPhoto = await image(page, "8 oz. Pad Thai with chicken", "Rice noodles, chicken and peanuts.");
  await field("Meal photo file").setInputFiles(menuPhoto);
  await mealPreview.waitFor();
  const plateUrl = await mealPreview.getAttribute("src");
  await button("Food lookup", row).press("Enter");
  const manualQuery = field("Catalog food name", row);
  await manualQuery.fill("cooked rice");
  await button("Search foods", row).click();
  await button("Rice, white, long-grain, regular, enriched, cooked", row).click();
  await field("Quantity", row).fill("30");
  await manualQuery.fill("a typed query to preserve");
  const menu = button("Menu photo or text");
  const menuBounds = await menu.boundingBox();
  assert.ok(menuBounds && menuBounds.y + menuBounds.height <= 780);
  await menu.focus();
  await assertVisibleFocus(menu);
  await menu.press("Enter");
  const group = main.getByRole("group", { name: "Read one printed menu item" });
  const consent = group.getByText(/Only Read menu photo sends it to your private NomNomCam server/);
  await consent.waitFor();
  await assertReadable(consent, "light");
  assert.equal(await field("Menu photo camera", group).getAttribute("capture"), "environment");
  assert.equal(await field("Menu photo file", group).getAttribute("capture"), null);
  assert.equal(await field("Meal photo file").count(), 0, "only the active picker is mounted");
  assert.equal(choosers, 0, "opening the lookup does not open a photo chooser");
  assert.deepEqual(posts(), [], "opening it neither uploads nor creates a draft");
  const chooser = page.waitForEvent("filechooser");
  await button("Upload menu photo", group).press("Enter");
  await (await chooser).setFiles(menuPhoto);
  await menuPreview.waitFor();
  const attached = await menuPreview.getAttribute("src");
  assert.match(attached, /^blob:/);
  assert.equal(await mealPreview.count(), 0);
  assert.equal(await manualQuery.inputValue(), "a typed query to preserve");
  assert.deepEqual(posts(), [], "selecting and reviewing the preview does not upload");

  const lookup = response(menuPath, "POST", 200);
  await button("Read menu photo", group).press("Enter");
  const reply = await lookup;
  assert.match(await reply.headerValue("cache-control"), /private.*no-store/);
  assert.ok(await reply.request().headerValue("x-csrf-token"), "menu upload uses the private session and CSRF header");
  const { schemaVersion, item, foods } = await reply.json();
  assert.equal(schemaVersion, "menu-extraction.v1");
  assert.deepEqual(item, { name: "Pad Thai with chicken", description: "Rice noodles, chicken and peanuts." });
  await group.getByText("Read from the menu: Pad Thai with chicken", { exact: true }).waitFor();
  await group.getByText(item.description, { exact: true }).waitFor();
  await group.getByText(/reference foods, not the restaurant’s nutrition or serving size/).waitFor();
  const reference = foods.find((food) => food.foodId === "fdc-2708806");
  assert.ok(reference, "menu lookup uses the FNDDS Pad Thai reference");
  assert.equal(reference.version, 1);
  await group.getByText(`${reference.source.publisher} · FoodData Central FNDDS 2021–2023 · fdc-2708806 · Version 1`,
    { exact: true }).waitFor();
  assert.equal(await menuPreview.getAttribute("src"), attached);
  const quantity = field("Menu amount eaten");
  assert.equal(await quantity.count(), 0, "reading does not select a match or estimate its amount");

  await page.emulateMedia({ colorScheme: "dark" });
  await assertAppearance(page, "System", "dark");
  await assertReadable(consent, "dark");
  const choose = button(`Select ${reference.name}`, group);
  await choose.press("Enter");
  assert.equal(await choose.getAttribute("aria-pressed"), "true");
  assert.equal(await quantity.inputValue(), "", "a chosen reference starts without an inferred amount");
  const use = button("Add as a new food");
  assert.equal(await use.isDisabled(), true);
  await main.getByText("Catalog nutrition per 100 g", { exact: true }).waitFor();
  await quantity.fill("125");
  assert.deepEqual(posts(), [{ method: "POST", path: menuPath }], "neither selecting a reference nor editing its amount writes the diary");
  assert.equal(await main.getByTestId("draft-item-2").count(), 0, "no row added before explicit Use");
  await button("Clear menu photo", group).click();
  await menuPreview.waitFor({ state: "detached" });
  assert.equal(await group.getByText(item.description, { exact: true }).count(), 0);
  assert.equal(await canReadBlob(page, attached), false, "clearing revokes the local preview URL");

  await mode("menu-no-match");
  await field("Menu photo file", group).setInputFiles(await image(page, "Moonlight special XJ04", ""));
  await menuPreview.waitFor();
  const unmatched = await menuPreview.getAttribute("src");
  const lookupAgain = response(menuPath, "POST", 200);
  await button("Read menu photo", group).click();
  assert.deepEqual((await (await lookupAgain).json()).foods, []);
  await group.getByText(/No similar catalog foods match/).waitFor();
  await button("Edit name for menu search", group).press("Enter");
  const typed = main.getByRole("group", { name: "Type or paste a dish name" });
  const query = field("Menu dish name", typed);
  assert.equal(await query.inputValue(), "Moonlight special XJ04");
  assert.equal(await query.evaluate((element) => document.activeElement === element), true);
  assert.equal(await canReadBlob(page, unmatched), false, "handoff also releases the preview");
  await query.fill("lentils");
  const similar = response("/foods/references?query=lentils&limit=30", "GET", 200);
  await button("Search menu names", typed).click();
  const { matches } = await (await similar).json();
  const lentils = matches.find(hit => hit.match === "similar" && hit.kind === "prepared");
  assert.ok(lentils);
  await button(`Select ${lentils.food.name}`, typed).waitFor();
  await typed.getByText(/Similar reference · Prepared food/).first().waitFor();
  assert.equal(await quantity.inputValue(), "125", "ranked results do not replace the chosen reference");
  await query.fill(reference.name);
  await button("Search menu names", typed).click();
  await button(`Select ${reference.name}`, typed).press("Enter");
  assert.equal(await quantity.inputValue(), "125", "selecting the same exact reference does not overwrite its amount");
  assert.equal(await manualQuery.inputValue(), "a typed query to preserve");
  assert.equal(await field("Quantity", row).inputValue(), "30", "menu work does not change the manual lookup item");
  assert.deepEqual(mealReads(), [], "menu lookup never uses the plate/chat routes");

  assert.deepEqual(posts(), Array(2).fill({ method: "POST", path: menuPath }));
  await use.press("Enter");
  const added = main.getByTestId("draft-item-2");
  await added.waitFor();
  assert.equal(await field("Quantity", added).inputValue(), "125");
  assert.deepEqual(posts(), Array(2).fill({ method: "POST", path: menuPath }), "Use only changes the local draft");
  await button("Chat about this meal").click();
  assert.equal(await mealPreview.getAttribute("src"), plateUrl, "Chat can still reference the original plate image");
  await button("View selected photo").click();
  assert.equal(await mealPreview.getAttribute("src"), plateUrl);
  const saving = response("/drafts", "POST", 201);
  await button("Save unlogged draft").click();
  const save = await saving;
  const savedDocument = save.request().postDataJSON();
  const [existing, draftItem] = savedDocument.items;
  assert.equal(existing.foodId, "fdc-168878");
  assert.deepEqual(existing.portion, { quantity: 30, unit: "g" });
  assert.equal(draftItem.foodId, reference.foodId);
  assert.equal(draftItem.foodVersion, reference.version);
  assert.deepEqual(draftItem.portion, { quantity: 125, unit: "g" });
  const { draftId, document: saved } = await save.json();
  await main.getByText("Draft saved. No meal has been logged by this draft.", { exact: true }).waitFor();
  const history = await context.request.get(`${base}/api/v1/meals`);
  assert.equal(history.status(), 200);
  assert.deepEqual((await history.json()).meals, []);
  assert.deepEqual(posts().map(({ path }) => path), [menuPath, menuPath, "/drafts"]);
  await page.goto(`${base}/add-meal?diary=1&draft=${draftId}`);
  await field("Meal name").waitFor();
  await button(`Edit item: ${saved.items[1].name}`, added).click();
  assert.equal(await field("Quantity", added).inputValue(), "125");
  assert.equal(await menuPreview.count(), 0);
  assert.deepEqual(await page.evaluate(async () => [
    localStorage.length, sessionStorage.length, (await indexedDB.databases()).length, (await caches.keys()).length,
  ]), [0, 0, 0, 0], "no menu photo or extracted text remains in browser storage");

  await button("Exclude item", added).click();
  await menu.click();
  await query.fill("steak fries");
  const fries = response("/foods/references?query=steak+fries&limit=30", "GET", 200);
  await button("Search menu names", typed).click();
  const choices = (await (await fries).json()).matches;
  assert.ok(!choices.some(hit => /fried steak/i.test(hit.food.name)));
  const retail = choices.find(hit => hit.brand === "RED ROBIN");
  assert.equal(retail.kind, "packaged");
  await button(`Select ${retail.brand} · ${retail.food.name}`, typed).click();
  await main.getByText("Packaged label · Label serving (84 g) · Not a restaurant serving", { exact: true }).waitFor();
  assert.equal(await quantity.inputValue(), "");
  await field("Menu amount unit").selectOption("label_serving");
  await quantity.fill("1");
  const target = field("Add or replace");
  assert.equal(await target.inputValue(), "");
  assert.equal(await use.count(), 0);
  await target.selectOption(saved.items[1].id);
  const replace = button("Replace this food with reference");
  assert.ok(await replace.isDisabled());
  await main.getByText(/Save your edits as an unlogged draft before replacing/).waitFor();
  const exclude = response(`/drafts/${draftId}`, "PATCH", 200);
  await button("Save unlogged draft").click();
  const excluded = (await (await exclude).json()).document;
  await main.getByText(/It stays excluded/).waitFor();
  await replace.click();
  assert.equal(posts().length, 4, "the menu replacement has not been saved or logged");
  const savingReplacement = response(`/drafts/${draftId}`, "PATCH", 200);
  await button("Save unlogged draft").click();
  const changed = (await (await savingReplacement).json()).document;
  assert.deepEqual(changed.items.map(i => i.id), saved.items.map(i => i.id));
  assert.deepEqual(changed.items[0], saved.items[0]);
  assert.deepEqual([changed.items[1].food, changed.items[1].included, changed.items[1].weightMg], [retail.food, false, 84_000]);
  assert.deepEqual(changed.totals, excluded.totals, "the excluded package never counts");
  assert.deepEqual(posts().map(({ path }) => path), [menuPath, menuPath, "/drafts", `/drafts/${draftId}`, `/drafts/${draftId}`]);
});

async function image(page, title, description) {
  const encoded = await page.evaluate(({ title, description }) => {
    const canvas = document.createElement("canvas");
    canvas.width = 900;
    canvas.height = 292;
    const paint = canvas.getContext("2d");
    paint.fillStyle = "white";
    paint.fillRect(0, 0, canvas.width, canvas.height);
    paint.fillStyle = "black";
    paint.font = "bold 62px sans-serif";
    paint.fillText(title, 44, 104);
    paint.font = "34px sans-serif";
    paint.fillText(description, 44, 166);
    return canvas.toDataURL("image/png").split(",")[1];
  }, { title, description });
  return { name: "synthetic-menu.png", mimeType: "image/png", buffer: Buffer.from(encoded, "base64") };
}

async function canReadBlob(page, url) {
  return page.evaluate(async (url) => {
    try { return (await fetch(url)).ok; } catch { return false; }
  }, url);
}
