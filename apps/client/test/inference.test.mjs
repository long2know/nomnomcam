import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { apiResponse, connectToLocalServices } from "./e2e-helpers.mjs";

test("photo and one-row edit review stay unlogged until one explicit confirmation", { timeout: 125_000 }, async (t) => {
  const control = process.env.W5_FIXTURE_CONTROL;
  assert.ok(control, "Set W5_FIXTURE_CONTROL to the isolated fake Ollama control directory");
  const mode = (value) => writeFile(join(control, "mode"), value);
  await rm(join(control, "rejected-request"), { force: true });
  await mode("ready");
  t.after(() => mode("ready"));
  const fixture = JSON.parse(await readFile(new URL("../../../contracts/examples/rice-correction.v1.json", import.meta.url), "utf8"));
  const { app, prefix, browser, engine, getCode } = await connectToLocalServices(t, {
    appVariable: "W5_URL", mailVariable: "W5_MAILPIT_URL", temp: join(control, "browser-scratch"),
  });
  const context = await browser.newContext({ viewport: { width: 320, height: 760 }, locale: "en-US", timezoneId: "UTC" });
  const page = await context.newPage();
  page.setDefaultTimeout(9_000);
  const origin = app.origin;
  const base = `${origin}${prefix}`;
  const apiBase = `${base}/api/v1`;
  const main = page.getByRole("main");
  const nav = page.getByRole("navigation", { name: "Primary" });
  const heading = (name) => main.getByRole("heading", { name, exact: true });
  const button = (name) => main.getByRole("button", { name, exact: true });
  const field = (name) => main.getByLabel(name, { exact: true });
  const row = (n) => main.getByTestId(`draft-item-${n}`);
  const response = (path, method, status) => apiResponse(page, app, prefix, path, method, status);
  const check = () => response("/inference/availability", "GET", 200);
  const read = async (path) => {
    const result = await context.request.get(`${apiBase}${path}`);
    assert.ok(result.ok(), `Expected successful GET ${path.split("?")[0]}: ${result.status()}`);
    return result.json();
  };
  const watch = [];
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.url().startsWith(`${apiBase}/`)) watch.push({ method: request.method(), path: new URL(request.url()).pathname });
  });
  const writes = () => watch.filter(({ method, path }) => method !== "GET" && path.startsWith(`${prefix}/api/v1/drafts`));
  const confirms = () => writes().filter(({ path }) => path.endsWith("/confirm"));
  const review = main.getByTestId("proposal-review");
  const preview = main.getByRole("img", { name: "Selected meal photo" });
  const visual = async (locator, name) => {
    if (process.env.W5_VISUALS !== "1" || process.env.CI) return;
    const directory = fileURLToPath(new URL(`../../../artifacts/w5-visuals/${engine}/`, import.meta.url));
    await mkdir(directory, { recursive: true });
    const viewport = page.viewportSize();
    const bounds = await locator.boundingBox();
    if (bounds?.height > viewport.height - 32) await page.setViewportSize({ ...viewport, height: Math.ceil(bounds.height) + 32 });
    try {
      await locator.screenshot({ path: join(directory, `${name}.png`), animations: "disabled" });
    } finally {
      await page.setViewportSize(viewport);
    }
  };

  await page.goto(`${base}/sample?diary=1`);
  await heading("Guest sample").waitFor();
  await button("Apply rice correction").click();
  assert.deepEqual(watch, [], "the guest sample does not talk to the API even on a private-looking link");
  assert.equal(await button("Use photo").count(), 0);

  await page.goto(`${base}/account`);
  const address = `${randomUUID()}@example.test`;
  await field("Email address").fill(address);
  await button("Request email code").click();
  await field("Six-digit code").fill((await getCode(address)).code);
  await button("Verify and sign in").click();
  await heading("Photo and edit privacy").waitFor();
  await main.getByText(/doesn’t store the image/).waitFor();
  await nav.getByRole("link", { name: "Add Meal" }).click();
  await heading("Add Meal").waitFor();
  const diary = `/diary?date=${await field("Eaten date").inputValue()}`;
  const initialDay = await read(diary);
  assert.equal(initialDay.mealCount, 0);
  const dayUnchanged = async () => {
    const value = await read(diary);
    assert.deepEqual({ meals: value.meals, totals: value.totals }, { meals: [], totals: initialDay.totals });
    assert.equal(confirms().length, 0, "no diary confirmation before pressing Log meal");
  };
  assert.ok(!watch.some(({ path }) => path.endsWith("/inference/availability")), "no inference probes on diary load");

  await field("Meal name").fill("Lunch tray");
  const checking = check();
  const photoAction = button("Use photo");
  await photoAction.focus();
  assert.ok(await photoAction.evaluate((el) => getComputedStyle(el).borderTopColor === "rgb(36, 36, 36)"), "photo action has a visible keyboard focus ring");
  await page.keyboard.press("Enter");
  assert.equal((await (await checking).json()).analyzePhoto.code, "ready");
  await main.getByText(/stays in this tab until Analyze/).waitFor();
  const choose = async (name, selected) => {
    const chooser = page.waitForEvent("filechooser");
    await button(name).click();
    await (await chooser).setFiles(selected);
  };
  const beforePicker = watch.length;
  await choose("Choose photo", []);
  await page.locator("input[type=file]").dispatchEvent("cancel");
  assert.equal(await preview.count(), 0);
  await choose("Choose photo", { name: "camera.heic", mimeType: "image/heic", buffer: Buffer.from("synthetic") });
  await main.getByRole("alert").getByText(/export a JPEG/).waitFor();
  await choose("Choose photo", {
    name: "too-large.png", mimeType: "image/png", buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
  });
  await main.getByRole("alert").getByText(/larger than 10 MB/).waitFor();
  const tray = { name: "synthetic-tray.png", mimeType: "image/png", buffer: await syntheticTray(page) };
  await choose("Choose photo", tray);
  await preview.waitFor();
  let selectedUrl = await preview.getAttribute("src");
  assert.ok(selectedUrl?.startsWith("blob:"), "the preview uses an ephemeral browser URL");
  await choose("Change photo", []);
  await page.locator("input[type=file]").dispatchEvent("cancel");
  assert.ok((await preview.getAttribute("src")) === selectedUrl, "cancelling replacement retains the selected preview");
  await button("Clear photo").click();
  await preview.waitFor({ state: "hidden" });
  assert.ok(await photoReleased(page, selectedUrl), "clearing revokes the browser photo URL");
  await choose("Choose photo", tray);
  await preview.waitFor();
  selectedUrl = await preview.getAttribute("src");
  assert.equal(watch.length, beforePicker, "picker actions neither upload nor mutate the draft");
  assert.equal(await field("Meal name").inputValue(), "Lunch tray");
  assert.ok(await field("Food name").isEditable(), "manual fields are available while choosing a photo");
  await button("Go to manual fields").click();
  assert.ok(await field("Meal name").evaluate((element) => document.activeElement === element), "manual jump focuses the editor");
  await noOverflow(main);
  await visual(main.getByTestId("draft-tools"), "01-preview-phone");

  const created = response("/drafts", "POST", 201);
  const analyzed = page.waitForResponse((result) => result.url().startsWith(`${apiBase}/drafts/`) &&
    result.url().endsWith("/analyze") && result.status() === 200);
  await button("Analyze photo").click();
  const empty = await (await created).json();
  const draftPath = `/drafts/${empty.draftId}`;
  const photoResponse = await analyzed;
  const photoProposal = await photoResponse.json();
  await assertSameOrigin(photoResponse, origin);
  assert.match((await photoResponse.request().headerValue("content-type")) ?? "", /^multipart\/form-data; boundary=.+/);
  assert.equal(photoProposal.baseRevision, empty.revision, "real multipart sends the decimal revision");
  assert.equal(photoProposal.decision, "proposal");
  assert.deepEqual((await read(draftPath)).document.items, [], "Analyze only created the required empty draft");
  assert.deepEqual(writes().map(({ method }) => method), ["POST", "POST"], "no PATCH or confirm while reviewing photo");
  await review.getByRole("heading", { name: "Lunch tray", exact: true }).waitFor();
  assert.ok(await button("Log meal").isDisabled(), "resolve the review before logging");
  await review.getByText(/Estimated range: 0.75 cup cooked to 1.25 cups cooked/).waitFor();
  await review.getByText("The rice estimate is approximate without a scale.", { exact: false }).waitFor();
  await review.getByText("Was there added oil in the curry?", { exact: false }).waitFor();
  assert.equal(await review.getByText(/Background · excluded/).count(), 2);
  const photoTotal = review.getByTestId("projected-totals");
  assert.match(await photoTotal.innerText(), /Unknown/);
  for (const key of ["carbsMg", "proteinMg", "fatMg"]) {
    const unknown = photoTotal.getByTestId(`summary-${key}`).getByText("Unknown", { exact: true });
    assert.ok((await unknown.boundingBox()).height < 30, "an unknown macro stays on one line at 320px");
  }
  assert.ok(photoProposal.preview.items[0].food?.foodId, "W4 projects actual catalog rice");
  assert.equal(photoProposal.preview.items[1].nutrition.kcalMilli, null, "unmatched curry never defaults to zero");
  assert.deepEqual(photoProposal.document.assumptions, []);
  assert.deepEqual(photoProposal.document.questions, []);
  await dayUnchanged();
  await noOverflow(main);
  await visual(review, "02-photo-review-phone");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await noOverflow(main);
  await visual(main.getByTestId("draft-tools"), "03-photo-review-desktop");

  const apply = async (proposal) => {
    const patched = response(draftPath, "PATCH", 200);
    await review.getByRole("button", { name: "Apply to draft" }).click();
    const result = await patched;
    await assertSameOrigin(result, origin);
    const sent = result.request().postDataJSON();
    assert.equal(sent.expectedRevision, proposal.baseRevision);
    assert.ok(sent.proposalToken === proposal.proposalToken && !!sent.proposalToken, "Apply sends the exact server token");
    assert.deepEqual(sent.document, proposal.document, "Apply sends the server document, not a reconstruction");
    const saved = await result.json();
    assert.deepEqual(saved.document, proposal.preview, "Apply retains the authoritative preview including row IDs and origins");
    await main.getByText("Applied to the draft. Nothing has been logged.").waitFor();
    return saved;
  };
  const photoDraft = await apply(photoProposal);
  assert.equal(await preview.count(), 0, "applying clears the selected photo");
  assert.ok(await photoReleased(page, selectedUrl), "applying revokes the browser photo URL");
  assert.deepEqual(photoDraft.document.items.slice(3).map((item) => item.included), [false, false]);
  await dayUnchanged();

  for (const [i, component] of fixture.components.entries()) {
    const item = row(i + 1);
    await item.getByRole("button", { name: /^Edit item:/ }).click();
    if (i === 0) await item.getByRole("button", { name: "Manual", exact: true }).click();
    await item.getByLabel("Food name", { exact: true }).fill(component.name);
    await item.getByLabel("Portion unit", { exact: true }).fill(component.unit);
    for (const [label, key] of [["Calories (kcal)", "kcalMilli"], ["Carbs (g)", "carbsMg"], ["Protein (g)", "proteinMg"], ["Fat (g)", "fatMg"]]) {
      await item.getByLabel(label, { exact: true }).fill(String(component.perUnit[key] / 1000));
    }
  }
  const manualSaved = response(draftPath, "PATCH", 200);
  await button("Save unlogged draft").click();
  let saved = await (await manualSaved).json();
  await page.waitForURL((value) => value.searchParams.get("draft") === empty.draftId);
  await heading("Saved draft totals").waitFor();
  assert.equal(saved.document.totals.kcalMilli, 475_000, "manual W0 illustration, not the USDA rice profile");

  const openChat = check();
  await button("Ask for an edit").click();
  assert.equal((await (await openChat).json()).proposeEdit.code, "ready");
  const target = field("Saved food");
  const selectRice = () => target.selectOption({ label: "1. Cooked rice" });
  const requestEdit = async (text) => {
    await field("Edit note").fill(text);
    const pending = response(`${draftPath}/chat`, "POST", 200);
    await button("Review edit").click();
    return pending;
  };
  const ambiguous = await (await requestEdit("Set rice and chutney to half a cup")).json();
  assert.equal(ambiguous.question.code, "choose_item");
  await main.getByTestId("inference-question").getByText(/select the intended row/i).waitFor();
  await selectRice();
  assert.equal(await target.inputValue(), saved.document.items[0].id);
  const spoonResponse = await requestEdit("Two serving spoons");
  const spoon = await spoonResponse.json();
  assert.deepEqual(spoonResponse.request().postDataJSON(), {
    baseRevision: saved.revision, message: "Two serving spoons",
    context: { intent: "setPortion", selectedItemId: saved.document.items[0].id },
  });
  assert.equal(spoon.question.code, "need_portion");
  assert.equal(spoon.preview, null);
  await main.getByTestId("inference-question").getByText(/Serving spoons, scoops, and ladles vary/).waitFor();
  assert.equal(await field("Measured quantity").inputValue(), "1", "current quantity is offered, not a spoon conversion");
  assert.equal(await field("Measured unit").inputValue(), "cup_cooked");
  await page.setViewportSize({ width: 320, height: 760 });
  await noOverflow(main);
  await visual(main.getByTestId("draft-tools"), "04-chat-question-phone");
  await field("Measured quantity").fill("0.5");
  const measured = response(`${draftPath}/chat`, "POST", 200);
  await button("Review this amount").click();
  const measuredResponse = await measured;
  const measuredProposal = await measuredResponse.json();
  assert.deepEqual(measuredResponse.request().postDataJSON(), {
    baseRevision: saved.revision, message: "Use this amount",
    context: { intent: "setPortion", selectedItemId: saved.document.items[0].id, portion: { quantity: 0.5, unit: "cup_cooked" } },
  });
  assert.deepEqual(measuredProposal.preview.items.slice(1), saved.document.items.slice(1), "only rice changes");
  const delta = Object.fromEntries(Object.entries(saved.document.totals).map(([field, amount]) =>
    [field, amount - measuredProposal.preview.totals[field]]));
  assert.deepEqual(delta, fixture.expectedReduction);
  await review.getByTestId("proposal-before").getByText("1 cup cooked · Included").waitFor();
  await review.getByTestId("proposal-after").getByText("0.5 cup cooked · Included").waitFor();
  await review.getByText("Still excluded: Iced tea, Bread roll.").waitFor();
  assert.equal(await review.getByRole("heading", { name: "Vegetable curry", exact: true }).count(), 0);
  assert.match(await review.getByTestId("projected-totals").innerText(), /375 kcal/);
  await dayUnchanged();
  assert.deepEqual((await read(draftPath)).document, saved.document);
  await visual(review, "05-rice-diff-phone");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await visual(review, "06-rice-diff-desktop");

  const beforeDismiss = writes().length;
  await review.getByRole("button", { name: "Dismiss" }).click();
  await review.waitFor({ state: "hidden" });
  await main.getByText("Review dismissed. The draft is unchanged.").waitFor();
  assert.equal(writes().length, beforeDismiss, "dismissing a proposal issues no write");
  const freshReview = await requestEdit("Set rice to half a cup");
  assert.equal((await freshReview.json()).decision, "proposal");
  const { csrfToken } = await read("/auth/session");
  const external = await context.request.patch(`${apiBase}${draftPath}`, {
    headers: { Origin: origin, "X-CSRF-Token": csrfToken },
    data: { expectedRevision: saved.revision, document: { ...measuredProposal.document, title: "Lunch tray", items:
      measuredProposal.document.items.map((item, i) => i === 0 ? { ...item, portion: saved.document.items[0].portion } : item) } },
  });
  assert.equal(external.status(), 200);
  saved = await external.json();
  const stale = response(draftPath, "PATCH", 409);
  await review.getByRole("button", { name: "Apply to draft" }).click();
  assert.equal((await (await stale).json()).code, "draft_revision_conflict");
  await review.waitFor({ state: "hidden" });
  assert.ok(await button("Log meal").isDisabled());
  await button("Reload saved draft").click();
  await page.getByRole("dialog").getByRole("button", { name: "Reload draft" }).click();
  await button("Log meal").waitFor();

  await selectRice();
  await field("Edit note").fill("Set rice to half a cup");
  const chatUrl = `${apiBase}${draftPath}/chat`;
  const lateChat = await page.evaluateHandle((url) => {
    const originalFetch = window.fetch;
    const { promise: delivery, resolve: deliver } = Promise.withResolvers();
    const state = { deliver };
    window.fetch = (input, options) => {
      const request = originalFetch.call(window, input, options);
      if (String(input) !== url || options?.method !== "POST") return request;
      window.fetch = originalFetch;
      return request.catch((error) => {
        state.failure = error.name;
        return delivery;
      });
    };
    return state;
  }, chatUrl);
  const { promise: captured, resolve: capture, reject: failCapture } = Promise.withResolvers();
  const { promise: routeDone, resolve: finishRoute } = Promise.withResolvers();
  t.after(finishRoute);
  // Get the real proposal but keep native fetch pending until the manual edit cancels it.
  await page.route(chatUrl, async (route) => {
    try {
      const result = await route.fetch({ timeout: 12_000 });
      assert.equal(result.status(), 200);
      capture(await result.json());
    } catch (error) {
      failCapture(error);
    } finally {
      await routeDone;
      await route.abort();
    }
  }, { times: 1 });
  const [lateProposal] = await Promise.all([
    captured, page.waitForRequest(chatUrl, { timeout: 12_000 }), button("Review edit").click(),
  ]);
  assert.equal(lateProposal.decision, "proposal");
  assert.equal(lateProposal.baseRevision, saved.revision, "the late proposal is for the still-current saved revision");
  assert.deepEqual(lateProposal.preview.items[0].portion, { quantity: 0.5, unit: "cup_cooked" });
  assert.ok(lateProposal.proposalToken);
  await main.getByRole("status").getByText("Checking the requested edit…").waitFor();
  assert.ok(await field("Meal name").isEditable(), "manual fields stay usable during a model request");
  assert.ok(await button("Log meal").isDisabled(), "a pending model request cannot log a meal");
  await page.requestGC(); // A live request must retain its composed signal while WebKit is waiting.
  const beforeManualEdit = writes().length;
  await field("Meal name").fill("Lunch tray by hand");
  await page.waitForFunction((probe) => probe.failure, lateChat);
  assert.equal(await lateChat.evaluate((probe) => probe.failure), "AbortError", "native fetch rejected the cancelled request");
  await main.getByText(/Draft changed. Request a fresh review/).waitFor();
  assert.ok(await button("Save unlogged draft").isEnabled(), "manual saving does not wait for inference");
  // Force a late result through the client transport even though native fetch was aborted.
  await lateChat.evaluate(async ({ deliver }, proposal) => {
    deliver(Response.json(proposal));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, lateProposal);
  finishRoute();
  await lateChat.dispose();
  assert.equal(await main.getByText(/Draft changed. Request a fresh review/).count(), 1, "the late reply does not reopen review");
  assert.equal(await review.count(), 0);
  assert.equal(await field("Meal name").inputValue(), "Lunch tray by hand");
  assert.equal(writes().length, beforeManualEdit, "a late reply issues no draft update or confirmation");
  assert.deepEqual(await read(draftPath), saved, "the saved draft is unchanged until the manual save");
  await dayUnchanged();
  const resaved = response(draftPath, "PATCH", 200);
  await button("Save unlogged draft").click();
  const manuallyEdited = await (await resaved).json();
  assert.equal(manuallyEdited.document.title, "Lunch tray by hand");
  assert.deepEqual(manuallyEdited.document.items, saved.document.items, "the late edit was not applied to the manual save");
  saved = manuallyEdited;
  await selectRice();
  const current = await requestEdit("Set rice to half a cup");
  const finalProposal = await current.json();
  assert.equal(finalProposal.baseRevision, saved.revision);
  await apply(finalProposal);
  await dayUnchanged();
  const confirm = response(`${draftPath}/confirm`, "POST", 200);
  await button("Log meal").click();
  const receipt = await confirm;
  await assertSameOrigin(receipt, origin);
  assert.deepEqual(receipt.request().postDataJSON(), { expectedRevision: saved.revision + 1 });
  assert.ok(await receipt.request().headerValue("idempotency-key"), "explicit confirmation has a retry-safe key");
  await heading("Lunch tray by hand").waitFor();
  const finalDay = await read(diary);
  assert.equal(finalDay.mealCount, 1);
  assert.deepEqual(finalDay.totals, finalProposal.preview.totals);
  assert.equal(confirms().length, 1);

  await nav.getByRole("link", { name: "Add Meal" }).click();
  await heading("Add Meal").waitFor();
  await field("Meal name").fill("Keep my manual draft");
  await field("Food name").fill("Manual apples");
  const manualCreated = response("/drafts", "POST", 201);
  await button("Save unlogged draft").click();
  const manualDraft = await (await manualCreated).json();
  await page.waitForURL((value) => value.searchParams.get("draft") === manualDraft.draftId);
  await heading("Saved draft totals").waitFor();
  await mode("no-vision");
  const noVision = check();
  await button("Use photo").click();
  assert.equal((await (await noVision).json()).analyzePhoto.code, "ai_vision_required");
  await main.getByText(/can’t look at photos/).waitFor();
  await choose("Choose photo", tray);
  assert.ok(await button("Analyze photo").isDisabled());
  await mode("offline");
  const unavailable = check();
  await button("Check local model again").click();
  assert.equal((await (await unavailable).json()).analyzePhoto.code, "ai_unavailable");
  await main.getByText(/local model isn’t reachable/).waitFor();
  await page.route(`${apiBase}/inference/availability`, (route) => route.abort("internetdisconnected"), { times: 1 });
  await button("Check local model again").click();
  await main.getByRole("alert").getByText(/Check your connection/).waitFor();
  await mode("ready");
  const readyAgain = check();
  await button("Check local model again").click();
  assert.equal((await (await readyAgain).json()).analyzePhoto.code, "ready");
  const fakePng = { name: "mislabeled.png", mimeType: "image/png", buffer: Buffer.from("not actually a supported image") };
  await choose("Change photo", fakePng);
  const unsupported = response(`/drafts/${manualDraft.draftId}/analyze`, "POST", 415);
  await button("Analyze photo").click();
  assert.equal((await (await unsupported).json()).code, "unsupported_image");
  await main.getByRole("alert").getByText(/Use a still JPEG, PNG or WebP/).waitFor();
  assert.equal(await field("Food name").inputValue(), "Manual apples");
  assert.deepEqual(await read(`/drafts/${manualDraft.draftId}`), manualDraft);
  assert.equal(confirms().length, 1);
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  await assert.rejects(access(join(control, "rejected-request")), { code: "ENOENT" }, "fixture accepted W4's schemas and profile");
  assert.deepEqual(errors, []);
});

