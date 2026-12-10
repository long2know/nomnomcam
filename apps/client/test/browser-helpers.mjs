import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export async function embedBrowserFixture(t, entry) {
  const client = fileURLToPath(new URL("../", import.meta.url));
  const dir = join(client, ".cache", `browser-fixture-${randomUUID()}`);
  const bundle = join(dir, "fixture.js");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  t.after(() => rm(dir, { recursive: true, force: true }));
  await promisify(execFile)(process.execPath, [
    createRequire(import.meta.url).resolve("expo/bin/cli"), "export:embed", "--platform", "web",
    "--entry-file", entry, "--bundle-output", bundle, "--assets-dest", dir,
    "--dev", "false", "--minify", "false", "--skip-server", "--max-workers", "2",
  ], { cwd: client, timeout: 100_000, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, TMP: dir, TEMP: dir,
    BASE_URL: "/", CI: "1", EXPO_NO_DOTENV: "1", EXPO_NO_TELEMETRY: "1" } });
  return bundle;
}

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

export async function assertVisibleFocus(locator) {
  const { ratio } = await measureContrast(locator, true);
  assert.ok(ratio >= 3, `The keyboard-focused control must have a contrasting ring, got ${ratio.toFixed(2)}:1`);
}

export async function assertReadable(locator, scheme) {
  const { ratio, surface } = await measureContrast(locator, false);
  assert.ok(scheme === "dark" ? surface < 0.2 : surface > 0.6, `${locator} must use a ${scheme} surface`);
  assert.ok(ratio >= 4.5, `${locator} must have readable text, got ${ratio.toFixed(2)}:1`);
}

function measureContrast(locator, focus) {
  return locator.evaluate((element, focus) => {
    const style = getComputedStyle(element);
    if (focus && (element !== document.activeElement || style.outlineStyle === "none" ||
        parseFloat(style.outlineWidth) < 2 || parseFloat(style.outlineOffset) <= 0)) return { ratio: 0 };
    const channels = (css) => css.match(/[\d.]+/g).map(Number);
    const luminance = (rgb) => rgb.slice(0, 3).map((value) => {
      const s = value / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
    let backdrop = [255, 255, 255];
    for (let parent = focus ? element.parentElement : element; parent; parent = parent.parentElement) {
      const paint = channels(getComputedStyle(parent).backgroundColor);
      if ((paint[3] ?? 1) === 1) {
        backdrop = paint;
        break;
      }
    }
    const [ink, surface] = [luminance(channels(focus ? style.outlineColor : style.color)), luminance(backdrop)];
    return { ratio: (Math.max(ink, surface) + 0.05) / (Math.min(ink, surface) + 0.05), surface };
  }, focus);
}

export function appearanceButton(page, name) {
  return page.getByRole("group", { name: "Appearance" }).getByRole("button", { name, exact: true });
}

export async function assertAppearance(page, preference, scheme) {
  await page.waitForFunction((scheme) => getComputedStyle(document.documentElement).colorScheme === scheme, scheme);
  for (const name of ["System", "Light", "Dark"]) {
    assert.equal(await appearanceButton(page, name).getAttribute("aria-pressed"), String(name === preference));
  }
}

export async function assertBuildStamp(page) {
  const version = process.env.NOMNOMCAM_EXPECTED_BUILD_VERSION ?? "dev";
  const revision = process.env.NOMNOMCAM_EXPECTED_BUILD_REVISION ?? "unknown";
  const expected = version === "dev" ? "Development build" : `v${version}${revision === "unknown" ? "" : ` · ${revision.slice(0, 7)}`}`;
  const stamp = page.getByRole("banner").getByTestId("build-stamp");
  await stamp.waitFor({ state: "visible" });
  const path = new URL(page.url()).pathname;
  assert.equal(await stamp.innerText(), expected, `The visible version and short revision at ${path} must match the candidate`);
  assert.equal(await stamp.getAttribute("data-build-revision"), version === "dev" || revision === "unknown" ? null : revision,
    `The full revision at ${path} must match the candidate`);
}
