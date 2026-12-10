import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkedModels, comparisonRetryAt, connectionFor, inferenceHeaders, localModel, matchesProvenance, replyLabel, retryMatches, sameModel } from "../src/inference-selection.ts";
import { searchTerms } from "../src/food-search-terms.ts";

test("Auto bounds distinct search terms and does not change an explicitly stated filling", () => {
  assert.deepEqual(searchTerms(["broth dumplings", "Pork broth dumplings", "steamed dumplings", "more"],
    "pork rareword", "pork rareword"), ["pork broth dumplings", "pork steamed dumplings"]);
  assert.deepEqual(searchTerms(["chicken dumplings"], "pork rareword", "chicken rareword"), []);
  assert.deepEqual(searchTerms(["pork rareword", "beef dumplings"], "pork rareword", "rareword"), []);
});

test("selection is explicit and cannot decorate private reads, writes or lookalike paths", () => {
  const hosted = { provider: "github-copilot", source: "personal", model: "fixture-vision", reasoningEffort: "high" };
  assert.equal(inferenceHeaders("/api/v1/drafts/d-1/analyze", "POST", localModel), undefined);
  assert.deepEqual(inferenceHeaders("/api/v1/drafts/d-1/meal-chat", "POST", hosted), inferenceHeaders("/api/v1/drafts/d-1/chat", "POST", hosted));
  assert.deepEqual(inferenceHeaders("/api/v1/inference/recipe-text", "POST", hosted), {
    "X-NomNomCam-Inference-Provider": "github-copilot", "X-NomNomCam-Inference-Model": "fixture-vision",
    "X-NomNomCam-Reasoning-Effort": "high", "X-NomNomCam-Copilot-Source": "personal",
  });

  for (const [path, method] of [
    ["/api/v1/inference/availability", "POST"], ["/api/v1/inference/menu-photo", "GET"],
    ["/api/v1/drafts/d-1/confirm", "POST"], ["/api/v1/drafts/d-1", "PATCH"], ["/api/v1/foods/barcode", "GET"],
    ["/api/v1/drafts/d-1/nutrition-review", "POST"], ["/api/v1/drafts/d-1/venue", "POST"], ["/api/v1/venues/search", "POST"],
    ["/api/v1/meals/photo-matches", "POST"], ["/api/v1/meals/search", "GET"], ["/api/v1/recipes/review", "POST"],
    ["/api/v1/foods/references", "GET"], ["/api/v1/inference/food-aliases", "GET"],
    ["/api/v1/drafts/../chat", "POST"], ["/api/v1/drafts/%2e%2e/chat", "POST"], ["/api/v1/account/copilot/models", "GET"],
  ]) assert.throws(() => inferenceHeaders(path, method, hosted), /invalid_inference_selection/, path);
  assert.throws(() => inferenceHeaders("/api/v1/drafts/d-1/chat", "POST", { ...hosted, model: "fixture\nother" }));
  assert.throws(() => inferenceHeaders("/api/v1/drafts/d-1/chat", "POST", { ...hosted, source: undefined }));
  assert.ok(sameModel(hosted, { ...hosted, reasoningEffort: "low" }), "changing effort isn't a second distinct model");
});

