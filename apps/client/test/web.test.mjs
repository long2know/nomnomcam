import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveBaseUrl } from "../scripts/base-url.cjs";
import { appearanceButton, assertAppearance, assertBuildStamp, assertReadable, assertVisibleFocus, launchTestBrowser } from "./browser-helpers.mjs";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const screenshots = fileURLToPath(new URL(`../.cache/screenshots/${process.env.NOMNOMCAM_TEST_BROWSER ?? "chromium"}/`, import.meta.url));
const routes = new Set(["/", "/add-meal", "/history", "/sample", "/account"]);
const favicon = "/favicon.ico";
const contentTypes = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".ico": "image/x-icon" };

test("build base normalizes a path and rejects non-path inputs", () => {
  assert.equal(resolveBaseUrl(), "/nomnomcam");
  assert.equal(resolveBaseUrl("/"), "/");
  assert.equal(resolveBaseUrl("/preview/nutrition/"), "/preview/nutrition");
  for (const value of ["", "nomnomcam", "//", "/path//", "/../path", "/path?x", "/path%2fother", "/path\n"]) {
    assert.throws(() => resolveBaseUrl(value), /BASE_URL/, value);
  }
});

test("the mounted Account shows the private GitHub approval, cancel, connect, and disconnect states", {
  timeout: 60_000,
}, async (t) => {
  const target = process.env.W0_URL ? new URL(process.env.W0_URL) : undefined;
  const baseUrl = resolveBaseUrl(target?.pathname ?? process.env.BASE_URL);
  const prefix = baseUrl === "/" ? "" : baseUrl;
  if (target) {
    assert.ok(["http:", "https:"].includes(target.protocol) && !target.search && !target.hash);
    if (process.env.BASE_URL !== undefined)
      assert.equal(baseUrl, resolveBaseUrl(process.env.BASE_URL), "W0_URL must match BASE_URL");
  } else {
    assert.deepEqual(JSON.parse(await readFile(join(dist, "build-base.json"), "utf8")), { baseUrl });
  }
  const origin = target?.origin ?? await serveExport(t, prefix);
  const browser = await launchTestBrowser(t, process.env.W0_BROWSER ?? process.env.CHROMIUM_PATH);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const csrf = "web-test-csrf-token";
  const humanCode = "TEST-CODE";
  const path = "/account/copilot";
  const accountId = "11111111-2222-4333-8444-555555555555";
  let notebook = { available: false, billing: null };
  let state = { status: "disabled", canDisconnect: false };
  let starts = 0;
  let polls = 0;
  let temporaryPollFailure = false;
  let cancels = 0;
  let disconnects = 0;
  const unexpected = [];
  const outside = [];
  page.on("request", (request) => {
    if (!request.url().startsWith(`${origin}/`)) outside.push(request.url());
  });
  await page.addInitScript(() => {
    window.testCopilotChanges = 0;
    window.addEventListener("nomnomcam:copilot-connection-changed", () => window.testCopilotChanges++);
  });
  await page.route(`${origin}${prefix}/api/v1/**`, async (route) => {
    const request = route.request();
    const endpoint = new URL(request.url()).pathname.slice(`${prefix}/api/v1`.length);
    const method = request.method();
    if (method !== "GET") {
      assert.equal(request.headers()["x-csrf-token"], csrf);
      assert.equal(request.headers().origin, origin);
      assert.equal(request.postData(), null);
    }
    assert.equal(request.headers().authorization, undefined);
    assert.ok(Object.keys(request.headers()).every(h => !h.startsWith("x-nomnomcam-")), "Account does not select a model or payer");
    if (endpoint === "/auth/session") {
      return route.fulfill({ json: { authenticated: true, available: true, csrfToken: csrf, timeZone: "Etc/UTC" } });
    }
    if (endpoint === path && method === "GET") return route.fulfill({ json: { ...state, accountId, notebook } });
    if (endpoint === `${path}/connect` && method === "POST") {
      starts++;
      state = {
        status: "pending", canDisconnect: true, challenge: {
          verificationUri: "https://github.com/login/device", userCode: humanCode,
          pollAfterSeconds: starts === 1 ? 60 : 1, expiresInSeconds: 120,
        },
      };
      return route.fulfill({ json: state });
    }
    if (endpoint === `${path}/poll` && method === "POST") {
      polls++;
      if (temporaryPollFailure) {
        temporaryPollFailure = false;
        return route.fulfill({ status: 503, json: { code: "copilot_unavailable" } });
      }
      state = { status: "connected", canDisconnect: true };
      return route.fulfill({ json: state });
    }
    if (method === "DELETE" && (endpoint === path || endpoint === `${path}/challenge`)) {
      if (endpoint === path) disconnects++; else cancels++;
      state = { status: "not_connected", canDisconnect: false };
      return route.fulfill({ status: 204 });
    }
    unexpected.push(`${method} ${endpoint}`);
    return route.fulfill({ status: 404 });
  });

  await page.goto(`${origin}${prefix}/account`);
  const connect = page.getByRole("button", { name: "Connect my GitHub account", exact: true });
  await page.getByText(/My Copilot isn’t enabled.*NOMNOMCAM_COPILOT_ENABLED=true.*NOMNOMCAM_COPILOT_CLIENT_ID.*recreates/).waitFor();
  await page.getByText(/Notebook Copilot isn’t available to this account/).waitFor();
  assert.equal(await page.getByText(accountId, { exact: true }).count(), 0);
  await page.setViewportSize({ width: 320, height: 760 });
  const setup = page.getByRole("button", { name: "Notebook operator setup" });
  await setup.press("Enter");
  assert.equal(await setup.getAttribute("aria-expanded"), "true");
  await page.getByText(accountId, { exact: true }).waitFor();
  await page.getByText(/compose\.copilot-org-all\.yaml.*list unset, not empty.*Every current and future verified signup.*organization’s credits/).waitFor();
  assert.match(await page.getByRole("link", { name: "Notebook Copilot operator guide" }).getAttribute("href"), /github-copilot-connection\.md#set-up-notebook-copilot$/);
  assert.match(await page.getByRole("link", { name: "Choose models in Add Meal" }).getAttribute("href"), /\/add-meal\?diary=1$/);
  assert.ok(await page.getByRole("main").evaluate(e => e.scrollWidth <= 320), "public setup names and own ID fit at phone width");
  assert.equal(await connect.count(), 0);

  state = { status: "disabled", canDisconnect: false, reason: "configuration_missing" };
  notebook = { available: true, billing: "operator_personal" };
  await page.reload();
  await page.getByRole("alert").getByText(/NOMNOMCAM_COPILOT_CLIENT_ID.*public Client ID/).waitFor();
  await page.getByText(/Notebook Copilot · notebook owner’s individual plan/).waitFor();
  assert.equal(await page.getByText(/My Copilot isn’t enabled\./).count(), 0);
  assert.equal(await connect.count(), 0);
  assert.equal(starts, 0);

  state = { status: "not_connected", canDisconnect: false };
  notebook = { available: true, billing: "organization" };
  await page.reload();
  await page.getByText(/local Ollama model.*no automatic cloud fallback/).waitFor();
  await page.getByText(/Photo model.*Azure OpenAI deployment.*Each hosted photo request needs your approval.*one sanitized photo.*operator pays for Azure/).waitFor();
  await page.getByText(/only the inputs listed for that action.*Copilot credits/).waitFor();
  await connect.click();
  await page.getByText(humanCode, { exact: true }).waitFor();
  const organization = page.getByText(/Notebook Copilot · organization plan/);
  await organization.waitFor();
  const link = page.getByRole("link", { name: "Open github.com/login/device" });
  assert.equal(await link.getAttribute("href"), "https://github.com/login/device");
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.match(await link.getAttribute("rel"), /noreferrer/);
  state.challenge.pollAfterSeconds = 1;
  await page.reload();
  await page.getByText(humanCode, { exact: true }).waitFor();
  await page.getByRole("button", { name: "Check GitHub approval" }).waitFor();
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(polls, 0, "opening Account with a pending challenge must not contact GitHub");
  assert.equal(starts, 1, "reloading the originating session must not issue another device code");
  await page.getByRole("button", { name: "Cancel GitHub approval" }).click();
  await connect.waitFor();
  assert.equal(await page.getByText(humanCode, { exact: true }).count(), 0);
  assert.equal(cancels, 1);
  assert.equal(polls, 0);
  await organization.waitFor();

  await connect.click();
  await page.getByText("Your GitHub account is connected to My Copilot.").waitFor();
  await organization.waitFor();
  assert.equal(await page.evaluate(() => window.testCopilotChanges), 1);
  assert.equal(await page.getByText(humanCode, { exact: true }).count(), 0);
  assert.equal(polls, 1);
  await page.getByRole("button", { name: "Disconnect My Copilot" }).click();
  await connect.waitFor();
  await organization.waitFor();
  assert.equal(disconnects, 1);
  assert.equal(await page.evaluate(() => window.testCopilotChanges), 2);
  assert.match(await page.getByRole("link", { name: "GitHub’s revocation instructions" }).getAttribute("href"),
    /^https:\/\/docs\.github\.com\/.*\/reviewing-and-revoking-authorization-of-github-apps$/);

  state = { status: "pending", canDisconnect: true, challenge: { verificationUri: "https://github.com/login/device", userCode: humanCode,
    pollAfterSeconds: 1, expiresInSeconds: 120 } };
  await page.reload();
  temporaryPollFailure = true;
  await page.getByRole("button", { name: "Check GitHub approval" }).click();
  await page.getByRole("alert").getByText(/We’ll retry while the code is valid/).waitFor();
  await page.getByText("Your GitHub account is connected to My Copilot.").waitFor();
  assert.equal(polls, 3, "only an explicitly resumed approval retries a transient provider failure");

  state = { status: "reconnect_required", canDisconnect: true, reason: "connection_expired" };
  notebook = { available: false, billing: null };
  await page.evaluate(() => window.dispatchEvent(new Event("nomnomcam:copilot-connection-changed")));
  await page.getByText("Your GitHub authorization expired. Connect again to continue.").waitFor();
  await page.getByRole("button", { name: "Reconnect my GitHub account" }).waitFor();
  await page.getByText(/Notebook Copilot isn’t available to this account/).waitFor();
  state = { status: "connected", canDisconnect: true };
  await page.reload();
  await page.getByText(/Notebook Copilot isn’t available to this account/).waitFor();
  await page.getByText("Your GitHub account is connected to My Copilot.").waitFor();
  assert.ok(!(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, location.href]))).includes(humanCode));
  assert.deepEqual(unexpected, []);
  assert.deepEqual(outside, []);
});

