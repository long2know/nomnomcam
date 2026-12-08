import assert from "node:assert/strict";
import { test } from "node:test";
import { inferenceHeaders, localModel, sameModel } from "../src/inference-selection.ts";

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
    ["/api/v1/meals/photo-matches", "POST"], ["/api/v1/meals/search", "GET"], ["/api/v1/recipes/review", "POST"],
    ["/api/v1/foods/references", "GET"], ["/api/v1/inference/food-aliases", "GET"],
    ["/api/v1/drafts/../chat", "POST"], ["/api/v1/drafts/%2e%2e/chat", "POST"], ["/api/v1/account/copilot/models", "GET"],
  ]) assert.throws(() => inferenceHeaders(path, method, hosted), /invalid_inference_selection/, path);
  assert.throws(() => inferenceHeaders("/api/v1/drafts/d-1/chat", "POST", { ...hosted, model: "fixture\nother" }));
  assert.ok(sameModel(hosted, { ...hosted, reasoningEffort: "low" }), "changing effort isn't a second distinct model");
});
