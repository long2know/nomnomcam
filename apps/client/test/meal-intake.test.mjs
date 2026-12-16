import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { assertReadable, assertVisibleFocus } from "./browser-helpers.mjs";
import { apiResponse, connectToLocalServices } from "./e2e-helpers.mjs";
import { eanBars, syntheticCard, uploadPng } from "./intake-fixtures.mjs";

test("Add Meal barcode decodes local pixels and adds one USDA label serving only on Use", { timeout: 55_000 }, async (t) => {
  const { page, main, button, field, row, watch, response, unchangedDiary } = await addMeal(t);
  const barcode = button("Barcode");
  await barcode.focus();
  await assertVisibleFocus(barcode);
  await barcode.press("Enter");
  const group = main.getByRole("group", { name: "Packaged food barcode lookup" });
  const digits = field("Barcode digits", group);
  await digits.waitFor();
  assert.equal(await button("Scan barcode").count(), 0, "there is no second scanner launcher");
  assert.equal(await page.locator("video:visible").count(), 0);
  assert.deepEqual(watch(), [], "opening barcode mode does not request anything");

  await digits.fill("99999999999997");
  await button("Find product", group).click();
  await group.getByText(/No supported packaged label matches/).waitFor();
  assert.equal(await digits.inputValue(), "99999999999997", "a failed match retains the typed barcode");
  assert.equal(await button("Use in draft", group).count(), 0);

  const pixels = [[...eanBars("0044000032029")].map((bit) => bit === "1")];
  const barcodePhoto = await uploadPng(page, pixels, "synthetic-upc");
  const chooser = page.waitForEvent("filechooser");
  await button("Upload barcode photo", group).press("Enter");
  await (await chooser).setFiles(barcodePhoto);
  await group.getByText(/Barcode read on this device/).waitFor();
  assert.match(await digits.inputValue(), /^0+44000032029$/);
  await digits.fill("");
  assert.equal(await field("Meal photo file").count(), 0);
  assert.equal(await main.evaluate((element, { mimeType, name, data }) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([Uint8Array.from(atob(data), (character) => character.charCodeAt(0))], name, { type: mimeType }));
    return element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  }, { name: barcodePhoto.name, mimeType: barcodePhoto.mimeType, data: barcodePhoto.buffer.toString("base64") }), false);
  await group.getByText(/Barcode read on this device/).waitFor();
  assert.match(await digits.inputValue(), /^0+44000032029$/);
  assert.deepEqual(watch(), ["GET /foods/barcode?code=99999999999997"], "decoding sends no image, code, or model request");

  const lookup = response("/foods/barcode?code=00044000032029", "GET", 200);
  await button("Find product", group).click();
  const { match } = await (await lookup).json();
  assert.deepEqual([match.brand, match.food.foodId, match.food.version], ["OREO", "fdc-2500691", 1]);
  await group.getByRole("heading", { name: "CHOCOLATE SANDWICH COOKIES, CHOCOLATE" }).waitFor();
  await group.getByText(/FoodData Central Global Branded · fdc-2500691/).waitFor();
  for (const nutrient of ["Calories: 471 kcal", "Carbs: 73.5 g", "Protein: 2.94 g", "Fat: 20.6 g"]) {
    await group.getByText(nutrient, { exact: true }).waitFor();
  }
  const amount = field("Amount eaten", group);
  const use = button("Use in draft", group);
  assert.equal(await amount.inputValue(), "");
  assert.equal(await use.isDisabled(), true);
  assert.equal(await field("Food name", row(1)).inputValue(), "");
  await field("Amount unit", group).selectOption("label_serving");
  await amount.fill("0.5");
  await use.press("Enter");
  await group.waitFor({ state: "detached" });
  assert.equal(await row(2).count(), 0, "the only untouched placeholder is replaced");
  assert.equal(await field("Quantity", row(1)).inputValue(), "0.5");
  assert.deepEqual(watch(), [
    "GET /foods/barcode?code=99999999999997", "GET /foods/barcode?code=00044000032029",
  ], "Use changes only the editable draft");

  await field("Meal name").fill("Packaged snack");
  const saving = response("/drafts", "POST", 201);
  await button("Save unlogged draft").click();
  const saved = await saving;
  assert.deepEqual(saved.request().postDataJSON().items, [{
    included: true, portion: { quantity: 0.5, unit: "label_serving" }, foodId: "fdc-2500691", foodVersion: 1,
  }]);
  await unchangedDiary();
});

