import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { launchTestBrowser } from "./browser-helpers.mjs";

const client = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const term = "pork xiao long bao", path = "/api/v1/food-research/google";
const redirect = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/";
const link = (title, token) => ({ title, href: redirect + token });

test("reviewed browser search is free of app API calls; only fresh consent sends a name and a verifiable result is display-only", { timeout: 120_000 }, async (t) => {
  const root = join(client, ".cache", `research-proof-${randomUUID()}`);
  await mkdir(root, { recursive: true, mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle = join(root, "fixture.js");
  await promisify(execFile)(process.execPath, [
    require.resolve("expo/bin/cli"), "export:embed", "--platform", "web", "--entry-file", "test/research-harness.tsx",
    "--bundle-output", bundle, "--assets-dest", root, "--dev", "false", "--minify", "false", "--skip-server", "--max-workers", "2",
  ], { cwd: client, env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, TMP: root, TEMP: root,
    EXPO_NO_DOTENV: "1", EXPO_NO_TELEMETRY: "1", BASE_URL: "/nomnomcam", CI: "1" }, timeout: 75_000 });
  const browser = await launchTestBrowser(t, process.env.CHROMIUM_PATH);
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  // Every request, including the mounted shell itself, stays intercepted; there is no Google or live diary.
  const origin = "https://research.fixture.invalid", mount = "/nomnomcam", pagePath = "/meal/synthetic-private-meal";
  const errors = [], external = [], requests = [];
  page.on("pageerror", () => errors.push("browser error"));
  const js = await readFile(bundle);
  const template = await readFile(new URL("../../../tests/NomNomCam.Api.Tests/Fixtures/google-empty-widget.html", import.meta.url), "utf8");
  const text = "🥟 薄皮: café label. <b>Synthetic.</b>";
  const valid = { text, sources: [link("Synthetic restaurant label", "Menu")],
    citations: [{ start: text.indexOf("café"), end: text.indexOf(".") + 1, text: "café label.", sources: [0] }],
    suggestions: { template, links: [link("pork dumplings", "Pork"), link("portion & label", "Label")] } };
  let configured = false, response = valid, outcome = 200;
  await context.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin || !url.pathname.startsWith(mount)) { external.push("unexpected request"); return route.abort(); }
    const sub = url.pathname.slice(mount.length);
    if (sub === pagePath) return route.fulfill({ contentType: "text/html", body:
      `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><div id="root"></div><script src="${mount}/fixture.js"></script>` });
    if (sub === "/fixture.js") return route.fulfill({ contentType: "text/javascript", body: js });
    requests.push({ path: sub, method: req.method(), body: req.postData(), urlQuery: url.search, csrf: !!req.headers()["x-csrf-token"] });
    if (sub === "/api/v1/auth/session") return route.fulfill({ json: { authenticated: true, available: true, timeZone: "UTC", csrfToken: "synthetic-csrf" } });
    if (sub === path && req.method() === "GET") return route.fulfill({ json: { configured } });
    if (sub === path && req.method() === "POST") return route.fulfill({ json: response, status: outcome });
    return route.abort();
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const input = page.getByRole("textbox", { name: "Public food name", exact: true });
  const outside = page.getByRole("link", { name: "Open Google Search", exact: true });
  const send = button("Send reviewed name to Gemini"), consent = page.getByRole("checkbox");
  const posts = () => requests.filter(r => r.method !== "GET");
  const open = button("Published source research");
  await page.goto(`${origin}${mount}${pagePath}`);
  await open.waitFor();
  await open.click();
  await input.waitFor();
  assert.deepEqual(requests.map(r => r.path), ["/api/v1/auth/session"]);
  assert.equal(await input.inputValue(), "", "the neighboring local field must not become a public query");
  await input.fill(term);
  assert.equal(await outside.count(), 0);
  await button("Review public name").click();
  await page.getByText(`Public lookup term: ${term}`, { exact: true }).waitFor();
  assert.equal(await outside.getAttribute("href"), "https://www.google.com/search?q=pork%20xiao%20long%20bao");
  assert.equal(await outside.getAttribute("target"), "_blank");
  assert.match(await outside.getAttribute("rel"), /noopener noreferrer/);
  assert.equal(await outside.getAttribute("referrerpolicy"), "no-referrer");
  await page.getByText(/In-app Gemini research is not configured or available/).waitFor();
  assert.equal(await send.count(), 0);
  await input.fill("salt & vinegar"); await button("Review public name").click();
  assert.equal(await outside.getAttribute("href"), "https://www.google.com/search?q=salt%20%26%20vinegar");
  assert.deepEqual(posts(), []);
  await button("Use local catalog").click();
  configured = true;
  await open.click(); await input.fill(term); await button("Review public name").click();
  await page.getByText(/multiple billable searches/).waitFor();
  assert.ok(await send.isDisabled());
  await consent.check();
  await input.fill(`${term} soup`);
  assert.equal(await send.count(), 0, "editing revokes both review and consent");
  await input.fill(term); await button("Review public name").click();
  assert.ok(await send.isDisabled());
  await consent.check();
  assert.deepEqual(posts(), []);
  await send.click();
  const dialog = page.getByRole("dialog", { name: "Gemini research with Google Search" });
  await dialog.waitFor();
  assert.equal(await dialog.getByRole("link", { name: "Source 1: Synthetic restaurant label" }).getAttribute("href"), redirect + "Menu");
  assert.equal(await dialog.getByRole("link", { name: "Synthetic restaurant label", exact: true }).getAttribute("rel"), "noopener noreferrer");
  assert.match(await dialog.innerText(), /🥟 薄皮: café label\.\[1\] <b>Synthetic\.<\/b>/);
  assert.equal(await dialog.locator("b").count(), 0, "provider text is text, never HTML");
  for (const [title, token] of [["pork dumplings", "Pork"], ["portion & label", "Label"]]) {
    const chip = dialog.getByRole("link", { name: title, exact: true });
    assert.equal(await chip.getAttribute("href"), redirect + token);
    assert.equal(await chip.getAttribute("referrerpolicy"), "no-referrer");
    assert.equal(await chip.evaluate(e => getComputedStyle(e).borderRadius), "16px", "provider chip styling must survive in isolation");
  }
  assert.deepEqual(posts(), [{ path, method: "POST", body: JSON.stringify({ query: term }), urlQuery: "", csrf: true }]);
  await button("Close research result").click();
  assert.ok(await send.isDisabled(), "a second request needs fresh disclosure and consent");
  assert.equal(await input.inputValue(), term);
  // Incompatible/suspicious same-origin replies are also rejected by the mounted browser before parsing the template.
  for (const bad of [
    { ...valid, suggestions: { ...valid.suggestions, template: `${template}<img src="https://invalid.test/pixel">` } },
    { ...valid, sources: [{ title: "Not a provider link", href: "javascript:void(0)" }] },
    { ...valid, citations: [{ ...valid.citations[0], start: 1 }] },
  ]) {
    response = bad; await consent.check(); await send.click();
    await page.getByText(/citations or required Google suggestions could not be verified/).waitFor();
    assert.equal(await dialog.count(), 0);
  }
  outcome = 422; response = { code: "research_not_grounded" }; await consent.check(); await send.click();
  await page.getByText(/no complete grounded result/).waitFor();
  assert.equal(await outside.getAttribute("href"), "https://www.google.com/search?q=pork%20xiao%20long%20bao");
  await page.evaluate(() => {
    const policy = document.createElement("meta");
    policy.httpEquiv = "Content-Security-Policy";
    policy.content = "style-src-elem 'none'";
    document.head.append(policy);
  });
  outcome = 200; response = valid; await consent.check(); await send.click();
  await page.getByText(/citations or required Google suggestions could not be verified/).waitFor();
  assert.equal(await dialog.count(), 0, "blocking the provider's original stylesheet must also suppress the response");
  await button("Clear public research").click();
  assert.equal(await input.inputValue(), "");
  assert.equal(await page.getByLabel("Separate private local query").inputValue(), "Private fixture notes");
  assert.equal(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("pork")), false);
  assert.ok(requests.every(r => !r.urlQuery && (r.method === "GET" && !r.body && [path, "/api/v1/auth/session"].includes(r.path) ||
    r.method === "POST" && r.path === path && r.body === JSON.stringify({ query: term }) && r.csrf)), "no uploads or draft, meal or other writes");
  assert.equal(posts().length, 6);
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
});
