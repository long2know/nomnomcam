import assert from "node:assert/strict";
import { test } from "node:test";
import { notebookRequestId, photoFailure, photoReviewKind, photoReviewHint } from "../src/photo-review-problem.ts";

test("known photo rejection types give distinct next steps", () => {
  const hint = (kind) => photoReviewHint(photoReviewKind(502, "ai_invalid_output", `urn:nomnomcam:problem:photo-review-${kind}`));
  assert.match(hint("model-response"), /unexpected reply.*check model compatibility/);
  assert.match(hint("truncated"), /stopped before finishing.*photo of just one plate/);
  assert.match(hint("invalid-proposal"), /didn’t pass review.*Nothing was added/);
  assert.match(hint("tool-activity"), /tool-free/);
  assert.match(hint("no-final-text"), /complete final text/);
});

test("older, unrelated, or unknown error responses don't get a photo hint", () => {
  const known = "urn:nomnomcam:problem:photo-review-truncated";
  assert.equal(photoReviewKind(413, "ai_invalid_output", known), undefined);
  assert.equal(photoReviewKind(502, "ai_unavailable", known), undefined);
  assert.equal(photoReviewKind(502, "ai_invalid_output", "about:blank"), undefined);
  assert.equal(photoReviewKind(502, "ai_invalid_output", "unexpected diagnostic content"), undefined);
});

test("support details use the stage, HTTP status, notebook codes and Kestrel ID, never arbitrary strings", () => {
  const requestId = "0HNJ1A2B3C4DE:0000000F";
  assert.deepEqual(photoFailure("create-draft", { source: "api", status: 500, code: "internal_error", requestId }), {
    text: "Preparing the unlogged draft failed in the notebook. You can keep editing by hand.",
    detail: `Support: create-draft · api · HTTP 500 · internal_error · request ${requestId}`,
  });
  for (const code of ["private_lunch", "constructor", "image/meal.jpg", "<html>private</html>"]) {
    const info = photoFailure("analyze-photo", { source: "api", status: 500, code, requestId: "private-name.jpg" });
    assert.equal(info.detail, "Support: analyze-photo · api · HTTP 500 · unrecognized_problem");
  }
  for (const id of [`${requestId}\n`, `${requestId}/private`, "c0ffeebe-1234-1234-1234-012345678900"])
    assert.equal(notebookRequestId(id), undefined);
  assert.equal(photoFailure("analyze-photo").detail, "Support: analyze-photo · browser");
});

test("a bare gateway or upload status is not a notebook timeout or app image limit", () => {
  for (const [status, code] of [[504, "ai_timeout"], [413, "request_too_large"]]) {
    const http = photoFailure("analyze-photo", { source: "http", status, code: "request_failed" });
    const api = photoFailure("analyze-photo", { source: "api", status, code });
    assert.match(http.text, /without a notebook problem response/);
    assert.doesNotMatch(api.text, /proxy|gateway/);
    assert.match(api.detail, new RegExp(`${status} · ${code}$`));
  }
  assert.match(photoFailure("analyze-photo", { source: "response", status: 200, code: "invalid_response" }).detail,
    /response · HTTP 200 · invalid_response$/);
});