test("Add Meal recipe reads photo and pasted text and reviews half of one of four portions", { timeout: 65_000 }, async (t) => {
  const { page, main, button, field, row, watch, response, unchangedDiary } = await addMeal(t);
  await field("Meal name").fill("Family supper");
  await field("Food name", row(1)).fill("Existing banana");
  await field("Calories (kcal)", row(1)).fill("102");
  await field("Eaten time").fill("12:34");
  const day = await field("Eaten date").inputValue();
  await button("Recipe").press("Enter");
  const group = main.getByRole("group", { name: "Review one recipe" });
  const ingredient = (index) => group.getByRole("group", { name: `Recipe ingredient ${index}` });
  const photo = group.getByRole("img", { name: "Selected recipe photo" });
  assert.equal(await button("Recipe intake").count(), 0, "recipe mode shows real inputs directly");
  assert.equal(await field("Recipe photo camera", group).getAttribute("capture"), "environment");
  assert.equal(await field("Meal photo file").count(), 0);
  const card = await syntheticCard(page);
  assert.equal(await main.evaluate((element, { mimeType, name, data }) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([Uint8Array.from(atob(data), (character) => character.charCodeAt(0))], name, { type: mimeType }));
    return element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  }, { name: card.name, mimeType: card.mimeType, data: card.buffer.toString("base64") }), false, "the active recipe picker handles the pasted photo");
  await photo.waitFor();
  const blob = await photo.getAttribute("src");
  assert.match(blob, /^blob:/);
  assert.deepEqual(watch(), [], "only a local preview exists before Read recipe");

  const recipe = response("/inference/recipe-photo", "POST", 200);
  await button("Read recipe", group).press("Enter");
  const read = await recipe;
  assert.match(await read.headerValue("cache-control"), /private.*no-store/);
  assert.ok(await read.request().headerValue("x-csrf-token"));
  assert.equal((await read.json()).reportedServings, 4);
  await ingredient(1).getByText("Read: raw onions · 1 cup", { exact: true }).waitFor();
  assert.equal(await field("Whole-recipe amount", ingredient(1)).inputValue(), "");
  assert.equal(await field("Portions made", group).inputValue(), "");
  assert.equal(await field("Ingredient reference or manual entry", ingredient(1)).inputValue(), "");
  await field("Ingredient reference or manual entry", ingredient(1)).selectOption("fdc-170000:1");
  await field("Amount unit", ingredient(1)).selectOption("cup_chopped");
  await field("Whole-recipe amount", ingredient(1)).fill("1");
  await field("Ingredient reference or manual entry", ingredient(2)).selectOption("fdc-173410:1");
  await field("Amount unit", ingredient(2)).selectOption("tbsp");
  await field("Whole-recipe amount", ingredient(2)).fill("2");
  await field("Portions made", group).fill("4");
  await field("Portions eaten", group).fill("0.5");
  assert.deepEqual(watch(), ["POST /inference/recipe-photo"]);

  await button("Calculate portions", group).click();
  const totals = group.getByRole("group", { name: "Recipe totals" });
  const eaten = totals.getByText("Calories: 33.454 kcal · Carbs: 1.87 g · Protein: 0.25 g · Fat: 2.899 g", { exact: true });
  await eaten.waitFor();
  await assertReadable(eaten, "light");
  await ingredient(1).getByText("Eaten ingredient · 20 g", { exact: true }).waitFor();
  await ingredient(2).getByText("Eaten ingredient · 3.55 g", { exact: true }).waitFor();
  await ingredient(1).getByText(/FoodData Central SR Legacy/).first().waitFor();
  assert.equal(await row(2).count(), 0);
  await button("Use reviewed portion", totals).press("Enter");
  await group.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(async (url) => fetch(url).then(({ ok }) => ok, () => false), blob), false);
  assert.equal(await field("Food name", row(1)).inputValue(), "Existing banana");
  assert.equal(await field("Quantity", row(2)).inputValue(), "20");
  assert.equal(await field("Quantity", row(3)).inputValue(), "3.55");
  assert.equal(await field("Meal name").inputValue(), "Family supper", "the recipe title does not replace an existing meal title");
  assert.equal(await field("Eaten time").inputValue(), "12:34");

  await button("Recipe").click();
  await button("Paste recipe text", group).click();
  const text = field("Recipe text", group);
  await text.fill("Pantry supper\nZemara powder to taste");
  await button("Read recipe", group).click();
  await ingredient(1).getByText("Read: Zemara powder · to taste", { exact: true }).waitFor();
  await ingredient(1).getByText(/No USDA reference matched/).waitFor();
  assert.equal(await text.inputValue(), "Pantry supper\nZemara powder to taste", "unmatched recipe text stays available");
  assert.equal(await button("Use reviewed portion", group).count(), 0);
  assert.deepEqual(watch(), ["POST /inference/recipe-photo", "POST /recipes/review", "POST /inference/recipe-text"]);

  const saving = response("/drafts", "POST", 201);
  await button("Save unlogged draft").click();
  const saved = await saving;
  const document = saved.request().postDataJSON();
  assert.equal(document.eatenAtUtc, `${day}T12:34:00.000Z`);
  assert.deepEqual(document.items.slice(1), [
    { included: true, portion: { quantity: 20, unit: "g" }, foodId: "fdc-170000", foodVersion: 1 },
    { included: true, portion: { quantity: 3.55, unit: "g" }, foodId: "fdc-173410", foodVersion: 1 },
  ]);
  assert.equal(document.items[0].manualPerUnit.kcalMilli, 102_000);
  await unchangedDiary();
});

