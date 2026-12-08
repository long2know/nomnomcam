import assert from "node:assert/strict";
import { test } from "node:test";
import { comparisonRetryAt, inferenceHeaders, localModel, retryMatches, sameModel } from "../src/inference-selection.ts";
import { searchTerms } from "../src/food-search-terms.ts";

test("Auto bounds distinct search terms and does not change an explicitly stated filling", () => {
  assert.deepEqual(searchTerms(["broth dumplings", "Pork broth dumplings", "steamed dumplings", "more"],
    "pork rareword", "pork rareword"), ["pork broth dumplings", "pork steamed dumplings"]);
  assert.deepEqual(searchTerms(["chicken dumplings"], "pork rareword", "chicken rareword"), []);
  assert.deepEqual(searchTerms(["pork rareword", "beef dumplings"], "pork rareword", "rareword"), []);
});

test("selection is explicit and cannot decorate private reads, writes or lookalike paths", () => {
  const hosted = { provider: "github-copilot", model: "fixture-vision", reasoningEffort: "high" };
  assert.equal(inferenceHeaders("/api/v1/drafts/d-1/analyze", "POST", localModel), undefined);
  assert.deepEqual(inferenceHeaders("/api/v1/inference/recipe-text", "POST", hosted), {
    "X-NomNomCam-Inference-Provider": "github-copilot", "X-NomNomCam-Inference-Model": "fixture-vision",
    "X-NomNomCam-Reasoning-Effort": "high",
  });

  for (const [path, method] of [
    ["/api/v1/inference/availability", "POST"], ["/api/v1/inference/menu-photo", "GET"],
    ["/api/v1/drafts/d-1/confirm", "POST"], ["/api/v1/drafts/d-1", "PATCH"], ["/api/v1/foods/barcode", "GET"],
    ["/api/v1/drafts/d-1/nutrition-review", "POST"],
    ["/api/v1/meals/photo-matches", "POST"], ["/api/v1/meals/search", "GET"], ["/api/v1/recipes/review", "POST"],
    ["/api/v1/foods/references", "GET"], ["/api/v1/inference/food-aliases", "GET"],
    ["/api/v1/drafts/../chat", "POST"], ["/api/v1/drafts/%2e%2e/chat", "POST"], ["/api/v1/account/copilot/models", "GET"],
  ]) assert.throws(() => inferenceHeaders(path, method, hosted), /invalid_inference_selection/, path);
  assert.throws(() => inferenceHeaders("/api/v1/drafts/d-1/chat", "POST", { ...hosted, model: "fixture\nother" }));
  assert.ok(sameModel(hosted, { ...hosted, reasoningEffort: "low" }), "changing effort isn't a second distinct model");
});

test("comparison retries honor cooldowns and cannot change provider, effort, or budget", () => {
  const selection = { provider: "github-copilot", model: "fixture-vision", reasoningEffort: "high" };
  const attempt = { count: 1, selection, retryAt: 12_000 };
  assert.ok(retryMatches(attempt, selection));
  assert.ok(!retryMatches(attempt, { ...selection, reasoningEffort: "low" }));
  assert.ok(!retryMatches(attempt, localModel));
  assert.ok(!retryMatches({ ...attempt, count: 2 }, selection));
  assert.equal(comparisonRetryAt({ status: 429, code: "ai_quota", retryAt: 12_000 }, 200), 12_000);
  assert.equal(comparisonRetryAt({ status: 429, code: "ai_quota" }, 200), 60_200);
  assert.ok(comparisonRetryAt("canceled", 200) > 200);
  for (const [status, code] of [[409, "copilot_not_connected"], [422, "invalid_proposal_token"],
    [422, "copilot_model_unavailable"], [502, "ai_invalid_output"], [503, "ai_disabled"]]) {
    assert.equal(comparisonRetryAt({ status, code }, 200), undefined, code);
  }
});

test("a qualified local tag pins only photo analysis and review, never a provider selector", () => {
  const pinned = { provider: "ollama", model: "qualified:local" };
  for (const route of ["analyze", "review-comparison"]) {
    assert.deepEqual(inferenceHeaders(`/api/v1/drafts/d-1/${route}`, "POST", pinned), { "X-NomNomCam-Expected-Local-Model": "qualified:local" });
  }
  for (const path of ["/api/v1/drafts/d-1/chat", "/api/v1/drafts/d-1/confirm", "/api/v1/inference/availability"]) {
    assert.throws(() => inferenceHeaders(path, "POST", pinned), /invalid_inference_selection/);
  }
  assert.throws(() => inferenceHeaders("/api/v1/drafts/d-1/analyze", "POST", { ...pinned, model: "http://other" }));
});
