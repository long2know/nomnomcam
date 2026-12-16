import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertAppearance, assertReadable, assertVisibleFocus } from "./browser-helpers.mjs";
import { verifyChatWorkspace } from "./chat-workspace.mjs";
import { apiResponse, connectToLocalServices } from "./e2e-helpers.mjs";

// Pairs of scenarios share only disposable, same-origin cookies in this worker, staying within
// the normal W5 sign-in quota and the separate per-owner model quota. Each also runs independently.
let mealChatFixtureCookies, workspaceFixtureCookies;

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
  const signIn = async () => {
    const address = `${randomUUID()}@example.test`;
    await field("Email address").fill(address);
    await button("Request email code").click();
    await field("Six-digit code").fill((await getCode(address)).code);
    await button("Verify and sign in").click();
  };
  const read = async (path) => {
    const result = await context.request.get(`${apiBase}${path}`);
    assert.ok(result.ok(), `Expected successful GET ${path.split("?")[0]}: ${result.status()}`);
    return result.json();
  };
  const watch = [];
  const network = [];
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (/^https?:/.test(request.url())) network.push(request.url());
    if (request.url().startsWith(`${apiBase}/`)) watch.push({ method: request.method(), path: new URL(request.url()).pathname });
  });
  const writes = () => watch.filter(({ method, path }) => method !== "GET" && path.startsWith(`${prefix}/api/v1/drafts`));
  const confirms = () => writes().filter(({ path }) => path.endsWith("/confirm"));
  const review = main.getByTestId("proposal-review");
  const preview = main.getByRole("img", { name: "Selected meal photo" });
  const composer = field("Meal message");
  const chatToggle = button("Chat about this meal");
  const originalPhoto = button("Review original photo");
  const chatHeading = heading("Meal chat");
  const conversation = main.getByRole("log", { name: "Recent meal conversation" });
  const chatTotals = main.getByTestId("chat-draft-totals");
  const assistant = main.getByTestId("meal-chat-assistant");
  const you = main.getByTestId("meal-chat-you");
  const upload = button("Upload photo");
  const camera = button("Take photo");
  const pasteButton = button("Paste photo");
  const pasteArea = main.getByRole("textbox", { name: "Paste meal photo here" });
  const uploadInput = field("Meal photo file");
  const cameraInput = field("Meal photo camera");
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

  const offlineApi = `${apiBase}/**`;
  const noApi = (route) => route.abort("internetdisconnected");
  await page.route(offlineApi, noApi);
  await page.goto(`${base}/sample?diary=1`);
  await heading("Guest sample").waitFor();
  const tray = { name: "synthetic-tray.png", mimeType: "image/png", buffer: await syntheticTray(page) };
  await button("Apply rice correction").click();
  assert.equal(await paste(main, { file: tray }), false, "sample never handles a pasted image");
  await nav.getByRole("link", { name: "Add Meal" }).click();
  await heading("Take or upload a meal photo").waitFor();
  assert.ok(await field("Food name").isEditable(), "guest entry is still manual and local without the API");
  assert.equal(await upload.count(), 0);
  assert.equal(await camera.count(), 0);
  assert.equal(await pasteButton.count(), 0);
  assert.equal(await paste(main, { file: tray }), false, "guest Add Meal never handles a pasted image");
  await page.goBack();
  await heading("Guest sample").waitFor();
  await page.goForward();
  await heading("Take or upload a meal photo").waitFor();
  await page.reload();
  const photoSignIn = main.getByRole("link", { name: "Sign in for meal photos" });
  await photoSignIn.waitFor();
  assert.equal(await photoSignIn.getAttribute("href"), `${prefix}/account?next=meal-photo`);
  assert.deepEqual(watch, [], "offline sample and guest Add Meal do not talk to the API on navigation, back, or reload");
  await page.unroute(offlineApi, noApi);

  await photoSignIn.click();
  await heading("Sign in with email").waitFor();
  await main.getByText(/After sign-in you can take or upload a photo/).waitFor();
  await page.reload();
  await heading("Sign in with email").waitFor();
  await signIn();
  await page.waitForURL((value) => value.pathname === `${prefix}/add-meal` && value.search === "?diary=1");
  await heading("Add from a photo").waitFor();
  await upload.waitFor();
  for (const action of [camera, upload, pasteButton, button("Chat about this meal")]) {
    const bounds = await action.boundingBox();
    assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= 760 &&
      bounds.width >= 44 && bounds.height >= 44, `${action} must fit the first phone view as a touch target: ${JSON.stringify(bounds)}`);
  }
  const beforeShortcuts = watch.length;
  let pickerOpened = 0;
  const countPicker = () => pickerOpened++;
  page.on("filechooser", countPicker);
  const todayLink = nav.getByRole("link", { name: "Today" });
  await todayLink.click();
  await main.getByRole("link", { name: "Add manually" }).click();
  await field("Meal name").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("entry"), "manual");
  assert.equal(await camera.count(), 0, "manual entry does not mount a photo picker");
  const manualName = await field("Meal name").boundingBox();
  assert.equal(await button("Manual entry").getAttribute("aria-pressed"), "true");
  assert.ok(manualName.y + manualName.height < 760, "the manual-first shortcut shows the form without scrolling on a phone");
  await todayLink.click();
  await main.getByRole("link", { name: "Add from photo" }).click();
  await upload.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("entry"), "photo");
  assert.equal(new URL(page.url()).searchParams.get("diary"), "1");
  assert.equal(await field("Meal name").inputValue(), "");
  assert.equal(pickerOpened, 0, "entering capture never opens the file or camera chooser");
  page.off("filechooser", countPicker);
  const shortcutTraffic = watch.slice(beforeShortcuts);
  const dailyReads = ["diary", "drafts", "meals"].map(resource => `${prefix}/api/v1/${resource}`);
  assert.ok(shortcutTraffic.some(({ path }) => path === `${prefix}/api/v1/drafts`));
  assert.ok(shortcutTraffic.every(({ method, path }) => method === "GET" && dailyReads.includes(path)),
    "Today reads only the day, saved draft summaries and recent meals. Neither shortcut opens a draft or probes the model.");
  assert.equal(await cameraInput.getAttribute("capture"), "environment");
  assert.equal(await uploadInput.getAttribute("capture"), null);
  assert.match(await uploadInput.getAttribute("accept"), /image\/jpeg.*image\/png.*image\/webp/);
  await assertContrast(camera);
  await assertContrast(upload);
  await noOverflow(main);
  await visual(main.getByTestId("draft-tools"), "00-add-meal-phone");
  const diary = `/diary?date=${await field("Eaten date").inputValue()}`;
  const initialDay = await read(diary);
  const initialZone = (await read("/auth/session")).timeZone;
  const startOfDraft = watch.length;
  assert.equal(initialDay.mealCount, 0);
  const dayUnchanged = async () => {
    const value = await read(diary);
    assert.deepEqual({ meals: value.meals, totals: value.totals }, { meals: [], totals: initialDay.totals });
    assert.equal((await read("/auth/session")).timeZone, initialZone);
    assert.ok(!watch.slice(startOfDraft).some(({ method, path }) => method !== "GET" && !path.includes("/drafts")),
      "editing a meal does not write another account or diary resource");
    assert.equal(confirms().length, 0, "no diary confirmation before pressing Log meal");
  };
  assert.ok(!watch.some(({ path }) => path.endsWith("/inference/availability")), "no inference probes on diary load");

  await field("Meal name").fill("Lunch tray");
  await main.getByText(/Analyze sends the photo to the local model without keeping it/).waitFor();
  const choose = async (button, input, selected, keyboard = false) => {
    const chooser = page.waitForEvent("filechooser");
    if (keyboard) {
      await button.focus();
      await assertVisibleFocus(button);
      await page.keyboard.press("Enter");
    } else await button.click();
    const opened = await chooser;
    assert.equal(await opened.element().getAttribute("aria-label"), await input.getAttribute("aria-label"));
    await opened.setFiles(selected);
  };
  const chooseUpload = (selected, keyboard) => choose(upload, uploadInput, selected, keyboard);
  const chooseCamera = (selected, keyboard) => choose(camera, cameraInput, selected, keyboard);
  const beforePicker = watch.length;
  await chooseCamera([], true);
  await cameraInput.dispatchEvent("cancel");
  assert.equal(await preview.count(), 0);
  await chooseCamera({ name: "camera.heic", mimeType: "image/heic", buffer: Buffer.from("synthetic") });
  await main.getByRole("alert").getByText(/export a JPEG/).waitFor();
  await chooseUpload({
    name: "too-large.png", mimeType: "image/png", buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
  });
  await main.getByRole("alert").getByText(/larger than 10 MiB/).waitFor();
  await chooseUpload(tray, true);
  await preview.waitFor();
  let selectedUrl = await preview.getAttribute("src");
  assert.ok(selectedUrl?.startsWith("blob:"), "the preview uses an ephemeral browser URL");
  await chooseUpload([]);
  await uploadInput.dispatchEvent("cancel");
  assert.ok((await preview.getAttribute("src")) === selectedUrl, "cancelling replacement retains the selected preview");
  await button("Clear photo").click();
  await preview.waitFor({ state: "hidden" });
  assert.ok(await photoReleased(page, selectedUrl), "clearing revokes the browser photo URL");
  await chooseCamera(tray);
  await preview.waitFor();
  const closedUrl = await preview.getAttribute("src");
  await button("Close photo").click();
  await preview.waitFor({ state: "hidden" });
  assert.ok(await photoReleased(page, closedUrl), "closing revokes the camera preview URL");
  await button("Meal photo").click();
  const beforePaste = network.length;
  assert.equal(await paste(field("Meal name"), { text: "Lunch tray text" }), false, "normal meal text paste isn't intercepted");
  assert.equal(await paste(main, { text: "https://example.invalid/clipboard.png" }), false, "a URL isn't a photo");
  const clipboardPermission = await page.evaluateHandle(() => {
    const saved = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const state = {
      reads: 0,
      restore() {
        if (saved) Object.defineProperty(navigator, "clipboard", saved);
        else delete navigator.clipboard;
      },
    };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      read: async () => { state.reads++; throw new DOMException("Test permission denied.", "NotAllowedError"); },
    } });
    return state;
  });
  assert.equal(await clipboardPermission.evaluate(({ reads }) => reads), 0);
  await pasteButton.click();
  await pasteArea.waitFor();
  assert.equal(await clipboardPermission.evaluate(({ reads }) => reads), 1, "clipboard read is attempted only by explicit Paste");
  await main.getByText(/Tap and hold to paste here/).waitFor();
  assert.ok(await pasteArea.isEditable());
  assert.ok(await pasteArea.evaluate((element) => document.activeElement === element), "the paste fallback receives focus");
  assert.ok(await paste(pasteArea, { text: "https://example.invalid/clipboard.png" }), "the dedicated surface rejects text paste");
  await main.getByText(/no supported photo in the clipboard/).waitFor();
  assert.equal(await pasteArea.innerText(), "");
  const svg = { name: "clipboard.svg", mimeType: "image/svg+xml", buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>") };
  assert.ok(await paste(pasteArea, { file: svg }));
  await main.getByText(/Choose JPEG, PNG, WebP or GIF/).waitFor();
  assert.equal(await preview.count(), 0);
  assert.ok(await paste(pasteArea, { file: { ...tray, buffer: Buffer.from("not PNG bytes") } }));
  await main.getByText(/isn’t an intact supported photo/).waitFor();
  assert.ok(await paste(pasteArea, { file: tray }), "the touch paste area accepts real image bytes");
  await preview.waitFor();
  const touchUrl = await preview.getAttribute("src");
  await noOverflow(main);
  await button("Clear photo").click();
  assert.ok(await photoReleased(page, touchUrl), "clearing a pasted photo revokes its object URL");
  await clipboardPermission.evaluate((state) => state.restore());
  await clipboardPermission.dispose();

  await page.setViewportSize({ width: 1440, height: 1000 });
  assert.ok(await paste(main, { file: tray }), "desktop paste outside text fields accepts an image");
  await preview.waitFor();
  if (engine === "chromium") {
    await button("Clear photo").click();
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    await page.evaluate(async (png) => {
      const bytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0));
      await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) })]);
    }, tray.buffer.toString("base64"));
    await pasteButton.click();
    await preview.waitFor();
    await button("Clear photo").click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+V" : "Control+V");
    await preview.waitFor();
  }
  selectedUrl = await preview.getAttribute("src");
  assert.equal(watch.length, beforePicker, "choosing, cancelling, and closing neither probe the model nor upload or mutate");
  assert.equal(network.length, beforePaste, "paste reads no URL and neither uploads nor probes before Analyze");
  assert.equal(await composer.count(), 0, "choosing a photo does not open chat");
  assert.equal(await field("Meal name").inputValue(), "Lunch tray");
  assert.ok(await field("Food name").isEditable(), "manual fields are available while choosing a photo");
  await button("Manual entry").click();
  assert.ok(await field("Meal name").evaluate((element) => document.activeElement === element), "manual jump focuses the editor");
  assert.equal(await preview.count(), 0, "manual mode hides the assistant");
  assert.equal(await paste(main, { file: tray }), false, "the hidden meal picker does not capture paste");
  await button("Meal photo").click();
  assert.equal(await preview.getAttribute("src"), selectedUrl, "returning to meal-photo mode keeps the same original selection");
  await page.setViewportSize({ width: 320, height: 760 });
  await noOverflow(main);
  await visual(main.getByTestId("draft-tools"), "01-preview-phone");

  const created = response("/drafts", "POST", 201);
  const checked = check();
  const analyzed = page.waitForResponse((result) => result.url().startsWith(`${apiBase}/drafts/`) &&
    result.url().endsWith("/analyze") && result.status() === 200);
  await button("Analyze photo").click();
  assert.equal((await (await checked).json()).analyzePhoto.code, "ready");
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
  assert.ok(await review.evaluate((element) => document.activeElement === element), "immediate photo review receives focus");
  assert.equal(await composer.count(), 0, "an analyzed proposal does not open chat");
  assert.ok(await button("Log meal").isDisabled(), "resolve the review before logging");
  await review.getByText("Photo review · Not applied", { exact: true }).waitFor();
  const curry = review.getByTestId("photo-food-row").filter({ hasText: "Vegetable curry" });
  await curry.getByText("stewed · 1 cup estimated · Included", { exact: true }).waitFor();
  await curry.getByText("Nutrition unknown · Not in subtotal", { exact: true }).waitFor();
  await review.getByText(/Estimated range: 0.75 cup cooked to 1.25 cups cooked/).waitFor();
  await review.getByText("The rice estimate is approximate without a scale.", { exact: false }).waitFor();
  await review.getByText("Was there added oil in the curry?", { exact: false }).waitFor();
  assert.equal(await review.getByText(/Background · excluded/).count(), 2);
  const photoTotal = review.getByTestId("projected-totals");
  const riceSubtotal = ["205.4 kcal", "44.6 g", "4.3 g", "0.4 g"];
  assert.equal(photoProposal.preview.nutritionCoverage.subtotal.kcalMilli, 205400);
  assert.equal(photoProposal.preview.totals.kcalMilli, null, "the covered subtotal is not the meal total");
  await photoTotal.getByRole("heading", { name: "Estimated subtotal · 1 of 3 foods" }).waitFor();
  await assertFacts(photoTotal, "summary", riceSubtotal);
  await photoTotal.getByText(/Not counted: Vegetable curry, Mango chutney/).waitFor();
  assert.ok(photoProposal.preview.items[0].food?.foodId, "W4 projects actual catalog rice");
  assert.equal(photoProposal.preview.items[1].nutrition.kcalMilli, null, "unmatched curry never defaults to zero");
  assert.deepEqual(photoProposal.document.assumptions, []);
  assert.deepEqual(photoProposal.document.questions, []);
  await dayUnchanged();
  await noOverflow(main);
  await visual(review, "02-photo-review-phone");
  await page.setViewportSize({ width: 390, height: 844 });
  await noOverflow(main);
  await visual(review, "02-photo-review-390");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await noOverflow(main);
  await visual(main.getByTestId("draft-tools"), "03-photo-review-desktop");
  await page.setViewportSize({ width: 320, height: 760 });

  const photoReviewText = await review.innerText();
  const beforeSwitch = watch.length;
  await chatToggle.click();
  await chatHeading.waitFor();
  assert.equal(await chatToggle.getAttribute("aria-pressed"), "true");
  assert.equal(await preview.getAttribute("src"), selectedUrl, "Chat shows the same selected photo without another upload");
  await chatTotals.getByRole("heading", { name: "Estimated subtotal · 1 of 3 foods" }).waitFor();
  await composer.fill("What did the photo find?");
  await composer.press("Enter");
  await assistant.last().getByTestId("meal-chat-included-food").filter({ hasText: "Vegetable curry" })
    .getByText("Needs a source or portion for calories, carbs, protein, fat.").waitFor();
  await assistant.last().getByText("Nutrition unknown · Not in subtotal").first().waitFor();
  await assertFacts(assistant.last(), "summary", riceSubtotal);
  await assistant.last().getByText("Excluded from totals", { exact: true }).waitFor();
  assert.ok(await composer.isEditable(), "an unapplied photo review can be corrected in Chat");
  assert.ok(await button("Log meal").isDisabled());
  await originalPhoto.click();
  await review.getByRole("heading", { name: "Check what’s on the plate", exact: true }).waitFor();
  assert.equal(await chatToggle.getAttribute("aria-pressed"), "false");
  assert.equal(await preview.getAttribute("src"), selectedUrl);
  assert.equal(await review.innerText(), photoReviewText, "returning before Apply restores the exact original estimates");
  assert.ok(await review.evaluate((element) => document.activeElement === element), "returning to the review focuses it");
  assert.equal(watch.length, beforeSwitch, "switching tools does not probe, replay analysis, chat, patch, or confirm");
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0],
    "the selected photo and pending review are not persisted");

  const apply = async (proposal, keyboard = false) => {
    const patched = response(draftPath, "PATCH", 200);
    const applyButton = review.getByRole("button", { name: "Apply to draft" });
    if (keyboard) {
      await page.keyboard.press("Tab");
      assert.ok(await applyButton.evaluate((element) => document.activeElement === element), "Tab reaches the review's explicit Apply");
      await page.keyboard.press("Enter");
    } else await applyButton.click();
    const result = await patched;
    await assertSameOrigin(result, origin);
    const sent = result.request().postDataJSON();
    assert.equal(sent.expectedRevision, proposal.baseRevision);
    assert.ok(sent.proposalToken === proposal.proposalToken && !!sent.proposalToken, "Apply sends the exact server token");
    assert.deepEqual(sent.document, proposal.document, "Apply sends the server document, not a reconstruction");
    const saved = await result.json();
    assert.deepEqual(saved.document, proposal.preview, "Apply retains the authoritative preview including row IDs and origins");
    await composer.waitFor();
    await assistant.getByText("Applied to the draft. Nothing has been logged.", { exact: true }).last().waitFor();
    return saved;
  };
  const checkOriginal = async () => {
    await originalPhoto.click();
    await review.getByText("Photo review · Applied · Read-only", { exact: true }).waitFor();
    await review.getByRole("heading", { name: "Check what’s on the plate", exact: true }).waitFor();
    await review.getByText(/Estimated range: 0.75 cup cooked to 1.25 cups cooked/).waitFor();
    await photoTotal.getByText("Original projected draft", { exact: true }).waitFor();
    await photoTotal.getByRole("heading", { name: "Estimated subtotal · 1 of 3 foods" }).waitFor();
    await assertFacts(photoTotal, "summary", riceSubtotal);
    assert.equal(await review.getByRole("button", { name: "Apply to draft" }).count(), 0, "the original cannot be applied again");
    assert.equal(await preview.getAttribute("src"), selectedUrl);
  };
  const photoDraft = await apply(photoProposal, true);
  assert.equal(await preview.getAttribute("src"), selectedUrl, "photo Apply keeps the original photo reference in Chat");
  assert.equal(await photoReleased(page, selectedUrl), false, "the original photo URL remains usable after Apply");
  assert.deepEqual(photoDraft.document.items.slice(3).map((item) => item.included), [false, false]);
  await chatHeading.waitFor();
  await composer.waitFor();
  assert.equal(await paste(composer, { text: "Try a normal chat paste" }), false, "the meal composer doesn't capture paste for photos");
  assert.ok(await composer.evaluate((element) => document.activeElement === element), "photo Apply focuses the meal composer");
  await page.waitForFunction((element) => {
    const { top, bottom } = element.getBoundingClientRect();
    return top >= 0 && bottom <= innerHeight;
  }, await composer.elementHandle());
  await main.getByText(/Chat uses the current meal and your new message, not the photo or transcript/).waitFor();
  assert.ok(await button("Calculate nutrition").isEnabled());
  await assertFacts(chatTotals, "summary", riceSubtotal);
  await chatTotals.getByText(/Not counted: Vegetable curry, Mango chutney.*add nutrition by hand/i).waitFor();
  assert.equal(await field("Action").count(), 0, "the chat composer does not require choosing an action");
  assert.ok(!watch.some(({ path }) => /\/(?:meal-)?chat$/.test(path)), "the automatic handoff sends nothing");
  await visual(main.getByTestId("draft-tools"), "04-chat-handoff-phone");

  const requestEdit = async (text, scoped = false) => {
    await composer.fill(text);
    const pending = response(`${draftPath}/${scoped ? "chat" : "meal-chat"}`, "POST", 200);
    await button("Send").click();
    return pending;
  };
  const ownerNote = "It was two serving spoons of rice, not a cup.";
  const spoonResponse = await requestEdit(ownerNote);
  await assertSameOrigin(spoonResponse, origin);
  assert.deepEqual(spoonResponse.request().postDataJSON(), { mode: "conversation", baseRevision: photoDraft.revision, message: ownerNote },
    "plain chat sends only the note and revision, with no intent, row, or image");
  const spoon = await spoonResponse.json();
  assert.equal(spoon.decision, "clarification");
  assert.equal(spoon.question.code, "need_portion");
  assert.equal(spoon.question.itemId, photoDraft.document.items[0].id);
  assert.equal(spoon.preview, null);
  await you.getByText(ownerNote, { exact: true }).waitFor();
  await you.filter({ hasText: ownerNote }).getByText("You", { exact: true }).waitFor();
  await assistant.last().getByText("Assistant", { exact: true }).waitFor();
  await assistant.getByText(/Serving spoons, scoops, and ladles vary/).waitFor();
  await main.getByText(`Portion question for ${photoDraft.document.items[0].name}`, { exact: false }).waitFor();
  const adjusting = main.getByTestId("meal-chat-composer").getByText(`Adjusting ${photoDraft.document.items[0].name}`, { exact: true });
  await adjusting.waitFor();
  assert.equal(await field("Measured quantity").inputValue(), "1", "current quantity is offered, not a spoon conversion");
  assert.equal(await field("Measured unit").inputValue(), "cup_cooked");
  assert.ok(await button("Review this amount").isEnabled(), "the measured fallback is still available");
  assert.deepEqual(await read(draftPath), photoDraft);
  await dayUnchanged();
  await noOverflow(main);
  await visual(main.getByTestId("draft-tools"), "05-chat-question-phone");
  for (const text of ["half a cup", "Actually, make it half a cup", "It was half a cup"]) {
    await composer.fill(text);
    await adjusting.waitFor();
  }
  for (const text of ["half a cup of vegetable curry", "half a cup or a whole cup"]) {
    await composer.fill(text);
    await adjusting.waitFor({ state: "hidden" });
  }
  const replyText = "Actually, half a cup";
  const shortReply = await requestEdit(replyText, true);
  await assertSameOrigin(shortReply, origin);
  assert.deepEqual(shortReply.request().postDataJSON(), {
    baseRevision: photoDraft.revision, message: replyText, context: { selectedItemId: photoDraft.document.items[0].id },
  }, "a prefixed portion addresses only the live question, with no rewritten note, earlier messages, or photo");
  const ownerProposal = await shortReply.json();
  assert.deepEqual(ownerProposal.preview.items[0].portion, { quantity: 0.5, unit: "cup_cooked" });
  assert.equal(ownerProposal.preview.items[0].weightMg, 79000);
  assert.equal(ownerProposal.preview.items[0].nutrition.kcalMilli, 102700);
  assert.deepEqual(ownerProposal.preview.items.slice(1), photoDraft.document.items.slice(1), "only rice changes");
  await showChangeDetails(review);
  await review.getByTestId("proposal-before").getByText("1 cup cooked · Included").waitFor();
  await review.getByTestId("proposal-after").getByText("0.5 cup cooked · Included").waitFor();
  await review.getByText("Still excluded: Iced tea, Bread roll.").waitFor();
  assert.equal(await review.getByRole("heading", { name: "Vegetable curry", exact: true }).count(), 0);
  assert.deepEqual(await read(draftPath), photoDraft, "the proposed short reply has not changed the saved draft");
  const beforeReference = watch.length;
  await checkOriginal();
  await main.getByText(/Return to Chat to apply or dismiss the edit review/).waitFor();
  assert.ok(await button("Log meal").isDisabled(), "the pending chat review is explained while looking at the photo");
  await button("Back to chat").click();
  await review.getByRole("heading", { name: "Review one change", exact: true }).waitFor();
  assert.equal(watch.length, beforeReference, "opening a reference while a chat review is pending sends nothing");
  const correctedPhotoDraft = await apply(ownerProposal);
  assert.deepEqual(correctedPhotoDraft.document.items.slice(1), photoDraft.document.items.slice(1));
  assert.ok(await composer.evaluate((element) => document.activeElement === element), "chat Apply puts focus back in the composer");
  await you.getByText(ownerNote, { exact: true }).waitFor();
  await you.getByText(replyText, { exact: true }).waitFor();
  assert.equal(await adjusting.count(), 0, "an applied revision no longer inherits the question");
  await assistant.getByText(/Serving spoons, scoops, and ladles vary/).waitFor();
  await assistant.getByText(/updated the portion for .* in the preview/).waitFor();
  assert.equal(await field("Measured quantity").count(), 0, "older questions remain visible but not actionable");
  assert.equal(await preview.getAttribute("src"), selectedUrl, "chat Apply leaves the original photo available");
  await dayUnchanged();

  for (const [i, component] of fixture.components.entries()) {
    const item = row(i + 1);
    await item.getByRole("button", { name: /^Edit item:/ }).click();
    if (i === 0) await item.getByRole("button", { name: "Manual", exact: true }).click();
    await item.getByLabel("Food name", { exact: true }).fill(component.name);
    await item.getByLabel("Portion unit", { exact: true }).fill(component.unit);
    if (i === 0) await item.getByLabel("Quantity", { exact: true }).fill(String(component.quantity));
    for (const [label, key] of [["Calories (kcal)", "kcalMilli"], ["Carbs (g)", "carbsMg"], ["Protein (g)", "proteinMg"], ["Fat (g)", "fatMg"]]) {
      await item.getByLabel(label, { exact: true }).fill(String(component.perUnit[key] / 1000));
    }
  }
  const manualSaved = response(draftPath, "PATCH", 200);
  const sameEditorUrl = page.url();
  await button("Save unlogged draft").click();
  let saved = await (await manualSaved).json();
  await heading("Saved draft totals").waitFor();
  assert.equal(page.url(), sameEditorUrl, "saving in the same editor retains the tab-local conversation and photo");
  assert.equal(saved.document.totals.kcalMilli, 475_000, "manual W0 illustration, not the USDA rice profile");

  await checkOriginal();
  await chatToggle.click();
  await chatHeading.waitFor();
  await you.getByText(ownerNote, { exact: true }).waitFor();
  assert.match(await chatTotals.innerText(), /475 kcal/);
  assert.equal(await composer.evaluate((element) => document.activeElement === element), false,
    "selecting the Chat tool with the mouse does not move focus into the composer");
  const target = field("Saved food");
  const selectAction = async () => {
    if (!await target.isVisible()) await button("Choose action or food").click();
    await field("Action").selectOption("setPortion");
  };
  const selectRice = async () => { await selectAction(); await target.selectOption({ label: "1. Cooked rice" }); };
  const ambiguousNote = "Set rice and chutney to half a cup";
  const ambiguousReply = await requestEdit(ambiguousNote);
  assert.deepEqual(ambiguousReply.request().postDataJSON(), { mode: "conversation", baseRevision: saved.revision, message: ambiguousNote },
    "a new correction uses the new revision, without earlier context or history");
  const ambiguous = await ambiguousReply.json();
  assert.equal(ambiguous.question.code, "choose_item");
  await main.getByTestId("inference-question").getByText(ambiguous.question.message, { exact: true }).waitFor();
  assert.equal(await main.getByTestId("meal-chat-composer").getByText(/^Adjusting /).count(), 0);
  await selectRice();
  assert.equal(await target.inputValue(), saved.document.items[0].id);
  const explicitResponse = await requestEdit("Set rice to half a cup", true);
  assert.deepEqual(explicitResponse.request().postDataJSON(), {
    baseRevision: saved.revision, message: "Set rice to half a cup",
    context: { intent: "setPortion", selectedItemId: saved.document.items[0].id },
  });
  const measuredProposal = await explicitResponse.json();
  assert.deepEqual(measuredProposal.preview.items.slice(1), saved.document.items.slice(1));
  assert.deepEqual(await read(draftPath), saved);
  await showChangeDetails(review);
  await review.getByTestId("proposal-before").getByText("1 cup cooked · Included").waitFor();
  await review.getByTestId("proposal-after").getByText("0.5 cup cooked · Included").waitFor();
  const delta = Object.fromEntries(Object.entries(saved.document.totals).map(([field, amount]) =>
    [field, amount - measuredProposal.preview.totals[field]]));
  assert.deepEqual(delta, fixture.expectedReduction);
  assert.match(await assistant.last().getByTestId("meal-chat-nutrition").innerText(), /375 kcal/);
  await dayUnchanged();
  await visual(review, "06-rice-diff-phone");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await visual(review, "07-rice-diff-desktop");

  const beforeDismiss = writes().length;
  await review.getByRole("button", { name: "Dismiss" }).click();
  await review.waitFor({ state: "hidden" });
  await main.getByText("Review dismissed. The draft is unchanged.").waitFor();
  assert.equal(writes().length, beforeDismiss, "dismissing a proposal issues no write");
  const freshReview = await requestEdit("Set rice to half a cup", true);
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
  await heading("Saved draft totals").waitFor();
  await checkOriginal();
  await button("Back to chat").click();
  await you.getByText(ambiguousNote, { exact: true }).waitFor();
  assert.equal(await main.getByText(/Portion question for/).count(), 0, "a reload preserves messages, not old clarification targets");

  await selectRice();
  await composer.fill("Set rice to half a cup");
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
    captured, page.waitForRequest(chatUrl, { timeout: 12_000 }), button("Send").click(),
  ]);
  assert.equal(lateProposal.decision, "proposal");
  assert.equal(lateProposal.baseRevision, saved.revision, "the late proposal is for the still-current saved revision");
  assert.deepEqual(lateProposal.preview.items[0].portion, { quantity: 0.5, unit: "cup_cooked" });
  assert.ok(lateProposal.proposalToken);
  await main.getByRole("status").getByText("Checking your meal…").waitFor();
  assert.ok(await originalPhoto.isDisabled(), "switching to a reference waits until the in-flight chat request is canceled or finishes");
  assert.ok(await field("Meal name").isEditable(), "manual fields stay usable during a model request");
  assert.ok(await button("Log meal").isDisabled(), "a pending model request cannot log a meal");
  await page.requestGC(); // A live request must retain its composed signal while WebKit is waiting.
  const beforeManualEdit = writes().length;
  const messagesBeforeManualEdit = await conversation.innerText();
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
  assert.equal(await conversation.innerText(), messagesBeforeManualEdit, "editing keeps the conversation but discards a late reply");
  await chatTotals.getByRole("heading", { name: "Last saved draft totals" }).waitFor();
  assert.equal(await heading("Current saved draft totals").count(), 0, "dirty manual fields do not present old totals as current");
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
  const current = await requestEdit("Set rice to half a cup", true);
  const finalProposal = await current.json();
  assert.equal(finalProposal.baseRevision, saved.revision);
  const finalSaved = await apply(finalProposal);
  assert.match(await chatTotals.innerText(), /375 kcal/, "Chat shows the newly saved calories, not the pre-Apply 475 kcal");
  await button("Calculate nutrition").click();
  for (const [label, key] of [["Carbs", "carbsMg"], ["Protein", "proteinMg"], ["Fat", "fatMg"]]) {
    const grams = finalSaved.document.totals[key] / 1000;
    assert.ok((await assistant.last().innerText()).includes(`${label}: ${grams} g`));
  }
  assert.equal(await conversation.getByTestId(/^meal-chat-(you|assistant)$/).count(), 12, "only recent conversation entries are retained");
  await checkOriginal();
  await button("Back to chat").click();
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0],
    "neither review nor conversation is saved to browser storage");
  await dayUnchanged();
  const confirm = response(`${draftPath}/confirm`, "POST", 200);
  assert.ok(!(await field("Keep photo with logged meal").isChecked()), "analyzed photos are not kept by default");
  await button("Log meal").click();
  const receipt = await confirm;
  await assertSameOrigin(receipt, origin);
  assert.deepEqual(receipt.request().postDataJSON(), { expectedRevision: saved.revision + 1 });
  assert.ok(await receipt.request().headerValue("idempotency-key"), "explicit confirmation has a retry-safe key");
  await heading("Lunch tray by hand").waitFor();
  const finalDay = await read(diary);
  assert.equal(finalDay.mealCount, 1);
  assert.deepEqual(finalDay.totals, finalProposal.preview.totals);
  const { mealId } = await receipt.json();
  assert.notEqual((await read(`/meals/${mealId}`)).hasPhoto, true);
  assert.equal((await context.request.get(`${apiBase}/meals/${mealId}/photo`)).status(), 404,
    "analyzing and reviewing the original photo do not retain it with a default Log");
  assert.equal(confirms().length, 1);
  assert.ok(await photoReleased(page, selectedUrl), "confirming the meal releases the original photo URL");
  assert.equal(await review.count() + await preview.count() + await conversation.count(), 0);

  const createFromMeal = async (kind) => {
    const result = await context.request.post(`${apiBase}/meals/${mealId}/${kind}-draft`, {
      headers: { Origin: origin, "X-CSRF-Token": csrfToken }, data: { expectedVersion: 1 },
    });
    assert.equal(result.status(), 201);
    return result.json();
  };
  // Keep Today open in another tab. A smaller real API page makes the discarded correction a continuation row.
  const otherToday = await context.newPage();
  otherToday.setDefaultTimeout(7_000);
  const otherRequests = [];
  const held = Promise.withResolvers(), release = Promise.withResolvers(), delivered = Promise.withResolvers();
  t.after(release.resolve);
  let holdContinuation = false;
  otherToday.on("request", request => { if (request.url().startsWith(`${apiBase}/`)) otherRequests.push(request); });
  await otherToday.route(`${apiBase}/drafts?*`, async route => {
    const url = new URL(route.request().url());
    url.searchParams.set("limit", "1");
    const response = await route.fetch({ url: url.href });
    if (!holdContinuation || !url.searchParams.has("cursor")) return route.fulfill({ response });
    held.resolve();
    await release.promise;
    try { await route.fulfill({ response }); } finally { delivered.resolve(); }
  });
  const wakeToday = async () => {
    await otherToday.bringToFront();
    await otherToday.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("resume"));
    });
  };
  const listReads = () => otherRequests.filter(request => new URL(request.url()).pathname === `${prefix}/api/v1/drafts`);
  const otherDrafts = otherToday.getByRole("group", { name: "Saved drafts" });
  const initialList = otherToday.waitForResponse(r => new URL(r.url()).pathname === `${prefix}/api/v1/drafts`);
  await otherToday.goto(`${base}/?diary=1`);
  assert.deepEqual((await (await initialList).json()).drafts, []);
  await otherToday.getByTestId("confirmed-totals").waitFor();
  assert.equal(listReads().length, 1, "the first day response does not fetch drafts again");
  const correction = await createFromMeal("edit"), repeat = await createFromMeal("repeat");
  await wakeToday();
  await otherDrafts.getByRole("button", { name: "Resume saved drafts (1+)" }).click();
  assert.equal(listReads().length, 2, "a burst of wake events coalesces into one draft-list refresh");
  const moreDrafts = otherDrafts.getByRole("button", { name: "More drafts" });
  await otherToday.route(`${apiBase}/drafts?*cursor=*`, route => route.abort("internetdisconnected"), { times: 1 });
  await moreDrafts.click();
  await otherDrafts.getByRole("button", { name: "Retry more drafts" }).click();
  const otherCorrection = otherDrafts.getByRole("link", { name: "Resume correction: Lunch tray by hand" });
  const otherRepeat = otherDrafts.getByRole("link", { name: "Resume unlogged meal: Lunch tray by hand" });
  await otherCorrection.waitFor();
  await otherRepeat.focus();
  await wakeToday();
  await moreDrafts.waitFor();
  assert.ok(await otherRepeat.evaluate(link => document.activeElement === link), "refresh keeps a surviving link focused");
  holdContinuation = true;
  await moreDrafts.click();
  await held.promise;
  await page.bringToFront();
  await todayLink.click();
  const resume = button("Resume saved drafts (2)");
  const drafts = main.getByRole("group", { name: "Saved drafts" });
  await resume.waitFor();
  await button("Yesterday").click();
  await heading("Yesterday").waitFor();
  assert.equal(await drafts.count(), 0, "a pinned diary day does not offer drafts from a different day");
  await button("Today").click();
  await resume.waitFor();
  assert.equal(await resume.getAttribute("aria-expanded"), "false");
  await resume.press("Enter");
  const correctionLink = drafts.getByRole("link", { name: "Resume correction: Lunch tray by hand" });
  const newLink = drafts.getByRole("link", { name: "Resume unlogged meal: Lunch tray by hand" });
  for (const [link, id] of [[correctionLink, correction.draftId], [newLink, repeat.draftId]]) {
    const href = new URL(await link.getAttribute("href"), origin);
    assert.equal(href.pathname, `${prefix}/add-meal`);
    assert.deepEqual(Object.fromEntries(href.searchParams), { diary: "1", draft: id });
  }
  await noOverflow(main);
  const savedLink = new URL(await correctionLink.getAttribute("href"), origin).href;
  await correctionLink.click();
  await heading("Edit meal").waitFor();
  await button("Discard draft").click();
  await page.getByRole("dialog").getByRole("button", { name: "Discard draft" }).click();
  await heading("Lunch tray by hand").waitFor();
  await page.goto(savedLink);
  await main.getByText(/This entry is unavailable.*removed or expired/).waitFor();
  assert.equal(await field("Meal name").count(), 0, "a discarded link does not silently start a new draft");
  await main.getByRole("link", { name: "Back to Today" }).click();
  await newLink.waitFor();
  assert.equal(await correctionLink.count(), 0);
  assert.deepEqual(await read(diary), finalDay, "resuming or discarding a correction never changes confirmed intake");
  await wakeToday();
  await otherDrafts.getByRole("button", { name: /Hide saved drafts/ }).waitFor({ state: "detached" });
  release.resolve();
  await delivered.promise;
  await otherToday.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await otherCorrection.waitFor({ state: "detached" });
  await otherRepeat.waitFor();
  assert.equal(await otherDrafts.getByRole("button", { name: "More drafts" }).count(), 0, "the old cursor is gone too");
  assert.ok(otherRequests.every(request => request.method() === "GET"), "waking Today never saves or logs anything");
  await otherToday.close();

  // Use a fresh account so error recovery doesn't hit the edit flow's per-minute quota.
  await nav.getByRole("link", { name: "Account" }).click();
  await button("Sign out").click();
  await heading("Sign in with email").waitFor();
  await page.goBack();
  await main.getByText("Sign in to open your private diary.", { exact: true }).waitFor();
  assert.equal(await drafts.count(), 0, "Back after sign-out cannot restore private draft links");
  await nav.getByRole("link", { name: "Account" }).click();
  await heading("Sign in with email").waitFor();
  await context.clearCookies();
  await page.clock.install();
  await page.reload();
  await heading("Sign in with email").waitFor();
  await signIn();
  await heading("Signed in").waitFor();
  await nav.getByRole("link", { name: "Add Meal" }).click();
  await heading("Add Meal").waitFor();
  await field("Meal name").fill("Keep my manual draft");
  await field("Food name").fill("Manual apples");
  const manualCreated = response("/drafts", "POST", 201);
  await button("Save unlogged draft").click();
  const manualDraft = await (await manualCreated).json();
  await page.waitForURL((value) => value.searchParams.get("draft") === manualDraft.draftId);
  await main.getByTestId("draft-totals").getByRole("heading", { name: "Nutrition unknown" }).waitFor();
  await chooseUpload(tray);
  await mode("no-vision");
  const noVision = check();
  const beforeUnavailable = writes().length;
  await button("Analyze photo").click();
  assert.equal((await (await noVision).json()).analyzePhoto.code, "ai_vision_required");
  await main.getByText(/can’t look at photos/).waitFor();
  assert.equal(writes().length, beforeUnavailable, "unavailable photo analysis does not upload");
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
  const previous = await preview.getAttribute("src");
  const keep = field("Keep photo with logged meal");
  await keep.check();
  await chooseUpload(fakePng);
  await main.getByRole("alert").getByText(/isn’t an intact supported photo/).waitFor();
  assert.equal(await preview.getAttribute("src"), previous, "bad bytes do not replace the last working photo");
  assert.ok(!await keep.isChecked(), "a replacement attempt revokes old retention consent");
  assert.ok(await button("Analyze photo").isEnabled());
  assert.equal(await field("Food name").inputValue(), "Manual apples");
  assert.deepEqual(await read(`/drafts/${manualDraft.draftId}`), manualDraft);
  assert.equal(confirms().length, 1);
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);

  await keep.check();
  await chooseUpload(tray);
  await page.waitForFunction(url => document.querySelector('img[alt="Selected meal photo"]')?.src !== url, previous);
  assert.ok(await photoReleased(page, previous));
  assert.ok(!await keep.isChecked(), "a validated replacement cannot inherit old retention consent");
  const stalePhotoUrl = await preview.getAttribute("src");
  const pendingPhoto = response(`/drafts/${manualDraft.draftId}/analyze`, "POST", 200);
  await button("Analyze photo").click();
  assert.equal((await (await pendingPhoto).json()).decision, "proposal");
  await review.getByRole("button", { name: "Apply to draft" }).waitFor();
  const beforePhotoInvalidation = writes().length;
  const activeReview = await review.innerText();
  await chooseUpload([]);
  await uploadInput.dispatchEvent("cancel");
  assert.equal(await preview.getAttribute("src"), stalePhotoUrl);
  assert.equal(await review.innerText(), activeReview);
  const broken = { ...tray, buffer: Buffer.from(tray.buffer) };
  broken.buffer[broken.buffer.indexOf("IDAT") + 4] = 0; // Intact PNG container, unreadable image data.
  await chooseUpload(broken);
  await main.getByRole("alert").getByText(/previous photo is still selected/).waitFor();
  assert.equal(await preview.getAttribute("src"), stalePhotoUrl);
  assert.equal(await review.innerText(), activeReview, "a corrupt replacement preserves the signed review");
  assert.ok(await button("Apply to draft").isEnabled());
  assert.ok(!await photoReleased(page, stalePhotoUrl));
  await chatToggle.click();
  await chatTotals.getByRole("heading", { name: "Estimated subtotal · 1 of 4 foods" }).waitFor();
  await main.getByText(/Apply or dismiss the photo review before changing the meal name/).waitFor();
  for (const label of ["Meal name", "Eaten date", "Eaten time"]) assert.ok(!await field(label).isEditable());
  await button("Return to photo review").click();
  assert.equal(await review.innerText(), activeReview);
  const oldApply = await button("Apply to draft").elementHandle();
  await page.clock.fastForward(15 * 60_000 + 1);
  await main.getByRole("alert").getByText(/Photo review expired.*saved draft hasn’t changed/).waitFor();
  assert.ok(await button("Log meal").isDisabled());
  await oldApply.evaluate(element => element.click());
  await button("Keep saved version").click();
  await chatToggle.click();
  await field("Meal name").fill("Unapplied manual edit");
  await main.getByText("Save your manual edits to an unlogged draft before asking for a correction.").waitFor();
  assert.ok(await button("Log meal").isEnabled(), "only an explicit choice releases the expired review guard");
  await originalPhoto.click();
  await review.getByText("Photo review · Out of date · Read-only", { exact: true }).waitFor();
  await review.getByRole("heading", { name: "Vegetable curry", exact: true }).waitFor();
  assert.equal(await review.getByRole("button", { name: "Apply to draft" }).count(), 0);
  assert.equal(await preview.getAttribute("src"), stalePhotoUrl);
  assert.equal(writes().length, beforePhotoInvalidation, "bad replacements and expiry neither save nor replay a photo review");
  assert.deepEqual(await read(`/drafts/${manualDraft.draftId}`), manualDraft);

  const continuePhoto = main.getByRole("link", { name: "Continue to meal photos" });
  await page.goto(`${base}/account?next=%2Fsample`);
  await heading("Photo and edit privacy").waitFor();
  assert.equal(await continuePhoto.count(), 0, "unknown sign-in destinations aren't accepted");
  await page.goto(`${base}/account?next=meal-photo`);
  await continuePhoto.click();
  await heading("Add from a photo").waitFor();
  await upload.waitFor();
  assert.ok(await photoReleased(page, stalePhotoUrl), "leaving the editor releases its selected photo URL");
  assert.equal(await preview.count(), 0);
  await chooseUpload(tray);
  const beforeReload = await preview.getAttribute("src");
  await page.reload();
  await heading("Add from a photo").waitFor();
  assert.ok(await photoReleased(page, beforeReload), "a browser reload releases the selected photo URL");
  assert.equal(await preview.count() + await review.count() + await conversation.count(), 0, "browser reload does not restore the workspace");
  assert.equal(await composer.count(), 0, "chat history is not restored on a fresh editor or reload");

  await assert.rejects(access(join(control, "rejected-request")), { code: "ENOENT" }, "fixture accepted W4's schemas and profile");
  assert.deepEqual(errors, []);
});