test("comparison retries honor cooldowns and cannot change provider, effort, or budget", () => {
  const selection = { provider: "github-copilot", source: "personal", model: "fixture-vision", reasoningEffort: "high" };
  const attempt = { count: 1, selection, retryAt: 12_000 };
  assert.ok(retryMatches(attempt, selection));
  assert.ok(!retryMatches(attempt, { ...selection, reasoningEffort: "low" }));
  assert.ok(!retryMatches(attempt, { ...selection, source: "notebook", billing: "organization" }));
  const org = { ...selection, source: "notebook", billing: "organization" };
  assert.ok(!retryMatches({ ...attempt, selection: org }, { ...org, billing: "operator_personal" }));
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

test("Azure uses only deployment headers on meal photo and text routes; a shared name cannot cross providers", () => {
  const azure = { provider: "azure-openai", model: "shared-deployment" };
  const hosted = { source: "azure-openai", model: azure.model };
  const headers = { "X-NomNomCam-Inference-Provider": azure.provider, "X-NomNomCam-Inference-Model": azure.model };
  const routes = ["analyze", "review-comparison", "meal-chat", "chat"];
  const api = JSON.parse(readFileSync(new URL("../../../contracts/openapi.v1.json", import.meta.url), "utf8"));
  const published = Object.entries(api.paths).flatMap(([path, ops]) => Object.entries(ops).filter(([, op]) => op.parameters?.some(p => {
    const header = p.$ref ? api.components.parameters[p.$ref.split("/").at(-1)] : p;
    return header.name === "X-NomNomCam-Inference-Provider" && header.schema.enum?.includes(azure.provider);
  })).map(([method]) => `${method} ${path}`));
  assert.deepEqual(published.sort(), routes.map(r => `post /api/v1/drafts/{draftId}/${r}`).sort());
  for (const route of routes) {
    const path = `/api/v1/drafts/d-1/${route}`;
    assert.deepEqual(inferenceHeaders(path, "POST", azure), headers);
    for (const mixed of [{ reasoningEffort: "high" }, { source: "personal" }, { billing: "organization" }])
      assert.throws(() => inferenceHeaders(path, "POST", { ...azure, ...mixed }));
    assert.throws(() => inferenceHeaders(path, "GET", azure));
  }
  for (const route of ["drafts/d-1/venue", "drafts/d-1/nutrition-review", "inference/recipe-photo", "foods/barcode",
    "inference/recipe-text", "inference/menu-photo", "food-research/copilot/compare", "drafts/d-1/confirm"])
    assert.throws(() => inferenceHeaders(`/api/v1/${route}`, "POST", azure));
  assert.throws(() => inferenceHeaders("/api/v1/inference/availability", "GET", azure));
  assert.throws(() => inferenceHeaders("/api/v1/drafts/d-1/chat", "POST", { ...azure, source: "personal" }));
  assert.throws(() => inferenceHeaders("/api/v1/drafts/d-1/chat", "POST", { ...azure, reasoningEffort: "high" }));
  assert.ok(matchesProvenance(azure, hosted));
  const attempt = { count: 1, selection: azure, retryAt: 12_000 };
  assert.ok(retryMatches(attempt, { ...azure }));
  assert.ok(!retryMatches(attempt, { ...azure, model: "changed" }));
  for (const source of ["personal", "notebook"]) {
    const copilot = { provider: "github-copilot", source, model: azure.model };
    assert.ok(!matchesProvenance(copilot, hosted));
    assert.ok(!matchesProvenance(azure, { source, model: azure.model }));
    assert.ok(!sameModel(azure, copilot));
    assert.ok(!retryMatches(attempt, copilot));
  }
  assert.ok(!matchesProvenance(azure, { ...hosted, model: "other" }));
  assert.ok(!matchesProvenance(azure, { ...hosted, endpoint: "https://other.invalid" }));
  assert.equal(matchesProvenance(localModel, hosted), false);
  assert.match(replyLabel(azure, { hosted }), /Azure OpenAI.*shared-deployment/);
  assert.equal(replyLabel(azure, { decision: "answer" }), "Notebook answer · No hosted generation reported");
});

test("catalogs and public research take only a source, never a provider, model or effort header", () => {
  for (const [path, method] of [["/api/v1/account/copilot/models", "GET"], ["/api/v1/food-research/copilot", "GET"],
    ["/api/v1/food-research/copilot/references", "POST"], ["/api/v1/food-research/copilot/compare", "POST"]]) {
    for (const source of ["personal", "notebook"])
      assert.deepEqual(inferenceHeaders(path, method, undefined, source), { "X-NomNomCam-Copilot-Source": source });
    for (const mixed of [localModel, { provider: "github-copilot", model: "fixture", source: "personal" }])
      assert.throws(() => inferenceHeaders(path, method, mixed, "personal"));
    assert.throws(() => inferenceHeaders(path, method, undefined, "unknown"));
    assert.throws(() => inferenceHeaders(path, method === "GET" ? "POST" : "GET", undefined, "personal"));
  }
  for (const [path, method] of [["/api/v1/account/copilot", "GET"], ["/api/v1/drafts/d1/analyze", "POST"],
    ["/api/v1/drafts/d1/confirm", "POST"], ["/api/v1/food-research/google", "POST"]])
    assert.throws(() => inferenceHeaders(path, method, undefined, "notebook"));
});

test("only correctly scoped catalogs and observed hosted provenance can identify a paid response", () => {
  const chosen = { provider: "github-copilot", source: "notebook", billing: "organization", model: "fixture", reasoningEffort: "low" };
  const hosted = { source: "notebook", model: "fixture", reasoningEffort: "low" };
  assert.ok(matchesProvenance(chosen, hosted));
  assert.match(replyLabel(chosen, { hosted }), /Notebook Copilot · organization plan · fixture · low reasoning/);
  for (const bad of [{ ...hosted, source: "personal" }, { ...hosted, model: "other" }, { ...hosted, reasoningEffort: "high" }])
    assert.equal(matchesProvenance(chosen, bad), false);
  assert.equal(matchesProvenance(localModel, hosted), false);
  assert.doesNotMatch(replyLabel(chosen, { decision: "answer" }), /organization plan|Ollama|My Copilot/);
  assert.deepEqual(checkedModels({ models: [] }, "personal"), []);
  for (const catalog of [{ models: [] }, { source: null, models: [] }, { source: "personal", models: [] }])
    assert.throws(() => checkedModels(catalog, "notebook"));
  assert.throws(() => checkedModels({ source: "notebook", models: [] }, "personal"));
  for (const notebook of [{ available: true, billing: "unknown" }, { available: true, billing: null }, { available: false, billing: "organization" }])
    assert.equal(connectionFor({ status: "connected", notebook }, "notebook"), undefined);
});

test("a qualified local tag pins photo analysis, review or draft Chat, never a provider selector", () => {
  const pinned = { provider: "ollama", model: "qualified:local" };
  for (const route of ["analyze", "review-comparison", "meal-chat", "chat"]) {
    assert.deepEqual(inferenceHeaders(`/api/v1/drafts/d-1/${route}`, "POST", pinned), { "X-NomNomCam-Expected-Local-Model": "qualified:local" });
  }
  for (const path of ["/api/v1/drafts/d-1/nutrition-review", "/api/v1/drafts/d-1/confirm", "/api/v1/inference/availability"]) {
    assert.throws(() => inferenceHeaders(path, "POST", pinned), /invalid_inference_selection/);
  }
  assert.throws(() => inferenceHeaders("/api/v1/drafts/d-1/analyze", "POST", { ...pinned, model: "http://other" }));
});