test("Describe and opt-in floating chat keep keyboard focus visible without losing the meal", { timeout: 60_000 }, async (t) => {
  const target = process.env.W0_URL ? new URL(process.env.W0_URL) : undefined;
  const mount = resolveBaseUrl(target?.pathname ?? process.env.BASE_URL);
  const prefix = mount === "/" ? "" : mount;
  const base = (target?.origin ?? await serveExport(t, prefix)) + prefix;
  const browser = await launchTestBrowser(t, process.env.W0_BROWSER ?? process.env.CHROMIUM_PATH);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, timezoneId: "UTC" });
  page.setDefaultTimeout(7000);
  await page.clock.setFixedTime(new Date("2026-12-15T19:15:00Z"));
  const unexpected = [];
  const api = `${base}/api/v1/`;
  const replies = new Map([
    ["auth/session", { authenticated: true, available: true, timeZone: "UTC", csrfToken: "focus-fixture" }],
    ["diary", { diaryDate: "2026-12-15", timeZone: "UTC", meals: [], mealCount: 0, nextCursor: null,
      totals: { kcalMilli: 0, carbsMg: 0, proteinMg: 0, fatMg: 0 } }],
    ["meals", { meals: [], nextCursor: null }], ["drafts", { drafts: [], nextCursor: null }],
    ["inference/azure-chat", { code: "ready", deployment: "fixture-chat", guidance: "Synthetic operator deployment." }],
  ]);
  await page.route("**/*", (route) => {
    const request = route.request(), url = request.url();
    if (request.method() === "GET" && url.startsWith(`${base}/`)) {
      if (!url.startsWith(api)) return route.continue();
      const json = replies.get(url.slice(api.length).split("?")[0]);
      if (json) return route.fulfill({ json });
    }
    unexpected.push(`${request.method()} ${url}`);
    return route.abort();
  });
  const main = page.getByRole("main");
  const button = name => main.getByRole("button", { name, exact: true });
  const composer = main.getByRole("textbox", { name: "Meal message" });
  const mealName = main.getByLabel("Meal name", { exact: true });
  const floating = main.getByRole("region", { name: "Floating meal chat" });
  const focused = page.locator(":focus");
  async function tabIntoEditor() {
    await composer.and(focused).waitFor();
    for (let n = 1; n <= 30; ++n) {
      await page.keyboard.press("Tab");
      // Date and time fields take different numbers of Tabs in Chromium and WebKit.
      const state = await page.evaluate(async () => {
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        const el = document.activeElement, r = el.getBoundingClientRect();
        const front = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        const pane = document.querySelector(".meal-window.floating");
        return { name: el.getAttribute("aria-label") || el.textContent, visible: el.contains(front),
          covered: !!pane && !pane.contains(el) && pane.contains(front) };
      });
      assert.ok(!state.covered, `Tab ${n}: ${state.name} is behind floating chat`);
      if (state.name === "Manual") {
        await assertVisibleFocus(button("Manual"));
        assert.ok(state.visible, "the keyboard-focused item control is in view and receives pointer events");
        return;
      }
    }
    assert.fail("Tab must leave the conversation and reach the manual item editor");
  }

  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await page.goto(`${base}/?diary=1`);
    await main.getByRole("link", { name: "Describe", exact: true }).press("Enter");
    await composer.and(focused).waitFor();
    await button("Float chat").waitFor();
    assert.equal(await floating.count(), 0, "Describe opens inline");
    await screenshot(page, `describe-docked-${colorScheme}.png`);
    await tabIntoEditor();
  }
  await mealName.fill("Test lunch");
  await button("Calculate nutrition").press("Enter");
  const log = main.getByRole("log");
  await log.getByText("Calculate nutrition", { exact: true }).waitFor();
  await button("Chat model · Local · Ollama").click();
  await button("Azure OpenAI").click();
  const selected = main.getByRole("button", { name: /Chat model · Azure OpenAI.*fixture-chat/ });
  await selected.click();
  await composer.fill("Two bean tacos");
  const input = await composer.elementHandle(), transcript = await log.elementHandle();
  const cancel = async () => {
    await button("Send").press("Enter");
    const dialog = page.getByRole("dialog", { name: "Send once to Azure OpenAI?" });
    await dialog.getByText(/Two bean tacos.*operator pays/).waitFor();
    await dialog.getByRole("button", { name: "Cancel" }).press("Enter");
  };
  await button("Float chat").press("Enter");
  await floating.waitFor();
  await cancel();
  assert.ok(await floating.isVisible(), "a confirmation dialog above the window is not a covered diary control");
  await mealName.click({ position: { x: 10, y: 20 } });
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.ok(await floating.isVisible(), "clicking an exposed part of a field does not move it under the pointer");
  await composer.focus();
  await tabIntoEditor();
  await screenshot(page, "chat-revealed-focus.png");
  await button("Float chat").waitFor();
  assert.ok(await composer.evaluate((el, old) => el === old, input) && await log.evaluate((el, old) => el === old, transcript));
  assert.equal(await composer.inputValue(), "Two bean tacos");
  assert.equal(await mealName.inputValue(), "Test lunch");
  await log.getByText("Calculate nutrition", { exact: true }).waitFor();
  await selected.waitFor();
  await cancel();
  await button("Close chat").click();
  await button("Describe meal in chat").and(focused).press("Enter");
  await floating.waitFor();
  await composer.and(focused).waitFor();

  for (const [width, height, colorScheme] of [[320, 760, "light"], [390, 844, "dark"]]) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme });
    await page.goto(`${base}/add-meal?diary=1&entry=photo`);
    const tips = main.getByRole("button", { name: /Photo formats/ });
    await tips.press("Enter");
    await main.getByText(/HEIC\/HEIF.*Motion Photos.*Live Photos/).waitFor();
    await main.getByText(/Ctrl\+V or Command\+V/).waitFor();
    await tips.press("Enter");
    await screenshot(page, `photo-${width}.png`);
    await button("Chat about this meal").press("Enter");
    await composer.and(focused).waitFor();
    await assertVisibleFocus(composer);
    const c = await composer.boundingBox(), send = await button("Send").boundingBox();
    assert.ok(c.y >= 0 && send.y + send.height <= height, "both the fresh composer and Send are in view");
    await assertNoOverflow(page);
    await screenshot(page, `chat-${width}.png`);
    await page.keyboard.press("Tab");
    await button("Calculate nutrition").and(focused).waitFor();
  }
  assert.deepEqual(unexpected, [], "no meal changes, model requests or unhandled fixture traffic");
});