test("meal chat answers from and revises an unapplied photo without writing", { timeout: 65_000 }, async (t) => {
  const control = process.env.W5_FIXTURE_CONTROL;
  assert.ok(control, "Set W5_FIXTURE_CONTROL to the isolated fake Ollama control directory");
  const mode = (value) => writeFile(join(control, "mode"), value);
  await mode("meal-chat");
  t.after(() => mode("ready"));
  const { app, prefix, browser, getCode } = await connectToLocalServices(t, {
    appVariable: "W5_URL", mailVariable: "W5_MAILPIT_URL", temp: join(control, "browser-scratch"),
  });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "en-US", timezoneId: "UTC" });
  const page = await context.newPage();
  page.setDefaultTimeout(9_000);
  const base = `${app.origin}${prefix}`;
  const apiBase = `${base}/api/v1`;
  const main = page.getByRole("main");
  const button = (name) => main.getByRole("button", { name, exact: true });
  const field = (name) => main.getByLabel(name, { exact: true });
  const response = (path, method, status) => apiResponse(page, app, prefix, path, method, status);
  const read = async (path) => {
    const result = await context.request.get(`${apiBase}${path}`);
    assert.ok(result.ok(), `Expected successful GET ${path.split("?")[0]}: ${result.status()}`);
    return result.json();
  };
  const requests = [];
  page.on("request", (request) => {
    if (request.url().startsWith(`${apiBase}/`)) requests.push({ method: request.method(), url: request.url() });
  });
  const original = button("Review original photo");
  const chatToggle = button("Chat about this meal");
  const send = button("Send");
  const composer = field("Meal message");
  const review = main.getByTestId("proposal-review");
  const totals = main.getByTestId("chat-draft-totals");
  const replies = main.getByTestId("meal-chat-assistant");
  const draftWrites = () => requests.filter(({ method, url }) => method !== "GET" && url.includes("/api/v1/drafts") &&
    !/\/(?:analyze|(?:meal-)?chat)$/.test(url));
  const readOnly = async (text) => {
    const before = requests.length;
    await composer.fill(text);
    await composer.press("Enter");
    await main.getByTestId("meal-chat-you").last().getByText(text, { exact: true }).waitFor();
    await replies.last().getByTestId("meal-chat-nutrition").waitFor();
    assert.equal(requests.length, before, `Read-only "${text}" must not even probe model availability`);
    return replies.last();
  };

  await page.goto(`${base}/account?next=meal-photo`);
  const address = `${randomUUID()}@example.test`;
  await field("Email address").fill(address);
  await button("Request email code").click();
  await field("Six-digit code").fill((await getCode(address)).code);
  await button("Verify and sign in").click();
  await page.waitForURL((value) => value.pathname === `${prefix}/add-meal`);
  await field("Meal photo file").setInputFiles({
    name: "synthetic-rice.png", mimeType: "image/png", buffer: await syntheticTray(page),
  });
  // Still exercise real photo analysis while advertising a separate unavailable edit route.
  await page.route(`${apiBase}/inference/availability`, async (route) => {
    const result = await route.fetch();
    const availability = await result.json();
    await route.fulfill({ response: result, json: { ...availability,
      proposeEdit: { ...availability.proposeEdit, available: false, code: "ai_unavailable" } } });
  }, { times: 1 });
  const created = response("/drafts", "POST", 201);
  const analyzed = page.waitForResponse((result) => result.url().endsWith("/analyze") && result.status() === 200);
  await button("Analyze photo").click();
  const empty = await (await created).json();
  const firstPhoto = await (await analyzed).json();
  const path = `/drafts/${empty.draftId}`;
  const photoId = firstPhoto.preview.items[0].id;
  const riceName = "Rice, white, long-grain, regular, enriched, cooked";
  assert.equal(firstPhoto.preview.items[0].name, riceName);
  assert.equal(firstPhoto.preview.items[0].portion.quantity, 160);
  assert.deepEqual((await read(path)).document.items, []);
  assert.equal(new URL(page.url()).searchParams.has("draft"), false, "analysis alone does not publish an empty parent");
  assert.deepEqual((await read("/drafts")).drafts, []);
  await review.getByRole("heading", { name: "Rice plate" }).waitFor();
  const firstTotals = review.getByTestId("projected-totals");
  await firstTotals.getByRole("heading", { name: "Projected draft total" }).waitFor();
  await assertFacts(firstTotals, "summary", ["208 kcal", "45.1 g", "4.3 g", "0.4 g"]);
  const photoUrl = await main.getByRole("img", { name: "Selected meal photo" }).getAttribute("src");
  await mode("offline");
  await chatToggle.click();
  await totals.getByRole("heading", { name: "Working photo preview totals" }).waitFor();
  await totals.getByText("208 kcal", { exact: true }).waitFor();
  assert.equal(await main.getByRole("heading", { name: "Saved draft totals", exact: true }).count(), 0,
    "an empty saved draft has no nutrition card with misleading zeros");
  await main.getByText(/local model isn’t reachable/i).waitFor();
  await button("Chat model · Photo model unavailable").waitFor();
  assert.equal(await composer.getAttribute("enterkeyhint"), "send");
  assert.equal(await field("Action").count(), 0);

  const exact = "Give me the food break down";
  const beforeInfo = requests.length;
  await composer.fill(exact);
  await composer.press("Shift+Enter");
  assert.equal(await composer.inputValue(), `${exact}\n`, "Shift+Enter creates a newline, not a turn");
  assert.equal(await replies.count(), 0);
  assert.equal(await composer.evaluate((textarea) => {
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const allowed = textarea.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", bubbles: true, cancelable: true, isComposing: true,
    }));
    textarea.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    return allowed;
  }), true, "an IME-confirming Enter is not intercepted");
  assert.equal(await replies.count(), 0, "confirming composed text does not send");
  await composer.fill(exact);
  await composer.press("Enter");
  await main.getByTestId("meal-chat-you").getByText(exact, { exact: true }).waitFor();
  const rice = replies.last().getByTestId("meal-chat-included-food");
  await rice.getByText(`${riceName} · 160 g estimated`, { exact: true }).waitFor();
  await rice.getByText("Calories: 208 kcal · Carbs: 45.12 g · Protein: 4.304 g · Fat: 0.448 g", { exact: true }).waitFor();
  await replies.last().getByText("Total · Calories: 208 kcal · Carbs: 45.12 g · Protein: 4.304 g · Fat: 0.448 g", { exact: true }).waitFor();
  await replies.last().getByText("Bread roll · 1 piece", { exact: true }).waitFor();
  await replies.last().getByText("Includes photo estimates. Not applied or logged.", { exact: true }).waitFor();
  await composer.press("Enter");
  assert.equal(await replies.count(), 1, "an empty repeat does not submit");
  await composer.fill("what about macros?");
  assert.equal(await composer.evaluate((textarea) => textarea.dispatchEvent(new InputEvent("beforeinput", {
    inputType: "insertLineBreak", bubbles: true, cancelable: true,
  }))), false, "a soft-keyboard line-break signal takes the same submit path");
  await main.getByTestId("meal-chat-you").getByText("what about macros?", { exact: true }).waitFor();
  await replies.nth(1).getByText(/Calories: 208 kcal/).first().waitFor();
  assert.equal(requests.length, beforeInfo, "both informational turns work without a model call or draft write");

  await original.click();
  await review.getByRole("button", { name: "Dismiss" }).click();
  await button("Back to chat").click();
  await totals.getByRole("heading", { name: "Original photo review totals" }).waitFor();
  const reference = await readOnly("What did the photo find?");
  await reference.getByText(/Estimated · Read-only.*not the current saved draft/).waitFor();
  await composer.fill("Set the rice to 120 g");
  assert.ok(await send.isDisabled(), "a dismissed photo is readable but not editable");
  await main.getByText(/Analyze the photo again or add and save a food/).waitFor();
  await mode("meal-chat");
  const reachable = response("/inference/availability", "GET", 200);
  await button("Check local model again").click();
  assert.equal((await (await reachable).json()).proposeEdit.available, true);
  await original.click();
  const reanalyzed = response(`${path}/analyze`, "POST", 200);
  await button("Analyze photo again").click();
  const photo = await (await reanalyzed).json();
  assert.notEqual(photo.proposalToken, firstPhoto.proposalToken);
  assert.notEqual(photo.preview.items[0].id, photoId);
  await review.getByRole("button", { name: "Apply to draft" }).waitFor();
  await chatToggle.click();
  await totals.getByRole("heading", { name: "Working photo preview totals" }).waitFor();

  const request = async (text, source, context, { click = false, status = 200, retry = false } = {}) => {
    if (!retry) await composer.fill(text);
    const received = response(`${path}/${context ? "chat" : "meal-chat"}`, "POST", status);
    if (click) await send.click();
    else await composer.press("Enter");
    const result = await received;
    await assertSameOrigin(result, app.origin);
    assert.equal(result.request().headers()["x-nomnomcam-expected-local-model"], "qwen3-vl:2b-instruct",
      "the photo's local model, not an arbitrary Chat profile, must process both natural and scoped corrections");
    assert.deepEqual(result.request().postDataJSON(), {
      baseRevision: empty.revision, message: text, ...(context ? { context } : { mode: "conversation" }),
      sourceProposal: { document: source.document, proposalToken: source.proposalToken },
    }, "the exact server-authored edit input and proof are the only staged context");
    return result.json();
  };
  const first = await request("I only ate 120 g of the rice.", photo, undefined, { click: true });
  assert.equal(first.preview.items[0].id, photo.preview.items[0].id, "the preview keeps its row identity");
  await showChangeDetails(review);
  await review.getByTestId("proposal-before").getByText("160 g · Included").waitFor();
  await review.getByTestId("proposal-after").getByText("120 g · Included").waitFor();
  await totals.getByText("156 kcal", { exact: true }).waitFor();
  assert.equal(requests.filter(({ url }) => /\/(?:meal-)?chat$/.test(url)).length, 1, "click Send issues one correction");
  const clarified = await request("It was two serving spoons of rice, not a cup.", first);
  assert.equal(clarified.question.code, "need_portion");
  await review.getByTestId("proposal-after").getByText("120 g · Included").waitFor();
  const current = await readOnly("What about macros?");
  await current.getByText("Calories: 156 kcal · Carbs: 33.84 g · Protein: 3.228 g · Fat: 0.336 g", { exact: true }).waitFor();
  assert.ok(await button("Review this amount").isEnabled(), "the prior preview and clarification survive a read-only turn");
  const followup = "Actually, make that 100 g.";
  const contextRow = { selectedItemId: first.preview.items[0].id };
  await page.route(`${apiBase}${path}/chat`, (route) => route.fulfill({ status: 503, json: { code: "ai_busy" } }), { times: 1 });
  assert.equal((await request(followup, first, contextRow, { status: 503 })).code, "ai_busy");
  await main.getByRole("alert").getByText(/The local model is busy/).waitFor();
  await main.getByText("Your message is still here. Send again when you’re ready.").waitFor();
  assert.equal(await composer.inputValue(), followup, "a transient failure retains the unsent correction and its context");
  await review.getByTestId("proposal-after").getByText("120 g · Included").waitFor();
  assert.equal(requests.filter(({ url }) => /\/(?:meal-)?chat$/.test(url)).length, 3, "a transient failure does not retry by itself");
  const last = await request(followup, first, contextRow, { retry: true });
  await showChangeDetails(review);
  await review.getByTestId("proposal-before").getByText("120 g · Included").waitFor();
  await review.getByTestId("proposal-after").getByText("100 g · Included").waitFor();
  await totals.getByText("130 kcal", { exact: true }).waitFor();
  await replies.last().getByText("Total · Calories: 130 kcal · Carbs: 28.2 g · Protein: 2.69 g · Fat: 0.28 g", { exact: true }).waitFor();
  assert.equal(await button("Apply to draft").count(), 1, "only the latest working proposal is actionable");
  assert.ok(await button("Log meal").isDisabled());
  assert.deepEqual(await read(path), empty, "multiple working previews leave the persisted draft untouched");
  assert.deepEqual(draftWrites(), [{ method: "POST", url: `${apiBase}/drafts` }], "only Analyze created the empty draft");

  await original.click();
  await review.getByText("Photo review · Revised in Chat · Read-only").waitFor();
  await review.getByText(/160 g estimated · Included/).waitFor();
  assert.equal(await button("Apply to draft").count(), 0, "the unchanged original cannot overwrite the latest preview");
  assert.equal(await main.getByRole("img", { name: "Selected meal photo" }).getAttribute("src"), photoUrl);
  await button("Back to chat").click();
  const applied = response(path, "PATCH", 200);
  await button("Apply to draft").click();
  const saved = await applied;
  assert.deepEqual(saved.request().postDataJSON(), {
    expectedRevision: empty.revision, document: last.document, proposalToken: last.proposalToken,
  });
  assert.deepEqual((await saved.json()).document, last.preview);
  await totals.getByRole("heading", { name: "Current saved draft totals" }).waitFor();
  await page.waitForURL(url => url.searchParams.get("draft") === empty.draftId);
  assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), { diary: "1", draft: empty.draftId });
  assert.equal(await main.getByRole("img", { name: "Selected meal photo" }).getAttribute("src"), photoUrl,
    "publishing the resume link must not remount the working editor");
  const savedTime = await field("Eaten time").inputValue();
  assert.deepEqual(draftWrites().map(({ method }) => method), ["POST", "PATCH"], "Apply saves but does not confirm");
  assert.equal((await read(`/diary?date=${empty.document.diaryDate}`)).mealCount, 0);

  await original.click();
  await button("Clear photo").click();
  assert.ok(await photoReleased(page, photoUrl));
  await chatToggle.click();
  assert.equal(await original.count(), 0);
  assert.equal(await replies.getByText("Original photo review totals").count(), 0);
  await button("Meal photo").click();
  await field("Meal photo file").setInputFiles({ name: "new.png", mimeType: "image/png", buffer: await syntheticTray(page) });
  await field("Keep photo with logged meal").check();
  await chatToggle.click();
  await composer.fill("An unsent correction");
  await field("Meal name").fill("Unsaved title");
  await field("Eaten time").fill(savedTime === "14:23" ? "12:34" : "14:23");
  const beforeReload = requests.length;
  const reloaded = response(path, "GET", 200);
  await page.reload();
  assert.deepEqual((await (await reloaded).json()).document, last.preview);
  const checkSavedFoods = async () => {
    await main.getByTestId("draft-item-1").getByText(/100 g · Included/).waitFor();
    const lastRow = main.getByTestId("draft-item-2");
    await lastRow.getByText(/1 piece · Excluded/).waitFor();
    const row = await lastRow.boundingBox();
    assert.ok(row.y >= 0 && row.y + row.height <= page.viewportSize().height, "the saved portions are visible without scrolling");
  };
  await checkSavedFoods();
  assert.equal(await field("Meal name").inputValue(), last.preview.title);
  assert.equal(await field("Eaten date").inputValue(), last.preview.diaryDate);
  assert.equal(await field("Eaten time").inputValue(), savedTime);
  assert.equal(await main.getByRole("img", { name: "Selected meal photo" }).count(), 0);
  assert.equal(await field("Keep photo with logged meal").count(), 0);
  await chatToggle.click();
  await totals.getByRole("heading", { name: "Current saved draft totals" }).waitFor();
  assert.equal(await composer.inputValue(), "");
  assert.equal(await replies.count() + await original.count(), 0, "leaving the editor keeps only the saved draft");
  assert.deepEqual(requests.slice(beforeReload), [
    { method: "GET", url: `${apiBase}/auth/session` }, { method: "GET", url: `${apiBase}${path}` },
  ], "a real reload restores only the saved draft, without another model check, analysis or write");
  assert.equal((await read(`/diary?date=${empty.document.diaryDate}`)).mealCount, 0);
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Today" }).click();
  const resume = main.getByRole("link", { name: `Resume unlogged meal: ${last.preview.title}` });
  await resume.waitFor();
  await page.goBack();
  await main.getByTestId("draft-item-1").getByText(/100 g · Included/).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("draft"), empty.draftId);
  await page.goForward();
  await resume.click();
  await checkSavedFoods();
  assert.deepEqual(draftWrites().map(({ method }) => method), ["POST", "PATCH"]);
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  await assert.rejects(access(join(control, "rejected-request")), { code: "ENOENT" });
  workspaceFixtureCookies = await context.cookies(`${apiBase}/auth/session`);
});