test("Add Meal restaurant uses published fractional serving nutrition and preserves notebook details", { timeout: 65_000 }, async (t) => {
  const app = await addMeal(t);
  const { page, main, button, field, row, watch, response, unchangedDiary } = app;
  await button("Restaurant").press("Enter");
  const group = main.getByRole("group", { name: "Restaurant dish lookup" });
  const restaurantQuery = field("Restaurant or dish from restaurant", group);
  const lookup = button("Find restaurant nutrition", group);
  await restaurantQuery.fill("Cheeseburger Protein Style from In-N-Out in Kent, WA.");
  assert.deepEqual(watch(), [], "opening Restaurant and typing does not search");
  const found = response("/restaurants/lookup", "POST", 200);
  await lookup.press("Enter");
  const reply = await found;
  assert.ok(await reply.request().headerValue("x-csrf-token"));
  const { match, foods } = await reply.json();
  assert.equal(match, "exact");
  assert.equal(foods.length, 1);
  const [reference] = foods;
  assert.equal(reference.restaurant, "In-N-Out Burger");
  await group.getByText("Published menu listing · In-N-Out Burger", { exact: true }).waitFor();
  assert.equal(reference.per100Grams, null);
  assert.equal(reference.servings.find(({ unit }) => unit === "listed_serving").milligramsPerUnit, null);
  await group.getByText("Nutrition for one listed serving · No documented weight", { exact: true }).waitFor();
  const attribution = group.getByRole("link", { name: reference.source.publisher, exact: true });
  assert.equal(await attribution.getAttribute("href"), reference.source.url);
  await button("Select Cheeseburger Protein Style", group).press("Enter");
  const selection = group.getByRole("group", { name: "Selected restaurant serving" });
  const use = button("Add as a new food", selection);
  assert.equal(await field("Listed servings eaten", selection).inputValue(), "");
  assert.equal(await use.isDisabled(), true);
  await field("Listed servings eaten", selection).fill("0.5");
  await selection.getByText("For the amount eaten: Calories: 140 kcal · Carbs: 5.5 g · Protein: 8 g · Fat: 9.5 g", { exact: true }).waitFor();
  const title = "My cheeseburger";
  const description = "Half of the lettuce-wrapped burger.";
  await field("Meal dish name", selection).fill(title);
  await field("Short meal description", selection).fill(description);
  assert.equal(await field("Food name", row(1)).inputValue(), "");
  await use.click();
  await group.waitFor({ state: "detached" });
  assert.deepEqual(watch(), ["POST /restaurants/lookup"], "Use does not save or confirm");
  assert.equal(await field("Meal name").inputValue(), title);
  assert.equal(await field("Quantity", row(1)).inputValue(), "0.5");
  assert.equal(await row(2).count(), 0);
  assert.equal(await field("Meal restaurant name").inputValue(), reference.restaurant);
  assert.equal(await field("Meal locality").inputValue(), "Kent, WA");
  assert.equal(await field("Short meal description").inputValue(), description);
  const updatedDescription = `${description} No side.`;
  await field("Short meal description").fill(updatedDescription);
  const saving = response("/drafts", "POST", 201);
  await button("Save unlogged draft").click();
  const saved = await (await saving).json();
  const [item] = saved.document.items;
  assert.deepEqual(item.portion, { quantity: 0.5, unit: "listed_serving" });
  assert.equal(item.weightMg, null, "unweighted servings do not gain a gram conversion");
  assert.deepEqual(item.food, reference);
  assert.deepEqual(item.nutrition, { kcalMilli: 140_000, carbsMg: 5_500, proteinMg: 8_000, fatMg: 9_500 });
  assert.deepEqual(saved.document.metadata, { dishName: title, restaurantName: reference.restaurant, locality: "Kent, WA", description: updatedDescription });
  await unchangedDiary();

  await page.waitForURL((url) => url.searchParams.get("draft") === saved.draftId);
  await page.reload();
  await field("Short meal description").waitFor();
  assert.equal(await field("Short meal description").inputValue(), updatedDescription);
  await button("Restaurant").click();
  await field("Printed dish name and size", group).fill(reference.name);
  await lookup.click();
  await button(`Select ${reference.name}`, group).click();
  await field("Listed servings eaten", selection).fill("0.5");
  const destination = field("Add or replace", selection);
  assert.equal(await destination.inputValue(), "", "a saved food is neither duplicated nor replaced by default");
  assert.ok(await button("Choose Add or Replace", selection).isDisabled());
  await destination.selectOption("add");
  assert.ok(await use.isEnabled());
  await destination.selectOption(item.id);
  assert.equal(await use.count(), 0);
  await button("Replace this food with listed serving", selection).click();
  assert.equal(await row(2).count(), 0);
  const resaving = response(`/drafts/${saved.draftId}`, "PATCH", 200);
  const confirming = response(`/drafts/${saved.draftId}/confirm`, "POST", 200);
  await button("Log meal").click();
  assert.deepEqual((await (await resaving).json()).document, saved.document, "re-selecting the same serving keeps the ID and notebook details");
  const receipt = await (await confirming).json();
  await page.waitForURL(new RegExp(`/meal/${receipt.mealId}(?:\\?|$)`));
  await main.getByText(`Restaurant: ${reference.restaurant}`, { exact: true }).waitFor();
  await main.getByText(updatedDescription, { exact: true }).waitFor();
  await main.getByRole("link", { name: "Back to history" }).click();
  await main.getByRole("listitem").filter({ has: page.getByRole("link", { name: title, exact: true }) })
    .getByText(updatedDescription, { exact: true }).waitFor();
  assert.equal(watch().filter((entry) => entry.includes("/confirm")).length, 1);
  await checkRestaurantHandoff(app, receipt.mealId);
  await checkGenericRestaurantAdd(app);
});

