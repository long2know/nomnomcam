import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertVisibleFocus } from "./browser-helpers.mjs";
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
  const chatHeading = heading("Chat about this meal");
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
      bounds.width >= 44 && bounds.height >= 44, "the capture and chat actions fit the first phone view as touch targets");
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
  const manualTools = await main.getByTestId("draft-tools").boundingBox();
  assert.ok(manualName.y < manualTools.y && manualName.y + manualName.height < 760,
    "the real manual form is first and usable without scrolling on a phone");
  await todayLink.click();
  await main.getByRole("link", { name: "Add from photo" }).click();
  await upload.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("entry"), "photo");
  assert.equal(new URL(page.url()).searchParams.get("diary"), "1");
  assert.equal(await field("Meal name").inputValue(), "");
  assert.equal(pickerOpened, 0, "entering capture never opens the file or camera chooser");
  page.off("filechooser", countPicker);
  assert.deepEqual(watch.slice(beforeShortcuts).filter(({ path }) => /\/(?:drafts|inference)(?:\/|$)/.test(path)), [],
    "opening either editor does not start a draft or probe the model");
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
  await main.getByText(/Only Analyze sends the photo/).waitFor();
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
  await main.getByRole("alert").getByText(/larger than 10 MB/).waitFor();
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
  await button("Use a photo").click();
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
  await main.getByText(/Choose JPEG, PNG or WebP/).waitFor();
  assert.equal(await preview.count(), 0);
  assert.ok(await paste(pasteArea, { file: { ...tray, buffer: Buffer.from("not PNG bytes") } }));
  await main.getByText(/didn’t contain a valid JPEG, PNG or WebP/).waitFor();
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
  await review.getByText("stewed · 1 cup estimated · Included · Nutrition unknown", { exact: true }).waitFor();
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
  await main.getByText("Apply or dismiss the photo review before sending a chat correction.").waitFor();
  assert.equal(await button("Send").count(), 0, "an unapplied photo review cannot be sent to chat");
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
    await review.getByRole("heading", { name: "Original projected draft total", exact: true }).waitFor();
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
  await main.getByText(/uses your saved draft and note for the edit, not the photo/).waitFor();
  await chatTotals.getByText("Unknown", { exact: true }).first().waitFor();
  await main.getByText(/choose a catalog match or enter nutrition by hand/).waitFor();
  assert.equal(await field("Action").count(), 0, "the chat composer does not require choosing an action");
  assert.ok(!watch.some(({ path }) => path.endsWith("/chat")), "the automatic handoff sends nothing");
  await visual(main.getByTestId("draft-tools"), "04-chat-handoff-phone");

  const requestEdit = async (text) => {
    await composer.fill(text);
    const pending = response(`${draftPath}/chat`, "POST", 200);
    await button("Send").click();
    return pending;
  };
  const ownerNote = "It was two serving spoons of rice, not a cup.";
  const spoonResponse = await requestEdit(ownerNote);
  await assertSameOrigin(spoonResponse, origin);
  assert.deepEqual(spoonResponse.request().postDataJSON(), { baseRevision: photoDraft.revision, message: ownerNote },
    "plain chat sends only the note and revision, with no intent, row, or image");
  const spoon = await spoonResponse.json();
  assert.equal(spoon.decision, "clarification");
  assert.equal(spoon.question.code, "need_portion");
  assert.equal(spoon.question.itemId, photoDraft.document.items[0].id);
  assert.equal(spoon.preview, null);
  await you.getByText(ownerNote, { exact: true }).waitFor();
  await you.getByText("You", { exact: true }).waitFor();
  await assistant.last().getByText("Assistant", { exact: true }).waitFor();
  await assistant.getByText(/Serving spoons, scoops, and ladles vary/).waitFor();
  await main.getByText(`Portion question for ${photoDraft.document.items[0].name}`, { exact: false }).waitFor();
  assert.equal(await field("Measured quantity").inputValue(), "1", "current quantity is offered, not a spoon conversion");
  assert.equal(await field("Measured unit").inputValue(), "cup_cooked");
  assert.ok(await button("Review this amount").isEnabled(), "the measured fallback is still available");
  assert.deepEqual(await read(draftPath), photoDraft);
  await dayUnchanged();
  await noOverflow(main);
  await visual(main.getByTestId("draft-tools"), "05-chat-question-phone");
  const shortReply = await requestEdit("half a cup");
  await assertSameOrigin(shortReply, origin);
  assert.deepEqual(shortReply.request().postDataJSON(), {
    baseRevision: photoDraft.revision, message: "half a cup", context: { selectedItemId: photoDraft.document.items[0].id },
  }, "a bare portion addresses only the live question, with no rewritten note, earlier messages, or photo");
  const ownerProposal = await shortReply.json();
  assert.deepEqual(ownerProposal.preview.items.slice(1), photoDraft.document.items.slice(1), "only rice changes");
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
  await you.getByText("half a cup", { exact: true }).waitFor();
  await assistant.getByText(/Serving spoons, scoops, and ladles vary/).waitFor();
  await assistant.getByText("Proposed one change for review.", { exact: true }).waitFor();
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
  assert.deepEqual(ambiguousReply.request().postDataJSON(), { baseRevision: saved.revision, message: ambiguousNote },
    "a new correction uses the new revision, without earlier context or history");
  const ambiguous = await ambiguousReply.json();
  assert.equal(ambiguous.question.code, "choose_item");
  await main.getByTestId("inference-question").getByText(ambiguous.question.message, { exact: true }).waitFor();
  await selectRice();
  assert.equal(await target.inputValue(), saved.document.items[0].id);
  const explicitResponse = await requestEdit("Set rice to half a cup");
  assert.deepEqual(explicitResponse.request().postDataJSON(), {
    baseRevision: saved.revision, message: "Set rice to half a cup",
    context: { intent: "setPortion", selectedItemId: saved.document.items[0].id },
  });
  const measuredProposal = await explicitResponse.json();
  assert.deepEqual(measuredProposal.preview.items.slice(1), saved.document.items.slice(1));
  assert.deepEqual(await read(draftPath), saved);
  await review.getByTestId("proposal-before").getByText("1 cup cooked · Included").waitFor();
  await review.getByTestId("proposal-after").getByText("0.5 cup cooked · Included").waitFor();
  const delta = Object.fromEntries(Object.entries(saved.document.totals).map(([field, amount]) =>
    [field, amount - measuredProposal.preview.totals[field]]));
  assert.deepEqual(delta, fixture.expectedReduction);
  assert.match(await review.getByTestId("projected-totals").innerText(), /375 kcal/);
  await dayUnchanged();
  await visual(review, "06-rice-diff-phone");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await visual(review, "07-rice-diff-desktop");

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
  await main.getByRole("status").getByText("Checking the requested edit…").waitFor();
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
  assert.equal(await chatTotals.count(), 0, "dirty manual fields do not present old totals as current");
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
  const finalSaved = await apply(finalProposal);
  assert.match(await chatTotals.innerText(), /375 kcal/, "Chat shows the newly saved calories, not the pre-Apply 475 kcal");
  for (const key of ["carbsMg", "proteinMg", "fatMg"]) {
    const grams = finalSaved.document.totals[key] / 1000;
    await chatTotals.getByTestId(`summary-${key}`).getByText(`${grams} g`, { exact: true }).waitFor();
  }
  assert.equal(await conversation.locator("[data-testid^='meal-chat-']").count(), 12, "only recent conversation entries are retained");
  await checkOriginal();
  await button("Back to chat").click();
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0],
    "neither review nor conversation is saved to browser storage");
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
  assert.ok(await photoReleased(page, selectedUrl), "confirming the meal releases the original photo URL");
  assert.equal(await review.count() + await preview.count() + await conversation.count(), 0);

  // Use a fresh account so error recovery doesn't hit the edit flow's per-minute quota.
  await nav.getByRole("link", { name: "Account" }).click();
  await button("Sign out").click();
  await heading("Sign in with email").waitFor();
  await context.clearCookies();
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
  await heading("Saved draft totals").waitFor();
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
  await chooseUpload(fakePng);
  const unsupported = response(`/drafts/${manualDraft.draftId}/analyze`, "POST", 415);
  await button("Analyze photo").click();
  assert.equal((await (await unsupported).json()).code, "unsupported_image");
  await main.getByRole("alert").getByText(/Use a still JPEG, PNG or WebP/).waitFor();
  const rejectedPhotoUrl = await preview.getAttribute("src");
  assert.equal(await field("Food name").inputValue(), "Manual apples");
  assert.deepEqual(await read(`/drafts/${manualDraft.draftId}`), manualDraft);
  assert.equal(confirms().length, 1);
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);

  await chooseUpload(tray);
  const stalePhotoUrl = await preview.getAttribute("src");
  assert.ok(await photoReleased(page, rejectedPhotoUrl), "replacing a photo releases its previous URL");
  const pendingPhoto = response(`/drafts/${manualDraft.draftId}/analyze`, "POST", 200);
  await button("Analyze photo").click();
  assert.equal((await (await pendingPhoto).json()).decision, "proposal");
  await review.getByRole("button", { name: "Apply to draft" }).waitFor();
  const beforePhotoInvalidation = writes().length;
  await chatToggle.click();
  await main.getByText("Apply or dismiss the photo review before sending a chat correction.").waitFor();
  await field("Meal name").fill("Unapplied manual edit");
  assert.ok(await button("Log meal").isEnabled(), "the invalidated hidden review no longer blocks logging");
  await originalPhoto.click();
  await review.getByText("Photo review · Out of date · Read-only", { exact: true }).waitFor();
  await review.getByRole("heading", { name: "Vegetable curry", exact: true }).waitFor();
  assert.equal(await review.getByRole("button", { name: "Apply to draft" }).count(), 0);
  assert.equal(await preview.getAttribute("src"), stalePhotoUrl);
  assert.equal(writes().length, beforePhotoInvalidation, "invalidating an unapplied photo review neither saves nor reapplies it");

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
