import assert from "node:assert/strict";
import { access, appendFile, constants, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const json = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
const profile = await json("./profile.json");
const photoFormat = await json("../../contracts/schemas/photo-proposal.v1.schema.json");
const editFormat = await json("../../contracts/schemas/edit-proposal.v1.schema.json");
const menuFormat = await json("../../contracts/schemas/menu-extraction.v1.schema.json");
const aliasFormat = await json("../../contracts/schemas/food-aliases.v1.schema.json");
const recipeFormat = await json("../../contracts/schemas/recipe-extraction.v1.schema.json");
const reviewerFormat = await json("../../contracts/schemas/comparison-review.v1.schema.json");
const intakeFormat = await json("../../contracts/schemas/described-food-rows.v1.schema.json");
const controlDir = process.env.W5_FIXTURE_CONTROL;
assert.ok(controlDir, "W5 fixture requires a disposable control directory");
await access(controlDir, constants.R_OK | constants.W_OK | constants.X_OK);

const state = (file) => join(controlDir, file);
const ready = () => readFile(state("mode"), "utf8").then((value) => value.trim());
const mark = (file) => writeFile(state(file), "1");
const component = (name, preparation, unit, placement = "plate", range) =>
  ({ name, preparation, placement, role: "component", portion: { quantity: 1, unit, range } });
const tray = {
  groups: [
    { label: "Lunch tray", components: [
      component("White rice", "cooked", "cup_cooked", "plate", { min: 0.75, max: 1.25 }),
      component("Vegetable curry", "stewed", "cup"),
      component("Mango chutney", "preserved", "tbsp"),
    ] },
    { label: "Beyond the plate", components: [
      component("Iced tea", "chilled", "cup", "background"),
      component("Bread roll", "baked", "piece", "background"),
    ] },
  ],
  assumptions: ["The rice estimate is approximate without a scale."],
  questions: ["Was there added oil in the curry?"],
};
const measuredRice = {
  groups: [
    { label: "Rice plate", components: [
      { ...component("White rice", "cooked", "g"), portion: { quantity: 160, unit: "g" } },
      component("Bread roll", "baked", "piece", "background"),
    ] },
  ],
  assumptions: [],
  questions: [],
};
const ranchPlate = {
  ...measuredRice,
  groups: [{ label: "Rice and dip", components: [{ ...measuredRice.groups[0].components[0], portion: { quantity: 180, unit: "g" } },
    component("White dipping sauce", "unknown", "portion"), measuredRice.groups[0].components[1]] }],
};
const grams = (name, preparation, quantity, low, high) => ({
  ...component(name, preparation, "g"), portion: { quantity, unit: "g" }, nutritionEstimate: { low, high },
});
const supper = {
  groups: [{ label: "Dinner plate", components: [
    grams("Chicken breast with mushrooms and asparagus", "grilled", 150, [160, 3, 22, 5], [240, 9, 38, 11]),
    grams("Mashed potatoes", "ready-to-eat", 120, [80, 14, 1, 1], [110, 19, 2, 3]),
    grams("Sauce", "unknown", 30, [25, 1, 0, 2], [65, 4, 1, 5]),
  ] }], assumptions: ["The chicken weight includes the vegetables."], questions: ["What kind of sauce was served?"],
};

export const server = createServer(async (req, res) => {
  const respond = (status, body) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  const scope = new AbortController();
  res.once("close", () => scope.abort());
  try {
    if (req.method === "GET" && req.url === "/health") return respond(200, {});
    const mode = await ready();
    if (mode === "offline") return respond(503, {});
    if (req.method === "GET" && req.url === "/api/tags") {
      return respond(200, { models: [{ model: profile.model, digest: profile.digest }] });
    }
    if (req.method === "POST" && req.url === "/api/show") {
      assert.equal((await readJson(req)).model, profile.model);
      return respond(200, { capabilities: mode === "no-vision" ? ["completion"] : ["completion", "vision"] });
    }
    if (req.method !== "POST" || req.url !== "/api/chat") return respond(404, {});
    const input = await readJson(req);
    assert.ok(input.model === profile.model && input.stream === false && input.think === false &&
      input.options.num_thread === profile.threads && input.messages.length === 2);
    const { images, content } = input.messages[1];
    if (mode === "ranch-chat") await appendFile(state("ranch-generations"), images ? "photo\n" : "dialogue\n");
    const complete = (output) => respond(200, { model: profile.model, done: true, done_reason: "stop",
      message: { role: "assistant", content: JSON.stringify(output) } });
    if (input.format?.title === aliasFormat.title) {
      assert.deepEqual(input.format, aliasFormat);
      assert.equal(images, undefined);
      assert.equal(input.options.num_predict, 120);
      assert.equal(content, "Synthetic public pork dumpling");
      return complete({ terms: ["pork soup dumplings", "pork xiaolongbao", "chicken soup dumplings"] });
    }
    if (images && input.format?.title === reviewerFormat.title) {
      assert.deepEqual(input.format, reviewerFormat);
      assert.equal(images.length, 1);
      const jpeg = Buffer.from(images[0], "base64");
      assert.ok(jpeg[0] === 255 && jpeg[1] === 216 && jpeg.length > 200);
      const { candidates, allowedReasons } = JSON.parse(content);
      assert.ok(candidates.A.length && candidates.B.length && allowedReasons.length, "compare the two different signed photo projections");
      for (const row of [...candidates.A, ...candidates.B])
        assert.deepEqual(Object.keys(row).sort(), ["included", "name", "portion"]);
      return complete({ recommendation: mode === "workflow-review-b" ? "b" : "uncertain",
        reason: mode === "workflow-review-b" ? allowedReasons[0] : "The photo does not clearly distinguish these options.",
        checks: ["Confirm the amounts using your own measurements."] });
    }
    if (images && input.format?.title === menuFormat.title) {
      assert.deepEqual(input.format, menuFormat);
      assert.ok(input.messages[0].content.endsWith(JSON.stringify(menuFormat)));
      assert.equal(images.length, 1);
      const jpeg = Buffer.from(images[0], "base64");
      assert.ok(jpeg[0] === 255 && jpeg[1] === 216 && jpeg.length > 200, "Menu lookup must sanitize the browser PNG to JPEG");
      return complete(mode === "menu-no-match" ? { name: "Moonlight special XJ04", description: "" } :
        { name: "8 oz. Pad Thai with chicken", description: "Rice noodles, chicken and peanuts." });
    }
    if (input.format?.$id === recipeFormat.$id) {
      assert.deepEqual(input.format, recipeFormat);
      assert.ok(input.messages[0].content.endsWith(JSON.stringify(recipeFormat)));
      if (images) {
        assert.equal(images.length, 1);
        const jpeg = Buffer.from(images[0], "base64");
        assert.ok(jpeg[0] === 255 && jpeg[1] === 216 && jpeg.length > 200, "Recipe reading must sanitize the browser PNG to JPEG");
        return complete({ title: "Buttered onions", reportedServings: 4, ingredients: [
          { name: "raw onions", amount: "1", unit: "cup" }, { name: "salted butter", amount: "2", unit: "tbsp" },
        ] });
      }
      assert.equal(content, "Pantry supper\nZemara powder to taste");
      return complete({ title: "Pantry supper", reportedServings: null,
        ingredients: [{ name: "Zemara powder", amount: "to taste", unit: null }] });
    }
    let output;
    if (images) {
      assert.deepEqual(input.format, photoFormat);
      assert.equal(images.length, 1);
      const jpeg = Buffer.from(images[0], "base64");
      assert.ok(jpeg[0] === 255 && jpeg[1] === 216 && jpeg.length > 200, "W4 must sanitize the browser PNG to JPEG");
      output = mode === "ranch-chat" ? ranchPlate : mode === "meal-chat" ? measuredRice : mode === "photo-macros" ? supper
        : mode === "unresolved-photo" ? { ...supper, groups: [{ label: "Sauce dish", components: [supper.groups[0].components[2]] }] } : tray;
    } else if (input.format?.title === intakeFormat.title) {
      assert.deepEqual(input.format, intakeFormat);
      if (mode === "restaurant-meal-chat") {
        assert.deepEqual(JSON.parse(content), { message: "I had the Royal Burger with steak fries and ranch dressing from Red Robin in Kent WA", rows: [] });
        return complete({ foods: [
          "Royal Burger|-|item|430,30,20,20|850,65,50,50",
          "steak fries|-|side|170,20,2,6|440,60,6,25",
          "ranch dressing|-|dip|45,0,0,4|90,3,1,10",
        ], dish: "", restaurant: "Red Robin", locality: "Kent WA" });
      }
      assert.equal(mode, "manual-meal-chat");
      assert.deepEqual(JSON.parse(content), { message: "I had a Royal Burger, steak fries and a tablespoon of ranch at Red Robin in Kent, WA.", rows: [] });
      output = { foods: [
        "Royal Burger|-|item|430,30,20,20|850,65,50,50",
        "steak fries|-|side|170,20,2,6|440,60,6,25",
        "ranch|a tablespoon|stated|45,0,0,4|90,3,1,10",
      ], dish: "", restaurant: "Red Robin", locality: "Kent, WA" };
    } else if (["MealDialogueV1", "MealConversationV1", "MealContextPortionV1"].includes(input.format?.title)) {
      const { message, rows } = JSON.parse(content);
      assert.deepEqual(Object.keys(JSON.parse(content)).sort(), ["message", "rows"]);
      assert.ok(Array.isArray(rows) && rows.length <= 6);
      assert.ok(rows.every((r) => Object.keys(r).every((key) => ["handle", "label"].includes(key))));
      const handle = (label) => rows.find((r) => label.test(r.label)).handle;
      if (["Actually Renton, and half the fries.", "Actually Kent, and half the fries."].includes(message)) output = {
        kind: "mealContext", context: { locality: message.includes("Renton") ? "Renton" : "Kent" }, portionClause: "half the fries",
      };
      else if (message === "Actually it was Renton, WA, not Kent.") output = { kind: "mealContext", context: { locality: "Renton, WA" } };
      else if (message === "This was a Cheeseburger Protein Style at In-N-Out in Kent, WA.") output = { kind: "mealContext",
        context: { dishName: "Cheeseburger Protein Style", restaurantName: "In-N-Out", locality: "Kent, WA" } };
      else if (message === "I ate 2 tablespoons of ranch.") output = { kind: "setPortion", row: handle(/ranch/i), targetText: "ranch", valueText: "2 tablespoons" };
      else if (message === "The white sipping sauce is ranch.") output = { kind: "replaceFood", row: handle(/sauce/i), targetText: "white sipping sauce", valueText: "ranch" };
      else if (message === "Why are the sauce macros unknown?") output = { kind: "rowNutrition", row: handle(/sauce/i), targetText: "sauce", valueText: "" };
      else if (message === "Why might ranch add more calories than soy sauce to this rice?") output = {
        kind: "explain", explanation: "Ranch often gets its creamy body from oil or dairy; soy sauce is usually water-based. Which preparation did you use?",
      };
      else if (message === "What if I didn’t eat the rice?") output = { kind: "rowInclusion", row: handle(/rice/i), targetText: "rice", valueText: "" };
      else if (/serving spoons?|scoops?|ladles?/i.test(message)) output = { kind: "askPortion", row: handle(/rice/i), targetText: "rice", valueText: "" };
      else if (/rice and chutney/i.test(message)) output = { kind: "askTarget", row: "", targetText: "", valueText: "" };
      else if (/rice/i.test(message) && /(120 g|half a cup)/i.test(message)) output = { kind: "setPortion", row: handle(/rice/i), targetText: "rice",
        valueText: message.match(/120 g|half a cup/i)[0] };
      else if (/exclude.*sauce/i.test(message)) output = { kind: "exclude", row: handle(/sauce/i), targetText: "sauce", valueText: "" };
      else assert.fail("Unrecognized synthetic meal dialogue");
    } else {
      assert.deepEqual(input.format, editFormat);
      const edit = JSON.parse(content);
      if (mode === "manual-meal-chat" && /fries/i.test(edit.target?.name)) {
        assert.ok(edit.intent === "setPortion" && edit.itemId);
        assert.deepEqual(edit.approvedPortion, { quantity: 100, unit: "g" });
        return complete({ operations: [{ kind: edit.intent, itemId: edit.itemId, portion: edit.approvedPortion }] });
      }
      if (mode === "photo-macros") {
        assert.ok(edit.intent === "exclude" && edit.itemId && edit.target.name === "Sauce");
        return complete({ operations: [{ kind: "exclude", itemId: edit.itemId }] });
      }
      assert.ok(edit.intent === "setPortion" && edit.itemId && /rice/i.test(edit.target.name));
      if (mode === "meal-chat") {
        assert.deepEqual(edit.target.portion, { quantity: edit.approvedPortion.quantity === 120 ? 160 : 120, unit: "g" });
        assert.ok(edit.approvedPortion.unit === "g" && [120, 100].includes(edit.approvedPortion.quantity));
      } else {
        assert.deepEqual(edit.approvedPortion, { quantity: 0.5, unit: "cup_cooked" });
      }
      if (mode === "pause-edit") {
        await mark("edit-started");
        try {
          await delay(6_000, undefined, { signal: scope.signal });
        } catch (error) {
          if (!scope.signal.aborted) throw error;
          await mark("edit-aborted");
          return;
        }
      }
      output = { operations: [{ kind: edit.intent, itemId: edit.itemId, portion: edit.approvedPortion }] };
    }
    complete(output);
  } catch {
    if (!scope.signal.aborted) {
      await mark("rejected-request");
      respond(422, {});
    }
  }
});

server.listen(Number(process.env.W5_FIXTURE_PORT ?? 11434), process.env.W5_FIXTURE_BIND ?? "127.0.0.1");

async function readJson(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) throw new Error("Fixture request exceeds the test limit");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