async function checkGenericRestaurantAdd({ base, page, main, button, field, row, watch, response }) {
  const group = main.getByRole("group", { name: "Restaurant dish lookup" });
  const add = async (restaurant, dish) => {
    const start = watch().length;
    await button("Restaurant").click();
    await field("Restaurant or dish from restaurant", group).fill(restaurant);
    if (dish) await field("Printed dish name and size", group).fill(dish);
    await button("Find restaurant nutrition", group).click();
    await button("Search local references", group).click();
    const select = button("Select Hamburger, NFS", group);
    await select.waitFor();
    assert.equal(await field("Reference amount eaten", group).count(), 0, "a broader alternative is never selected for you");
    await select.click();
    await field("Reference amount eaten", group).fill("100");
    await button("Add as a new food", group).click();
    await row(1).getByText(/Generic food reference .* not restaurant nutrition/).waitFor();
    assert.deepEqual(watch().slice(start), ["POST /restaurants/lookup", "GET /foods/references?query=Royal+Burger&limit=30"]);
  };
  const details = async () => Promise.all(["Meal restaurant name", "Meal locality"].map(n => field(n).inputValue()));
  await page.goto(`${base}/add-meal?diary=1`);
  await add("Royal Burger from Red Robin in Kent WA");
  assert.deepEqual(await details(), ["Red Robin", "Kent WA"]);
  const saving = response("/drafts", "POST", 201);
  await button("Save unlogged draft").click();
  const saved = (await (await saving).json()).document;
  assert.deepEqual(saved.metadata, { restaurantName: "Red Robin", locality: "Kent WA" });
  assert.deepEqual(saved.items.map(i => [i.food.name, i.food.restaurant, i.portion]), [["Hamburger, NFS", undefined, { quantity: 100, unit: "g" }]]);

  await page.goto(`${base}/add-meal?diary=1`);
  await field("Meal name").fill("My own meal");
  await button("Dish, restaurant and description").click();
  await field("Meal locality").fill("Renton, WA");
  await field("Short meal description").fill("My own note");
  await add("Grill in the Park", "Royal Burger");
  assert.deepEqual(await details(), ["Grill in the Park", "Renton, WA"]);
  assert.equal(await field("Meal name").inputValue(), "My own meal");
  assert.equal(await field("Short meal description").inputValue(), "My own note");

  await page.goto(`${base}/add-meal?diary=1`);
  await button("Dish, restaurant and description").click();
  await field("Meal restaurant name").fill("A different restaurant");
  await add("Royal Burger from Grill in the Park in Kent, WA");
  assert.deepEqual(await details(), ["A different restaurant", ""], "do not attach a different restaurant’s area");
  assert.equal(watch().filter(entry => entry.endsWith("/confirm")).length, 1);
}