test("the exported guest notebook is responsive, keyboard-accessible, and read-only", { timeout: 60_000 }, async (t) => {
  const target = process.env.W0_URL ? new URL(process.env.W0_URL) : undefined;
  const baseUrl = resolveBaseUrl(target?.pathname ?? process.env.BASE_URL);
  const prefix = baseUrl === "/" ? "" : baseUrl;
  let origin;
  let html;
  if (target) {
    assert.ok(["http:", "https:"].includes(target.protocol) && !target.search && !target.hash,
      "W0_URL must be an HTTP(S) URL with the mounted base path");
    if (process.env.BASE_URL !== undefined) {
      assert.equal(baseUrl, resolveBaseUrl(process.env.BASE_URL), "W0_URL must match BASE_URL");
    }
    origin = target.origin;
    const response = await fetch(`${origin}${baseUrl}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
    html = await response.text();
  } else {
    const manifest = JSON.parse(await readFile(join(dist, "build-base.json"), "utf8"));
    assert.deepEqual(manifest, { baseUrl });
    html = await readFile(join(dist, "index.html"), "utf8");
    origin = await serveExport(t, prefix);
  }

  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(scripts.length > 0, "index.html must reference the exported web bundle");
  for (const script of scripts) {
    assert.ok(script.startsWith(`${prefix}/_expo/`), `Script must use the build prefix exactly once: ${script}`);
  }

  const browser = await launchTestBrowser(t, process.env.W0_BROWSER ?? process.env.CHROMIUM_PATH);
  const requests = [];
  const failed = [];
  const pageErrors = [];
  async function openPage(viewport) {
    const page = await browser.newPage({ viewport, locale: "en-US", timezoneId: "America/Los_Angeles", colorScheme: "light" });
    page.setDefaultTimeout(7_000);
    page.on("request", (request) => requests.push(request));
    page.on("response", (response) => {
      if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`);
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.clock.setFixedTime(new Date("2026-01-02T03:04:00Z"));
    return page;
  }
  const page = await openPage({ width: 320, height: 720 });
  const main = page.getByRole("main");
  const nav = page.getByRole("navigation", { name: "Primary" });
  const heading = async (name) => {
    await pageHeading(page, name).waitFor({ state: "visible", timeout: 7_000 });
    await assertBuildStamp(page);
  };
  const sampleLink = () => main.getByRole("link", { name: "Try guest sample" });
  const signIn = () => main.getByRole("link", { name: "Sign in", exact: true });
  const assertPath = (path) => assert.equal(new URL(page.url()).pathname, `${prefix}${path}`);

  await page.goto(`${origin}${baseUrl}`);
  await heading("Today");
  await page.getByRole("banner").getByText("NomNomCam", { exact: true }).waitFor();
  assert.equal(await nav.getByRole("link", { name: "Today" }).getAttribute("aria-current"), "page");
  assert.ok(await nav.getByRole("link").evaluateAll((tabs) => tabs.every((tab) => {
    const box = tab.getBoundingClientRect();
    const text = tab.firstElementChild;
    return box.width >= 44 && box.height >= 44 &&
      text.getBoundingClientRect().height <= parseFloat(getComputedStyle(text).lineHeight) &&
      text.scrollWidth <= text.clientWidth;
  })), "all four navigation labels fit on one line as touch targets at 320px");
  assert.equal(await sampleLink().getAttribute("href"), `${prefix}/sample`);
  await main.getByText("Thursday, January 1, 2026", { exact: true }).waitFor();
  await expectSummary(main.getByTestId("today-example-totals"), ["475 kcal", "80 g", "12.2 g", "11.5 g"]);
  const mobileHeading = await pageHeading(page, "Today").boundingBox();
  assert.equal(mobileHeading?.x, 16, "320px layout should keep a full left gutter");
  await assertNoOverflow(page);
  await screenshot(page, "today-320.png");
  const todayLink = nav.getByRole("link", { name: "Today" });
  const initialDocument = await page.evaluate(() => performance.timeOrigin);

  const accountUrl = new URL(await signIn().getAttribute("href"), origin);
  assert.equal(accountUrl.pathname, `${prefix}/account`);
  assert.equal(new URL(page.url()).search, "");

  await main.getByRole("link", { name: "Add manually" }).click();
  await heading("Add Meal");
  assert.equal(new URL(page.url()).searchParams.get("entry"), "manual");
  assert.ok((await main.getByLabel("Food name").boundingBox()).y <
    (await main.getByRole("heading", { name: "Take or upload a meal photo" }).boundingBox()).y,
  "guest shortcut puts the manual form before the photo sign-in prompt");
  await page.goBack();
  await heading("Today");
  await main.getByRole("link", { name: "Add from photo" }).click();
  await main.getByRole("link", { name: "Sign in for meal photos" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("entry"), "photo");
  assert.equal(await main.getByRole("button", { name: "Take photo" }).count(), 0, "a guest shortcut never opens the camera");
  await page.goBack();
  await heading("Today");

  await todayLink.focus();
  await page.keyboard.press("Tab");
  const addMeal = nav.getByRole("link", { name: "Add Meal" });
  await assertVisibleFocus(addMeal);
  await page.keyboard.press("Enter");
  await heading("Add Meal");
  assertPath("/add-meal");
  assert.equal(await page.evaluate(() => performance.timeOrigin), initialDocument, "Router links must not reload the SPA");
  await page.reload();
  await heading("Add Meal");
  const photoSignIn = main.getByRole("link", { name: "Sign in for meal photos" });
  assert.equal(await photoSignIn.getAttribute("href"), `${prefix}/account?next=meal-photo`);
  assert.equal(await main.getByRole("button", { name: "Upload photo" }).count(), 0, "guest entry doesn’t ask for a photo");
  await exerciseAppearance(page);
  await exerciseDraft(page);
  await appearanceButton(page, "System").click();
  await assertAppearance(page, "System", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await assertAppearance(page, "System", "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await page.reload();
  await heading("Add Meal");
  await assertAppearance(page, "System", "light");
  assert.equal(await main.getByLabel("Food name", { exact: true }).inputValue(), "");
  assert.equal(await main.getByLabel("Eaten date", { exact: true }).inputValue(), "2026-01-01");

  await sampleLink().click();
  await heading("Guest sample");
  assertPath("/sample");
  const rice = page.getByTestId("sample-item-rice-1");
  const curry = page.getByTestId("sample-item-curry-1");
  const chutney = page.getByTestId("sample-item-chutney-1");
  const totals = page.getByTestId("sample-totals");
  const otherItems = [await curry.innerText(), await chutney.innerText()];
  assert.match(otherItems[0], /Vegetable curry/);
  assert.match(otherItems[1], /Mango chutney/);
  await expectText(rice, ["1 cup cooked", "Calories: 200 kcal", "Carbs: 44 g", "Protein: 4 g", "Fat: 0.4 g"]);
  await expectSummary(totals, ["475 kcal", "80 g", "12.2 g", "11.5 g"]);

  const apply = main.getByRole("button", { name: "Apply rice correction" });
  await apply.focus();
  await assertVisibleFocus(apply);
  await page.keyboard.press("Enter");
  await rice.getByText("0.5 cup cooked", { exact: true }).waitFor();
  await expectText(rice, ["Calories: 100 kcal", "Carbs: 22 g", "Protein: 2 g", "Fat: 0.2 g"]);
  await expectSummary(totals.getByRole("status").and(totals.locator('[aria-live="polite"]')), ["375 kcal", "58 g", "10.2 g", "11.3 g"]);
  assert.deepEqual([await curry.innerText(), await chutney.innerText()], otherItems);
  await assertNoOverflow(page);
  await assertMacroGrid(totals);
  const reset = main.getByRole("button", { name: "Reset sample" });
  await assertVisibleFocus(reset);
  await page.keyboard.press("Space");
  await rice.getByText("1 cup cooked", { exact: true }).waitFor();
  await expectSummary(totals, ["475 kcal", "80 g", "12.2 g", "11.5 g"]);
  await apply.click();
  await page.reload();
  await heading("Guest sample");
  await rice.getByText("1 cup cooked", { exact: true }).waitFor();

  await nav.getByRole("link", { name: "History" }).click();
  await heading("History");
  assertPath("/history");
  await page.goBack();
  await heading("Guest sample");
  await page.goForward();
  await heading("History");
  await page.reload();
  await heading("History");
  await main.getByRole("heading", { name: "Diary unavailable", level: 2 }).waitFor();
  assert.equal(await main.getByRole("heading", { name: "No meals to show" }).count(), 0, "Signed-out history is not an empty diary");
  await assertNoOverflow(page);

  assert.deepEqual(await page.evaluate(async () => ({
    local: Object.keys(localStorage),
    session: Object.keys(sessionStorage),
    databases: (await indexedDB.databases()).map(({ name }) => name),
  })), { local: [], session: [], databases: [] }, "Guest data must not be persisted by the SPA");
  if (!target) assert.deepEqual(await page.context().cookies(), []);

  const desktop = await openPage({ width: 1440, height: 900 });
  await desktop.goto(`${origin}${baseUrl}`);
  await pageHeading(desktop, "Today").waitFor();
  let previousWidth = 0;
  for (const width of [1440, 1920, 2560]) {
    await desktop.setViewportSize({ width, height: 900 });
    const [frame, summary, meals, masthead] = await desktop.getByRole("banner").evaluate((banner) =>
      [...["notebook-frame", "today-example-totals", "today-example-meals"].map((id) => document.querySelector(`[data-testid="${id}"]`)),
        banner.firstElementChild.firstElementChild].map((e) => {
        const { x, y, width } = e.getBoundingClientRect();
        return { x, y, width };
      }));
    assert.ok(summary.y === meals.y && summary.x + summary.width < meals.x, "desktop diary keeps two aligned columns");
    const span = meals.x + meals.width - summary.x;
    assert.ok(frame.width >= span && span > width * 0.88 && span > previousWidth && summary.x >= 24,
      `the actual diary columns use available space at ${width}px, not just a wide outer frame`);
    assert.ok(Math.abs(masthead.x - summary.x) <= 1, "masthead and notebook share a left gutter");
    previousWidth = span;
    await assertNoOverflow(desktop);
  }
  await desktop.setViewportSize({ width: 1280, height: 900 });
  await assertNoOverflow(desktop);
  await screenshot(desktop, "today-1280.png");
  await desktop.setViewportSize({ width: 1440, height: 900 });
  await screenshot(desktop, "today-desktop.png");

  await desktop.goto(`${origin}${prefix}/sample`);
  await pageHeading(desktop, "Guest sample").waitFor();
  await expectSummary(desktop.getByTestId("sample-totals"), ["475 kcal", "80 g", "12.2 g", "11.5 g"]);
  await assertNoOverflow(desktop);
  await screenshot(desktop, "sample-desktop.png");
  await desktop.goto(`${origin}${prefix}/add-meal`);
  await pageHeading(desktop, "Add Meal").waitFor();
  const icon = desktop.locator('head link[rel="icon"]');
  assert.equal(await icon.getAttribute("href"), `${prefix}${favicon}`);
  assert.ok(await icon.evaluate(async (link) => {
    const image = new Image();
    image.src = link.href;
    await image.decode();
    return image.naturalWidth >= 16 && image.naturalWidth === image.naturalHeight;
  }), "the linked tab icon must decode as a square image");
  await assertNoOverflow(desktop);
  await screenshot(desktop, "editor-desktop.png");
  if (process.env.W3_SCREENSHOTS === "1") {
    await page.goto(`${origin}${baseUrl}`);
    await heading("Today");
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoOverflow(page);
    await screenshot(page, "today-390.png");
    await page.goto(`${origin}${prefix}/sample`);
    await heading("Guest sample");
    await page.setViewportSize({ width: 320, height: 970 });
    await screenshot(page, "sample-320.png");
  }

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(failed, []);
  assert.deepEqual(
    requests.filter((request) => {
      const url = new URL(request.url());
      const type = request.resourceType();
      const route = url.pathname === baseUrl || (url.pathname.startsWith(prefix) && routes.has(url.pathname.slice(prefix.length)));
      const asset = url.pathname === `${prefix}${favicon}` ||
        (["script", "stylesheet"].includes(type) && url.pathname.startsWith(`${prefix}/_expo/`));
      return url.origin !== origin || request.method() !== "GET" || !(type === "document" ? route : asset);
    }).map((request) => `${request.method()} ${request.url()}`),
    [],
    "The guest demo must not contact an API, submit a meal, or load a third-party resource",
  );

  const firstAccountRequest = requests.length;
  const sessionUrl = `${origin}${prefix}/api/v1/auth/session`;
  const bootstrap = page.waitForResponse(sessionUrl);
  await nav.getByRole("link", { name: "Account" }).click();
  await heading("Account");
  const response = await bootstrap;
  if (target) {
    assert.equal(response.status(), 200);
    const { available } = await response.json();
    await main.getByRole("heading", { name: available ? "Sign in with email" : "Sign-in is unavailable", level: 2 }).waitFor();
  } else {
    assert.equal(response.status(), 404, "The standalone export deliberately has no API");
    await main.getByRole("heading", { name: "Can’t connect to sign-in", level: 2 }).waitFor();
  }
  assert.equal(await nav.getByRole("link", { name: "Account" }).getAttribute("aria-current"), "page");
  const accountRequests = requests.slice(firstAccountRequest).filter((request) => ["fetch", "xhr"].includes(request.resourceType()));
  assert.deepEqual(accountRequests.map((request) => `${request.method()} ${request.url()}`), [`GET ${sessionUrl}`]);
  await assertNoOverflow(page);
  await main.getByRole("link", { name: "Try guest sample" }).click();
  await heading("Guest sample");
  await expectSummary(totals, ["475 kcal", "80 g", "12.2 g", "11.5 g"]);
});

async function exerciseAppearance(page) {
  const main = page.getByRole("main");
  const name = main.getByLabel("Food name", { exact: true });
  await page.emulateMedia({ colorScheme: "dark" });
  await assertAppearance(page, "System", "dark");
  await assertReadable(pageHeading(page, "Add Meal"), "dark");
  await appearanceButton(page, "Light").click();
  await assertAppearance(page, "Light", "light");
  await page.reload();
  await assertAppearance(page, "Light", "light");
  await assertReadable(name, "light");

  await page.emulateMedia({ colorScheme: "light" });
  await name.fill("Theme changes must not clear drafts");
  const dark = appearanceButton(page, "Dark");
  await dark.focus();
  await assertVisibleFocus(dark);
  await page.keyboard.press("Enter");
  await assertAppearance(page, "Dark", "dark");
  assert.equal(await name.inputValue(), "Theme changes must not clear drafts");
  await page.reload();
  await assertAppearance(page, "Dark", "dark");
  assert.deepEqual(await page.evaluate(() => Object.entries(localStorage)), [["nomnomcam.appearance", "dark"]]);
  assert.equal(await name.inputValue(), "", "appearance persistence does not persist the draft");
  await assertReadable(name, "dark");
  await assertReadable(page.getByTestId("build-stamp"), "dark");
  const date = main.getByLabel("Eaten date", { exact: true });
  await assertReadable(date, "dark");
  assert.equal(await date.evaluate((input) => getComputedStyle(input).colorScheme), "dark");
  await date.focus();
  await assertVisibleFocus(date);
  await assertNoOverflow(page);
  await screenshot(page, "editor-dark-320.png");
}

async function exerciseDraft(page) {
  const main = page.getByRole("main");
  const date = main.getByLabel("Eaten date", { exact: true });
  const time = main.getByLabel("Eaten time", { exact: true });
  const name = main.getByLabel("Food name", { exact: true });
  const calories = main.getByLabel("Calories (kcal)", { exact: true });
  const carbs = main.getByLabel("Carbs (g)", { exact: true });
  const log = main.getByRole("button", { name: "Log meal", exact: true });

  assert.equal(await date.inputValue(), "2026-01-01", "the default date should use device time, not UTC");
  assert.equal(await time.inputValue(), "19:04");
  assert.equal(await name.inputValue(), "");
  assert.equal(await calories.inputValue(), "", "unknown nutrition starts blank, not zero");
  assert.ok(await log.isDisabled(), "the guest editor must not allow logging");
  await date.fill("2025-12-29");
  await name.fill("Toast");
  await calories.fill("0");
  await carbs.fill("-1");
  await main.locator("label").getByText("Food name", { exact: true }).click();
  await assertVisibleFocus(name);
  const error = main.getByRole("alert").getByText("Enter zero or a positive number.");
  await error.waitFor();
  await assertReadable(error, "dark");
  assert.equal(await carbs.getAttribute("aria-invalid"), "true");
  await carbs.fill("");
  await assertNoOverflow(page);

  const manual = main.getByRole("button", { name: "Manual", exact: true });
  const lookup = main.getByRole("button", { name: "Sample foods", exact: true });
  await lookup.click();
  assert.equal(await lookup.getAttribute("aria-pressed"), "true");
  const search = main.getByLabel("Search sample foods", { exact: true });
  await search.fill("not a fixture food");
  await main.getByText("No bundled foods match your search.").waitFor();
  await search.fill("rice");
  assert.equal(await main.getByRole("button", { name: "Vegetable curry", exact: true }).count(), 0);
  await main.getByRole("button", { name: "Cooked rice", exact: true }).click();
  const quantity = main.getByLabel("Quantity", { exact: true });
  const decrease = main.getByRole("button", { name: "Decrease quantity by 0.5" });
  assert.equal(await quantity.inputValue(), "1");
  const stepBox = await decrease.boundingBox();
  assert.ok(stepBox && stepBox.width >= 44 && stepBox.height >= 44);
  await decrease.click();
  assert.equal(await quantity.inputValue(), "0.5");
  assert.ok(await decrease.isDisabled(), "the quantity control must not step down to zero");
  await assertNoOverflow(page);
  await manual.click();
  assert.equal(await name.inputValue(), "Toast", "switching entry modes should preserve the in-memory draft");
  assert.equal(await calories.inputValue(), "0");
  assert.equal(await carbs.inputValue(), "");
  assert.equal(await date.inputValue(), "2025-12-29");
  await assertNoOverflow(page);

  const discard = main.getByRole("button", { name: "Discard draft" });
  await discard.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Discard this draft?" });
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  const confirm = dialog.getByRole("button", { name: "Discard draft" });
  await dialog.waitFor();
  await assertReadable(dialog.getByRole("heading", { name: "Discard this draft?" }), "dark");
  await cancel.and(page.locator(":focus")).waitFor();
  await page.keyboard.press("Tab");
  await confirm.and(page.locator(":focus")).waitFor();
  await page.keyboard.press("Tab");
  await cancel.and(page.locator(":focus")).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await discard.and(page.locator(":focus")).waitFor();
  assert.equal(await name.inputValue(), "Toast", "Cancel must preserve the draft");

  await discard.click();
  await confirm.click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await name.inputValue(), "");
  assert.equal(await calories.inputValue(), "");
  assert.equal(await date.inputValue(), "2026-01-01");
  await name.fill("Draft to reload");
  await date.fill("2025-12-30");
}

function pageHeading(page, name) {
  return page.getByRole("main").getByRole("heading", { name, level: 1, exact: true });
}

async function assertNoOverflow(page) {
  const overflow = await page.getByRole("main").evaluate((element) => ({
    frame: element.scrollWidth - element.clientWidth,
    page: document.documentElement.scrollWidth - window.innerWidth,
  }));
  assert.ok(overflow.frame <= 0 && overflow.page <= 0, `Unexpected horizontal overflow: ${JSON.stringify(overflow)}`);
}

const macroCells = [["carbsMg", "Carbs"], ["proteinMg", "Protein"], ["fatMg", "Fat"]];

async function expectSummary(locator, [kcal, ...macros]) {
  await expectText(locator, ["Calories", kcal]);
  for (const [index, [key, label]] of macroCells.entries()) {
    assert.deepEqual((await locator.getByTestId(`summary-${key}`).innerText()).split("\n"), [label, macros[index]]);
  }
}

async function assertMacroGrid(summary) {
  const [carbs, protein, fat] = await Promise.all(macroCells.map(([key]) => summary.getByTestId(`summary-${key}`).boundingBox()));
  assert.ok(carbs && protein && fat && carbs.y === protein.y && protein.y === fat.y &&
    carbs.x < protein.x && protein.x < fat.x && Math.abs(carbs.width - fat.width) < 1,
  "even the 320px layout should keep three aligned macro columns");
}

async function screenshot(page, name) {
  if (process.env.W3_SCREENSHOTS !== "1") return;
  await mkdir(screenshots, { recursive: true });
  await page.screenshot({ path: join(screenshots, name) });
}

async function serveExport(t, prefix) {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, "http://localhost").pathname;
    const scoped = path === prefix || path.startsWith(`${prefix}/`);
    const relative = path.slice(prefix.length) || "/";
    const file = routes.has(relative) ? "index.html" : relative.slice(1);
    if (scoped && (routes.has(relative) || relative === favicon || relative.startsWith("/_expo/"))) {
      const content = await readFile(join(dist, file)).catch(() => undefined);
      if (content) {
        response.writeHead(200, { "Content-Type": contentTypes[extname(file)] ?? "application/octet-stream" });
        response.end(content);
        return;
      }
    }
    response.writeHead(404).end();
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function expectText(locator, values) {
  const actual = await locator.innerText();
  for (const value of values) {
    assert.ok(actual.includes(value), `Expected "${value}" in:\n${actual}`);
  }
}
