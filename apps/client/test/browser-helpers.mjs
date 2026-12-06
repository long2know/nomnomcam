import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export async function launchTestBrowser(t, executablePath, temp) {
  const engine = process.env.NOMNOMCAM_TEST_BROWSER ?? "chromium";
  assert.ok(engine === "chromium" || engine === "webkit", "Choose Chromium or WebKit explicitly");
  temp ??= process.env.NOMNOMCAM_BROWSER_TMP ?? fileURLToPath(new URL("../.cache/tmp/", import.meta.url));
  await mkdir(temp, { recursive: true });
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = temp;
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(new URL("../.browser-cache/", import.meta.url));
  const playwright = await import("playwright-core");
  const browser = await playwright[engine].launch({ executablePath: engine === "chromium" ? executablePath : undefined });
  t.after(() => browser.close());
  assert.equal(browser.browserType().name(), engine);
  return browser;
}