async function checkRestaurantHandoff({ base, page, main, button, field, watch, response }, loggedId) {
  await page.goto(`${base}/add-meal?diary=1`);
  const group = main.getByRole("group", { name: "Restaurant dish lookup" });
  const restaurantQuery = field("Restaurant or dish from restaurant", group);
  const lookup = button("Find restaurant nutrition", group);
  await button("Chat about this meal").click();
  const message = field("Meal message");
  await message.fill("Keep my question");
  const start = watch().length;
  const descriptionText = "I had the Royal Burger with steak fries and ranch dressing from Red Robin in Kent WA";
  const missing = async () => {
    await button("Restaurant").click();
    await restaurantQuery.fill(descriptionText);
    const result = response("/restaurants/lookup", "POST", 200);
    await lookup.click();
    assert.deepEqual(await (await result).json(), { match: "no_match", foods: [], hasMore: false });
    assert.equal(await field("Local food name", group).inputValue(), "Royal Burger");
    assert.equal(await field("Lookup method", group).count(), 0, "the alternative has no model or public search");
  };
  await missing();
  await button("Continue in Chat").click();
  assert.equal(await message.inputValue(), "Keep my question");
  await message.fill("");
  await button("Choose action or food").click();
  await field("Action").selectOption("addItem");
  await missing();
  const alternatives = response("/foods/references?query=Royal+Burger&limit=30", "GET", 200);
  await button("Search local references", group).click();
  const [generic] = (await (await alternatives).json()).matches;
  assert.deepEqual([generic.kind, generic.basis, generic.food.name], ["prepared", "broader", "Hamburger, NFS"]);
  await button(`Select ${generic.food.name}`, group).click();
  await group.getByText(/Generic food reference .* not restaurant nutrition/).waitFor();
  assert.equal(await field("Reference amount eaten", group).inputValue(), "");
  await button("Continue in Chat").click();
  assert.equal(await message.inputValue(), descriptionText);
  assert.ok(await message.evaluate(input => input === document.activeElement));
  assert.deepEqual(watch().slice(start), ["POST /restaurants/lookup", "POST /restaurants/lookup",
    "GET /foods/references?query=Royal+Burger&limit=30"], "handoff does not send, look up a branch, upload or create a draft");
  await writeFile(join(process.env.W5_FIXTURE_CONTROL, "mode"), "restaurant-meal-chat");
  const parent = response("/drafts", "POST", 201);
  const replyTurn = page.waitForResponse(r => r.url().endsWith("/meal-chat"));
  await button("Send").click();
  const draft = await (await parent).json(), turn = await replyTurn;
  assert.deepEqual(turn.request().postDataJSON(), { message: descriptionText, mode: "initial", baseRevision: 1 });
  const preview = await turn.json(), path = `/drafts/${draft.draftId}`;
  assert.deepEqual(preview.preview.metadata, { restaurantName: "Red Robin", locality: "Kent WA" });
  assert.deepEqual(preview.preview.items.map(i => i.name), ["Royal Burger", "steak fries", "ranch dressing"]);
  const beforeLocal = watch().length;
  await button("Check a published menu").click();
  await field("Meal food to match").selectOption(preview.preview.items[1].id);
  assert.equal(await restaurantQuery.inputValue(), "Red Robin");
  assert.equal(await field("Printed dish name and size", group).inputValue(), "steak fries");
  await lookup.click();
  assert.equal(await field("Local food name", group).inputValue(), "steak fries");
  const fries = response("/foods/references?query=steak+fries&limit=30", "GET", 200);
  await button("Search local references", group).click();
  const potato = (await (await fries).json()).matches.find(hit => hit.food.foodId === "fdc-168445");
  await button(`Select ${potato.food.name}`, group).click();
  await field("Reference amount eaten", group).fill("75");
  assert.equal(await button("Add as a new food", group).count(), 0, "a row-specific lookup cannot append");
  const replace = button("Replace this food with reference", group);
  assert.ok(await replace.isDisabled() && await button("Log meal").isDisabled());
  await button("Continue in Chat", group).click();
  assert.equal(await message.inputValue(), "I had steak fries from Red Robin in Kent WA");
  await message.fill("");
  assert.deepEqual(watch().slice(beforeLocal), ["POST /restaurants/lookup", "GET /foods/references?query=steak+fries&limit=30"]);
  const applying = response(path, "PATCH", 200);
  await button("Apply to draft").click();
  const applied = await applying;
  assert.equal(applied.request().postDataJSON().proposalToken, preview.proposalToken);
  const tray = (await applied.json()).document;
  assert.deepEqual(tray.items, preview.preview.items);
  await main.getByText("Applied to the draft. Nothing has been logged.", { exact: true }).waitFor();
  const sinceApply = watch().length;
  assert.equal(await field("Reference amount eaten", group).inputValue(), "75");
  await replace.click();
  assert.deepEqual(watch().slice(sinceApply), [], "the now applicable selection edits only the local draft");
  const saveTray = response(path, "PATCH", 200);
  await button("Save unlogged draft").click();
  const edited = (await (await saveTray).json()).document;
  assert.deepEqual(edited.items.map(i => i.id), tray.items.map(i => i.id));
  assert.deepEqual([edited.items[0], edited.items[2], edited.metadata], [tray.items[0], tray.items[2], tray.metadata]);
  assert.deepEqual([edited.items[1].food, edited.items[1].portion], [potato.food, { quantity: 75, unit: "g" }]);
  assert.equal(watch().slice(start).filter(entry => entry.endsWith("/meal-chat")).length, 1);
  assert.equal(watch().filter(entry => entry.endsWith("/confirm")).length, 1);
  const diary = await page.request.get(`${base}/api/v1/meals`);
  assert.deepEqual((await diary.json()).meals.map(m => m.mealId), [loggedId]);
}

