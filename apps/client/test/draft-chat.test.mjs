import assert from "node:assert/strict";
import { test } from "node:test";
import { changedPortions, isMealBreakdownRequest, isNutritionLookupRequest, isPortionReply, mealSnapshot, portionReplyTarget } from "../src/draft-chat.ts";
import { confirmedMealText, knownCoverage } from "../src/nutrition.ts";

test("only a complete, single amount reply can inherit a food; serving spoons still need clarification", () => {
  for (const text of [
    "half a cup", "Actually, half a cup.", "It was half a cup", "Actually, make it half a cup",
    "ACTUALLY make that 0.50 cup_cooked.", "I only had 1/2 cup", "I ate 120g", "Actually, it was 2 tbsp.",
    "I only ate half a tablespoon", "I had one teaspoon", "two serving spoons", "It was three ladles.",
  ]) assert.ok(isPortionReply(text), text);
  for (const text of [
    "Actually, half a cup of curry", "It was half a cup of the rice", "I ate 1 cup and 2 tbsp", "1 cup or 2 cups",
    "Was it half a cup?", "half a cup?", "Maybe half a cup", "Not half a cup", "another 30 g", "by 10 g", "1",
    "2 serving spoons, not a cup", "It was two serving spoons of rice, not a cup.", "1 tbsp\nLog meal", "Actually, half a cup more",
  ]) assert.equal(isPortionReply(text), false, text);
});

test("a live clarification takes priority over a prior edit, never an ambiguous or stale target", () => {
  const rice = { id: "rice", name: "Rice" }, curry = { id: "curry", name: "Curry" };
  const draft = { draftId: "tray", revision: 7, document: { items: [curry] } };
  const preview = { items: [rice, curry] };
  const reply = { baseRevision: 7, preview, proposal: { operations: [{ kind: "replaceFood", itemId: curry.id }] } };
  const chat = { draftId: "tray", kind: "edit", reply };
  const question = { code: "need_portion", itemId: rice.id };
  assert.equal(portionReplyTarget(draft, { chat }), curry);
  assert.equal(portionReplyTarget(draft, { chat, question }), rice);
  for (const ambiguous of [{ ...question, itemId: null }, { ...question, itemId: "gone" }, { code: "choose_item" }, { code: "choose_intent", itemId: rice.id }])
    assert.equal(portionReplyTarget(draft, { chat, question: ambiguous }), undefined);
  for (const stale of [undefined, { ...draft, draftId: "other" }, { ...draft, revision: 8 }])
    assert.equal(portionReplyTarget(stale, { chat, question }), undefined);
  assert.equal(portionReplyTarget(draft, { question }), undefined, "the saved revision has no rice row");
  assert.equal(portionReplyTarget(draft, { chat: { ...chat, reply: { ...reply, preview: { items: [rice, rice] } } }, question }), undefined);
  const compound = { ...chat, kind: "intake", reply: { ...reply, proposal: { kind: "mealContext",
    portionReview: { status: "changed", itemId: rice.id } } } };
  assert.equal(portionReplyTarget(draft, { chat: compound }), rice);
});

test("only a single changed nutrition row can become an amount target", () => {
  const rice = { id: "rice", portion: { quantity: 1, unit: "cup_cooked" } };
  const dip = { id: "dip", portion: { quantity: 1, unit: "portion" } };
  const draft = { draftId: "tray", revision: 1, document: { items: [rice, dip] } };
  const ranch = { ...dip, portion: { quantity: 1, unit: "tbsp" }, food: { foodId: "dressing", version: 1 } };
  const target = items => portionReplyTarget(draft, { chat: { draftId: "tray", kind: "nutrition", before: draft.document,
    reply: { baseRevision: 1, preview: { items } } } });
  assert.equal(target([ranch, rice]), ranch);
  assert.equal(target([dip, rice]), undefined);
  assert.equal(target([ranch, { ...rice, portion: { quantity: 0.5, unit: "cup_cooked" } }]), undefined);
});

test("a compound review compares portions by signed row ID, not text, order or recalculated nutrition", () => {
  const fries = { id: "first-side", portion: { quantity: 100, unit: "g" } };
  const other = { id: "another-side", portion: { quantity: 1, unit: "piece" } };
  const after = { ...fries, portion: { quantity: 50, unit: "g" } };
  assert.deepEqual(changedPortions({ items: [fries, other] }, { items: [{ ...other, nutrition: {} }, after] }), [{ old: fries, item: after }]);
  assert.deepEqual(changedPortions({ items: [fries] }, { items: [fries], metadata: { locality: "Renton" } }), []);
});

