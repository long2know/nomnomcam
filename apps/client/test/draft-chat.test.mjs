import assert from "node:assert/strict";
import { test } from "node:test";
import { changedPortions, isMealBreakdownRequest, isNutritionLookupRequest, mealSnapshot } from "../src/draft-chat.ts";
import { confirmedMealText, knownCoverage } from "../src/nutrition.ts";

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
