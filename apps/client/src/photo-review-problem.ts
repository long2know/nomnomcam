export function photoReviewHint(status: number, code: unknown, type: unknown) {
  if (status !== 502 || code !== "ai_invalid_output") return;
  switch (type) {
    case "urn:nomnomcam:problem:photo-review-model-response":
      return "The photo model returned an unexpected reply. Add the food by hand, or ask the notebook operator to check model compatibility.";
    case "urn:nomnomcam:problem:photo-review-truncated":
      return "The local model stopped before finishing the photo review. Try a photo of just one plate, or add the food by hand.";
    case "urn:nomnomcam:problem:photo-review-invalid-proposal":
      return "The photo suggestions didn’t pass review. Nothing was added. Try a clear photo of one plate, or add the food by hand.";
  }
}
