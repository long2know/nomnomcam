export function getBrowserOrigin(): string | undefined {
  return typeof window === "undefined" ? undefined : window.location.origin;
}
