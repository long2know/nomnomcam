import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertReadable, assertVisibleFocus } from "./browser-helpers.mjs";
import { apiResponse, connectToLocalServices } from "./e2e-helpers.mjs";

async function verifyDockedSizes(t, page, canvas, thread, engine) {
  const frame = await canvas.elementHandle();
  let first, previous;
  for (const [width, height] of [[1440, 900], [1920, 1080], [2560, 1440]]) {
    await page.setViewportSize({ width, height });
    const receipt = await page.waitForFunction(({ frame, thread, width, height, previous }) => {
      const canvas = frame.getBoundingClientRect().width, box = thread.getBoundingClientRect();
      return canvas > width * 0.88 && box.height > height * 0.55 &&
        (!previous || box.width > previous.width + 350 && box.height > previous.height + 80) &&
        { canvas, width: box.width, height: box.height };
    }, { frame, thread, width, height, previous });
    previous = await receipt.jsonValue();
    await receipt.dispose();
    first ??= previous;
    t.diagnostic(`${engine} ${width}×${height}: canvas ${previous.canvas}, transcript ${previous.width}×${Math.round(previous.height)}`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForFunction(({ frame, thread, first }) => {
    const box = thread.getBoundingClientRect();
    return frame.getBoundingClientRect().width === first.canvas && box.width === first.width && box.height === first.height;
  }, { frame, thread, first });
}

async function verifyTailResize(page, pane, log, handle, windowHeight) {
  const thread = await log.elementHandle(), surface = await pane.elementHandle();
  await log.evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await page.waitForFunction((e) => e.scrollHeight - e.scrollTop - e.clientHeight < 4, thread);
  const logHeight = await log.evaluate((e) => e.clientHeight);
  await handle.focus(); await assertVisibleFocus(handle); await handle.press("ArrowUp");
  // The pane can resize before RN Web delivers the log's onLayout and follows the newest turn.
  await page.waitForFunction(({ surface, thread, windowHeight, logHeight }) =>
    surface.getBoundingClientRect().height === windowHeight - 24 && thread.clientHeight < logHeight &&
    thread.scrollHeight - thread.scrollTop - thread.clientHeight < 4, { surface, thread, windowHeight, logHeight });
}

export async function verifyChatWorkspace(t, cookies) {
  let stage = "fixture";
  t.after(() => t.diagnostic(`W5 workspace checkpoint: ${stage}`));
  const control = process.env.W5_FIXTURE_CONTROL;
  assert.ok(control, "Use only the disposable loopback W5 fixture");
  await writeFile(join(control, "mode"), "meal-chat");
  t.after(() => writeFile(join(control, "mode"), "ready"));
  const { app, prefix, browser, engine, getCode } = await connectToLocalServices(t, {
    appVariable: "W5_URL", mailVariable: "W5_MAILPIT_URL", temp: join(control, "browser-scratch"),
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US", timezoneId: "UTC", colorScheme: "light" });
  const page = await context.newPage();
  page.setDefaultTimeout(7_000);
  const base = `${app.origin}${prefix}`, api = `${base}/api/v1`;
  const main = page.getByRole("main"), button = (name, root = main) => root.getByRole("button", { name, exact: true });
  const field = (name) => main.getByLabel(name, { exact: true });
  if (cookies) await context.addCookies(cookies);
  else {
    await page.goto(`${base}/account?next=meal-photo`);
    const address = `${randomUUID()}@example.test`;
    await field("Email address").fill(address);
    await button("Request email code").click();
    await field("Six-digit code").fill((await getCode(address)).code);
    await button("Verify and sign in").click();
    await page.waitForURL((u) => u.pathname === `${prefix}/add-meal`);
  }
  const { csrfToken } = await (await context.request.get(`${api}/auth/session`)).json();
  const created = await context.request.post(`${api}/drafts`, { headers: { origin: app.origin, "x-csrf-token": csrfToken }, data: {
    title: "Synthetic workspace lunch", diaryDate: "2026-01-02", eatenAtUtc: "2026-01-02T12:00:00Z",
    items: [{ name: "Rice", included: true, portion: { quantity: 160, unit: "g" },
      manualPerUnit: { kcalMilli: 1300, carbsMg: 280, proteinMg: 27, fatMg: 3 } }],
  } });
  assert.equal(created.status(), 201);
  const draft = await created.json(), path = `/drafts/${draft.draftId}`;
  const requests = [], errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => { if (r.url().startsWith(`${api}/`)) requests.push(r); });
  const sourceHeader = "x-nomnomcam-copilot-source";
  const model = "fixture-text", effort = "medium", provenance = `Notebook Copilot · organization plan · ${model} · ${effort} reasoning`;
  let verifiedOwner;
  await page.route(`${api}/account/copilot`, async (r) => {
    const response = await r.fetch();
    assert.ok(response.ok());
    const account = await response.json();
    verifiedOwner = account.accountId;
    await r.fulfill({ response, json: { ...account, notebook: { available: true, billing: "organization" } } });
  });
  await page.route(`${api}/account/copilot/models`, (r) => {
    assert.equal(r.request().headers()[sourceHeader], "notebook");
    return r.fulfill({ json: { source: "notebook", models: [
      { id: model, name: "Synthetic text", supportsVision: false, supportsCompletion: true, reasoningEfforts: [effort] },
    ] } });
  });
  await page.goto(`${base}/add-meal?diary=1&draft=${draft.draftId}`);
  stage = "signed-preview";
  await button("Chat about this meal").click();
  const composer = field("Meal message"), log = main.getByRole("log"), pane = main.getByRole("region", { name: "Floating meal chat" });
  const canvas = main.getByTestId("draft-tools"), you = log.getByTestId("meal-chat-you");
  const correction = "I only ate 120 g of the rice.";
  await composer.fill(correction);
  const chatReply = (scoped = false) => apiResponse(page, app, prefix, `${path}/${scoped ? "chat" : "meal-chat"}`, "POST", 200);
  const [reply] = await Promise.all([chatReply(), composer.press("Enter")]);
  const signed = await reply.json();
  assert.ok(signed.proposalToken && signed.preview.items[0].portion.quantity === 120);
  for (let i = 0; i < 4; i++) await button("Calculate nutrition").click();
  await log.getByTestId("meal-chat-assistant").nth(4).waitFor();
  stage = "payer-picker";
  const settings = main.getByRole("group", { name: "Chat model settings" });
  const disclosure = settings.getByRole("button", { name: /^Chat model/ });
  await disclosure.click();
  await button("Notebook Copilot", settings).click();
  await field("Chat GitHub model").selectOption(model);
  await field("Chat reasoning effort").selectOption(effort);
  await disclosure.click();
  const before = requests.length, oldInput = await composer.elementHandle(), oldLog = await log.elementHandle();
  const unsent = "100 g";
  await composer.fill(unsent);
  stage = "docked-sizes";
  const settled = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await verifyDockedSizes(t, page, canvas, oldLog, engine);
  stage = "turn-icon";
  const first = you.first(), copy = button("Copy your message", first), glyph = copy.locator("svg");
  const [clock, iconButton, bubble] = await Promise.all([first.getByTestId("meal-chat-time"), copy, first.getByTestId("meal-chat-bubble")].map((e) => e.boundingBox()));
  assert.ok(bubble.height < 50 && iconButton.width >= 44 && iconButton.height >= 44 && clock.y >= iconButton.y && clock.y + clock.height <= iconButton.y + iconButton.height,
    "a one-line bubble has no action row; Copy shares the byline with its timestamp");
  assert.ok((await glyph.boundingBox()).width >= 16 && (await glyph.boundingBox()).width <= 20 && await glyph.locator("path").count() === 1);
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForFunction((s) => getComputedStyle(document.documentElement).colorScheme === s, scheme);
    await assertReadable(glyph, scheme);
  }
  stage = "copy-drag-off";
  // WebKit does not expose a test clipboard-read grant. Capture its write, not a document read.
  if (engine === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.origin });
  else await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async (s) => { window.fixtureCopy = s; },
  } }));
  const clipboard = () => page.evaluate((real) => real ? navigator.clipboard.readText() : window.fixtureCopy, engine === "chromium");
  await page.evaluate(() => navigator.clipboard.writeText("Synthetic untouched clipboard"));
  await composer.focus();
  const pressCopy = async () => {
    await copy.scrollIntoViewIfNeeded();
    const b = await copy.boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down();
    return b;
  };
  const hit = await pressCopy();
  await page.mouse.move(hit.x - 60, hit.y + hit.height / 2); await page.mouse.up();
  assert.equal(await clipboard(), "Synthetic untouched clipboard", "dragging off Copy cancels the press");
  stage = "copy-page-pan";
  await pressCopy();
  // Reproduce WebKit panning a focused textarea back into view between a stationary down/up.
  assert.ok(await page.locator("#notebook-viewport").evaluate((e) => {
    const y = e.scrollTop; e.scrollTop += y > 80 ? -72 : 72; return Math.abs(e.scrollTop - y) > 44;
  }));
  await page.mouse.up();
  const copied = first.getByRole("status").getByText("Message copied.");
  await copied.waitFor();
  assert.equal(await clipboard(), correction);
  stage = "copy-keyboard";
  await copy.focus(); await assertVisibleFocus(copy);
  await first.getByText("Copy message", { exact: true }).waitFor();
  // The keyboard activation needs its own completed clipboard write, not the pointer click's receipt.
  await copied.waitFor({ state: "hidden" });
  await page.evaluate(() => navigator.clipboard.writeText("Synthetic keyboard check"));
  await copy.press("Enter");
  await copied.waitFor();
  assert.equal(await clipboard(), correction);
  await copied.waitFor({ state: "hidden" });

  const move = button("Move chat window"), resize = button("Resize chat window"), reset = button("Reset", pane);
  const drag = async (target, dx, dy) => {
    const b = await target.boundingBox(), x = b.x + b.width / 2, y = b.y + b.height / 2;
    assert.ok(await target.evaluate((e) => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }),
      `${target} receives pointer events above the notebook`);
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 7 }); await page.mouse.up();
    await settled();
  };
  stage = "float-picker";
  await log.evaluate((e) => { e.scrollTop = 0; });
  await settled();
  await button("Float chat").press("Enter");
  await disclosure.press("Enter");
  assert.deepEqual([await field("Chat GitHub model").inputValue(), await field("Chat reasoning effort").inputValue()], [model, effort]);
  await field("Chat GitHub model").focus(); await assertVisibleFocus(field("Chat GitHub model"));
  assert.ok(await settings.evaluate((e) => e.scrollWidth <= e.clientWidth), "the expanded source/model picker fits the floating rail");
  await disclosure.press("Enter");
  await settled();
  const initial = await pane.boundingBox(), initialLog = await log.boundingBox();
  stage = "notebook-scroll";
  assert.ok(await log.evaluate((e) => e.scrollTop < 5), "floating does not jump from an older turn to the latest");
  assert.ok(await main.evaluate((e) => {
    for (let parent = e.parentElement; parent; parent = parent.parentElement) {
      if (parent.scrollHeight <= parent.clientHeight || getComputedStyle(parent).overflowY !== "auto") continue;
      const old = parent.scrollTop; parent.scrollTop = old > 40 ? 0 : 160;
      return old !== parent.scrollTop;
    }
    return false;
  }));
  await settled();
  assert.deepEqual(await pane.boundingBox(), initial, "scrolling the notebook does not move the floating window");
  stage = "move-handle";
  await composer.focus();
  await composer.evaluate((e) => e.setSelectionRange(1, 3));
  await drag(move, -180, 24);
  const moved = await pane.boundingBox();
  assert.deepEqual(moved, { ...initial, x: initial.x - 180, y: initial.y + 24 });
  stage = "resize-handle";
  await drag(resize, 90, 40);
  const resized = await pane.boundingBox(), tallerLog = await log.boundingBox();
  assert.deepEqual(resized, { ...moved, width: moved.width + 90, height: moved.height + 40 });
  assert.deepEqual(await composer.evaluate((e) => [document.activeElement === e, e.selectionStart, e.selectionEnd]), [true, 1, 3],
    "dragging the handles does not interrupt an active composer selection");
  assert.ok(tallerLog.width >= initialLog.width + 85 && tallerLog.height >= initialLog.height + 35, "resizing both axes resizes the transcript");
  const input = await composer.boundingBox(), send = await button("Send").boundingBox();
  assert.ok(input.y > tallerLog.y && send.y + send.height <= resized.y + resized.height, "the resized composer stays in the window");
  t.diagnostic(`${engine} float [x,y,w,h]: ${[initial, moved, resized].map((b) => Object.values(b).join(",")).join(" → ")}; user bubble ${bubble.height}px`);
  stage = "tail-resize";
  await verifyTailResize(page, pane, log, resize, resized.height);
  stage = "step-and-reset";
  await move.press("ArrowLeft");
  assert.equal((await pane.boundingBox()).x, moved.x - 24);
  await move.click(); await button("Right", pane).click();
  assert.equal((await pane.boundingBox()).x, moved.x, "clicking steps is a single-pointer alternative to dragging");
  await reset.click();
  assert.deepEqual(await pane.boundingBox(), initial);

  stage = "select-text";
  await copy.scrollIntoViewIfNeeded();
  const textBox = await first.getByText(correction, { exact: true }).boundingBox();
  await page.mouse.move(textBox.x + 1, textBox.y + 10); await page.mouse.down();
  await page.mouse.move(textBox.x + 50, textBox.y + 10, { steps: 5 }); await page.mouse.up();
  assert.ok(await page.evaluate(() => getSelection().toString().length > 0), "turn text remains selectable");
  assert.deepEqual(await pane.boundingBox(), initial);
  stage = "cancel-consent";
  const sendAction = button("Send");
  await sendAction.press("Enter");
  const dialog = page.getByRole("dialog"), cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  await dialog.getByText(/Notebook Copilot · organization plan · fixture-text · medium reasoning.*Message: “100 g”\..*Cancel sends nothing/).waitFor();
  await cancel.focus();
  await page.setViewportSize({ width: 960, height: 630 });
  await settled();
  await assertVisibleFocus(cancel);
  await cancel.click(); // Real hit testing: the float must not cover an approval.
  await page.waitForFunction((e) => e === document.activeElement, await sendAction.elementHandle());
  assert.equal(requests.length, before, "copy, window operations and canceling a hosted offer send nothing");
  stage = "clamp-and-minimum";
  const clamped = await pane.boundingBox();
  assert.ok(clamped.x >= 0 && clamped.y >= 0 && clamped.x + clamped.width <= 960 && clamped.y + clamped.height <= 630);
  await drag(resize, -430, -360);
  const minimum = await pane.boundingBox();
  assert.ok(minimum.width >= 480 && minimum.height >= 450 && minimum.width < clamped.width && minimum.height < clamped.height);
  await main.getByTestId("meal-chat-composer").scrollIntoViewIfNeeded();
  const minInput = await composer.boundingBox(), minSend = await button("Send").boundingBox();
  assert.ok(minInput.y >= minimum.y && minSend.y + minSend.height <= minimum.y + minimum.height,
    "the minimum-size window can still show the active composer and Send");
  t.diagnostic(`${engine} 960×630 clamp ${Object.values(clamped).join(",")}; minimum ${minimum.width}×${minimum.height}`);
  stage = "mobile-dock";
  await button("Dock chat").press("Enter");
  await pane.waitFor({ state: "hidden" });
  await button("Float chat").press("Enter");
  await composer.focus();
  for (const [width, height] of [[320, 420], [740, 360]]) {
    await page.setViewportSize({ width, height });
    await pane.waitFor({ state: "hidden" });
    assert.equal(await button("Float chat").count(), 0);
    assert.ok(await main.evaluate((e) => e.scrollWidth <= document.documentElement.clientWidth));
    await main.getByTestId("meal-chat-composer").scrollIntoViewIfNeeded();
    const [c, s] = await Promise.all([composer.boundingBox(), button("Send").boundingBox()]);
    assert.ok(c.y >= 0 && s.y + s.height <= height && await composer.evaluate((e) => e === document.activeElement));
  }
  stage = "retained-state";
  assert.ok(await composer.evaluate((e, old) => e === old, oldInput) && await log.evaluate((e, old) => e === old, oldLog),
    "float, reset, dock and breakpoint changes keep the same mounted textarea and log");
  assert.equal(await composer.inputValue(), unsent);
  assert.equal(await log.getByTestId("meal-chat-assistant").count(), 5);
  assert.ok(await button("Apply to draft").isEnabled());
  assert.equal(await disclosure.innerText(), `Chat model · ${provenance}`);
  assert.equal(requests.length, before);
  assert.ok(verifiedOwner);
  assert.deepEqual(await page.evaluate(() => [localStorage.length, Object.entries(sessionStorage).map(([k, v]) => [k, JSON.parse(v)])]), [0, [
    [`nomnomcam:private-session:${prefix}:model-preferences:v1:${verifiedOwner}`, { "notebook.organization:chat": { id: model, effort } }],
  ]], "only the verified payer-scoped model preference is stored; never geometry, conversation or approval");

  stage = "signed-continuation";
  // Only for the explicit second send: use actual signed Kestrel output and a synthetic hosted receipt, never GitHub.
  await page.route(`${api}${path}/chat`, async (route) => {
    const local = { ...route.request().headers() };
    const headers = [sourceHeader, "x-nomnomcam-inference-provider", "x-nomnomcam-inference-model", "x-nomnomcam-reasoning-effort"];
    assert.deepEqual(headers.map((h) => local[h]), ["notebook", "github-copilot", model, effort]);
    for (const h of headers) delete local[h];
    const response = await route.fetch({ headers: local, maxRedirects: 0 });
    assert.ok(response.ok());
    await route.fulfill({ response, json: { ...await response.json(), hosted: { source: "notebook", model, reasoningEffort: effort } } });
  }, { times: 1 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await button("Float chat").press("Enter");
  await composer.press("Enter");
  assert.equal(requests.length, before, "the remembered payer/model and canceled offer do not grant the next request");
  const [next] = await Promise.all([chatReply(true), dialog.getByRole("button", { name: "Send once to GitHub" }).press("Enter")]);
  assert.deepEqual(next.request().postDataJSON().sourceProposal, { proposalToken: signed.proposalToken, document: signed.document });
  assert.equal((await next.json()).preview.items[0].portion.quantity, 100);
  stage = "copy-provenance";
  const finalTurn = log.getByTestId("meal-chat-assistant").last();
  await finalTurn.getByText(provenance, { exact: true }).waitFor();
  await disclosure.click(); await button("Local · Ollama", settings).click();
  await button("Copy assistant message", finalTurn).press("Enter");
  await finalTurn.getByText("Message copied.").waitFor();
  const plain = await clipboard();
  assert.ok(plain.includes("100 g") && plain.endsWith(provenance) && !plain.includes(signed.proposalToken),
    "Copy preserves the reply’s actual provider/payer/model/effort after the current picker changes");
  assert.deepEqual(requests.filter((r) => r.method() !== "GET").map((r) => r.url()), [`${api}${path}/meal-chat`, `${api}${path}/chat`]);
  assert.deepEqual(await (await context.request.get(`${api}${path}`)).json(), draft);
  assert.deepEqual(errors, []);
}
