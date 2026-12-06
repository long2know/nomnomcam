function resolveBaseUrl(value = "/nomnomcam") {
  if (value === "/") {
    return value;
  }
  const baseUrl = value.endsWith("/") ? value.slice(0, -1) : value;
  const segments = baseUrl.slice(1).split("/");
  if (!baseUrl.startsWith("/") || segments.some((segment) => !segment || /[^A-Za-z0-9_-]/.test(segment))) {
    throw new Error("BASE_URL must be '/' or an absolute path of letters, digits, underscores, and hyphens.");
  }
  return baseUrl;
}

module.exports = { resolveBaseUrl };
