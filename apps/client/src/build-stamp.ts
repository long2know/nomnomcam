// Expo inlines these public values into the export; Docker supplies the OCI label arguments.
const version = process.env.EXPO_PUBLIC_BUILD_VERSION;
const revision = process.env.EXPO_PUBLIC_BUILD_REVISION;
const stamped = Boolean(version && version !== "dev");

export const buildRevision = stamped && revision !== "unknown" ? revision : undefined;
export const buildStamp = stamped
  ? `v${version}${buildRevision ? ` · ${buildRevision.slice(0, 7)}` : ""}`
  : "Development build";
