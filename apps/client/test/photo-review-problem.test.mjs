import assert from "node:assert/strict";
import { test } from "node:test";
import { photoReviewHint } from "../src/photo-review-problem.ts";

test("known photo rejection types give distinct next steps", () => {
  const hint = (kind) => photoReviewHint(502, "ai_invalid_output", `urn:nomnomcam:problem:photo-review-${kind}`);
  assert.match(hint("model-response"), /unexpected reply.*check model compatibility/);
  assert.match(hint("truncated"), /stopped before finishing.*photo of just one plate/);
  assert.match(hint("invalid-proposal"), /didn’t pass review.*Nothing was added/);
});

test("older, unrelated, or unknown error responses don't get a photo hint", () => {
  const known = "urn:nomnomcam:problem:photo-review-truncated";
  assert.equal(photoReviewHint(413, "ai_invalid_output", known), undefined);
  assert.equal(photoReviewHint(502, "ai_unavailable", known), undefined);
  assert.equal(photoReviewHint(502, "ai_invalid_output", "about:blank"), undefined);
  assert.equal(photoReviewHint(502, "ai_invalid_output", "unexpected diagnostic content"), undefined);
});