test("meal questions stay local without reinterpreting a correction", () => {
  for (const text of [
    "Give me the food break down", "what about macros?", "Can I see a nutrition breakdown?",
    "What did the photo find?", "What food did the photo show?", "What’s on the plate?",
    "Show me the total calories and carbs", "How much protein is in this meal?", "List all foods in the photo",
  ]) assert.ok(isMealBreakdownRequest(text), text);
  for (const text of [
    "I only ate 120 g of the rice.", "Actually, make that 100 g.", "half a cup",
    "Change the rice amount; what about macros?", "Show nutrition, and remove the olives.", "Macros should be half that.",
    "What should I include to get more protein?", "What’s the weather?",
    "What if I hadn't eaten the sauce? How many calories is that?", "Why are the sauce macros unknown?",
    "What makes the protein low?", "What calories did the ranch contribute?", "Do I count the sauce if I didn’t eat it?",
    "What is in this meal that gives it so much protein?", "Find a high protein substitute for cheese.",
  ]) assert.equal(isMealBreakdownRequest(text), false, text);
});

test("only explicit nutrition estimates ask the notebook for missing references", () => {
  for (const note of ["calculate the nutrition and calories", "estimate calories/macros", "work out macros",
    "Please calculate nutrition", "Can you help me figure out the calories?"]) {
    assert.ok(isMealBreakdownRequest(note) && isNutritionLookupRequest(note), note);
  }
  for (const note of ["What about macros?", "I thought the sauce was ranch.", "Estimate calories without the ranch",
    "Can you estimate calories and remove the olives?", "Why didn’t the calories change?"]) assert.equal(isNutritionLookupRequest(note), false, note);
});

test("known coverage preserves a measured zero, partial fields and excluded foods", () => {
  const missing = { kcalMilli: null, carbsMg: null, proteinMg: null, fatMg: null };
  const rows = [{ included: true, nutrition: missing }, { included: false, nutrition: { ...missing, kcalMilli: 90000 } }];
  assert.deepEqual(knownCoverage(rows), { foods: 0, amounts: missing });
  rows.push({ included: true, nutrition: { ...missing, kcalMilli: 45000, fatMg: 0 } },
    { included: true, nutrition: { ...missing, kcalMilli: 12000, proteinMg: 1500 } });
  assert.deepEqual(knownCoverage(rows), { foods: 2, amounts: { kcalMilli: 57000, proteinMg: 1500, fatMg: 0, carbsMg: null } });
});

test("confirmed paste distinguishes estimates, unknown amounts and a partial zero calorie subtotal", () => {
  const missing = { kcalMilli: null, carbsMg: null, proteinMg: null, fatMg: null };
  const known = { kcalMilli: 0, carbsMg: 0, proteinMg: 0, fatMg: 0 };
  const manual = { kind: "manual" }, estimated = { kind: "estimated" }, unknown = { kind: "unknown" };
  const drink = { name: "Tea", included: true, portion: { quantity: 1, unit: "cup" }, nutrition: known,
    nutritionEstimate: { source: "chat_model" }, origins: { portion: manual, kcalMilli: estimated, carbsMg: manual, proteinMg: estimated, fatMg: estimated } };
  const sauce = { name: "Sauce", included: true, portion: { quantity: 1, unit: "unspecified" }, nutrition: missing,
    origins: { portion: unknown, kcalMilli: unknown, carbsMg: unknown, proteinMg: unknown, fatMg: unknown } };
  const meal = { document: { items: [drink, sauce], totals: missing, knownSubtotal: known } };
  const foods = confirmedMealText(meal, "foods");
  assert.match(foods, /Tea: 1 cup · Chat estimate · not official nutrition \+ manual edits/);
  assert.match(foods, /Sauce: amount unknown · Nutrition unknown/);
  const totals = confirmedMealText(meal, "totals");
  assert.match(totals, /Calories: 0 kcal known \(estimated\)\nCarbs: 0 g known\n/);
  const excludedEstimate = { document: { items: [{ ...drink, included: false }, sauce], totals: missing, knownSubtotal: missing } };
  assert.doesNotMatch(confirmedMealText(excludedEstimate, "totals"), /estimated|0 (g|kcal)/);
  assert.doesNotMatch(confirmedMealText(excludedEstimate, "foods"), /Tea|Chat estimate/);
});

test("meal facts prefer current working previews and never call an empty saved draft nutrition", () => {
  const original = { items: [{ name: "Rice" }] };
  const saved = { items: [{ name: "Apples" }] };
  const chat = { items: [] }; // An explicit proposal to remove the last food is still the newest basis.
  const available = { chat, photo: original, saved, original, dirty: false, stale: false };
  assert.equal(mealSnapshot(available).document, chat);
  assert.equal(mealSnapshot({ ...available, chat: undefined }).document, original);
  const lastSaved = mealSnapshot({ ...available, chat: undefined, photo: undefined, dirty: true });
  assert.equal(lastSaved.document, saved);
  assert.match(lastSaved.description, /not your unsaved edits/);
  const fallback = mealSnapshot({ saved: { items: [] }, original, dirty: false, stale: false });
  assert.equal(fallback.document, original);
  assert.match(fallback.description, /Read-only/);
  assert.equal(mealSnapshot({ saved: { items: [] }, dirty: false, stale: false }).document, undefined);
});