test("floating meal chat moves and resizes without changing the signed conversation", { timeout: 65_000 }, async (t) => {
  const cookies = workspaceFixtureCookies;
  workspaceFixtureCookies = undefined;
  await verifyChatWorkspace(t, cookies);
});

test("meal conversation copies turns and reviews sourced ranch calories without writing", { timeout: 100_000 }, async (t) => {
  const control = process.env.W5_FIXTURE_CONTROL;
  assert.ok(control, "Use only a disposable W5 test account and synthetic photo");
  await writeFile(join(control, "ranch-generations"), "");
  await writeFile(join(control, "mode"), "ranch-chat");
  t.after(() => writeFile(join(control, "mode"), "ready"));
  const { app, prefix, browser, engine, getCode } = await connectToLocalServices(t, {
    appVariable: "W5_URL", mailVariable: "W5_MAILPIT_URL", temp: join(control, "browser-scratch"),
  });
  const context = await browser.newContext({ viewport: { width: 320, height: 760 }, colorScheme: "dark", locale: "en-US", timezoneId: "America/Los_Angeles" });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const base = `${app.origin}${prefix}`, api = `${base}/api/v1`;
  const main = page.getByRole("main"), log = main.getByRole("log", { name: "Recent meal conversation" });
  const button = (name, root = main) => root.getByRole("button", { name, exact: true });
  const field = (name) => main.getByLabel(name, { exact: true });
  const composer = field("Meal message"), answers = log.getByTestId("meal-chat-assistant"), users = log.getByTestId("meal-chat-you");
  const result = (suffix, status = 200) => page.waitForResponse((r) => r.url().startsWith(`${api}/drafts`) &&
    r.url().endsWith(suffix) && r.request().method() !== "GET").then(async (r) => {
    assert.equal(r.status(), status, `${suffix}: ${r.status()}`); return r;
  });
  const received = [], errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => { if (r.url().startsWith(`${api}/`)) received.push(r); });
  const read = async (path) => { const r = await context.request.get(`${api}${path}`); assert.ok(r.ok()); return r.json(); };
  const mutations = () => received.filter((r) => r.method() === "PATCH" || r.url().endsWith("/confirm"));
  const source = (reply) => ({ document: reply.document, proposalToken: reply.proposalToken });
  const screenshot = async (name, fromQuestion = false) => {
    if (process.env.W5_VISUALS !== "1" || process.env.CI) return;
    const dir = fileURLToPath(new URL("../../../artifacts/meal-chat-ui/", import.meta.url));
    await mkdir(dir, { recursive: true });
    const position = await log.evaluate((e) => e.scrollTop);
    if (fromQuestion) await users.last().evaluate((turn) => {
      const thread = turn.closest("[role=log]");
      thread.scrollTop += turn.getBoundingClientRect().top - thread.getBoundingClientRect().top - 8;
    });
    await main.getByTestId("draft-tools").evaluate((e) => e.scrollIntoView({ block: "start" }));
    await page.screenshot({ path: join(dir, `${engine}-${name}.png`), animations: "disabled" });
    if (fromQuestion) await log.evaluate((e, y) => { e.scrollTop = y; }, position);
  };
  await page.goto(`${base}/account?next=meal-photo`);
  const email = `${randomUUID()}@example.test`;
  await field("Email address").fill(email);
  await button("Request email code").click();
  await field("Six-digit code").fill((await getCode(email)).code);
  await button("Verify and sign in").click();
  await page.waitForURL((u) => u.pathname === `${prefix}/add-meal`);
  await field("Meal photo file").setInputFiles({ name: "synthetic-tray.png", mimeType: "image/png", buffer: await syntheticTray(page) });
  const [created, analyzed] = await Promise.all([result("/drafts", 201), result("/analyze"), button("Analyze photo").click()]);
  mealChatFixtureCookies = await context.cookies(`${api}/auth/session`);
  const draft = await created.json(), photo = await analyzed.json(), path = `/drafts/${draft.draftId}`;
  const photoUrl = await main.getByRole("img", { name: "Selected meal photo" }).getAttribute("src");
  await button("Chat about this meal").click();
  await main.getByRole("heading", { name: "Meal chat", exact: true }).waitFor();
  const originalHeight = (await composer.boundingBox()).height;
  await composer.fill("A first line\nSecond line\nThird line\nFourth line");
  await page.waitForFunction(([e, h]) => e.offsetHeight > h, [await composer.elementHandle(), originalHeight]);
  await page.setViewportSize({ width: 320, height: 420 });
  await main.getByTestId("meal-chat-composer").scrollIntoViewIfNeeded();
  const [shortInput, shortSend] = await Promise.all([composer.boundingBox(), button("Send").boundingBox()]);
  assert.ok(shortInput.y >= 0 && shortSend.y + shortSend.height <= 420 && await composer.evaluate((e) => e === document.activeElement),
    "the focused multiline composer and Send remain reachable in a keyboard-sized viewport");
  await page.setViewportSize({ width: 320, height: 760 });
  const correction = "The white sipping sauce is ranch.";
  await composer.fill(correction);
  const [correctionReply] = await Promise.all([result("/meal-chat"), composer.press("Enter")]);
  assert.deepEqual(correctionReply.request().postDataJSON(), { mode: "conversation", baseRevision: draft.revision, message: correction, sourceProposal: source(photo) });
  const edit = await correctionReply.json();
  assert.equal(edit.decision, "proposal");
  const ranch = edit.preview.items.find((i) => /ranch/i.test(i.name));
  assert.ok(ranch && ranch.nutrition.kcalMilli === null, "identifying the dressing does not invent its serving");
  await answers.last().getByText(`I’ve changed the food to ${ranch.name} in the preview.`, { exact: true }).waitFor();
  const offer = main.getByRole("group", { name: `Portion for ${ranch.name}`, exact: true });
  const estimate = button("Use estimated 1 tbsp (15 g), about 64.5 kcal", offer);
  await estimate.waitFor();
  await offer.getByText(/USDA.*fdc-173592/).waitFor();
  await offer.getByText(/Generic regular ranch.*not verified restaurant nutrition/).waitFor();
  assert.equal(edit.portionSuggestion.itemId, ranch.id);
  assert.equal(edit.portionSuggestion.canEstimatePortion, true);
  await button("Change amount", offer).click();
  const adjusted = offer.getByLabel(`Amount eaten for ${ranch.name}`, { exact: true });
  assert.equal(await adjusted.inputValue(), "");
  await adjusted.fill("2");
  assert.ok(await button("Use reference in preview", offer).isEnabled());
  await button("Leave unknown", offer).click();
  await offer.getByText(/Amount left unknown/).waitFor();
  assert.equal(await adjusted.count(), 0);
  assert.equal(received.filter(r => r.url().endsWith("/nutrition-review")).length, 0,
    "the replacement offers its own serving; declining or editing locally needs no lookup");
  assert.equal(mutations().length, 0);
  await button("Review amount", offer).click();
  const userTurn = users.first(), firstAssistant = answers.first();
  await assertReadable(userTurn.getByText(correction, { exact: true }), "dark");
  for (const turn of [userTurn, firstAssistant]) {
    const clock = turn.getByTestId("meal-chat-time");
    const local = await clock.evaluate((e) => new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(e.dateTime)));
    assert.equal(await clock.textContent(), local, "each turn is labeled with the device's local time");
  }
  assert.ok((await userTurn.boundingBox()).x > (await firstAssistant.boundingBox()).x, "you are on the right, the notebook is on the left");
  const copyUser = button("Copy your message", userTurn);
  if (engine === "chromium") {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.origin });
    await copyUser.click();
    await userTurn.getByText("Message copied.").waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), correction);
    await composer.focus();
    await composer.press("Control+v");
    assert.equal(await composer.inputValue(), correction, "normal text paste into the composer is not intercepted by photo intake");
  } else assert.equal(await paste(composer, { text: correction }), false);
  const writes = await page.evaluateHandle(() => {
    const state = { texts: [], deny: true };
    state.clipboard = {
      writeText: async (s) => { if (state.deny) throw new DOMException("Denied", "NotAllowedError"); state.texts.push(s); },
    };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: state.clipboard });
    return state;
  });
  await copyUser.click();
  await userTurn.getByText(/Couldn’t copy.*Select the message text/).waitFor();
  assert.deepEqual(await writes.evaluate((s) => s.texts), []);
  await writes.evaluate((s) => { s.deny = false; });
  await copyUser.click();
  assert.deepEqual(await writes.evaluate((s) => s.texts), [correction]);
  await page.evaluate(() => { Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }); });
  await copyUser.click();
  await userTurn.getByText(/Couldn’t copy.*Select the message text/).waitFor();
  assert.deepEqual(await writes.evaluate((s) => s.texts), [correction], "missing clipboard is not reported as a successful copy");
  await writes.evaluate((s) => { Object.defineProperty(navigator, "clipboard", { configurable: true, value: s.clipboard }); });
  const hypothetical = "What if I didn’t eat the rice?";
  const gate = Promise.withResolvers(), arrived = Promise.withResolvers();
  t.after(gate.resolve);
  await page.route(`${api}${path}/meal-chat`, async (route) => { arrived.resolve(); await gate.promise; await route.continue(); }, { times: 1 });
  await composer.fill(hypothetical);
  const pending = result("/meal-chat");
  await button("Send").click();
  await arrived.promise;
  await copyUser.focus();
  await log.evaluate((e) => { e.scrollTop = 0; });
  assert.ok(await log.evaluate((e) => e.scrollHeight > e.clientHeight && e.scrollTop < 10));
  gate.resolve();
  const discussed = await pending, info = await discussed.json();
  assert.deepEqual(discussed.request().postDataJSON(), { mode: "conversation", baseRevision: draft.revision, message: hypothetical, sourceProposal: source(edit) });
  assert.equal(info.decision, "answer", "a hypothetical reaches semantic interpretation without excluding rice");
  assert.equal(info.proposalToken, null);
  await answers.last().getByText(info.answer.message, { exact: true }).waitFor();
  assert.equal(await main.getByTestId("meal-chat-composer").getByText(/^Adjusting /).count(), 0,
    "a question about rice does not leave the previous ranch edit as an implicit amount target");
  assert.ok(await copyUser.evaluate((e) => e === document.activeElement), "async responses do not steal focus");
  assert.ok(await log.evaluate((e) => e.scrollHeight > e.clientHeight && e.scrollTop < 10), "reading older turns is not interrupted");
  const comparison = "Why might ranch add more calories than soy sauce to this rice?";
  const atTail = (thread) => thread.scrollHeight - thread.scrollTop - thread.clientHeight < 26;
  await composer.fill(comparison);
  // Reach the current tail immediately before Enter appends a turn, without waiting for a scroll event.
  await composer.evaluate((input, thread) => input.addEventListener("keydown", () => { thread.scrollTop = thread.scrollHeight; },
    { capture: true, once: true }), await log.elementHandle());
  const [explained] = await Promise.all([result("/meal-chat"), composer.press("Enter")]);
  const explanation = await explained.json();
  assert.deepEqual(explained.request().postDataJSON(), { mode: "conversation", baseRevision: draft.revision, message: comparison, sourceProposal: source(edit) });
  assert.deepEqual(explanation.answer, { itemId: null,
    message: "Ranch often gets its creamy body from oil or dairy; soy sauce is usually water-based. Which preparation did you use?" });
  assert.equal(explanation.decision, "answer");
  assert.ok([explanation.proposalToken, explanation.document, explanation.preview, explanation.proposal].every((v) => v === null));
  await answers.last().getByText(explanation.answer.message, { exact: true }).waitFor();
  await page.waitForFunction(atTail, await log.elementHandle());
  await noOverflow(main);
  await main.getByTestId("draft-tools").evaluate((e) => e.scrollIntoView({ block: "start" }));
  const sendAtPhone = await button("Send").boundingBox();
  assert.ok(sendAtPhone.y >= 0 && sendAtPhone.y + sendAtPhone.height <= 760, "the composer and Send fit with the active conversation at 320px");
  await screenshot("320-dark", true);

  // Choose a hosted Chat model without a real connection. Catalog lookup below must never use it.
  await page.route(`${api}/account/copilot`, async route => {
    const response = await route.fetch();
    assert.ok(response.ok());
    return route.fulfill({ response, json: { ...await response.json(), status: "connected", canDisconnect: true } });
  });
  await page.route(`${api}/account/copilot/models`, (route) => route.fulfill({ json: { source: "personal", models: [
    { id: "fixture-text", name: "Synthetic text", supportsVision: false, supportsCompletion: true, reasoningEfforts: [] },
  ] } }));
  const settings = main.getByRole("group", { name: "Chat model settings" });
  await settings.getByRole("button", { name: /^Chat model/ }).click();
  await button("My Copilot", settings).click();
  await field("Chat GitHub model").selectOption("fixture-text");
  await settings.getByRole("button", { name: /^Chat model/ }).click();
  const beforeEstimate = received.length;
  const [assumedReply] = await Promise.all([result("/nutrition-review"), estimate.click()]);
  const assumed = await assumedReply.json();
  assert.deepEqual(assumedReply.request().postDataJSON(), { baseRevision: draft.revision, sourceProposal: source(edit),
    choices: [{ itemId: ranch.id, foodId: "fdc-173592", foodVersion: 1, useEstimatedPortion: true }] });
  assert.equal(Object.keys(assumedReply.request().headers()).some(key => key.startsWith("x-nomnomcam-")), false);
  assert.ok(assumed.proposalToken && assumed.proposalToken !== edit.proposalToken);
  const assumedRanch = assumed.preview.items.find(row => row.id === ranch.id);
  assert.deepEqual(assumedRanch.portion, { quantity: 1, unit: "tbsp" });
  assert.deepEqual(assumedRanch.origins.portion, { kind: "estimated", pinned: false });
  assert.equal(assumedRanch.weightMg, 15000);
  assert.equal(assumedRanch.nutrition.kcalMilli, 64500);
  assert.equal(assumed.preview.totals.kcalMilli, 298500);
  assert.deepEqual(assumed.preview.items.filter(row => row.id !== ranch.id), edit.preview.items.filter(row => row.id !== ranch.id));
  await answers.last().getByText(/ranch.*1 tbsp estimated/).waitFor();
  await button("Adjust reference or amount", answers.last()).click();
  const actualAmount = answers.last().getByLabel(`Amount eaten for ${assumedRanch.name}`, { exact: true });
  assert.equal(await actualAmount.inputValue(), "", "an estimated portion is not a reported amount");
  await answers.last().getByText("Current portion: 1 tbsp (estimated).", { exact: true }).waitFor();
  assert.equal(await answers.last().getByLabel(`Unit for ${assumedRanch.name}`, { exact: true }).inputValue(), "tbsp");
  const useActual = button("Use reference in preview", answers.last());
  assert.ok(await useActual.isDisabled());
  await actualAmount.fill("2");
  assert.ok(await useActual.isEnabled());
  await button("Dismiss", main.getByTestId("proposal-review")).click();
  await estimate.waitFor();
  assert.equal(received.length, beforeEstimate + 1, "an estimated serving uses one private review; returning to unknown sends nothing");
  assert.equal(mutations().length, 0);
  assert.deepEqual(await read(path), draft);
  const lookupStart = received.length, phrase = "calculate the nutrition and calories";
  await composer.fill(phrase);
  const [looked] = await Promise.all([result("/nutrition-review"), composer.press("Enter")]);
  const lookup = await looked.json();
  assert.deepEqual(looked.request().postDataJSON(), { baseRevision: draft.revision, sourceProposal: source(edit) });
  assert.equal(lookup.knownSubtotal.kcalMilli, 234000);
  assert.equal(lookup.unresolvedCount, 1);
  const options = lookup.resolutions.find((r) => r.itemId === ranch.id);
  const regular = options.candidates.find((c) => c.food.foodId === options.suggestedFoodId) ??
    options.candidates.find((c) => /regular/i.test(c.food.name));
  assert.ok(regular && options.candidates.length > 1);
  assert.equal(regular.standardNutrition.kcalMilli, 64500);
  const ask = answers.last();
  await ask.getByText(/Known subtotal from 1 food with complete nutrition/).waitFor();
  const known = ask.getByTestId("reply-nutrition-summary");
  await known.getByRole("heading", { name: "Estimated subtotal · 1 of 2 foods" }).waitFor();
  await known.getByTestId("summary-kcalMilli").getByText("234 kcal", { exact: true }).waitFor();
  await page.waitForFunction(atTail, await log.elementHandle());
  const reference = ask.getByLabel(`Reference for ${ranch.name}`, { exact: true });
  const alternative = options.candidates.find((c) => c.food.foodId !== regular.food.foodId);
  await reference.selectOption(alternative.food.foodId);
  await ask.getByText(`${alternative.food.source.publisher} · ${alternative.food.source.dataset} · ${alternative.food.foodId} v${alternative.food.version}`, { exact: true }).waitFor();
  assert.ok((await ask.innerText()).includes(`Calories: ${alternative.standardNutrition.kcalMilli / 1000} kcal`), "an alternative has its own real reference values");
  await reference.selectOption(regular.food.foodId);
  await ask.getByText(/Reference only: 1 .*15 g.*Not an eaten amount/).waitFor();
  await ask.getByText(/64.5 kcal.*Carbs:.*Protein:.*Fat:/).waitFor();
  await button("Copy assistant message", ask).click();
  let copied = await writes.evaluate((s) => s.texts.at(-1));
  assert.ok(copied.includes(regular.food.source.dataset) && copied.includes("64.5 kcal") && copied.includes("Known subtotal from 1 food"));
  assert.ok(!copied.includes(edit.proposalToken) && !copied.includes(draft.draftId));
  await button("Change amount", ask).click();
  const amount = ask.getByLabel(`Amount eaten for ${ranch.name}`, { exact: true });
  assert.equal(await amount.inputValue(), "", "a spoon reference is not assumed to be the portion eaten");
  await amount.fill("2");
  await ask.getByLabel(`Unit for ${ranch.name}`, { exact: true }).selectOption(regular.standardPortion.unit);
  const [chosen] = await Promise.all([result("/nutrition-review"), button("Use reference in preview", ask).click()]);
  const final = await chosen.json(), continuation = lookup.proposalToken ? lookup : edit;
  assert.deepEqual(chosen.request().postDataJSON(), { baseRevision: draft.revision, sourceProposal: source(continuation),
    choices: [{ itemId: ranch.id, foodId: regular.food.foodId, foodVersion: regular.food.version, portion: { quantity: 2, unit: regular.standardPortion.unit } }] });
  const serving = final.preview.items.find((i) => i.id === ranch.id);
  assert.equal(serving.nutrition.kcalMilli, 129000);
  assert.deepEqual(serving.origins.portion, { kind: "manual", pinned: true });
  assert.equal(serving.food.foodId, regular.food.foodId);
  assert.equal(final.unresolvedCount, 0);
  assert.deepEqual(final.preview.totals, { kcalMilli: 363000, carbsMg: 52530, proteinMg: 5238, fatMg: 13854 });
  await button("Adjust reference or amount", answers.last()).click();
  assert.equal(await answers.last().getByLabel(`Amount eaten for ${serving.name}`, { exact: true }).inputValue(), "2",
    "a compatible reported portion remains editable");
  assert.deepEqual(received.slice(lookupStart).map((r) => [r.method(), new URL(r.url()).pathname.split("/").at(-1),
    Object.keys(r.headers()).some((h) => h.startsWith("x-nomnomcam-"))]), [["POST", "nutrition-review", false], ["POST", "nutrition-review", false]]);
  const instant = received.length;
  await button("Calculate nutrition").click();
  await answers.last().getByText("Total · Calories: 363 kcal · Carbs: 52.53 g · Protein: 5.238 g · Fat: 13.854 g", { exact: true }).waitFor();
  assert.equal(received.length, instant, "a complete signed breakdown needs neither catalog nor model");
  await button("Copy assistant message", answers.last()).click();
  copied = await writes.evaluate((s) => s.texts.at(-1));
  for (const [label, key, unit] of [["Calories", "kcalMilli", "kcal"], ["Protein", "proteinMg", "g"], ["Fat", "fatMg", "g"], ["Carbs", "carbsMg", "g"]])
    assert.ok(copied.includes(`${label}: ${serving.nutrition[key] / 1000} ${unit}`), `copied breakdown includes the server's ${label}`);
  assert.ok(!copied.includes(final.proposalToken));
  assert.deepEqual(await read(path), draft);
  assert.equal(mutations().length, 0);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await assertAppearance(page, "System", "light");
  await assertReadable(answers.last().getByText(/^Total · Calories:/), "light");
  await noOverflow(main);
  await screenshot("desktop-light", true);
  await screenshot("desktop-nutrition");
  await composer.fill("Unsent note");
  await button("New chat").click();
  await main.getByText(/New chat started.*unchanged/).waitFor();
  assert.equal(await users.count() + await answers.count(), 0);
  assert.equal(await composer.inputValue(), "Unsent note");
  assert.equal(await main.getByRole("img", { name: "Selected meal photo" }).getAttribute("src"), photoUrl);
  assert.ok(await button("Apply to draft").isEnabled());
  assert.equal(received.length, instant);
  await button("Review original photo").click();
  await main.getByTestId("proposal-review").getByRole("heading", { name: "White dipping sauce" }).waitFor();
  await button("Back to chat").click();
  const patch = result(path);
  await button("Apply to draft").click();
  const applied = await patch;
  assert.deepEqual(applied.request().postDataJSON(), { expectedRevision: draft.revision, ...source(final) });
  assert.deepEqual((await read(path)).document, final.preview);
  assert.equal((await read(`/diary?date=${draft.document.diaryDate}`)).mealCount, 0);
  assert.deepEqual(mutations().map((r) => r.method()), ["PATCH"]);
  assert.equal(await readFile(join(control, "ranch-generations"), "utf8"), "photo\ndialogue\ndialogue\ndialogue\n",
    "one completion per conversational question/correction, none for reference lookup, selection, breakdown or Apply");
  assert.deepEqual(errors, []);
});