async function assertSameOrigin(response, origin) {
  const request = response.request();
  assert.ok(await request.headerValue("origin") === origin, "browser sent the mounted same origin");
  assert.ok(await request.headerValue("x-csrf-token"), "browser sent the private session's antiforgery header");
}

async function noOverflow(main) {
  let sizes;
  for (let attempt = 0; attempt < 20; attempt++) {
    sizes = await main.evaluate((element) => ({
      content: element.scrollWidth, frame: element.clientWidth,
      page: document.documentElement.scrollWidth, viewport: innerWidth,
    }));
    if (sizes.content <= sizes.frame && sizes.page <= sizes.viewport) return;
    await delay(50);
  }
  assert.fail(`the notebook must fit without horizontal overflow: ${JSON.stringify(sizes)}`);
}

async function photoReleased(page, url) {
  return page.evaluate(async (src) => fetch(src).then(() => false, () => true), url);
}

async function syntheticTray(page) {
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 310;
    const ctx = canvas.getContext("2d");
    let seed = 23;
    const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    const ellipse = (x, y, rx, ry, fill, angle = 0) => {
      ctx.beginPath(); ctx.ellipse(x, y, rx, ry, angle, 0, Math.PI * 2); ctx.fillStyle = fill; ctx.fill();
    };
    const rounded = (x, y, width, height, radius, fill) => {
      ctx.beginPath(); ctx.roundRect(x, y, width, height, radius); ctx.fillStyle = fill; ctx.fill();
    };
    const table = ctx.createLinearGradient(0, 0, 480, 310);
    table.addColorStop(0, "#eee0cc"); table.addColorStop(1, "#be916c");
    ctx.fillStyle = table; ctx.fillRect(0, 0, 480, 310);
    for (let n = 0; n < 60; n++) ellipse(rand() * 480, rand() * 310, 52 + rand() * 44, 0.4, "#855f432b");
    rounded(52, 48, 337, 228, 29, "#694f4180");
    rounded(46, 40, 337, 228, 29, "#6f7a68");
    rounded(53, 47, 323, 214, 24, "#a9aa8e");
    rounded(61, 58, 153, 191, 55, "#e5dfc7");
    rounded(224, 59, 139, 131, 43, "#dcd5b8");
    rounded(244, 197, 104, 51, 22, "#e5dfc7");
    ellipse(137, 151, 59, 74, "#f2e7ca");
    ellipse(292, 125, 55, 53, "#9c4529");
    ellipse(296, 223, 33, 17, "#b36034");
    for (let n = 0; n < 420; n++) {
      const angle = rand() * Math.PI * 2, r = Math.sqrt(rand());
      ellipse(137 + 58*r*Math.cos(angle), 151 + 72*r*Math.sin(angle), 1.7 + rand()*3, 0.8 + rand(), n % 3 === 0 ? "#fff8de" : "#dccea9", rand()*Math.PI);
    }
    const curry = ["#c96735", "#e7a24f", "#596a43", "#8e4127"];
    for (let n = 0; n < 108; n++) {
      const angle = rand() * Math.PI * 2, r = Math.sqrt(rand());
      ellipse(292 + 49*r*Math.cos(angle), 125 + 46*r*Math.sin(angle), 3 + rand()*6, 2 + rand()*4, curry[n % 4], rand()*Math.PI);
    }
    for (let n = 0; n < 42; n++) ellipse(272 + rand()*49, 214 + rand()*17, 2 + rand()*3, 1 + rand()*2, n % 3 ? "#d48b3a" : "#9b4827", rand()*Math.PI);
    ellipse(425, 69, 38, 40, "#e6d1a5"); ellipse(425, 69, 30, 31, "#8f5131");
    for (let n = 0; n < 9; n++) rounded(405 + rand()*31, 51 + rand()*32, 8, 8, 2, "#f5cf95a0");
    ellipse(426, 221, 36, 25, "#9c683e", -0.2); ellipse(423, 216, 33, 21, "#cc9453", -0.2);
    for (let n = 0; n < 14; n++) ellipse(400 + rand()*43, 210 + rand()*12, 1.3, 0.5, "#f6d69d", 0.8);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  return Buffer.from(png, "base64");
}
