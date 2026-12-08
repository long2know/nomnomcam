import assert from "node:assert/strict";
import { test } from "node:test";
import { isMealBreakdownRequest, mealSnapshot } from "../src/draft-chat.ts";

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
  ]) assert.equal(isMealBreakdownRequest(text), false, text);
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