async function showChangeDetails(review) {
  const details = review.getByRole("button", { name: "Change details" });
  if (await details.getAttribute("aria-pressed") !== "true") await details.click();
}

async function assertContrast(action) {
  const ratio = await action.evaluate((element) => {
    const color = (css) => css.match(/[\d.]+/g).map(Number);
    const luminance = (channels) => {
      const [r, g, b] = channels.map((channel) => {
        const s = channel / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const layers = [];
    for (let node = element; node; node = node.parentElement) {
      layers.unshift(color(getComputedStyle(node).backgroundColor));
    }
    const background = luminance(layers.reduce((base, [r, g, b, alpha = 1]) =>
      [r, g, b].map((channel, i) => alpha * channel + (1 - alpha) * base[i]), [255, 255, 255]));
    const text = luminance(color(getComputedStyle(element.firstElementChild).color));
    return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
  });
  assert.ok(ratio >= 4.5, `photo action contrast must be at least 4.5:1, got ${ratio.toFixed(2)}`);
}

async function assertFacts(scope, prefix, values, ranges = []) {
  for (const [i, key] of ["kcalMilli", "carbsMg", "proteinMg", "fatMg"].entries()) {
    const fact = scope.getByTestId(`${prefix}-${key}`);
    await fact.getByText(["Calories", "Carbs", "Protein", "Fat"][i], { exact: true }).waitFor();
    await fact.getByText(values[i], { exact: true }).waitFor();
    if (ranges[i]) await fact.getByText(ranges[i], { exact: true }).waitFor();
  }
}

test("initial photo macros distinguish estimated and catalog nutrition from an unresolved sauce", { timeout: 65_000 }, async (t) => {
  const control = process.env.W5_FIXTURE_CONTROL;
  assert.ok(control);
  const mode = (value) => writeFile(join(control, "mode"), value);
  await mode("photo-macros");
  t.after(() => mode("ready"));
  const { app, prefix, browser, engine, getCode } = await connectToLocalServices(t, {
    appVariable: "W5_URL", mailVariable: "W5_MAILPIT_URL", temp: join(control, "browser-scratch"),
  });
  const context = await browser.newContext({ viewport: { width: 320, height: 760 }, colorScheme: "dark", locale: "en-US", timezoneId: "UTC" });
  const page = await context.newPage();
  await page.clock.install();
  page.setDefaultTimeout(9_000);
  const base = `${app.origin}${prefix}`, apiBase = `${base}/api/v1`;
  const main = page.getByRole("main");
  const field = (name) => main.getByLabel(name, { exact: true });
  const button = (name) => main.getByRole("button", { name, exact: true });
  const response = (path, method, status) => apiResponse(page, app, prefix, path, method, status);
  const read = async (path) => {
    const result = await context.request.get(`${apiBase}${path}`);
    assert.ok(result.ok(), `Expected successful GET ${path.split("?")[0]}: ${result.status()}`);
    return result.json();
  };
  if (mealChatFixtureCookies) {
    await context.addCookies(mealChatFixtureCookies);
    mealChatFixtureCookies = undefined;
    await page.goto(`${base}/add-meal?diary=1`);
  } else {
    await page.goto(`${base}/account?next=meal-photo`);
    const address = `${randomUUID()}@example.test`;
    await field("Email address").fill(address);
    await button("Request email code").click();
    await field("Six-digit code").fill((await getCode(address)).code);
    await button("Verify and sign in").click();
    await page.waitForURL((value) => value.pathname === `${prefix}/add-meal`);
  }
  const requests = [];
  page.on("request", (request) => {
    if (request.url().startsWith(`${apiBase}/`) && request.method() !== "GET")
      requests.push(`${request.method()} ${request.url().slice(apiBase.length)}`);
  });
  const image = { name: "synthetic-dinner.png", mimeType: "image/png", buffer: await syntheticTray(page) };
  await field("Meal photo file").setInputFiles(image);
  const diary = `/diary?date=${await field("Eaten date").inputValue()}`;
  const created = response("/drafts", "POST", 201);
  const analyzed = page.waitForResponse((result) => result.url().endsWith("/analyze") && result.request().method() === "POST");
  await button("Analyze photo").click();
  const stub = await (await created).json();
  const path = `/drafts/${stub.draftId}`;
  const result = await analyzed;
  assert.equal(result.status(), 200, "the release API must accept the four-nutrient vision reply");
  const proposal = await result.json();
  assert.equal(proposal.decision, "proposal");
  const [chicken, potato, sauce] = proposal.preview.items;
  const keys = ["kcalMilli", "carbsMg", "proteinMg", "fatMg"];
  const origins = (row) => keys.map((key) => row.origins[key].kind);
  assert.deepEqual(origins(chicken), Array(4).fill("estimated"));
  assert.deepEqual(origins(potato), Array(4).fill("catalog"));
  assert.equal(potato.food.foodId, "fdc-169768");
  assert.deepEqual(keys.map((key) => potato.nutrition[key]), [127200, 15960, 2364, 6012]);
  assert.deepEqual(keys.map((key) => sauce.nutrition[key]), [null, null, null, null]);
  const coverage = proposal.preview.nutritionCoverage;
  assert.equal(coverage.coveredCount, 2);
  assert.deepEqual(coverage.missingNames, ["Sauce"]);
  assert.deepEqual(keys.map((key) => coverage.subtotal[key]), [327200, 21960, 32364, 14012]);
  assert.equal((await read(diary)).mealCount, 0);
  assert.deepEqual(await read(path), stub);
  assert.deepEqual(requests, ["POST /drafts", `POST ${path}/analyze`], "no nutrition re-query, saved foods, edit, or confirmation");

  const review = main.getByTestId("proposal-review");
  const summary = review.getByTestId("projected-totals");
  const food = (name) => review.getByTestId("photo-food-row").filter({ has: page.getByRole("heading", { name, exact: true }) });
  const values = ["327 kcal", "22 g", "32.4 g", "14 g"];
  const ranges = ["287–367 kcal", "19–25 g", "24.4–40.4 g", "11–17 g"];
  const partial = async (scope) => {
    await scope.getByRole("heading", { name: "Estimated subtotal · 2 of 3 foods", exact: true }).waitFor();
    await assertFacts(scope, "summary", values, ranges);
    await scope.getByText(/Not counted: Sauce\./).waitFor();
  };
  const rough = food(chicken.name);
  await rough.getByText(/grilled · 150 g estimated/).waitFor();
  await rough.getByText("AI estimate", { exact: true }).waitFor();
  await assertFacts(rough, "food", ["200 kcal", "6 g", "30 g", "8 g"], ["160–240 kcal", "3–9 g", "22–38 g", "5–11 g"]);
  const reference = food(potato.name);
  await reference.getByText(/120 g estimated/).waitFor();
  await reference.getByText(/USDA.*Catalog nutrition/i).waitFor();
  await assertFacts(reference, "food", ["127.2 kcal", "16 g", "2.4 g", "6 g"]);
  assert.equal(await reference.getByText("AI estimate", { exact: true }).count(), 0);
  const unresolved = food("Sauce");
  await unresolved.getByText(/30 g estimated/).waitFor();
  await unresolved.getByText("Nutrition unknown · Not in subtotal", { exact: true }).waitFor();
  assert.equal(await unresolved.getByTestId(/^food-/).count(), 0, "an unknown is not a group of zero values");
  await partial(summary);
  const next = summary.getByText(/Not counted: Sauce\..*in Chat/);
  await next.waitFor();
  const visibleInFirstView = async (locator) => {
    const box = await locator.boundingBox(), view = page.viewportSize();
    assert.ok(box && box.x >= 0 && box.x + box.width <= view.width && box.y >= 0 && box.y + box.height <= view.height,
      `${locator} must fit on first review: ${JSON.stringify({ box, view })}`);
  };
  const capture = async (name) => {
    if (engine !== "chromium" || process.env.W5_VISUALS !== "1" || process.env.CI) return;
    const directory = fileURLToPath(new URL("../../../artifacts/w5-visuals/chromium/", import.meta.url));
    await mkdir(directory, { recursive: true });
    await page.screenshot({ path: join(directory, `08-initial-photo-macros-${name}.png`), animations: "disabled" });
  };
  await noOverflow(main);
  await capture("320-dark");
  await visibleInFirstView(summary);
  await visibleInFirstView(rough.getByTestId("food-kcalMilli").getByText("200 kcal", { exact: true }));
  await assertReadable(next, "dark");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(() => getComputedStyle(document.documentElement).colorScheme === "light");
  await review.evaluate((element) => element.scrollIntoView({ block: "start" }));
  await noOverflow(main);
  const [statsBox, rowBox] = await Promise.all([summary.boundingBox(), rough.boundingBox()]);
  assert.ok(statsBox.x >= rowBox.x + rowBox.width, "the desktop subtotal is alongside the foods");
  await visibleInFirstView(summary);
  await assertReadable(next, "light");
  await capture("desktop-light");
  assert.ok(await button("Log meal").isDisabled());

  const compact = main.getByTestId("chat-draft-totals");
  await button("Chat about this meal").click();
  await partial(compact);
  assert.ok(await field("Meal message").isEditable());
  await field("Meal message").fill("What about macros?");
  await field("Meal message").press("Enter");
  const reply = main.getByTestId("meal-chat-assistant").last();
  await partial(reply.getByTestId("reply-nutrition-summary"));
  const roughReply = reply.getByTestId("meal-chat-included-food").filter({ hasText: chicken.name });
  await roughReply.getByText("AI estimate", { exact: true }).waitFor();
  await assertFacts(roughReply, "food", ["200 kcal", "6 g", "30 g", "8 g"], ["160–240 kcal", "3–9 g", "22–38 g", "5–11 g"]);
  const sourcedReply = reply.getByTestId("meal-chat-included-food").filter({ hasText: potato.name });
  await sourcedReply.getByText(/USDA.*Catalog nutrition/i).waitFor();
  await assertFacts(sourcedReply, "food", ["127.2 kcal", "16 g", "2.4 g", "6 g"]);
  const clipboard = await page.evaluateHandle(() => {
    const prior = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const state = { text: "", restore() { if (prior) Object.defineProperty(navigator, "clipboard", prior); else delete navigator.clipboard; } };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (s) => { state.text = s; } } });
    return state;
  });
  await reply.getByRole("button", { name: "Copy assistant message" }).click();
  await reply.getByText("Message copied.").waitFor();
  const plain = await clipboard.evaluate((s) => s.text);
  for (const part of ["AI estimate", "Calories: 200 kcal (160–240 kcal)", "Estimated subtotal · 2 of 3 foods",
    "Calories: 327 kcal (287–367 kcal)", "Not counted: Sauce.", potato.food.source.publisher, "Nutrition unknown · Not in subtotal"])
    assert.ok(plain.includes(part), `copied photo breakdown retains ${part}`);
  assert.ok(!plain.includes(proposal.proposalToken));
  await clipboard.evaluate((s) => s.restore());
  await clipboard.dispose();
  assert.deepEqual(requests, ["POST /drafts", `POST ${path}/analyze`], "reading and copying server-projected rough nutrition runs no model or write");
  const why = "Why are the sauce macros unknown?";
  await field("Meal message").fill(why);
  const asked = response(`${path}/meal-chat`, "POST", 200);
  await field("Meal message").press("Enter");
  const discussed = await asked;
  assert.deepEqual(discussed.request().postDataJSON(), { mode: "conversation", baseRevision: stub.revision, message: why,
    sourceProposal: { document: proposal.document, proposalToken: proposal.proposalToken } });
  const info = await discussed.json();
  assert.equal(info.decision, "answer");
  assert.equal(info.answer.itemId, sauce.id);
  assert.equal(info.proposalToken, null);
  await reply.getByText(info.answer.message, { exact: true }).waitFor();
  await partial(compact);
  assert.deepEqual(await read(path), stub, "discussion of the signed photo does not apply its estimates");
  await button("Review original photo").click();
  const patched = response(path, "PATCH", 200);
  await button("Apply to draft").click();
  const applied = await (await patched).json();
  assert.deepEqual(applied.document, proposal.preview);
  assert.deepEqual(origins(applied.document.items[0]), Array(4).fill("estimated"));
  await partial(compact);
  await partial(main.getByTestId("draft-totals"));
  await main.getByTestId("draft-item-1").getByText("AI estimate", { exact: true }).waitFor();
  assert.ok(!(await button("Log meal").isDisabled()), "a missing reference does not block a deliberate Log");
  assert.ok(requests.every((entry) => !entry.endsWith("/confirm")), "Apply does not log the mixed plate");
  await field("Meal name").fill("Dinner with vegetables");
  const savedName = response(path, "PATCH", 200);
  await button("Save unlogged draft").click();
  const renamed = await (await savedName).json();
  assert.deepEqual(renamed.document.items, applied.document.items, "editing the title must not reauthor AI nutrition as manual");
  await partial(main.getByTestId("draft-totals"));
  await button("Review original photo").click();
  await partial(summary);
  assert.equal(await button("Apply to draft").count(), 0);
  await button("Back to chat").click();
  const wording = "Exclude the sauce";
  // Exercise both omitted and explicitly excluded rows without spending more fixture generations.
  // The restored message below requests the only real, redeemable proof.
  for (const omitted of [true, false]) {
    const removeSauce = items => omitted ? items.slice(0, 2) : items.map((row, i) => i === 2 ? { ...row, included: false } : row);
    await page.route(`${apiBase}${path}/meal-chat`, route => route.fulfill({ json: {
      schemaVersion: "edit-proposal.v1", decision: "proposal", baseRevision: renamed.revision,
      proposal: { operations: [{ kind: omitted ? "removeItem" : "exclude", itemId: sauce.id }] },
      document: { ...proposal.document, title: renamed.document.title, items: removeSauce(proposal.document.items) },
      preview: { ...renamed.document, items: removeSauce(renamed.document.items), totals: renamed.document.knownSubtotal,
        knownSubtotal: undefined, nutritionCoverage: undefined },
      proposalToken: "browser-expiry-only",
    } }), { times: 1 });
    await field("Meal message").fill(wording);
    await button("Send").click();
    const apply = await button("Apply to draft").elementHandle();
    assert.ok(await button("Log meal").isDisabled());
    for (const label of ["Meal name", "Eaten date", "Eaten time"]) assert.ok(!await field(label).isEditable());
    const beforeExpiry = requests.length;
    if (omitted) {
      await page.clock.setSystemTime(await page.evaluate(() => Date.now() + 15 * 60_000 + 1));
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    } else {
      await field("Meal message").fill("A newer unsent message");
      await page.clock.fastForward(15 * 60_000 + 1);
    }
    await main.getByRole("alert").getByText(/Correction expired\. Sauce is still included\./).waitFor();
    assert.ok(await button("Log meal").isDisabled(), "an expired exclusion must not unlock the original meal");
    assert.equal(await button("Apply to draft").count(), 0);
    await apply.evaluate(element => element.click());
    if (omitted) {
      await button("Keep saved version").click();
      assert.ok(await button("Log meal").isEnabled());
    } else {
      assert.ok(await button("Restore wording").isDisabled());
      assert.equal(await field("Meal message").inputValue(), "A newer unsent message");
      await field("Meal message").fill("");
      await button("Restore wording").click();
      await main.getByText(/Wording restored, not sent/).waitFor();
      assert.equal(await field("Meal message").inputValue(), wording);
      assert.ok(await button("Log meal").isDisabled(), "unsent wording is not an accepted correction");
    }
    assert.equal(requests.length, beforeExpiry, "expiry and resolution cannot submit, Apply or replay a proof");
    assert.deepEqual(await read(path), renamed);
    assert.equal((await read(diary)).mealCount, 0);
  }
  const edited = response(`${path}/meal-chat`, "POST", 200);
  await button("Send").click();
  const fresh = await edited;
  assert.deepEqual(fresh.request().postDataJSON(), { baseRevision: renamed.revision, mode: "conversation", message: wording });
  const correction = await fresh.json();
  assert.equal(correction.decision, "proposal");
  const revised = reply.getByTestId("reply-nutrition-summary");
  await revised.getByRole("heading", { name: "Proposed total", exact: true }).waitFor();
  await assertFacts(revised, "summary", values, ranges);
  await revised.getByText(/Includes 1 AI estimate/).waitFor();
  assert.deepEqual(await read(path), renamed);
  const saved = response(path, "PATCH", 200);
  await button("Apply to draft").click();
  const ready = await (await saved).json();
  assert.equal(ready.document.items[2].included, false);
  assert.deepEqual(origins(ready.document.items[0]), Array(4).fill("estimated"));
  assert.equal((await read(diary)).mealCount, 0);
  assert.ok(requests.every((entry) => !entry.endsWith("/confirm")));
  const confirmed = response(`${path}/confirm`, "POST", 200);
  await button("Log meal").click();
  await confirmed;
  await main.getByText("150 g · AI estimate", { exact: true }).waitFor();
  assert.equal((await read(diary)).mealCount, 1);
  assert.equal(requests.filter((entry) => entry.endsWith("/confirm")).length, 1);

  await mode("unresolved-photo");
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Add Meal" }).click();
  await field("Meal photo file").setInputFiles(image);
  const unknownCreated = response("/drafts", "POST", 201);
  await button("Analyze photo").click();
  const unknownPath = `/drafts/${(await (await unknownCreated).json()).draftId}`;
  await summary.getByRole("heading", { name: "Nutrition unknown" }).waitFor();
  await summary.getByText(/Not counted: Sauce\..*in Chat/).waitFor();
  assert.equal(await summary.getByTestId(/^summary-/).count(), 0, "no covered food means no four-number panel");
  assert.equal((await read(diary)).mealCount, 1);
  assert.ok(await button("Log meal").isDisabled(), "the photo still needs Apply or dismissal");
  const unknownSaved = response(unknownPath, "PATCH", 200);
  await button("Apply to draft").click();
  const unknownDraft = await (await unknownSaved).json();
  const keep = field("Keep photo with logged meal");
  assert.equal(await keep.isChecked(), false);
  await keep.check();
  assert.equal((await read(diary)).mealCount, 1, "Apply and choosing to keep the photo do not log");
  const unknownLog = response(`${unknownPath}/confirm`, "POST", 200);
  await button("Log meal").click();
  const upload = await unknownLog;
  assert.match(await upload.request().headerValue("content-type"), /^multipart\/form-data; boundary=/);
  assert.ok(await upload.request().headerValue("idempotency-key"));
  const logged = await read(`/meals/${(await upload.json()).mealId}`);
  assert.equal(logged.hasPhoto, true);
  assert.deepEqual(logged.document, unknownDraft.document);
  assert.ok(logged.document.items.some((row) => row.included && row.name === "Sauce"));
  assert.deepEqual(keys.map((key) => logged.document.knownSubtotal[key]), [null, null, null, null]);
  const detail = main.getByTestId("meal-totals");
  await detail.getByRole("heading", { name: "Nutrition unknown" }).waitFor();
  assert.equal(await detail.getByText("Unknown", { exact: true }).count(), 4);
  const partialDay = await read(diary);
  assert.equal(partialDay.mealCount, 2);
  assert.deepEqual(partialDay.knownSubtotal, ready.document.totals);
  assert.deepEqual(keys.map((key) => partialDay.totals[key]), [null, null, null, null]);

  // An older pre-analysis draft may lack the optional nutrition projections.
  const { csrfToken } = await read("/auth/session");
  const unit = { quantity: 1, unit: "portion" };
  const legacy = await context.request.post(`${apiBase}/drafts`, {
    headers: { Origin: app.origin, "X-CSRF-Token": csrfToken }, data: {
      title: "Synthetic manual plate", eatenAtUtc: stub.document.eatenAtUtc, diaryDate: stub.document.diaryDate, items: [
        { name: "Label serving", portion: unit, included: true,
          manualPerUnit: { kcalMilli: 94000, carbsMg: 23500, proteinMg: 0, fatMg: 0 } },
        { name: "Unidentified side", portion: unit, included: true },
        { name: "Not eaten", portion: unit, included: false },
      ],
    },
  });
  assert.equal(legacy.status(), 201);
  const { draftId } = await legacy.json();
  await page.route(`${apiBase}/drafts/${draftId}`, async (route) => {
    const result = await route.fetch();
    const body = await result.json();
    delete body.document.nutritionCoverage;
    delete body.document.knownSubtotal;
    await route.fulfill({ response: result, json: body });
  }, { times: 1 });
  const beforeLegacy = requests.length;
  await page.goto(`${base}/add-meal?diary=1&draft=${draftId}`);
  const oldSaved = main.getByTestId("draft-totals");
  await oldSaved.getByRole("heading", { name: "Known subtotal · 1 of 2 foods" }).waitFor();
  await assertFacts(oldSaved, "summary", ["94 kcal", "23.5 g", "0 g", "0 g"]);
  await oldSaved.getByText(/Not counted: Unidentified side\./).waitFor();
  await button("Chat about this meal").click();
  await assertFacts(compact, "summary", ["94 kcal", "23.5 g", "0 g", "0 g"]);
  assert.deepEqual(requests.slice(beforeLegacy), [], "the pre-analysis saved subtotal needs no inference or writes");
  await button("Close chat").click();
  const unmeasured = main.getByTestId("draft-item-2");
  await button("Edit item: Unidentified side").click();
  await unmeasured.getByRole("button", { name: "Amount not measured" }).click();
  await unmeasured.getByText(/Amount unknown\. You can log it this way/).waitFor();
  const manualLog = response(`/drafts/${draftId}/confirm`, "POST", 200);
  await button("Log meal").click();
  const manualMeal = await read(`/meals/${(await (await manualLog).json()).mealId}`);
  const side = manualMeal.document.items[1];
  assert.equal(side.name, "Unidentified side");
  assert.equal(side.included, true);
  assert.deepEqual(side.portion, { quantity: 1, unit: "unspecified" });
  assert.equal(side.weightMg, null);
  assert.deepEqual(keys.map((key) => side.nutrition[key]), [null, null, null, null]);
  assert.deepEqual(manualMeal.document.knownSubtotal, { kcalMilli: 94000, carbsMg: 23500, proteinMg: 0, fatMg: 0 });
  await main.getByText("amount unknown", { exact: true }).waitFor();
  const excludedOnly = await context.request.post(`${apiBase}/drafts`, {
    headers: { Origin: app.origin, "X-CSRF-Token": csrfToken }, data: {
      title: "Not eaten", eatenAtUtc: stub.document.eatenAtUtc, diaryDate: stub.document.diaryDate,
      items: [{ name: "Skipped side", portion: unit, included: false, manualPerUnit: { kcalMilli: 94000, carbsMg: 23500, proteinMg: 0, fatMg: 0 } }],
    },
  });
  assert.equal(excludedOnly.status(), 201);
  await page.goto(`${base}/add-meal?diary=1&draft=${(await excludedOnly.json()).draftId}`);
  await button("Chat about this meal").click();
  await compact.getByRole("heading", { name: "No included foods" }).waitFor();
  assert.equal(await compact.getByTestId(/^summary-/).count(), 0, "an excluded-only draft does not claim even zero known calories");
});

async function paste(target, { file, text }) {
  return target.evaluate((element, payload) => {
    const clipboardData = new DataTransfer();
    if (payload.text) clipboardData.setData("text/plain", payload.text);
    if (payload.file) {
      const { name, mimeType, base64 } = payload.file;
      const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
      clipboardData.items.add(new File([bytes], name, { type: mimeType }));
    }
    return !element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  }, { text, file: file && { name: file.name, mimeType: file.mimeType, base64: file.buffer.toString("base64") } });
}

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
