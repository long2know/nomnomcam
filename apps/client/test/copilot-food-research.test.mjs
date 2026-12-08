import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { launchTestBrowser } from "./browser-helpers.mjs";

const client = fileURLToPath(new URL("../", import.meta.url));
const root = "/api/v1/food-research/copilot", url = "http://127.0.0.1:4567";
const row = { id: 725, kind: "branded", name: "Bean taco", brand: "Synthetic label",
  sourceUrl: "https://api.nal.usda.gov/fdc/v1/food/725?api_key=DEMO_KEY",
  serving: { size: 40, unit: "g", caloriesKcal: 120, proteinG: null, carbsG: null, fatG: 0 } };

test("public reference lookup and tool-free comparison each require their own exact review", { timeout: 150_000 }, async t => {
  const dir = join(client, ".cache", `food-research-${randomUUID()}`);
  const bundle = join(dir, "fixture.js");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  t.after(() => rm(dir, { recursive: true, force: true }));
  await promisify(execFile)(process.execPath, [
    createRequire(import.meta.url).resolve("expo/bin/cli"), "export:embed", "--platform", "web",
    "--entry-file", "test/copilot-food-research-harness.tsx", "--bundle-output", bundle, "--assets-dest", dir,
    "--dev", "false", "--minify", "false", "--skip-server", "--max-workers", "2",
  ], { cwd: client, timeout: 100_000, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, TMP: dir, TEMP: dir,
    BASE_URL: "/", CI: "1", EXPO_NO_DOTENV: "1", EXPO_NO_TELEMETRY: "1" } });
  const browser = await launchTestBrowser(t, process.env.CHROMIUM_PATH);
  const page = await browser.newPage({ viewport: { width: 360, height: 780 } });
  page.setDefaultTimeout(7000);
  const requests = [], unexpected = [], errors = [];
  let connected = true, forged = false;
  page.on("pageerror", e => errors.push(e.message));
  // Every request, including the page and bundle, is intercepted. No server, personal browser, or real credential.
  await page.route("**/*", async route => {
    const req = route.request(), { origin, pathname } = new URL(req.url());
    if (origin === url) {
      if (pathname === "/") return route.fulfill({ contentType: "text/html", body:
        '<!doctype html><html lang="en"><meta charset="utf-8"><body><div id="root"></div><script src="/fixture.js"></script></body></html>' });
      if (pathname === "/fixture.js") return route.fulfill({ contentType: "application/javascript", path: bundle });
      requests.push({ path: pathname, method: req.method(), body: req.postDataJSON(), csrf: req.headers()["x-csrf-token"] });
      if (pathname === "/api/v1/auth/session") return route.fulfill({ json: { authenticated: true, available: true, timeZone: "UTC", csrfToken: "fixture-csrf" } });
      if (pathname === root) return route.fulfill({ json: { referenceAvailable: connected, webSearchAvailable: false, reason: connected ? "ready" : "not_connected" } });
      if (pathname === `${root}/references`) return route.fulfill({ json: {
        references: [forged ? { ...row, sourceUrl: "https://unrelated.test/not-a-citation" } : row], reviewTicket: "fixture-proof" } });
      if (pathname === "/api/v1/account/copilot/models") return route.fulfill({ json: {
        models: [{ id: "fixture-text", name: "Synthetic", supportsCompletion: true, supportsVision: false, reasoningEfforts: [] }] } });
      if (pathname === `${root}/compare`) return route.fulfill({ json: { matches: [725] } });
    }
    unexpected.push(`${req.method()} ${req.url()}`);
    return route.abort();
  });
  await page.goto(url);
  const button = name => page.getByRole("button", { name, exact: true });
  const query = page.getByRole("textbox", { name: "Public food name, filling or brand" });
  const posts = () => requests.filter(r => r.method === "POST");
  await query.waitFor();
  assert.equal(await query.inputValue(), "");
  await query.fill("Bean taco");
  await button("Review USDA lookup").click();
  await page.getByText(/Public query: “Bean taco”/).waitFor();
  await button("Cancel").click();
  assert.deepEqual(requests.map(r => r.path), ["/api/v1/auth/session", root]);
  await button("Review USDA lookup").click();
  await button("Send name to USDA").click();
  const link = page.getByRole("link", { name: "USDA record · FDC 725 (JSON)" });
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), row.sourceUrl);
  assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
  await page.getByText("Label serving: 40 g · 120 kcal · 0 g fat per serving").waitFor();
  assert.deepEqual(posts(), [{ path: `${root}/references`, method: "POST", csrf: "fixture-csrf", body: { publicQuery: "Bean taco", confirmed: true } }]);
  await button("List my GitHub models (no food sent)").click();
  await page.getByRole("combobox").selectOption("fixture-text");
  await button("Review Copilot comparison").click();
  await page.getByText(/GitHub Copilot \(fixture-text\) will receive “Bean taco”[\s\S]*725 · Bean taco · Branded product · Synthetic label[\s\S]*Copilot credits/).waitFor();
  await button("Cancel").click();
  assert.equal(posts().length, 1);
  await button("Review Copilot comparison").click();
  await button("Send comparison to Copilot").click();
  await page.getByText(/Possible matches, in Copilot’s order: FDC 725 · Bean taco/).waitFor();
  assert.deepEqual(posts()[1], { path: `${root}/compare`, method: "POST", csrf: "fixture-csrf",
    body: { reviewTicket: "fixture-proof", model: "fixture-text", confirmed: true } });
  await query.fill("Cheese taco");
  assert.equal(await link.count(), 0);
  assert.equal(await button("Review Copilot comparison").count(), 0);
  forged = true;
  await button("Review USDA lookup").click();
  await button("Send name to USDA").click();
  await page.getByRole("alert").waitFor();
  assert.equal(await page.getByRole("link").count(), 0);
  connected = false;
  await page.evaluate(() => window.dispatchEvent(new Event("nomnomcam:copilot-connection-changed")));
  await page.getByText(/Connect GitHub Copilot in Account/).waitFor();
  assert.equal(await query.count(), 0);
  assert.equal(posts().length, 3);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
});
