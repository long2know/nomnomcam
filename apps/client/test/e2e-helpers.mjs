import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { launchTestBrowser } from "./browser-helpers.mjs";

export const runLive = Boolean(process.env.W3_URL || process.env.W3_MAILPIT_URL);

export async function connectToLocalServices(t, {
  appVariable = "W3_URL", mailVariable = "W3_MAILPIT_URL", temp,
} = {}) {
  const app = localServiceUrl(appVariable, ["http:", "https:"]);
  const mailpit = localServiceUrl(mailVariable, ["http:"]);
  const prefix = app.pathname.replace(/\/$/, "");
  const browser = await launchTestBrowser(t, process.env.CHROMIUM_PATH, temp);
  const engine = browser.browserType().name();
  return { app, prefix, browser, engine, getCode: (email, earlierMessageId) => getMailCode(mailpit, email, earlierMessageId) };
}

export function localServiceUrl(name, protocols) {
  assert.ok(process.env[name], `Set ${name} to the local test service`);
  const url = new URL(process.env[name]);
  assert.ok(protocols.includes(url.protocol) && url.hostname === "127.0.0.1" &&
    !url.username && !url.password && !url.search && !url.hash, `${name} must be a loopback URL with the expected protocol`);
  return url;
}

export async function readMailpit(mailpit, path) {
  const response = await fetch(new URL(path, mailpit), { signal: AbortSignal.timeout(2_000) });
  assert.ok(response.ok, "the loopback Mailpit API must be reachable");
  return response.json();
}

export async function readMailCode(mailpit, id) {
  const { Text } = await readMailpit(mailpit, `/api/v1/message/${encodeURIComponent(id)}`);
  const match = /\bcode is ([0-9]{6})\b/.exec(Text);
  assert.ok(match, "the email must contain a six-digit code");
  return match[1];
}

export async function getMailCode(mailpit, email, earlierMessageId) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const { messages } = await readMailpit(mailpit, "/api/v1/messages");
    const message = messages.find(({ ID, To }) => ID !== earlierMessageId && To.some(({ Address }) => Address === email));
    if (message) return { code: await readMailCode(mailpit, message.ID), id: message.ID };
    await delay(350);
  }
  assert.fail("Mailpit did not receive the synthetic email");
}

export function apiResponse(page, app, prefix, path, method, status) {
  return page.waitForResponse((response) =>
    response.url() === `${app.origin}${prefix}/api/v1${path}` && response.request().method() === method &&
    response.status() === status, { timeout: 12_000 });
}
