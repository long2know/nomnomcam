import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolveBaseUrl } from "./base-url.cjs";

const require = createRequire(import.meta.url);
const baseUrl = resolveBaseUrl(process.env.BASE_URL);
const cwd = fileURLToPath(new URL("../", import.meta.url));
const temp = fileURLToPath(new URL("../.cache/tmp/", import.meta.url));
const manifest = new URL("../dist/build-base.json", import.meta.url);

mkdirSync(temp, { recursive: true });
rmSync(manifest, { force: true });
const result = spawnSync(process.execPath, [
  require.resolve("expo/bin/cli"), "export", "--platform", "web", "--output-dir", "dist",
], {
  cwd,
  env: {
    ...process.env,
    BASE_URL: baseUrl,
    EXPO_NO_DOTENV: "1",
    EXPO_NO_TELEMETRY: "1",
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
  },
  stdio: "inherit",
});

if (result.error) {
  throw result.error;
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
writeFileSync(manifest, `${JSON.stringify({ baseUrl })}\n`);
