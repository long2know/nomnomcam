import { ApiError, type ApiPath } from "./web-api";

export function mealPhotoPath(mealId: string): ApiPath {
  return `/api/v1/meals/${encodeURIComponent(mealId)}/photo`;
}

export function rejectedPhotoUpload(error: unknown) {
  if (!(error instanceof ApiError)) return;
  if (error.status === 413) return "The photo is too large to keep. Try a smaller copy.";
  if (error.status === 415 && error.code === "unsupported_image" || error.status === 422 && error.code === "invalid_image") {
    return "The server couldn’t keep this image. Choose a single, intact JPEG, PNG or WebP.";
  }
  if (error.status === 408 && error.code === "photo_upload_timeout") return "Sending or processing the photo took too long.";
  if (error.status === 400 && error.code === "invalid_multipart" ||
      error.status === 415 && error.code === "unsupported_media_type") return "The server didn’t accept the photo upload.";
}

export function savedPhotoError(error: unknown) {
  const rejected = rejectedPhotoUpload(error);
  if (rejected) return rejected;
  if (error instanceof ApiError) {
    if (error.status === 401) return "Sign in again to access meal photos.";
    if (error.status === 403) return "This session wasn’t allowed to complete the photo request.";
    if (error.status === 404) return "This meal photo is unavailable.";
    if (error.code === "diary_busy") return "The diary is busy. Wait a moment, then try again.";
  }
  return "The photo request didn’t complete. Please try again.";
}
