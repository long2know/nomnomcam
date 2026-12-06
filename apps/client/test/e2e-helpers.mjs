import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

export const runLive = Boolean(process.env.W3_URL || process.env.W3_MAILPIT_URL);

export async function connectToLocalServices(t, {
  appVariable = "W3_URL", mailVariable = "W3_MAILPIT_URL", temp = fileURLToPath(new URL("../.cache/tmp/", import.meta.url)),
} = {}) {
  const app = serviceUrl(appVariable);
  const mailpit = serviceUrl(mailVariable);
  const prefix = app.pathname.replace(/\/$/, "");
  await mkdir(temp, { recursive: true });
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = temp;
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(new URL("../.browser-cache/", import.meta.url));
  const engine = process.env.NOMNOMCAM_TEST_BROWSER ?? "chromium";
  assert.ok(engine === "chromium" || engine === "webkit", "Choose chromium or webkit");
  const { chromium, webkit } = await import("playwright-core");
  const browser = await (engine === "chromium"
    ? chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
    : webkit.launch());
  t.after(() => browser.close());

  async function getCode(email, earlierMessageId) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const response = await fetch(new URL("/api/v1/messages", mailpit), { signal: AbortSignal.timeout(2_000) });
      assert.ok(response.ok, "the loopback Mailpit message list must be reachable");
      const { messages } = await response.json();
      const message = messages.find(({ ID, To }) => ID !== earlierMessageId && To.some(({ Address }) => Address === email));
      if (message) {
        const detail = await fetch(new URL(`/api/v1/message/${encodeURIComponent(message.ID)}`, mailpit), {
          signal: AbortSignal.timeout(2_000),
        });
        assert.ok(detail.ok);
        const match = /\bcode is ([0-9]{6})\b/.exec((await detail.json()).Text);
        assert.ok(match, "the email must contain a six-digit code");
        return { code: match[1], id: message.ID };
      }
      await delay(350);
    }
    assert.fail("Mailpit did not receive the synthetic email");
  }

  return { app, prefix, browser, engine, getCode };
}

function serviceUrl(name) {
  assert.ok(process.env[name], `Set ${name} to the local test service`);
  const url = new URL(process.env[name]);
  assert.ok(url.protocol === "http:" && url.hostname === "127.0.0.1" &&
    !url.username && !url.password && !url.search && !url.hash, `${name} must be a loopback HTTP URL`);
  return url;
}

export function apiResponse(page, app, prefix, path, method, status) {
  return page.waitForResponse((response) =>
    response.url() === `${app.origin}${prefix}/api/v1${path}` && response.request().method() === method &&
    response.status() === status, { timeout: 12_000 });
}
