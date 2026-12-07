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

export async function assertVisibleFocus(locator) {
  const ratio = await locator.evaluate((element) => {
    const ring = getComputedStyle(element);
    if (element !== document.activeElement || ring.outlineStyle === "none" ||
        parseFloat(ring.outlineWidth) < 2 || parseFloat(ring.outlineOffset) <= 0) return 0;
    const channels = (css) => css.match(/[\d.]+/g).map(Number);
    const luminance = (rgb) => rgb.slice(0, 3).map((value) => {
      const s = value / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
    let backdrop = [255, 255, 255];
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const paint = channels(getComputedStyle(parent).backgroundColor);
      if ((paint[3] ?? 1) === 1) {
        backdrop = paint;
        break;
      }
    }
    const [ink, surface] = [luminance(channels(ring.outlineColor)), luminance(backdrop)];
    return (Math.max(ink, surface) + 0.05) / (Math.min(ink, surface) + 0.05);
  });
  assert.ok(ratio >= 3, `The keyboard-focused control must have a contrasting ring, got ${ratio.toFixed(2)}:1`);
}