test("Add Meal name searches offer sourced alternatives and scale only explicitly selected label pieces", { timeout: 65_000 }, async (t) => {
  const { page, main, row, button, field, response, watch, unchangedDiary } = await addMeal(t);
  const item = row(1);
  await button("Food lookup", item).click();
  const catalog = field("Catalog food name", item);
  await catalog.fill("raw onions");
  assert.deepEqual(watch(), [], "typing does not search");
  await button("Search foods", item).click();
  await item.getByText(/Similar reference · Ingredient/).first().waitFor();
  await button("Onions, raw", item).waitFor();
  await item.getByText("Local catalog · No model used", { exact: true }).waitFor();
  const arm = button("If needed, try other names with Ollama on my next search", item);
  await catalog.fill("Pad Thai with chicken");
  await arm.click();
  await button("Search foods", item).click();
  await item.getByText(/Exact name · Prepared food/).first().waitFor();
  assert.equal(watch().filter(entry => entry.includes("/inference/food-aliases")).length, 0, "an armed Auto search stops on a good local hit");
  assert.equal(await arm.getAttribute("aria-pressed"), "false", "approval applies only to the submitted search");
  await field("Lookup method", item).selectOption("catalog");
  await catalog.fill("Synthetic public pork dumpling");
  assert.equal(await button("Onions, raw", item).count(), 0, "editing hides results for the old query");
  await button("Search foods", item).click();
  await item.getByText(/No local reference matched/).waitFor();
  assert.equal(await button("Suggest other names locally", item).count(), 0, "catalog-only never offers a provider");
  await field("Lookup method", item).selectOption("auto");
  await arm.click();
  const start = watch().length;
  const model = response("/inference/food-aliases", "POST", 200);
  await button("Search foods", item).click();
  const aliasReply = await model;
  assert.deepEqual(aliasReply.request().postDataJSON(), { query: "Synthetic public pork dumpling" });
  assert.equal(await aliasReply.request().headerValue("x-nomnomcam-inference-provider"), null);
  await button("MìLà Classic Pork Xiao Long Bao", item).waitFor();
  assert.equal(await button("MìLà Classic Pork Xiao Long Bao", item).count(), 1);
  assert.equal(await button("MILA · CHICKEN SOUP DUMPLINGS, CHICKEN", item).count(), 0, "a conflicting filling is not promoted by rephrasing");
  assert.equal(await catalog.inputValue(), "Synthetic public pork dumpling");
  assert.deepEqual(watch().slice(start), [
    "GET /foods/references?query=Synthetic+public+pork+dumpling", "POST /inference/food-aliases",
    "GET /foods/references?query=pork+soup+dumplings", "GET /foods/references?query=pork+xiaolongbao",
  ], "one explicit turn, two distinct compatible local queries and no loop, web, or database write");
  await item.getByText("Local catalog · Search wording from Local · Ollama", { exact: true }).waitFor();
  await page.route("**/api/v1/inference/food-aliases", route => route.fulfill({ status: 503, json: { code: "ai_unavailable" } }));
  await button("Try alternate names automatically", item).click();
  await item.getByText(/previous results are unchanged/).waitFor();
  await button("MìLà Classic Pork Xiao Long Bao", item).waitFor();
  await page.unroute("**/api/v1/inference/food-aliases");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route("**/api/v1/inference/food-aliases", async route => {
    entered.resolve(); await release.promise;
    await route.fulfill({ json: { terms: ["wrong stale name"] } }).catch(() => undefined);
  });
  await button("Try alternate names automatically", item).click();
  await entered.promise;
  await button("Cancel lookup", item).click();
  release.resolve();
  await item.getByText("Stopped. Your search and previous results are unchanged.", { exact: true }).waitFor();
  assert.equal(await catalog.inputValue(), "Synthetic public pork dumpling");
  await button("MìLà Classic Pork Xiao Long Bao", item).waitFor();
  assert.equal(watch().some(request => request.includes("wrong+stale+name")), false);
  await page.unroute("**/api/v1/inference/food-aliases");
  assert.equal(await field("Quantity", item).count(), 0, "no product or count is picked for the user");
  await button("Manual", item).click();

  await button("Menu photo or text").click();
  const group = main.getByRole("group", { name: "Type or paste a dish name" });
  const query = field("Menu dish name", group);
  const researchStart = watch().length;
  await query.fill("Private local text");
  await field("Lookup method", group).selectOption("research");
  assert.equal(await field("Public food name", group).count(), 0);
  await field("Public research source", group).selectOption("google");
  assert.equal(await field("Public food name", group).inputValue(), "");
  assert.deepEqual(watch().slice(researchStart), [], "choosing Google merely mounts a blank public research field");
  await field("Public food name", group).fill("Synthetic public dumpling");
  const checking = response("/food-research/google", "GET", 200);
  await button("Review public name", group).click();
  assert.equal((await (await checking).json()).configured, false, "the loopback fixture has no Gemini key");
  const direct = group.getByRole("link", { name: "Open Google Search" });
  assert.equal(await direct.getAttribute("href"), "https://www.google.com/search?q=Synthetic%20public%20dumpling");
  assert.equal(await button("Send reviewed name to Gemini", group).count(), 0);
  await field("Public research source", group).selectOption("usda-copilot");
  assert.deepEqual(watch().slice(researchStart), ["GET /food-research/google"], "a billing source must be chosen first");
  const capability = response("/food-research/copilot", "GET", 200);
  await button("My Copilot", group).click();
  const state = await capability;
  assert.equal(state.request().headers()["x-nomnomcam-copilot-source"], "personal");
  assert.deepEqual(await state.json(), { referenceAvailable: false, webSearchAvailable: false, reason: "disabled" });
  await group.getByText(/USDA and Copilot research isn’t available for this connection/).waitFor();
  assert.equal(await direct.count(), 0, "only the selected source remains mounted");
  await field("Public research source", group).selectOption("google");
  assert.equal(await field("Public food name", group).inputValue(), "", "switching back does not resurrect a public query");
  assert.deepEqual(watch().slice(researchStart), ["GET /food-research/google", "GET /account/copilot", "GET /food-research/copilot"],
    "no public query, model turn, or external provider traffic before consent");
  await field("Lookup method", group).selectOption("auto");
  assert.equal(await query.inputValue(), "Private local text", "public research stays separate from the local search");
  await query.fill("steamed pork xiaolongbo");
  const before = watch();
  const search = response("/foods/references?query=steamed+pork+xiaolongbo&limit=30", "GET", 200);
  await button("Search menu names", group).click();
  const matches = (await (await search).json()).matches;
  const example = matches.find(hit => hit.food.foodId === "label-mila-classic-pork-xlb");
  assert.deepEqual([example.match, example.kind], ["similar", "manufacturer"]);
  await button("Select LAOBAN DUMPLINGS · PORK SOUP DUMPLINGS, PORK", group).waitFor();
  await button("Select MILA · CHICKEN SOUP DUMPLINGS, CHICKEN", group).waitFor();
  await button(`Select ${example.food.name}`, group).press("Enter");
  const review = main.getByRole("group", { name: "Review menu reference" });
  assert.equal(await review.getByRole("link", { name: "MìLà", exact: true }).getAttribute("href"), example.food.source.url);
  await review.getByText("Label nutrition · Label serving (3 pieces, 75 g)", { exact: true }).waitFor();
  assert.equal(await field("Menu amount eaten", review).inputValue(), "");
  await field("Menu amount unit", review).selectOption("piece");
  await field("Menu amount eaten", review).fill("10");
  await button("Add as a new food", review).click();
  assert.equal(await field("Quantity", item).inputValue(), "10");
  assert.deepEqual(watch().slice(before.length), ["GET /foods/references?query=steamed+pork+xiaolongbo&limit=30"]);
  await field("Meal name").fill("Synthetic ten-piece example");
  const saving = response("/drafts", "POST", 201);
  await button("Save unlogged draft").click();
  const saved = await (await saving).json();
  assert.deepEqual(saved.document.items[0].portion, { quantity: 10, unit: "piece" });
  assert.deepEqual(saved.document.items[0].food, example.food);
  assert.deepEqual(saved.document.totals, { kcalMilli: 500000, carbsMg: 46667, proteinMg: 23333, fatMg: 23333 });
  await unchangedDiary();
});

