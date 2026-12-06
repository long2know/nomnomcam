import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveBaseUrl } from "../scripts/base-url.cjs";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const temp = fileURLToPath(new URL("../.cache/tmp/", import.meta.url));
const routes = new Set(["/", "/add-meal", "/history", "/sample"]);
const contentTypes = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

test("build base normalizes a path and rejects non-path inputs", () => {
  assert.equal(resolveBaseUrl(), "/nomnomcam");
  assert.equal(resolveBaseUrl("/"), "/");
  assert.equal(resolveBaseUrl("/preview/nutrition/"), "/preview/nutrition");
  for (const value of ["", "nomnomcam", "//", "/path//", "/../path", "/path?x", "/path%2fother", "/path\n"]) {
    assert.throws(() => resolveBaseUrl(value), /BASE_URL/, value);
  }
});

test("the exported SPA navigates and corrects only the sample rice", { timeout: 45_000 }, async (t) => {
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

  await mkdir(temp, { recursive: true });
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = temp;
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(new URL("../.browser-cache/", import.meta.url));
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.W0_BROWSER ?? process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 720 } });
  const requests = [];
  const failed = [];
  const pageErrors = [];
  page.on("request", (request) => requests.push(request));
  page.on("response", (response) => {
    if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`);
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));

  const main = page.getByRole("main");
  const nav = page.getByRole("navigation", { name: "Primary" });
  const heading = (name) => main.getByRole("heading", { name, level: 1, exact: true })
    .waitFor({ state: "visible", timeout: 7_000 });
  const sampleLink = () => main.getByRole("link", { name: "Try guest sample" });
  const assertPath = (path) => assert.equal(new URL(page.url()).pathname, `${prefix}${path}`);

  await page.goto(`${origin}${baseUrl}`);
  await heading("Today");
  await page.getByRole("banner").getByText("NomNomCam", { exact: true }).waitFor();
  assert.equal(await nav.getByRole("link", { name: "Today" }).getAttribute("aria-current"), "page");
  assert.equal(await sampleLink().getAttribute("href"), `${prefix}/sample`);
  const initialDocument = await page.evaluate(() => performance.timeOrigin);

  await nav.getByRole("link", { name: "Today" }).focus();
  await page.keyboard.press("Tab");
  const addMeal = nav.getByRole("link", { name: "Add Meal" });
  assert.ok(await addMeal.evaluate((link) => {
    const { borderTopColor, borderTopWidth } = getComputedStyle(link);
    return link === document.activeElement && !["rgba(0, 0, 0, 0)", "transparent"].includes(borderTopColor) &&
      Number.parseFloat(borderTopWidth) >= 2;
  }), "The keyboard-focused navigation link must have a visible focus ring");
  await page.keyboard.press("Enter");
  await heading("Add Meal");
  assertPath("/add-meal");
  assert.equal(await page.evaluate(() => performance.timeOrigin), initialDocument, "Router links must not reload the SPA");
  await page.reload();
  await heading("Add Meal");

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
  await expectText(totals, ["Calories: 475 kcal", "Carbs: 80 g", "Protein: 12.2 g", "Fat: 11.5 g"]);

  await page.getByRole("button", { name: "Apply rice correction" }).click();
  await rice.getByText("0.5 cup cooked", { exact: true }).waitFor();
  await expectText(rice, ["Calories: 100 kcal", "Carbs: 22 g", "Protein: 2 g", "Fat: 0.2 g"]);
  await expectText(totals.locator('[aria-live="polite"]'), ["Calories: 375 kcal", "Carbs: 58 g", "Protein: 10.2 g", "Fat: 11.3 g"]);
  assert.deepEqual([await curry.innerText(), await chutney.innerText()], otherItems);
  assert.ok(await main.evaluate((element) => element.scrollWidth <= element.clientWidth));
  await page.getByRole("button", { name: "Reset sample" }).click();
  await rice.getByText("1 cup cooked", { exact: true }).waitFor();
  await expectText(totals, ["Calories: 475 kcal", "Carbs: 80 g", "Protein: 12.2 g", "Fat: 11.5 g"]);
  await page.getByRole("button", { name: "Apply rice correction" }).click();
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
  await main.getByRole("heading", { name: "No meals to show", level: 2 }).waitFor();

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(failed, []);
  for (const request of requests.filter((request) => request.resourceType() === "script")) {
    assert.ok(new URL(request.url()).pathname.startsWith(`${prefix}/_expo/`), request.url());
  }
  assert.deepEqual(
    requests.filter((request) => {
      const url = new URL(request.url());
      return url.origin !== origin || url.pathname.startsWith(`${prefix}/api/`) ||
        request.method() !== "GET" || ["xhr", "fetch"].includes(request.resourceType());
    }).map((request) => `${request.method()} ${request.url()}`),
    [],
    "The guest demo must not contact an API, submit a meal, or load a third-party resource",
  );
});

async function serveExport(t, prefix) {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, "http://localhost").pathname;
    const scoped = path === prefix || path.startsWith(`${prefix}/`);
    const relative = path.slice(prefix.length) || "/";
    const file = routes.has(relative) ? "index.html" : relative.slice(1);
    if (scoped && (routes.has(relative) || relative.startsWith("/_expo/"))) {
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
