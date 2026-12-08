import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { apiResponse, connectToLocalServices } from "./e2e-helpers.mjs";

test("recipe photo and paste calculate a sourced share before adding editable local rows", { timeout: 55_000 }, async (t) => {
  const { app, prefix, browser, getCode } = await connectToLocalServices(t, {
    appVariable: "RECIPE_URL", mailVariable: "RECIPE_MAILPIT_URL",
  });
  const base = `${app.origin}${prefix}`;
  const context = await browser.newContext({ viewport: { width: 420, height: 850 }, locale: "en-US", timezoneId: "UTC" });
  const page = await context.newPage();
  page.setDefaultTimeout(9_000);
  // The host serves its normal SPA shell; only this Expo export has the isolated mount route.
  await page.route(`${base}/recipe-harness?diary=1`, async (route) =>
    route.fulfill({ response: await route.fetch({ url: `${base}/add-meal?diary=1` }) }));
  const main = page.getByRole("main");
  const group = main.getByRole("group", { name: "Review one recipe" });
  const ingredient = (index) => group.getByRole("group", { name: `Recipe ingredient ${index}` });
  const button = (name, within = group) => within.getByRole("button", { name, exact: true });
  const field = (name, within = group) => within.getByLabel(name, { exact: true });
  const seen = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === app.origin && url.pathname.startsWith(`${prefix}/api/v1/`) && request.method() !== "GET") {
      const path = url.pathname.slice(`${prefix}/api/v1`.length);
      if (!path.startsWith("/auth/")) seen.push(path);
    }
  });

  await page.goto(`${base}/recipe-harness?diary=1`);
  assert.equal(await button("Recipe intake", main).count(), 0, "guests cannot open recipe intake");
  await page.goto(`${base}/account`);
  const address = `${randomUUID()}@example.test`;
  await field("Email address", main).fill(address);
  await button("Request email code", main).click();
  await field("Six-digit code", main).fill((await getCode(address)).code);
  await button("Verify and sign in", main).click();
  await main.getByRole("heading", { name: "Signed in" }).waitFor();
  await page.goto(`${base}/recipe-harness?diary=1`);
  await button("Recipe intake", main).press("Enter");
  const photo = group.getByRole("img", { name: "Selected recipe photo" });
  assert.equal(await field("Recipe photo camera").getAttribute("capture"), "environment");
  assert.equal(await field("Recipe photo file").getAttribute("capture"), null);
  const chooser = page.waitForEvent("filechooser");
  await button("Upload recipe photo").press("Enter");
  await (await chooser).setFiles(await syntheticCard(page));
  await photo.waitFor();
  const blob = await photo.getAttribute("src");
  assert.match(blob, /^blob:/);
  assert.deepEqual(seen, [], "selecting a file shows only a local preview");

  const photoPath = "/inference/recipe-photo";
  const read = apiResponse(page, app, prefix, photoPath, "POST", 200);
  await button("Read recipe").press("Enter");
  const extracted = await read;
  assert.match(await extracted.headerValue("cache-control"), /private.*no-store/);
  assert.ok(await extracted.request().headerValue("x-csrf-token"));
  const result = await extracted.json();
  assert.equal(result.title, "Buttered onions");
  assert.equal(result.reportedServings, 4);
  await ingredient(1).getByText("Read: raw onions · 1 cup", { exact: true }).waitFor();
  assert.equal(await field("Whole-recipe amount", ingredient(1)).inputValue(), "");
  assert.equal(await field("Portions made").inputValue(), "");
  assert.equal(await field("Ingredient reference or manual entry", ingredient(1)).inputValue(), "");
  assert.equal(await button("Use reviewed portion").count(), 0);

  await field("Ingredient reference or manual entry", ingredient(1)).selectOption("fdc-170000:1");
  await field("Amount unit", ingredient(1)).selectOption("cup_chopped");
  await field("Whole-recipe amount", ingredient(1)).fill("1");
  await field("Ingredient reference or manual entry", ingredient(2)).selectOption("fdc-173410:1");
  await field("Amount unit", ingredient(2)).selectOption("tbsp");
  await field("Whole-recipe amount", ingredient(2)).fill("2");
  await field("Portions made").fill("4");
  await field("Portions eaten").fill("0.5");
  assert.deepEqual(seen, [photoPath], "reviewing matches and amounts does not write or calculate automatically");

  const reviewPath = "/recipes/review";
  await button("Calculate portions").click();
  const totals = group.getByRole("group", { name: "Recipe totals" });
  await totals.getByText("Calories: 33.454 kcal · Carbs: 1.87 g · Protein: 0.25 g · Fat: 2.899 g", { exact: true }).waitFor();
  await totals.getByText("Calories: 267.628 kcal · Carbs: 14.961 g · Protein: 2.001 g · Fat: 23.192 g", { exact: true }).waitFor();
  await ingredient(1).getByText("Eaten ingredient · 20 g", { exact: true }).waitFor();
  await ingredient(2).getByText("Eaten ingredient · 3.55 g", { exact: true }).waitFor();
  await main.getByText("Local draft ingredients: 1", { exact: true }).waitFor();
  await field("Portions eaten").fill("1");
  await totals.waitFor({ state: "detached" });
  assert.equal(await button("Use reviewed portion").count(), 0, "edits revoke the previously reviewed portion");
  await field("Portions eaten").fill("1/2");
  await button("Calculate portions").click();
  await button("Use reviewed portion").waitFor();
  assert.deepEqual(seen, [photoPath, reviewPath, reviewPath]);

  await button("Use reviewed portion").press("Enter");
  await group.waitFor({ state: "detached" });
  await main.getByText("Local draft ingredients: 3", { exact: true }).waitFor();
  await main.getByText("Existing banana", { exact: true }).waitFor();
  await main.getByText("Local draft title: Buttered onions", { exact: true }).waitFor();
  await main.getByText("fdc-170000 v1: 20 g", { exact: true }).waitFor();
  await main.getByText("fdc-173410 v1: 3.55 g", { exact: true }).waitFor();
  assert.deepEqual(seen, [photoPath, reviewPath, reviewPath], "using the portion only appends local draft rows");
  assert.equal(await page.evaluate(async (url) => fetch(url).then(({ ok }) => ok, () => false), blob), false);

  await button("Recipe intake", main).click();
  await button("Paste recipe text").click();
  await field("Recipe text").fill("Pantry supper\nZemara powder to taste");
  await button("Read recipe").click();
  await ingredient(1).getByText("Read: Zemara powder · to taste", { exact: true }).waitFor();
  await ingredient(1).getByText(/No USDA reference matched/).waitFor();
  await field("Ingredient name", ingredient(1)).fill("raw onions");
  await button("Search USDA references", ingredient(1)).click();
  await field("Ingredient reference or manual entry", ingredient(1)).locator('option[value="fdc-170000:1"]').waitFor({ state: "attached" });
  await field("Ingredient reference or manual entry", ingredient(1)).selectOption("manual");
  await field("Amount unit", ingredient(1)).fill("g");
  await field("Calories per unit (kcal)", ingredient(1)).fill("2.2");
  await button("Calculate portions").click();
  await totals.getByText("Calories: Unknown · Carbs: Unknown · Protein: Unknown · Fat: Unknown", { exact: true }).first().waitFor();
  assert.equal(await button("Use reviewed portion").isDisabled(), true);
  await button("Clear recipe").click();
  assert.equal(await field("Recipe text").inputValue(), "");
  assert.equal(await ingredient(1).count(), 0);
  await totals.waitFor({ state: "detached" });
  assert.deepEqual(seen, [photoPath, reviewPath, reviewPath, "/inference/recipe-text", "/recipes/ingredients", reviewPath]);
  assert.equal(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("Zemara powder")), false);
  assert.equal(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("Buttered onions")), false);
});

async function syntheticCard(page) {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 750;
    canvas.height = 410;
    const pen = canvas.getContext("2d");
    pen.fillStyle = "white";
    pen.fillRect(0, 0, 750, 410);
    pen.fillStyle = "black";
    pen.font = "42px sans-serif";
    ["Buttered onions", "Serves 4", "Ingredients", "1 cup raw onions", "2 tbsp salted butter"]
      .forEach((line, i) => pen.fillText(line, 30, 70 + 68 * i));
    return canvas.toDataURL("image/png").split(",")[1];
  });
  return { name: "synthetic-recipe.png", mimeType: "image/png", buffer: Buffer.from(base64, "base64") };
}