async function addMeal(t) {
  const control = process.env.W5_FIXTURE_CONTROL;
  assert.ok(control, "Set W5_FIXTURE_CONTROL to the isolated Ollama fixture");
  const mode = () => writeFile(join(control, "mode"), "ready");
  await mode();
  t.after(mode);
  const { app, prefix, browser, getCode } = await connectToLocalServices(t, {
    appVariable: "W5_URL", mailVariable: "W5_MAILPIT_URL", temp: join(control, "browser-scratch"),
  });
  const base = `${app.origin}${prefix}`;
  assert.equal(prefix, "/nomnomcam", "run this gate through the mounted app");
  const context = await browser.newContext({ viewport: { width: 320, height: 780 }, colorScheme: "light", locale: "en-US", timezoneId: "UTC" });
  const page = await context.newPage();
  page.setDefaultTimeout(9_000);
  const main = page.getByRole("main");
  const row = (n) => main.getByTestId(`draft-item-${n}`);
  const button = (name, within = main) => within.getByRole("button", { name, exact: true });
  const field = (name, within = main) => within.getByLabel(name, { exact: true });
  await page.goto(`${base}/add-meal?diary=1`);
  await field("Food name").waitFor();
  assert.equal(await button("Barcode").count(), 0);
  assert.equal(await button("Recipe").count(), 0);
  assert.equal(await button("Restaurant").count(), 0);
  await main.getByRole("link", { name: "Sign in for meal photos" }).click();
  const address = `${randomUUID()}@example.test`;
  await field("Email address").fill(address);
  await button("Request email code").click();
  await field("Six-digit code").fill((await getCode(address)).code);
  await button("Verify and sign in").click();
  await field("Meal name").waitFor();
  for (const name of ["Meal photo", "Menu photo or text", "Barcode", "Recipe", "Restaurant", "Manual entry", "Chat about this meal"]) {
    const bounds = await button(name).boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320 && bounds.y + bounds.height <= 780 &&
      bounds.height >= 44, `${name} is a visible touch target at 320 px`);
  }

  const requests = [];
  const external = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol) && url.origin !== app.origin) external.push(url.origin);
    if (url.origin === app.origin && url.pathname.startsWith(`${prefix}/api/v1/`) && !url.pathname.includes("/api/v1/auth/")) {
      requests.push(`${request.method()} ${url.pathname.slice(`${prefix}/api/v1`.length)}${url.search}`);
    }
  });
  const unchangedDiary = async () => {
    await main.getByText("Draft saved. No meal has been logged by this draft.", { exact: true }).waitFor();
    const result = await context.request.get(`${base}/api/v1/meals`);
    assert.equal(result.status(), 200);
    assert.deepEqual((await result.json()).meals, []);
    assert.equal(requests.some((entry) => entry.includes("/confirm")), false);
    assert.deepEqual(external, [], "no external requests were made");
  };
  return { base, page, main, button, field, row, watch: () => [...requests], unchangedDiary,
    response: (path, method, status) => apiResponse(page, app, prefix, path, method, status) };
}
