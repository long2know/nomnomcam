import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { assertReadable, assertVisibleFocus } from "./browser-helpers.mjs";
import { connectToLocalServices } from "./e2e-helpers.mjs";
import { syntheticCard } from "./intake-fixtures.mjs";
import { holdPhotoDecode, motionPhoto, phoneFile } from "./phone-fixtures.mjs";

const provider = "x-nomnomcam-inference-provider", model = "x-nomnomcam-inference-model", effort = "x-nomnomcam-reasoning-effort";
const sourceHeader = "x-nomnomcam-copilot-source";
const catalog = [
  { id: "fixture-vision-a", name: "Synthetic camera A", supportsVision: true, supportsCompletion: true, reasoningEfforts: ["low"] },
  { id: "fixture-vision-b", name: "Synthetic camera B", supportsVision: true, supportsCompletion: true, reasoningEfforts: ["high", "max"] },
  { id: "fixture-text", name: "Synthetic text", supportsVision: false, supportsCompletion: true, reasoningEfforts: [] },
  { id: "gpt-6.2-sol", name: "Synthetic model with optional max reasoning", supportsVision: true, supportsCompletion: true, reasoningEfforts: ["low", "max"] },
];

// Reuse logins within W5's email-code budget. Each group fits one minute's
// inference allowance even on a fast runner: handoff uses 4 calls (3 photos), mixed intake 8 (3 photos).
const handoffAccount = {}, mixedIntakeAccount = {};
after(() => Promise.all([handoffAccount.close?.(), mixedIntakeAccount.close?.()]));

async function editor(t, account) {
  const dir = process.env.W5_FIXTURE_CONTROL;
  assert.ok(dir, "Use a named synthetic W5 fixture, never a personal diary or a real Copilot login");
  const mode = (v) => writeFile(join(dir, "mode"), v);
  await mode("ready");
  t.after(() => mode("ready"));
  let session = account?.session;
  if (!session) {
    const services = await connectToLocalServices(account ? { after: (close) => { account.close = close; } } : t, {
      appVariable: "W5_URL", mailVariable: "W5_MAILPIT_URL", temp: join(dir, "model-browser"),
    });
    const context = await services.browser.newContext({ viewport: { width: 320, height: 800 }, locale: "en-US", timezoneId: "UTC", colorScheme: "dark" });
    session = { ...services, context, signedIn: false };
    if (account) account.session = session;
  }
  const { app, prefix, context, getCode } = session;
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const base = `${app.origin}${prefix}`, api = `${base}/api/v1`;
  const records = [], external = [], errors = [];
  const fixture = { connection: "connected", notebook: { available: true, billing: "organization" }, failure: false };
  page.on("pageerror", (e) => errors.push(e.message));
  const scope = /^https?:/;
  const handle = async (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== app.origin) { external.push(url.origin); return route.abort(); }
    if (!req.url().startsWith(`${api}/`)) return route.continue();
    const path = url.pathname.slice(`${prefix}/api/v1`.length), headers = req.headers();
    const source = headers[sourceHeader];
    records.push({ path, method: req.method(), source, provider: headers[provider], model: headers[model], effort: headers[effort],
      expectedLocal: headers["x-nomnomcam-expected-local-model"] });
    if (path === "/account/copilot" && req.method() === "GET" && fixture.connection !== "actual") {
      const signed = await route.fetch();
      if (!signed.ok()) return route.fulfill({ response: signed });
      const { accountId } = await signed.json();
      fixture.verifiedOwner = accountId;
      return route.fulfill({ response: signed, json: { ...(fixture.legacy ? {} : { accountId }), notebook: fixture.notebook,
        status: fixture.connection, canDisconnect: fixture.connection === "connected" } });
    }
    if (path === "/account/copilot/models") {
      if (fixture.listHold?.source === source) await fixture.listHold.promise;
      const models = catalog.map(m => {
        if (source === "notebook" && ["fixture-vision-a", "gpt-6.2-sol"].includes(m.id)) return { ...m, reasoningEfforts: ["medium"] };
        if (m.id === "gpt-6.2-sol" && fixture.eligibility === "effort") return { ...m, reasoningEfforts: ["low"] };
        if (m.id === "gpt-6.2-sol" && fixture.eligibility === "vision") return { ...m, supportsVision: false };
        return m;
      }).filter(m => m.id !== "gpt-6.2-sol" || fixture.eligibility !== "removed");
      return route.fulfill({ json: { source: fixture.wrongEcho ? "personal" : source, models } }).catch(() => undefined);
    }
    if (headers[provider]) {
      if (fixture.onHosted) await fixture.onHosted(path);
      if (fixture.hold) {
        await fixture.hold;
        return route.fulfill({ status: 503, json: { code: "ai_busy" } }).catch(() => undefined);
      }
      if (fixture.failure) return route.fulfill({ status: fixture.failure.status, headers: { "Retry-After": fixture.failure.wait },
        json: { code: fixture.failure.code } });
      // Only this loopback harness substitutes an Ollama fixture for the hosted model.
      // Preserve same-origin authentication and get actual signed proofs from Kestrel.
      if (req.method() !== "POST" || !/^\/drafts\/[^/]+\/(?:analyze|(?:meal-)?chat|review-comparison)$/.test(path) &&
          !/^\/inference\/(?:menu-photo|recipe-photo|recipe-text|food-aliases)$/.test(path)) return route.abort();
      const local = { ...headers };
      delete local[provider]; delete local[model]; delete local[effort]; delete local[sourceHeader];
      // Let the browser send multipart bodies unchanged (Playwright's WebKit network events are not binary-safe).
      // These actual Ollama responses correctly lack hosted provenance; only a fixture Chat generation reports it.
      if (!/\/(?:meal-)?chat$/.test(path)) return route.continue({ headers: local });
      const response = await route.fetch({ headers: local, maxRedirects: 0 });
      if (!response.ok() || fixture.omitProvenance) return route.fulfill({ response });
      // Simulate only the provider metadata on an actual, server-authored and signed fixture response.
      return route.fulfill({ response, json: { ...await response.json(), hosted: { source, model: headers[model],
        ...(headers[effort] ? { reasoningEffort: headers[effort] } : {}) } } });
    }
    return route.continue();
  };
  await context.route(scope, handle);
  if (account) t.after(async () => { await page.close(); await context.unroute(scope, handle); });
  const main = page.getByRole("main");
  const button = (name, root = main) => root.getByRole("button", { name, exact: true });
  const field = (name) => main.getByLabel(name, { exact: true });
  const group = (name) => main.getByRole("group", { name: `${name} model settings`, exact: true });
  const result = async (suffix, status = 200) => {
    const r = await page.waitForResponse((r) => r.url().startsWith(`${api}/`) && r.url().endsWith(suffix) && r.request().method() !== "GET");
    if (r.status() !== status) assert.fail(`${suffix} expected ${status}, received ${r.status()} (${(await r.json().catch(() => ({}))).code ?? "no problem code"})`);
    return r;
  };
  const count = (suffix) => records.filter((r) => r.path.endsWith(suffix)).length;
  const posted = () => records.filter((r) => r.method === "POST" && /\/(?:analyze|(?:meal-)?chat|review-comparison)$/.test(r.path));
  if (session.signedIn) await page.goto(`${base}/add-meal?diary=1`);
  else {
    await page.goto(`${base}/account?next=meal-photo`);
    const address = `${randomUUID()}@example.test`;
    await field("Email address").fill(address);
    await button("Request email code").click();
    await field("Six-digit code").fill((await getCode(address)).code);
    await button("Verify and sign in").click();
    await page.waitForURL((url) => url.pathname === `${prefix}/add-meal`);
    session.signedIn = true;
  }
  await field("Meal photo file").waitFor({ state: "attached" });
  assert.equal(count("/models"), 0, "sign-in, default editor and private reads fetch no account model list");
  assert.equal(posted().length, 0);
  const image = await syntheticCard(page);
  const pick = () => field("Meal photo file").setInputFiles(image);
  const open = async (slot) => {
    const disclosure = group(slot).getByRole("button").first();
    if (await disclosure.getAttribute("aria-pressed") !== "true") await disclosure.click();
  };
  const hosted = async (slot, id, source = "My Copilot") => {
    await open(slot);
    await button(source, group(slot)).click();
    await field(`${slot} GitHub model`).selectOption(id);
  };
  const consent = (yes = true) => page.getByRole("dialog").getByRole("button", { name: yes ? "Send once to GitHub" : "Cancel", exact: true }).click();
  const analyze = async (sendHosted = false) => {
    const answer = result("/analyze");
    await button("Analyze photo").click();
    if (sendHosted) await consent();
    return answer;
  };
  t.after(() => {
    assert.deepEqual(external, [], "no request left the named synthetic origin");
    assert.deepEqual(errors, []);
    assert.ok(records.every((r) => r.path === "/account/copilot/models" ? ["personal", "notebook"].includes(r.source) && r.method === "GET" && !r.provider && !r.model && !r.effort && !r.expectedLocal :
      !r.provider && !r.model && !r.effort && !r.source ||
      ["personal", "notebook"].includes(r.source) && !r.expectedLocal && r.provider === "github-copilot" && catalog.some((m) => m.id === r.model) && r.method === "POST" &&
        /\/(?:analyze|(?:meal-)?chat|review-comparison|recipe-text|recipe-photo|menu-photo|food-aliases)$/.test(r.path)),
    "provider selection never leaks into private reads, Apply, Log or catalog operations");
  });
  return { page, main, button, field, group, result, count, posted, fixture, records, base, mode, pick, open, hosted, consent, analyze, image, getCode };
}

async function form(response) {
  const request = response.request();
  const body = await new Response(request.postDataBuffer(), { headers: { "content-type": request.headers()["content-type"] } }).formData();
  return { form: body, bytes: Buffer.from(await body.get("image").arrayBuffer()) };
}

// Keep WebKit's actual multipart upload and the server's signed proof. Simulate only
// the provider metadata a successful Copilot photo generation would return.
async function reportPhotoProvenance(page) {
  await page.evaluate(() => {
    const fetch = window.fetch;
    window.fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (!response.ok || !response.url.endsWith("/analyze")) return response;
      const headers = new Headers(init?.headers);
      if (headers.get("X-NomNomCam-Inference-Provider") !== "github-copilot") return response;
      const effort = headers.get("X-NomNomCam-Reasoning-Effort");
      return Response.json({ ...await response.json(), hosted: { model: headers.get("X-NomNomCam-Inference-Model"),
        source: headers.get("X-NomNomCam-Copilot-Source"), ...(effort ? { reasoningEffort: effort } : {}) } });
    };
  });
}

test("applying a photo defaults only this meal’s Chat to its exact verified model and payer, not its approval", { timeout: 65_000 }, async (t) => {
  const { page, main, button, field, group, fixture, records, posted, count, mode, pick, open, hosted, analyze, result, consent } = await editor(t, handoffAccount);
  await reportPhotoProvenance(page);
  await pick();
  await hosted("Photo", "gpt-6.2-sol", "Notebook Copilot");
  await field("Photo reasoning effort").selectOption("medium");
  const analyzed = await analyze(true), photo = await analyzed.json();
  assert.deepEqual([...(await form(analyzed)).form.keys()].sort(), ["baseRevision", "image"]);
  const label = "Notebook Copilot · organization plan · gpt-6.2-sol · medium reasoning";
  await main.getByTestId("proposal-review").getByText(`${label} · Not logged`, { exact: true }).waitFor();
  const before = records.length;
  const patch = page.waitForResponse(r => r.request().method() === "PATCH");
  await button("Apply to draft").click();
  const saved = await patch;
  assert.equal(saved.status(), 200);
  assert.deepEqual(saved.request().postDataJSON(), { expectedRevision: photo.baseRevision, document: photo.document, proposalToken: photo.proposalToken });
  const draft = await saved.json();
  await button(`Chat model · ${label}`).waitFor();
  await open("Chat");
  assert.deepEqual([await field("Chat GitHub model").inputValue(), await field("Chat reasoning effort").inputValue()], ["gpt-6.2-sol", "medium"]);
  const message = "I only ate 120 g of the rice.";
  await field("Meal message").fill(message);
  await button("Send").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText(/no photo, transcript or saved history.*Notebook Copilot · organization plan · gpt-6.2-sol · medium reasoning/).waitFor();
  await consent(false);
  assert.deepEqual(records.slice(before).map(r => [r.method, r.path]), [["PATCH", `/drafts/${draft.draftId}`]],
    "Apply, opening Chat, requesting consent and canceling do not check a provider, transmit the photo or send a turn");
  await mode("meal-chat");
  const reply = result("/meal-chat");
  await button("Send").click();
  await consent();
  assert.deepEqual((await reply).request().postDataJSON(), { baseRevision: draft.revision, mode: "conversation", message });
  assert.deepEqual(posted().map(r => [r.path.split("/").pop(), r.provider, r.source, r.model, r.effort]), [
    ["analyze", "github-copilot", "notebook", "gpt-6.2-sol", "medium"], ["meal-chat", "github-copilot", "notebook", "gpt-6.2-sol", "medium"],
  ]);
  assert.equal(count("/confirm"), 0);
  const prefs = await page.evaluate(() => Object.entries(sessionStorage));
  assert.equal(prefs.length, 1);
  assert.ok(prefs[0][0].endsWith(fixture.verifiedOwner));
  assert.deepEqual(JSON.parse(prefs[0][1]), { "notebook.organization:photo": { id: "gpt-6.2-sol", effort: "medium" } });
  const checkCatalog = async () => {
    const checked = page.waitForResponse(r => r.url().endsWith("/account/copilot/models"));
    await button("Check GitHub models again", group("Chat")).click();
    await checked;
    await field("Chat GitHub model").waitFor();
  };
  await field("Meal message").fill("Which food was on my plate?");
  fixture.eligibility = "removed";
  await checkCatalog();
  await button("Chat model · Photo model unavailable").waitFor();
  assert.ok(await button("Send").isDisabled());
  fixture.eligibility = undefined;
  await checkCatalog();
  await button(`Chat model · ${label}`).waitFor();
  fixture.notebook = { available: true, billing: "operator_personal" };
  await checkCatalog();
  await button("Chat model · Photo model unavailable").waitFor();
  assert.equal(await field("Chat GitHub model").inputValue(), "", "same source and model cannot cross funding plans");
  assert.ok(await button("Send").isDisabled());
  assert.equal(posted().length, 2);
  const listed = count("/models");
  await page.reload();
  await button("Chat about this meal").click();
  await button("Chat model · Local · Ollama", group("Chat")).waitFor();
  assert.equal(count("/models"), listed);
});

test("a rejected photo Apply cannot leave a stale Chat default or redeem an earlier offer", { timeout: 45_000 }, async t => {
  const { page, button, field, posted, count, base, pick, hosted, analyze, result } = await editor(t, handoffAccount);
  await reportPhotoProvenance(page);
  await pick();
  await hosted("Photo", "fixture-vision-a");
  await analyze(true);
  await button("Back to chat").click();
  await button("Chat model · My Copilot · your plan · fixture-vision-a").waitFor();
  const photo = await button("Review original photo").elementHandle();
  await field("Meal message").fill("Which foods did I eat?");
  await button("Send").click();
  await page.getByRole("dialog").waitFor();
  await photo.evaluate(e => e.click());
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  const path = posted()[0].path.replace(/\/analyze$/, "");
  await page.route(`${base}/api/v1${path}`, r => r.continue({ postData: JSON.stringify({
    ...r.request().postDataJSON(), proposalToken: "invalid-fixture-proof",
  }) }), { times: 1 });
  const rejected = result(path, 422);
  await button("Apply to draft").click();
  assert.equal((await (await rejected).json()).code, "invalid_proposal_token");
  await button("Back to chat").click();
  await button("Chat model · Photo model unavailable").waitFor();
  assert.equal(await field("Meal message").inputValue(), "Which foods did I eat?");
  assert.ok(await button("Send").isDisabled());
  assert.deepEqual(posted().map(r => r.path), [`${path}/analyze`]);
  assert.equal(count("/confirm"), 0);
});

test("Manual launches the shared meal chat and reviews a complete description before Apply and Log", { timeout: 100_000 }, async (t) => {
  let stage = "fixture";
  t.after(() => t.diagnostic(`W5 manual checkpoint: ${stage}`));
  const { page, main, field, button, result, records, base, mode, hosted, consent, open } = await editor(t, mixedIntakeAccount);
  const api = `${base}/api/v1`;
  const writes = () => records.filter(r => r.method !== "GET" && r.path.startsWith("/drafts"));
  const proof = r => ({ document: r.document, proposalToken: r.proposalToken });
  const description = "I had a Royal Burger, steak fries and a tablespoon of ranch at Red Robin in Kent, WA.";
  await mode("manual-meal-chat");
  await page.addInitScript(() => {
    const timeout = AbortSignal.timeout.bind(AbortSignal), fetch = window.fetch;
    let budget;
    window.mealChatBudgets = [];
    AbortSignal.timeout = ms => { budget = ms; return timeout(ms); };
    window.fetch = (url, options) => {
      if (String(url).endsWith("/meal-chat")) window.mealChatBudgets.push(budget);
      return fetch(url, options);
    };
  });
  stage = "manual-fields";
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${base}/add-meal?diary=1&entry=manual`);
  const launch = button("Describe meal in chat"), composer = field("Meal message");
  await launch.waitFor();
  assert.ok(await button("Add item").isEnabled());
  assert.equal(await field("Meal photo file").count(), 0);
  await field("Eaten date").fill("2026-03-04"); await field("Eaten time").fill("12:35");
  const initialTraffic = records.length;
  stage = "desktop-launch";
  await launch.click();
  await main.getByRole("region", { name: "Floating meal chat" }).waitFor();
  assert.ok(await composer.evaluate(e => e === document.activeElement));
  await composer.fill(description);
  stage = "return-focus";
  await button("Close chat").click();
  assert.ok(await launch.evaluate(e => e === document.activeElement));
  await launch.press("Enter");
  assert.equal(await composer.inputValue(), description);
  assert.equal(records.length, initialTraffic, "opening, typing, closing and raising chat send nothing");
  stage = "initial-consent";
  await hosted("Chat", "gpt-6.2-sol", "Notebook Copilot");
  await field("Chat reasoning effort").selectOption("medium");
  await button("Send").click();
  await page.getByRole("dialog").getByText(/restaurant or locality.*no photo, transcript or saved history.*no capture GPS/).waitFor();
  await consent(false);
  assert.deepEqual(writes(), [], "declining costs no parent draft, model call, Apply or Log");
  stage = "phone-launch";
  await page.setViewportSize({ width: 320, height: 740 });
  await button("Close chat").click(); await launch.click();
  assert.equal(await main.getByRole("region", { name: "Floating meal chat" }).count(), 0);
  assert.ok(await composer.evaluate(e => e === document.activeElement));
  assert.equal(await composer.inputValue(), description);
  await open("Chat");
  assert.equal(await field("Chat GitHub model").inputValue(), "gpt-6.2-sol");
  assert.equal(await field("Chat reasoning effort").inputValue(), "medium");
  stage = "initial-send";
  const parent = result("/drafts", 201), firstReply = result("/meal-chat");
  await button("Send").click(); await consent();
  const empty = await (await parent).json(), received = await firstReply, first = await received.json();
  stage = "initial-review";
  const path = `/drafts/${empty.draftId}`, read = async () => (await page.request.get(`${api}${path}`)).json();
  assert.deepEqual(received.request().postDataJSON(), { mode: "initial", baseRevision: 1, message: description });
  assert.deepEqual([empty.document.title, empty.document.items], ["Meal from chat", []]);
  assert.equal(empty.document.diaryDate, "2026-03-04");
  assert.match(empty.document.eatenAtUtc, /2026-03-04T12:35:00/);
  assert.ok(["Etc/UTC", "UTC"].includes(empty.document.entryTimeZone));
  assert.match(first.preview.metadata.restaurantName, /^Red Robin$/i);
  assert.match(first.preview.metadata.locality, /Kent/i);
  assert.deepEqual(first.proposal.foods.map(i => i.name.toLowerCase()), ["royal burger", "steak fries", "ranch"]);
  assert.ok(first.proposalToken && first.preview.items.length === 3 && first.preview.items.slice(0, 2).every(i => !i.food && i.nutrition.kcalMilli === null));
  assert.ok(!first.preview.items[2].food.restaurant && first.preview.items[2].nutrition.kcalMilli > 0);
  await main.getByRole("log").getByText(/Generic catalog reference, not a restaurant recipe:.*ranch/i).waitFor();
  await main.getByRole("heading", { name: "Review described meal" }).waitFor();
  await main.getByRole("log").getByText(/Rough subtotal.*Not a published value/).waitFor();
  assert.equal(records.some(r => r.path === "/venues/search" || r.path === "/restaurants/lookup"), false);
  const suggested = first.suggestedPortions;
  assert.ok(suggested?.document && suggested.proposalToken !== first.proposalToken);
  assert.deepEqual(suggested.preview.items.map(r => r.id), first.preview.items.map(r => r.id));
  assert.deepEqual(suggested.preview.items[2], first.preview.items[2], "the sourced ranch does not become a Chat estimate");
  assert.ok(suggested.preview.items.slice(0, 2).every(r => r.nutritionEstimate?.source === "chat_model" && !r.food && r.portion.unit !== "unspecified"));
  const choices = main.getByRole("group", { name: "Choose portion assumptions" });
  const useSuggested = button("Use suggested portions", choices), reported = button("Use stated portions only", choices);
  await choices.getByText(/rough Chat estimates, not measured portions or official menu nutrition/).waitFor();
  assert.equal(await reported.getAttribute("aria-pressed"), "true");
  const beforeChoice = records.length;
  stage = "adopt-sibling";
  await useSuggested.click();
  await choices.getByText(/Working preview uses the suggested portions/).waitFor();
  await choices.getByTestId("suggested-portion-totals").waitFor();
  stage = "restore-sibling";
  await reported.click();
  await choices.getByText(/Unstated amounts remain unknown/).waitFor();
  assert.equal(await choices.getByTestId("suggested-portion-totals").count(), 0);
  stage = "invalidate-offer";
  const selector = await useSuggested.elementHandle();
  await composer.fill("Actually Renton, and half the fries.");
  await button("Send").click();
  const staleApproval = page.getByRole("dialog"); await staleApproval.waitFor();
  const staleConfirm = await staleApproval.getByRole("button", { name: "Send once to GitHub" }).elementHandle();
  await selector.evaluate(el => el.click()); await staleApproval.waitFor({ state: "hidden" });
  await staleConfirm.evaluate(el => el.click());
  assert.equal(await composer.inputValue(), "Actually Renton, and half the fries.");
  await composer.fill("");
  assert.equal(await useSuggested.getAttribute("aria-pressed"), "true");
  assert.equal(records.length, beforeChoice, "selection and opting back out use no model, lookup or write");
  assert.deepEqual(await read(), empty);
  const followup = async (text, basis) => {
    await composer.fill(text);
    const response = result("/meal-chat");
    await button("Send").click(); await consent();
    const sent = await response;
    assert.deepEqual(sent.request().postDataJSON(), { mode: "conversation", baseRevision: 1, message: text, sourceProposal: proof(basis) });
    return sent.json();
  };
  stage = "venue-preview";
  await button("Find a venue").click();
  const areaQuery = result("/venues/search");
  await button("Search this area").click();
  const areaResponse = await areaQuery, kent = await areaResponse.json();
  assert.deepEqual(areaResponse.request().postDataJSON(), { area: first.preview.metadata.locality, name: "Red Robin" });
  assert.equal(kent.venues[0].venue.placeId, "osm:way:396483301");
  const beforeBranch = records.length;
  const [signedVenue] = await Promise.all([result("/venue"), main.getByRole("button", { name: /^Choose Red Robin/ }).click()]);
  assert.deepEqual(signedVenue.request().postDataJSON(), { baseRevision: 1, placeId: kent.venues[0].venue.placeId,
    useVenueDetails: true, sourceProposal: proof(suggested) });
  const chosen = await signedVenue.json();
  await main.getByRole("heading", { name: "Review venue" }).waitFor();
  const branchFields = async (label, locality) => {
    assert.deepEqual(await Promise.all(["Meal restaurant name", "Meal locality", "Filter by restaurant name", "City, area or ZIP"]
      .map(name => field(name).inputValue())), [label, locality, label, locality]);
  };
  await branchFields("Red Robin", "Kent");
  assert.ok(!await field("Meal locality").isEditable());
  assert.equal(await main.getByRole("group", { name: "Public venue matches" }).count(), 0);
  assert.deepEqual(records.slice(beforeBranch).map(r => r.path), [`${path}/venue`], "choosing prepares only the signed local preview");
  assert.deepEqual(chosen.preview.items, suggested.preview.items);
  await choices.waitFor({ state: "detached" }); // An older sibling cannot overwrite subsequent refinements.
  stage = "compound-review";
  const moved = await followup("Actually Renton, and half the fries.", chosen);
  const fries = chosen.preview.items[1], half = moved.preview.items[1];
  assert.deepEqual([half.id, half.portion.unit, half.portion.quantity], [fries.id, fries.portion.unit, fries.portion.quantity / 2]);
  assert.deepEqual(moved.preview.items.filter(r => r.id !== fries.id), chosen.preview.items.filter(r => r.id !== fries.id));
  assert.equal(half.nutritionEstimate.source, "chat_model");
  for (const key of ["kcalMilli", "carbsMg", "proteinMg", "fatMg"]) {
    assert.ok(half.nutrition[key] > 0 && Math.abs(half.nutrition[key] * 2 - fries.nutrition[key]) <= 1);
  }
  await main.getByRole("heading", { name: "Review meal details and portion" }).waitFor();
  assert.match(moved.preview.metadata.locality, /Renton/i);
  assert.ok(!moved.preview.metadata.venue);
  assert.equal(await main.getByRole("group", { name: "Public venue matches" }).count(), 0);
  stage = "replace-venue";
  await button("Find a venue").click();
  const town = result("/venues/search"); await button("Search this area").click();
  assert.equal((await (await town).json()).venues[0].venue.placeId, "osm:way:222980659");
  const [newPlace] = await Promise.all([result("/venue"), main.getByRole("button", { name: /^Choose Red Robin/ }).click()]);
  const renton = await newPlace.json();
  await branchFields("Red Robin", "Renton");
  stage = "clear-venue";
  const clearing = result("/venue"); await button("Clear selected venue").click();
  const clearedResponse = await clearing, cleared = await clearedResponse.json();
  assert.deepEqual(clearedResponse.request().postDataJSON(), { baseRevision: 1, sourceProposal: proof(renton), placeId: null });
  assert.deepEqual(cleared.preview.items, moved.preview.items); assert.ok(!cleared.preview.metadata.venue);
  const beforeDismiss = records.length;
  stage = "dismiss-venue";
  await button("Dismiss").click();
  await main.getByText("Place or meal details dismissed. The previous signed food preview is still here.").waitFor();
  assert.equal(records.length, beforeDismiss);
  stage = "portion-review";
  const revised = await followup("I ate 2 tablespoons of ranch.", renton);
  assert.deepEqual(revised.preview.items.slice(0, 2), moved.preview.items.slice(0, 2));
  assert.deepEqual(revised.preview.metadata, renton.preview.metadata);
  assert.equal(revised.preview.items[2].id, first.preview.items[2].id);
  assert.equal(revised.preview.items[2].portion.quantity, 2);
  assert.deepEqual(await page.evaluate(() => window.mealChatBudgets), [125_000, 50_000, 50_000], "only initial sends outlast the 120s batch budget");
  assert.deepEqual(await read(), empty);
  assert.equal(writes().filter(r => r.method === "PATCH" || r.path.endsWith("/confirm")).length, 0);
  stage = "signed-apply";
  const applying = result(path); await button("Apply to draft").click();
  const apply = await applying, applied = await apply.json();
  assert.deepEqual(apply.request().postDataJSON(), { expectedRevision: 1, ...proof(revised) });
  await page.waitForURL(url => url.searchParams.get("draft") === applied.draftId);
  assert.equal(new URL(page.url()).searchParams.get("entry"), "manual", "the resume link retains the original entry intent");
  await main.getByRole("log").getByText("Applied to the draft. Nothing has been logged.").waitFor();
  assert.deepEqual([applied.document.metadata.restaurantName, applied.document.metadata.locality], ["Red Robin", "Renton"]);
  await branchFields("Red Robin", "Renton");
  assert.ok(await field("Meal restaurant name").isEditable());
  assert.equal(applied.document.items.length, 3);
  assert.deepEqual(applied.document.items, revised.preview.items);
  assert.equal(applied.document.nutritionCoverage.coveredCount, 3);
  stage = "unsaved-cancel";
  await button("Manual entry").click();
  await field("Meal name").fill("My unsaved title");
  await launch.click(); await composer.fill("I ate 2 tablespoons of ranch.");
  const writesBeforeDecision = writes().length, dialog = page.getByRole("dialog");
  await button("Send").click(); await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await button("Send").click(); await dialog.getByRole("button", { name: "Save edits and continue", exact: true }).click();
  await consent(false);
  assert.equal(writes().length, writesBeforeDecision);
  assert.deepEqual(await read(), applied, "neither declining to save nor declining a hosted send saves a dirty edit");
  stage = "restore-fields";
  await button("Close chat").click(); assert.equal(await field("Meal name").inputValue(), "My unsaved title");
  assert.equal(writes().filter(r => r.path.endsWith("/confirm")).length, 0);
  stage = "confirm";
  const confirmed = result("/confirm");
  await button("Log meal").click();
  const receipt = await (await confirmed).json();
  assert.ok(receipt.mealId);
  assert.equal(writes().filter(r => r.path.endsWith("/confirm")).length, 1);
  stage = "confirmed-estimates";
  const destination = new URL(`${base}/meal/${receipt.mealId}`);
  await page.waitForURL(url => url.origin === destination.origin && url.pathname === destination.pathname);
  // The unlogged editor shows the same venue. Wait for this receipt's fetched meal, not the editor or its loading shell.
  const detail = main.filter({ has: page.getByText("Confirmed meal", { exact: true }) });
  await detail.getByRole("heading", { name: "My unsaved title", exact: true, level: 1 }).waitFor();
  await detail.getByText(/Public venue: Red Robin.*Renton/).waitFor();
  assert.equal(await detail.getByText(/Chat estimate · not official nutrition/).count(), 2);
  const logged = await (await page.request.get(`${api}/meals/${receipt.mealId}`)).json();
  assert.deepEqual(logged.document.items, applied.document.items, "the meal logs the exact reviewed estimates and reference without hand-entering nutrients");
  stage = "teardown";
});

// WebKit's inspector omits binary File contents. Observe the actual FormData passed to fetch without rebuilding it.
function observeUploads(page) {
  return page.evaluateHandle(() => {
    const fetch = window.fetch, images = [];
    window.fetch = (input, options) => {
      if (options?.body instanceof FormData) images.push(options.body.get("image"));
      return fetch(input, options);
    };
    return images;
  });
}

test("the local default restores only a verified account’s eligible model and effort for the chosen task and payer", { timeout: 65_000 }, async (t) => {
  const { page, main, button, field, group, fixture, posted, count, pick, open, hosted, getCode, base } = await editor(t);
  const nextCode = Date.now() + 11_000;
  const model = field("Photo GitHub model"), effort = field("Photo reasoning effort"), settings = group("Photo");
  const activate = async source => {
    const listed = page.waitForResponse(r => r.url().endsWith("/account/copilot/models") && r.request().headers()[sourceHeader] === source);
    await button(source === "personal" ? "My Copilot" : "Notebook Copilot", settings).click();
    await listed;
    await model.waitFor();
  };
  const refresh = async () => {
    const listed = page.waitForResponse(r => r.url().endsWith("/account/copilot/models"));
    await button("Check GitHub models again", settings).click();
    await listed;
    await model.waitFor();
  };
  await pick();
  await hosted("Photo", "gpt-6.2-sol");
  await effort.selectOption("max");
  const local = await button("Local · Ollama", settings).elementHandle();
  await button("Analyze photo").click();
  await page.getByRole("dialog").getByText(/My Copilot · your plan · gpt-6.2-sol · max reasoning/).waitFor();
  await local.evaluate(e => e.click());
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await activate("personal");
  assert.deepEqual([await model.inputValue(), await effort.inputValue()], ["gpt-6.2-sol", "max"]);
  await activate("notebook");
  assert.equal(await model.inputValue(), "", "the identical model ID is not a choice on a different payer");
  await model.selectOption("gpt-6.2-sol");
  await effort.selectOption("medium");
  await activate("personal");
  assert.equal(await effort.inputValue(), "max");
  await button("Chat about this meal").click();
  await open("Chat");
  await button("My Copilot", group("Chat")).click();
  await field("Chat GitHub model").waitFor();
  assert.equal(await field("Chat GitHub model").inputValue(), "");
  await field("Chat GitHub model").selectOption("fixture-text");
  const prefs = await page.evaluate(() => Object.entries(sessionStorage));
  assert.equal(prefs.length, 1);
  const [[key, saved]] = prefs;
  assert.equal(key, `nomnomcam:private-session:${new URL(base).pathname.replace(/\/$/, "")}:model-preferences:v1:${fixture.verifiedOwner}`);
  assert.deepEqual(JSON.parse(saved), {
    "personal:photo": { id: "gpt-6.2-sol", effort: "max" }, "notebook.organization:photo": { id: "gpt-6.2-sol", effort: "medium" },
    "personal:chat": { id: "fixture-text" },
  });
  const before = count("/models");
  await page.reload();
  await button("Photo model · Local · Ollama", settings).waitFor();
  assert.equal(count("/models"), before);
  await pick();
  await open("Photo");
  await activate("notebook");
  assert.deepEqual([await model.inputValue(), await effort.inputValue()], ["gpt-6.2-sol", "medium"]);
  await activate("personal");
  assert.deepEqual([await model.inputValue(), await effort.inputValue()], ["gpt-6.2-sol", "max"]);
  for (const change of ["effort", "vision", "removed"]) {
    fixture.eligibility = change;
    await refresh();
    await settings.getByText(/last model or reasoning effort isn’t available/).waitFor();
    assert.ok(await button("Analyze photo").isDisabled(), "missing capability, ID or effort never selects a replacement or model default");
  }
  assert.deepEqual(posted(), [], "toggles, reload, invalid selections and canceled consent never generate");
  fixture.eligibility = undefined;

  fixture.connection = "not_connected";
  await page.goto(`${base}/account?next=meal-photo`);
  await main.getByText("My Copilot is not connected.").waitFor();
  assert.deepEqual(await page.evaluate(k => JSON.parse(sessionStorage.getItem(k)), key), {
    "notebook.organization:photo": { id: "gpt-6.2-sol", effort: "medium" },
  }, "revoking My Copilot discards personal preferences without clearing the notebook payer");
  const previous = fixture.verifiedOwner;
  await button("Sign out").click();
  await field("Email address").waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.length), 0);
  fixture.connection = "connected";
  await new Promise(resolve => setTimeout(resolve, Math.max(0, nextCode - Date.now())));
  const address = `${randomUUID()}@example.test`;
  await field("Email address").fill(address);
  await button("Request email code").click();
  await field("Six-digit code").fill((await getCode(address)).code);
  await button("Verify and sign in").click();
  await button("Photo model · Local · Ollama", settings).waitFor();
  // Even a tab snapshot left by the former owner cannot seed a different signed account.
  await page.evaluate(([k, v]) => sessionStorage.setItem(k, v), [key, saved]);
  await page.reload();
  await open("Photo");
  await activate("personal");
  assert.notEqual(fixture.verifiedOwner, previous);
  assert.equal(await model.inputValue(), "");
  assert.equal(await effort.count(), 0);

  fixture.legacy = true;
  await page.addInitScript(() => Object.defineProperty(window, "sessionStorage", { get() { throw new DOMException("Unavailable", "SecurityError"); } }));
  await page.reload();
  await hosted("Photo", "gpt-6.2-sol");
  await effort.selectOption("max");
  await button("Local · Ollama", settings).click();
  await activate("personal");
  assert.deepEqual([await model.inputValue(), await effort.inputValue()], ["gpt-6.2-sol", "max"], "unsigned storage identity and blocked tab storage use only scoped memory");
  assert.equal(await main.getByRole("dialog").count(), 0);
  assert.deepEqual(posted(), []);
});

test("switching Copilot sources isolates model lists, payer consent and signed sessions", { timeout: 65_000 }, async (t) => {
  const { page, main, button, field, group, fixture, records, posted, count, pick, open, consent, result, base } = await editor(t);
  await pick();
  await open("Photo");
  const notebook = button("Notebook Copilot", group("Photo"));
  const personal = button("My Copilot", group("Photo"));
  const models = field("Photo GitHub model"), levels = field("Photo reasoning effort");
  const attach = main.getByRole("img", { name: "Selected meal photo" });
  const original = await attach.getAttribute("src");
  let release;
  fixture.listHold = { source: "notebook", promise: new Promise(done => { release = done; }) };
  const held = page.waitForRequest(r => r.url().endsWith("/models") && r.headers()[sourceHeader] === "notebook");
  await notebook.click();
  await held;
  await personal.click();
  await models.selectOption("fixture-vision-a");
  await levels.selectOption("low");
  release();
  fixture.listHold = undefined;
  assert.equal(await levels.locator('option[value="medium"]').count(), 0, "a late notebook catalog cannot replace personal efforts");
  await button("Analyze photo").click();
  await page.getByRole("dialog").getByText(/one sanitized copy.*My Copilot · your plan · fixture-vision-a · low reasoning/).waitFor();
  await consent(false);
  assert.deepEqual(posted(), []);

  fixture.wrongEcho = true;
  await notebook.click();
  await main.getByText(/Couldn’t verify models for Notebook Copilot/).waitFor();
  assert.equal(await models.count(), 0, "a mismatched source echo must not unlock an overlapping model ID");
  assert.ok(await button("Analyze photo").isDisabled());
  fixture.wrongEcho = false;
  fixture.connection = "disabled";
  await button("Check GitHub models again", group("Photo")).click();
  await models.waitFor();
  assert.equal(await models.inputValue(), "", "an identical model ID is not a selection for another payer");
  await models.selectOption("fixture-vision-a");
  assert.equal(await levels.locator('option[value="low"]').count(), 0);
  await levels.selectOption("medium");
  await button("Analyze photo").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText(/Notebook Copilot · organization plan · fixture-vision-a · medium reasoning/).waitFor();
  fixture.notebook = { available: true, billing: "operator_personal" };
  await consent();
  await main.getByText(/Check this connection’s models again before sending anything/).waitFor();
  assert.equal(count("/analyze"), 0, "a changed payer cannot redeem consent even when the source ID is still notebook");
  await button("Check GitHub models again", group("Photo")).click();
  await models.selectOption("fixture-vision-a");
  await levels.selectOption("medium");
  await button("Analyze photo").click();
  await dialog.getByText(/Notebook Copilot · notebook owner’s individual plan · fixture-vision-a · medium reasoning/).waitFor();
  await consent(false);
  assert.equal(count("/analyze"), 0);
  assert.equal(await attach.getAttribute("src"), original);
  const sent = result("/analyze");
  await button("Analyze photo").click();
  await consent();
  const signed = await sent;
  assert.ok((await signed.json()).proposalToken, "the loopback API authored a signed draft preview");
  assert.deepEqual([...(await form(signed)).form.keys()].sort(), ["baseRevision", "image"]);
  assert.deepEqual(posted().map(r => [r.provider, r.source, r.model, r.effort]), [["github-copilot", "notebook", "fixture-vision-a", "medium"]]);
  await main.getByTestId("proposal-review").getByText(/No hosted generation reported · Requested: Notebook Copilot · notebook owner’s individual plan · fixture-vision-a/).waitFor();
  await button("Back to chat").click();
  await open("Chat");
  await button("Notebook Copilot", group("Chat")).click();
  await field("Chat GitHub model").selectOption("fixture-text");
  fixture.omitProvenance = true;
  await field("Meal message").fill("Recalculate nutrition.");
  const calculated = result("/meal-chat");
  await button("Send").click();
  await consent();
  const deterministic = await (await calculated).json();
  assert.equal(deterministic.decision, "answer");
  assert.equal(deterministic.hosted, undefined);
  await main.getByRole("log").getByText("Notebook answer · No hosted generation reported").waitFor();
  fixture.omitProvenance = false;
  const myChat = await button("My Copilot", group("Chat")).elementHandle();
  await field("Meal message").fill("I ate only 120 g of the rice.");
  await button("Send").click();
  await dialog.getByText(/no photo, transcript or saved history.*Notebook Copilot · notebook owner’s individual plan · fixture-text/).waitFor();
  await dialog.getByText(/Message: “I ate only 120 g of the rice\.”/).waitFor();
  await myChat.evaluate(e => e.click());
  await dialog.waitFor({ state: "hidden" });
  await group("Chat").getByText(/My Copilot isn’t enabled or configured/).waitFor();
  assert.equal(count("/meal-chat"), 1, "a queued source switch cannot send the reviewed message under either payer");
  await field("Meal message").fill("");
  await button("Review original photo").click();
  await button("Compare with another model").click();
  await button("Notebook Copilot", group("Second opinion")).click();
  await field("Second opinion GitHub model").selectOption("fixture-vision-b");
  fixture.failure = { status: 503, code: "ai_busy", wait: "0" };
  const failure = result("/analyze", 503);
  await button("Get a second opinion").click();
  await consent();
  await failure;
  await button("Retry estimate B").click();
  await dialog.getByText(/Last manual retry.*Notebook Copilot · notebook owner’s individual plan · fixture-vision-b/).waitFor();
  const other = await page.context().newPage();
  await other.goto(`${base}/account`);
  await other.getByRole("button", { name: "Sign out", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await other.close();
  assert.equal(count("/analyze"), 2, "signing out in another tab cannot redeem the approved source’s open retry");
  assert.equal(count("/meal-chat"), 1);
  assert.equal(records.some(r => r.method === "PATCH" || r.path.endsWith("/confirm")), false);
  assert.equal(await main.getByTestId("proposal-review").count(), 0);
});

test("one reviewed workflow runs A then B then one signed advisory and hands only B to independently chosen Chat", { timeout: 65_000 }, async (t) => {
  const { page, main, button, field, fixture, records, posted, mode, hosted, result, consent } = await editor(t);
  await reportPhotoProvenance(page);
  const responses = [];
  page.on("response", (r) => { if (r.request().method() === "POST" && /\/(?:drafts|analyze|review-comparison)$/.test(r.url())) responses.push(r); });
  const stills = await observeUploads(page);
  await mode("photo-macros");
  await field("Meal photo file").setInputFiles(await motionPhoto());
  await field("Meal name").fill("Synthetic workflow supper");
  const image = main.getByRole("img", { name: "Selected meal photo" });
  const original = await image.getAttribute("src");
  const disclosure = button("Analysis workflow");
  assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
  await disclosure.focus();
  await assertVisibleFocus(disclosure);
  await disclosure.press("Enter");
  assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
  const addB = button("Include independent estimate B");
  assert.equal(await addB.getAttribute("aria-pressed"), "false");
  await addB.click();
  await main.getByText(/Estimate B needs a different eligible vision model/).waitFor();
  await hosted("Second opinion", "fixture-vision-b", "Notebook Copilot");
  await field("Second opinion reasoning effort").selectOption("max");
  const includeR = button("Include advisory on A and B");
  assert.equal(await includeR.getAttribute("aria-pressed"), "false");
  await includeR.press("Enter");
  await hosted("Reviewer", "fixture-vision-a");
  await hosted("Chat", "fixture-text");
  fixture.onHosted = (path) => mode(path.endsWith("/review-comparison") ? "workflow-review-b" : "meal-chat");
  await button("Review one-run plan").press("Enter");
  const dialog = page.getByRole("dialog");
  const run = button("Run these 3 steps", dialog);
  await dialog.getByText(/Up to 3 new model generations; 2 may use Copilot credits/).waitFor();
  await dialog.getByText("1. Estimate A · Local · Ollama · qwen3-vl:2b-instruct · reasoning off").waitFor();
  await dialog.getByText("2. Estimate B · Notebook Copilot · organization plan · fixture-vision-b · max reasoning").waitFor();
  await dialog.getByText("3. Advisory · My Copilot · your plan · fixture-vision-a · model default reasoning").waitFor();
  await dialog.getByText(/Chat later: My Copilot · your plan · fixture-text.*sends no message/).waitFor();
  await dialog.getByText(/Image \+ structured text.*both candidates; no chat or diary history/).waitFor();
  const allowB = button("Allow Estimate B to GitHub for this run", dialog);
  const allowR = button("Allow Advisory to GitHub for this run", dialog);
  assert.deepEqual(await Promise.all([allowB, allowR].map((c) => c.getAttribute("aria-pressed"))), ["false", "false"]);
  await allowB.press("Enter");
  assert.ok(await run.isDisabled(), "one hosted slot does not authorize another");
  await allowR.press("Enter");
  assert.deepEqual(posted(), []);
  assert.equal(responses.length, 0, "planning creates no draft");
  assert.ok(await dialog.evaluate((e) => e.scrollWidth <= 320));
  await button("Cancel", dialog).press("Enter");
  await button("Review one-run plan").press("Enter");
  assert.deepEqual(await Promise.all([allowB, allowR].map((c) => c.getAttribute("aria-pressed"))), ["false", "false"]);
  assert.equal(responses.length, 0, "declining a fully configured plan didn't send a photo or create a draft");
  await allowB.press("Enter");
  await allowR.press("Enter");
  await run.evaluate((e) => { e.click(); e.click(); });
  await main.getByText(/Workflow complete/).waitFor();
  assert.equal(responses.length, 4);
  const [created, first, second, judged] = responses;
  assert.equal(created.status(), 201);
  const empty = await created.json();
  assert.deepEqual(empty.document.items, []);
  assert.equal(empty.document.title, "Synthetic workflow supper");
  const path = `/drafts/${empty.draftId}`;
  assert.deepEqual(posted().map(({ path, source, model, effort, expectedLocal }) => [path, source, model, effort, expectedLocal]), [
    [`${path}/analyze`, undefined, undefined, undefined, "qwen3-vl:2b-instruct"],
    [`${path}/analyze`, "notebook", "fixture-vision-b", "max", undefined],
    [`${path}/review-comparison`, "personal", "fixture-vision-a", undefined, undefined],
  ]);
  const [a, b] = await Promise.all([first.json(), second.json()]);
  assert.notEqual(a.proposalToken, b.proposalToken);
  const uploads = await Promise.all([first, second, judged].map(form));
  const { displayed, sent } = await image.evaluate(async (img, images) => {
    const bytes = async (blob) => [...new Uint8Array(await blob.arrayBuffer())];
    return { displayed: await bytes(await (await fetch(img.src)).blob()), sent: await Promise.all(images.map(bytes)) };
  }, stills);
  await stills.dispose();
  assert.deepEqual(sent, [displayed, displayed, displayed], "all three model calls reuse the prepared preview");
  assert.ok(displayed.length > 200 && !Buffer.from(displayed).includes(Buffer.from("synthetic-only-exif")) && !Buffer.from(displayed).includes(Buffer.from("ftyp")));
  for (const upload of uploads) {
    assert.deepEqual(upload.bytes, uploads[0].bytes);
    assert.equal(upload.form.get("baseRevision"), String(empty.revision));
  }
  assert.deepEqual([...uploads[1].form.keys()].sort(), ["baseRevision", "image"], "B did not receive A");
  assert.deepEqual([...uploads[2].form.keys()].sort(), ["baseRevision", "candidateA", "candidateB", "image"]);
  for (const [key, src] of [["candidateA", a], ["candidateB", b]]) {
    assert.deepEqual(JSON.parse(uploads[2].form.get(key)), { document: src.document, proposalToken: src.proposalToken });
  }
  await main.getByTestId("comparison-advisory").getByText("Reviewer leans toward the second opinion").waitFor();
  const differences = main.getByTestId("candidate-differences");
  await differences.getByRole("heading", { name: "Estimated subtotal · 2 of 3 foods", exact: true }).waitFor();
  await differences.getByText("AI estimate", { exact: true }).waitFor();
  await differences.getByText(/Not counted: Sauce\./).waitFor();
  assert.equal(await button("Use first review").getAttribute("aria-pressed"), "true", "a recommendation of B is not a selection of B");
  assert.equal(await image.getAttribute("src"), original);
  assert.ok(await main.evaluate((e) => e.scrollWidth <= 320));
  await button("Use B in chat").press("Enter");
  await main.getByText(/Using estimate B .*fixture-vision-b/).waitFor();
  await main.getByTestId("chat-draft-totals").getByText("208 kcal", { exact: true }).waitFor();
  const note = field("Meal message");
  await note.fill("I only ate 120 g of the rice.");
  await button("Send").press("Enter");
  assert.equal(posted().length, 3, "the plan didn't pre-approve even the preconfigured Chat model");
  const chat = result("/meal-chat");
  await consent();
  const corrected = await chat;
  assert.deepEqual(corrected.request().postDataJSON(), {
    mode: "conversation", baseRevision: empty.revision, message: "I only ate 120 g of the rice.", sourceProposal: { document: b.document, proposalToken: b.proposalToken },
  });
  const edit = await corrected.json();
  assert.equal(edit.decision, "proposal");
  assert.ok(edit.proposalToken && edit.proposalToken !== b.proposalToken);
  assert.equal(edit.preview.items[0].id, b.preview.items[0].id);
  assert.deepEqual(edit.preview.items[0].portion, { quantity: 120, unit: "g" });
  assert.deepEqual(edit.preview.items.slice(1), b.preview.items.slice(1), "only B’s measured rice changed");
  assert.equal(posted().at(-1).model, "fixture-text");
  assert.equal(posted().at(-1).source, "personal");
  assert.equal(records.some((r) => r.method === "PATCH" || r.path.endsWith("/confirm")), false);
  assert.deepEqual(await page.evaluate(async (url) => (await fetch(url)).json(), `${created.url()}/${empty.draftId}`), empty);
});

test("declining or replacing a workflow photo sends nothing and a local-only run never checks GitHub", { timeout: 45_000 }, async (t) => {
  const { page, main, button, field, records, posted, pick, result } = await editor(t);
  const entered = records.length;
  const uploads = await observeUploads(page);
  await page.setViewportSize({ width: 1100, height: 900 });
  await pick();
  const preview = main.getByRole("img", { name: "Selected meal photo" });
  const previous = await preview.getAttribute("src");
  await button("Chat about this meal").click();
  await field("Meal message").fill("Unsent note for this meal");
  await button("View selected photo").click();
  const open = button("Analysis workflow"), review = button("Review one-run plan");
  await open.press("Enter");
  await review.press("Enter");
  const dialog = page.getByRole("dialog");
  await button("Cancel", dialog).press("Enter");
  await review.press("Enter");
  // A file picker already open when the dialog appeared can still dispatch a change.
  const oldRun = await button("Run 1 step", dialog).elementHandle();
  const replacement = await phoneFile("cover.jpg", "image/jpeg");
  const release = await holdPhotoDecode(page, () => page.locator('input[aria-label="Meal photo file"]').setInputFiles(replacement));
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await preview.getAttribute("src"), previous, "retain the previous preview during validation");
  assert.ok(await open.isDisabled(), "the previous photo cannot acquire a new plan during replacement");
  assert.ok(await button("Analyze photo").isDisabled());
  assert.ok(await button("Find similar saved meals").isDisabled());
  assert.ok(await button("Clear photo").isEnabled());
  await oldRun.evaluate(e => e.click());
  await release();
  await page.waitForFunction(old => {
    const img = document.querySelector('img[alt="Selected meal photo"]');
    return img?.complete && img.naturalWidth && img.src !== old;
  }, previous);
  const selected = await preview.evaluate(async img => [...new Uint8Array(await (await fetch(img.src)).arrayBuffer())]);
  assert.deepEqual(Buffer.from(selected), replacement.buffer);
  await oldRun.evaluate(e => e.click());
  await oldRun.dispose();
  assert.deepEqual(posted(), []);
  assert.equal(records.some((r) => r.method === "POST" && r.path === "/drafts"), false);
  await open.press("Enter");
  await review.press("Enter");
  const a = result("/analyze");
  await button("Run 1 step", dialog).press("Enter");
  await a;
  await main.getByText(/Workflow complete/).waitFor();
  assert.equal(posted().length, 1);
  assert.equal(records.filter(r => r.method === "POST" && r.path === "/drafts").length, 1);
  assert.deepEqual(await uploads.evaluate(images => Promise.all(images.map(async image => [...new Uint8Array(await image.arrayBuffer())]))),
    [selected], "only the freshly reviewed replacement is uploaded, once");
  await uploads.dispose();
  assert.equal(posted()[0].expectedLocal, "qwen3-vl:2b-instruct");
  assert.equal(records.slice(entered).some((r) => r.path.startsWith("/account/copilot") || r.provider), false);
  await button("Back to chat").click();
  assert.equal(await field("Meal message").inputValue(), "Unsent note for this meal");
});

test("a reused A survives a denied workflow B without replay, fallback or advisory", { timeout: 50_000 }, async (t) => {
  const { page, main, button, field, records, posted, fixture, pick, hosted, analyze } = await editor(t, handoffAccount);
  await pick();
  const first = await (await analyze()).json();
  await button("Back to chat").click();
  await field("Meal message").fill("Do not lose this edit");
  await button("Review original photo").click();
  await button("Analysis workflow").press("Enter");
  await button("Include independent estimate B").click();
  await hosted("Second opinion", "fixture-vision-a");
  await button("Include advisory on A and B").press("Enter");
  await button("Review one-run plan").press("Enter");
  const dialog = page.getByRole("dialog");
  await dialog.getByText(/Reuse A .*qwen3-vl:2b-instruct.*No rerun/).waitFor();
  await button("Allow Estimate B to GitHub for this run", dialog).press("Enter");
  fixture.failure = { status: 422, code: "copilot_model_unavailable", wait: "0" };
  await button("Run these 2 steps", dialog).press("Enter");
  await main.getByText(/Workflow stopped at Estimate B/).waitFor();
  await main.getByRole("alert").getByText(/isn’t available to this account/).waitFor();
  assert.deepEqual(posted().map((r) => [r.path, r.model]), [[posted()[0].path, undefined], [posted()[0].path, "fixture-vision-a"]]);
  assert.equal(records.filter((r) => r.path === "/drafts" && r.method === "POST").length, 1);
  assert.equal(await button("Review one-run plan").count(), 0, "an attempted B can't be silently retried by a workflow");
  assert.ok(await button("Apply to draft").isEnabled());
  await button("Back to chat").click();
  assert.equal(await field("Meal message").inputValue(), "Do not lose this edit");
  await main.getByText(/Using estimate A · Local/).waitFor();
  assert.ok(first.proposalToken);
  assert.equal(records.some((r) => r.method === "PATCH" || r.path.endsWith("/confirm")), false);
});

test("a reviewer-only workflow can be canceled without rerunning two held estimates or accepting a late advisory", { timeout: 55_000 }, async (t) => {
  const { page, main, button, field, group, posted, fixture, records, mode, pick, hosted, open } = await editor(t);
  await reportPhotoProvenance(page);
  await page.setViewportSize({ width: 1100, height: 900 });
  await pick();
  await button("Analysis workflow").press("Enter");
  await button("Include independent estimate B").click();
  await hosted("Second opinion", "fixture-vision-b", "Notebook Copilot");
  await field("Second opinion reasoning effort").selectOption("high");
  fixture.onHosted = async (path) => { if (path.endsWith("/analyze")) await mode("meal-chat"); };
  await button("Review one-run plan").click();
  const dialog = page.getByRole("dialog");
  await button("Allow Estimate B to GitHub for this run", dialog).press("Enter");
  await button("Run these 2 steps", dialog).press("Enter");
  await main.getByText(/Workflow complete/).waitFor();
  await button("Include advisory on A and B").press("Enter");
  await hosted("Reviewer", "fixture-vision-b"); // Same ID as B, but a different connection and reasoning.
  // Keep the real multipart transport; delay only delivery of its verified advisory to the client.
  const delayed = await page.evaluateHandle(() => {
    const original = window.fetch;
    const { promise: held, resolve: observed } = Promise.withResolvers();
    const { promise: gate, resolve: release } = Promise.withResolvers();
    window.fetch = async (input, options) => {
      const response = await original(input, options);
      if (!response.url.endsWith("/review-comparison")) return response;
      window.fetch = original;
      observed([response.status, (await response.clone().json()).recommendation]);
      await gate;
      return response;
    };
    return { held, release };
  });
  await button("Review one-run plan").press("Enter");
  await dialog.getByText(/Reuse A .*No rerun/).waitFor();
  await dialog.getByText(/Reuse B .*No rerun/).waitFor();
  await button("Allow Advisory to GitHub for this run", dialog).press("Enter");
  await button("Run 1 step", dialog).press("Enter");
  assert.deepEqual(await delayed.evaluate(({ held }) => held), [200, "uncertain"], "hold a real signed-source advisory");
  await main.getByText("Step 1 of 1 · Advisory in progress.").waitFor();
  await button("Cancel workflow").press("Enter");
  await main.getByText(/Workflow stopped at Advisory/).waitFor();
  await delayed.evaluate(async ({ release }) => {
    release();
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  await delayed.dispose();
  await main.getByText("Two opinions · Same photo").waitFor();
  assert.equal(await main.getByTestId("comparison-advisory").count(), 0);
  await button("Use B in chat").press("Enter");
  await main.getByText(/Using estimate B .*fixture-vision-b/).waitFor();
  const bModel = button("Chat model · Notebook Copilot · organization plan · fixture-vision-b · high reasoning");
  await bModel.waitFor();
  await button("Review original photo").click();
  await button("Use A in chat").click();
  await button("Chat model · Local · Ollama · qwen3-vl:2b-instruct").waitFor();
  await button("Review original photo").click();
  await button("Use B in chat").click();
  await bModel.waitFor();
  await page.route("**/api/v1/inference/azure-chat", r => r.fulfill({ json: {
    code: "ready", deployment: "fixture-vision-b", guidance: "Synthetic operator deployment." } }));
  await open("Chat");
  await button("Azure OpenAI", group("Chat")).click();
  const azure = button("Chat model · Azure OpenAI · notebook operator’s deployment · fixture-vision-b");
  await azure.waitFor();
  await button("Review original photo").click();
  await button("Use A in chat").click();
  await azure.waitFor();
  assert.equal(await main.getByTestId("comparison-advisory").count(), 0);
  await page.reload();
  await button("Analysis workflow").waitFor();
  assert.equal(await button("Analysis workflow").getAttribute("aria-expanded"), "false");
  assert.deepEqual(posted().map((r) => [r.path.split("/").pop(), r.model]), [
    ["analyze", undefined], ["analyze", "fixture-vision-b"], ["review-comparison", "fixture-vision-b"],
  ]);
  assert.equal(records.some((r) => r.method === "PATCH" || r.path.endsWith("/confirm")), false);
});

test("one second photo, optional advisory and independently consented text chat use the chosen signed review", { timeout: 90_000 }, async (t) => {
  const { page, main, button, field, group, result, count, posted, fixture, records, mode, pick, open, hosted, consent, analyze } = await editor(t);
  await pick();
  await open("Photo");
  assert.equal(count("/models"), 0);
  const firstResponse = await analyze();
  const first = await firstResponse.json();
  assert.equal(posted().length, 1);
  assert.equal(posted()[0].provider, undefined);
  const original = await form(firstResponse);
  const review = main.getByTestId("proposal-review");
  await review.getByRole("heading", { name: "Lunch tray" }).waitFor();
  await button("Compare with another model").press("Enter");
  const extra = button("Get a second opinion");
  assert.ok(await extra.isDisabled(), "the original provider/model cannot be used twice");
  fixture.connection = "actual"; // The W5 stack is connector-disabled, not a real GitHub account.
  await button("My Copilot", group("Second opinion")).click();
  await main.getByText(/My Copilot isn’t enabled or configured/).waitFor();
  assert.equal(count("/models"), 0);
  fixture.connection = "connected";
  await button("Check GitHub models again", group("Second opinion")).click();
  const modelChoice = field("Second opinion GitHub model");
  await modelChoice.waitFor();
  assert.equal(await modelChoice.inputValue(), "", "no model or entitlement is assumed");
  assert.equal(await modelChoice.locator('option[value="fixture-text"]').count(), 0);
  await modelChoice.selectOption("fixture-vision-a");
  const level = field("Second opinion reasoning effort");
  assert.equal(await level.locator('option[value="max"]').count(), 0, "Max is absent unless the selected model advertises it");
  await extra.click();
  await page.getByRole("dialog").getByText(/same meal photo; not the first review/).waitFor();
  await consent(false);
  await modelChoice.selectOption("fixture-vision-b");
  await level.selectOption("max");
  await level.focus();
  await assertVisibleFocus(level);
  await assertReadable(level, "dark");
  await button("Close comparison").click();
  assert.equal(posted().length, 1);
  assert.ok(await review.getByRole("button", { name: "Apply to draft" }).isEnabled());
  await button("Compare with another model").click();
  await mode("meal-chat");
  fixture.failure = { status: 504, code: "ai_timeout", wait: "1" };
  const timeout = result("/analyze", 504);
  await extra.click();
  assert.equal(posted().length, 1, "changing model, closing, re-opening or requesting confirmation never sends the photo");
  await consent();
  await timeout;
  await main.getByRole("alert").getByText(/No second review was added/).waitFor();
  fixture.failure = false;
  await button("Back to chat").click();
  await field("Meal message").fill("Keep this note while retrying B");
  await button("Review original photo").click();
  await button("Compare with another model").click();
  await button("Retry estimate B").click();
  await page.getByRole("dialog").getByText(/Last manual retry.*additional Copilot credits/).waitFor();
  assert.equal(posted().length, 2, "expiry of cooldown and opening a retry prompt send nothing");
  const response = result("/analyze");
  await consent();
  const secondResponse = await response, second = await secondResponse.json();
  assert.deepEqual(posted().map(({ model, effort }) => [model, effort]), [
    [undefined, undefined], ["fixture-vision-b", "max"], ["fixture-vision-b", "max"],
  ], "only B was retried, with its exact model and reasoning effort");
  assert.deepEqual((await form(secondResponse)).bytes, original.bytes, "both analyze requests carry exactly the same selected image");
  assert.notEqual(first.proposalToken, second.proposalToken);
  const diff = main.getByTestId("candidate-differences");
  await diff.getByRole("heading", { name: "Compare what each model saw" }).waitFor();
  assert.ok(await diff.evaluate((e) => e === document.activeElement), "the new difference list receives keyboard focus once");
  assert.match(await diff.innerText(), /Not identified/);
  assert.match(await diff.innerText(), /160 g/);
  assert.match(await diff.innerText(), /Excluded/);
  assert.match(await diff.innerText(), /Things to check: Was there added oil/);
  assert.equal(await button("Use first review").getAttribute("aria-pressed"), "true");
  assert.ok(await main.evaluate((e) => e.scrollWidth <= 320), "comparison fits a phone width");
  assert.ok(await button("Use B in chat").isDisabled(), "retrying B doesn't discard the deliberate Chat edit");
  await button("Use A in chat").click();
  assert.equal(await field("Meal message").inputValue(), "Keep this note while retrying B");
  await field("Meal message").fill("");
  await button("Review original photo").click();

  await button("Ask a reviewer about differences").click();
  await hosted("Reviewer", "fixture-vision-a");
  const advisory = button("Request one advisory");
  assert.equal(count("/review-comparison"), 0);
  fixture.failure = { status: 503, code: "ai_busy", wait: "1" };
  const busy = result("/review-comparison", 503);
  await advisory.click();
  await page.getByRole("dialog").getByText(/structured food estimates from both candidates/).waitFor();
  await consent();
  await busy;
  await main.getByRole("alert").getByText(/No advisory was added/).waitFor();
  fixture.failure = false;
  await button("Retry advisory").click();
  await page.getByRole("dialog").getByText(/Last manual retry.*both candidates.*additional Copilot credits/).waitFor();
  assert.equal(count("/review-comparison"), 1);
  const judged = result("/review-comparison");
  await consent();
  const third = await form(await judged);
  assert.deepEqual(third.bytes, original.bytes);
  assert.deepEqual([...third.form.keys()].sort(), ["baseRevision", "candidateA", "candidateB", "image"]);
  for (const [field, reply] of [["candidateA", first], ["candidateB", second]]) {
    assert.deepEqual(JSON.parse(third.form.get(field)), { document: reply.document, proposalToken: reply.proposalToken });
  }
  await main.getByTestId("comparison-advisory").getByText("Reviewer is uncertain").waitFor();
  assert.equal(await button("Use first review").getAttribute("aria-pressed"), "true", "a reviewer cannot pick or apply a candidate");
  assert.equal(count("/review-comparison"), 2);
  assert.equal(await button("Retry advisory").count(), 0);
  await button("Use second opinion").click();
  await review.getByRole("heading", { name: "Rice plate" }).waitFor();
  await button("Use B in chat").press("Enter");
  await main.getByText("Using estimate B · No hosted generation reported · Requested: My Copilot · your plan · fixture-vision-b · max reasoning · Not applied").waitFor();
  await button("Chat model · Photo model unavailable").waitFor();
  const composer = field("Meal message"), send = button("Send");
  assert.ok(await composer.evaluate((e) => e === document.activeElement), "using B in Chat focuses the composer");
  await composer.fill("deliberate unsent note");
  assert.ok(await send.isDisabled(), "a requested hosted model without reported photo provenance isn't a Chat choice");
  await button("Review original photo").click();
  assert.ok(await button("Use first review").isDisabled());
  await button("Use B in chat").click();
  assert.equal(await composer.inputValue(), "deliberate unsent note");
  await hosted("Chat", "fixture-text");
  assert.equal(await field("Chat reasoning effort").count(), 0);
  let before = records.length;
  await composer.fill("What about macros?");
  await send.click();
  await main.getByText("Notebook calculation · No model call").waitFor();
  assert.equal(records.length, before, "informational turn uses no server or model");
  await composer.fill("I only ate 120 g of the rice.");
  await send.click();
  await page.getByRole("dialog").getByText(/no photo, transcript or saved history/).waitFor();
  await consent(false);
  assert.equal(count("/meal-chat"), 0, "changing the photo/reviewer choice and canceling Chat do not send the correction");
  assert.equal(await composer.inputValue(), "I only ate 120 g of the rice.");
  const chatResponse = result("/meal-chat");
  await send.click();
  await consent();
  const corrected = await chatResponse, edit = await corrected.json();
  assert.deepEqual(corrected.request().postDataJSON(), {
    mode: "conversation", baseRevision: second.baseRevision, message: "I only ate 120 g of the rice.",
    sourceProposal: { document: second.document, proposalToken: second.proposalToken },
  }, "only the selected signed document and new correction go to the server, no prior turn or photo");
  assert.deepEqual(posted().map(({ model }) => model), [undefined, "fixture-vision-b", "fixture-vision-b", "fixture-vision-a", "fixture-vision-a", "fixture-text"]);
  await review.getByText("My Copilot · your plan · fixture-text").waitFor();
  const applied = page.waitForResponse((r) => r.request().method() === "PATCH");
  await button("Apply to draft").click();
  const saved = await applied;
  assert.equal(saved.status(), 200);
  assert.deepEqual(saved.request().postDataJSON(), { expectedRevision: edit.baseRevision, document: edit.document, proposalToken: edit.proposalToken });
  assert.equal(count("/confirm"), 0, "applying the chosen chain never logs it");
  const draft = await saved.json();
  assert.deepEqual(draft.document, edit.preview);
  await page.waitForURL(url => url.searchParams.get("draft") === draft.draftId);
  before = count("/models");
  const generations = posted().length;
  await page.reload();
  const rice = main.getByTestId("draft-item-1");
  await rice.getByRole("heading", { name: edit.preview.items[0].name, exact: true }).waitFor();
  await rice.getByText(/120 g · Included/).waitFor();
  await main.getByTestId("draft-item-2").getByText(/1 piece · Excluded/).waitFor();
  const preview = main.getByRole("img", { name: "Selected meal photo" });
  assert.equal(await preview.count(), 0);
  assert.equal(await field("Keep photo with logged meal").count(), 0);
  assert.equal(await review.count(), 0);
  assert.equal(await page.getByRole("dialog").count(), 0);
  await button("Meal photo").click();
  await group("Photo").getByRole("button", { name: "Photo model · Local · Ollama" }).waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(posted().length, generations, "resuming and opening Photo never replay a model request");
  assert.equal(count("/models"), before);
  assert.equal(await main.getByTestId("proposal-review").count(), 0);
  const stored = await page.evaluate(() => ({ local: Object.keys(localStorage), tab: Object.entries(sessionStorage) }));
  assert.deepEqual(stored.local, []);
  assert.equal(stored.tab.length, 1);
  assert.ok(stored.tab[0][0].endsWith(fixture.verifiedOwner));
  assert.deepEqual(JSON.parse(stored.tab[0][1]), {
    "personal:second": { id: "fixture-vision-b", effort: "max" }, "personal:reviewer": { id: "fixture-vision-a" }, "personal:chat": { id: "fixture-text" },
  }, "only scoped model preferences survived, no signed preview, consent, inputs or transcript");
});

test("canceling an in-flight comparison and disconnecting never replace the photo or revive an old proof", { timeout: 55_000 }, async (t) => {
  const { page, main, button, field, count, posted, fixture, pick, hosted, consent, analyze, base } = await editor(t, mixedIntakeAccount);
  await page.setViewportSize({ width: 1100, height: 900 });
  await pick();
  await hosted("Photo", "fixture-vision-a");
  const first = await (await analyze(true)).json();
  const img = main.getByRole("img", { name: "Selected meal photo" });
  const url = await img.getAttribute("src");
  await button("Compare with another model").click();
  await hosted("Second opinion", "fixture-vision-b");
  let release;
  fixture.hold = new Promise((ok) => { release = ok; });
  const sending = page.waitForRequest((req) => req.url().endsWith("/analyze") && req.headers()[model] === "fixture-vision-b");
  await button("Get a second opinion").click();
  await consent();
  await sending;
  await button("Close comparison").click();
  await main.getByText(/Second opinion canceled/).waitFor();
  release();
  fixture.hold = undefined;
  assert.equal(await img.getAttribute("src"), url);
  assert.ok(await button("Apply to draft").isEnabled(), "the original stays usable after canceling the extra call");
  assert.equal(await main.getByTestId("candidate-differences").count(), 0);
  await button("Compare with another model").click();
  await button("Retry estimate B").waitFor();
  await button("Close comparison").click();
  assert.equal(count("/analyze"), 2, "canceling an in-flight call offers but never starts a retry");

  await button("Back to chat").click();
  const note = field("Meal message");
  await note.fill("A deliberate note that has not been sent");
  await hosted("Chat", "fixture-text");
  await button("Send").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Send once to GitHub" }).waitFor();
  const other = await page.context().newPage();
  await other.goto(`${base}/sample`);
  await other.getByRole("heading", { name: "Guest sample" }).waitFor();
  await other.evaluate(() => window.dispatchEvent(new Event("nomnomcam:copilot-connection-changed")));
  await dialog.waitFor({ state: "hidden" });
  await other.close();
  assert.equal(await note.inputValue(), "A deliberate note that has not been sent");
  await main.getByRole("button", { name: "Chat model · My Copilot · Choose a model" }).waitFor();
  await button("Review original photo").click();
  const review = main.getByTestId("proposal-review");
  await review.getByText(/Out of date · Read-only/).waitFor();
  assert.equal(await button("Retry estimate B").count(), 0, "disconnect revokes the outstanding retry");
  assert.equal(await button("Apply to draft").count(), 0);
  assert.equal(await img.getAttribute("src"), url, "disconnect revokes consent/proofs, not the user’s input");
  assert.equal(count("/meal-chat"), 0);
  await field("Meal name").fill("Independent manual draft edit");
  const saved = page.waitForResponse((r) => r.request().method() === "PATCH");
  await button("Save unlogged draft").click();
  assert.equal((await saved).status(), 200);
  await button("Back to chat").click();
  assert.equal(await note.inputValue(), "A deliberate note that has not been sent", "revision/key remount does not discard unsent text");
  await button("Review original photo").click();
  assert.equal(await button("Apply to draft").count(), 0);
  await button("Clear photo").click();
  await main.getByRole("button", { name: "Photo model · Local · Ollama" }).waitFor();
  assert.equal(await main.getByTestId("proposal-review").count(), 0);
  assert.equal(count("/confirm"), 0);
  assert.equal(posted().length, 2);
  assert.ok(first.proposalToken);
});

test("menu and recipe inference require one confirmation while catalog and portion operations stay private", { timeout: 55_000 }, async (t) => {
  const { page, main, button, field, count, hosted, consent, records, result, image } = await editor(t, mixedIntakeAccount);
  await button("Menu photo or text").click();
  const menu = main.getByRole("group", { name: "Read one printed menu item" });
  await field("Menu photo file").setInputFiles(image);
  await hosted("Menu", "fixture-vision-b");
  await hosted("Search terms", "fixture-text");
  await field("Menu dish name").fill("a private synthetic meal name");
  const searched = page.waitForResponse((r) => r.url().includes("/api/v1/foods/references?"));
  await button("Search menu names").click();
  await searched;
  assert.equal(count("/inference/menu-photo"), 0);
  assert.equal(count("/inference/food-aliases"), 0, "selecting GitHub never changes plain Search into a hosted request");
  const publicQuery = field("Public food query for GitHub");
  assert.equal(await publicQuery.inputValue(), "", "the private catalog search is not copied into a hosted prompt");
  const ask = button("Try alternate names automatically");
  assert.equal(await ask.isDisabled(), true);
  await button("Use this search text").click();
  assert.equal(await publicQuery.inputValue(), "a private synthetic meal name");
  assert.equal(count("/inference/food-aliases"), 0, "copying text does not send it");
  await publicQuery.fill("Synthetic public pork dumpling");
  await ask.click();
  await page.getByRole("dialog").getByText(/Public query: “Synthetic public pork dumpling”/).waitFor();
  await consent(false);
  assert.equal(count("/inference/food-aliases"), 0);
  const alias = result("/inference/food-aliases");
  const local = page.waitForResponse(r => r.url().includes("/api/v1/foods/references?query=pork+soup+dumplings"));
  await ask.click(); await consent();
  assert.deepEqual((await alias).request().postDataJSON(), { query: "Synthetic public pork dumpling" });
  assert.equal((await local).request().headers()[provider], undefined);
  await main.getByText("Local catalog · Search wording from My Copilot · your plan · fixture-text", { exact: true }).waitFor();
  assert.equal(count("/inference/food-aliases"), 1);
  assert.equal(await field("Menu dish name").inputValue(), "a private synthetic meal name", "Auto retains the original local search");
  await button("Read menu photo", menu).click();
  await consent(false);
  assert.equal(count("/inference/menu-photo"), 0);
  const extracted = result("/inference/menu-photo");
  await button("Read menu photo", menu).click();
  await consent();
  assert.deepEqual([...(await form(await extracted)).form.keys()], ["image"]);
  await menu.getByText("Menu reading · My Copilot · your plan · fixture-vision-b").waitFor();

  await button("Recipe").click();
  await button("Paste recipe text").click();
  const text = "Pantry supper\nZemara powder to taste";
  await field("Recipe text").fill(text);
  await hosted("Recipe text", "fixture-text");
  const read = result("/inference/recipe-text");
  await button("Read recipe").click();
  await page.getByRole("dialog").getByText(/only the recipe text in the field; no photo or diary history/).waitFor();
  await page.getByRole("dialog").getByText(/Recipe text: “Pantry supper\s+Zemara powder to taste”/).waitFor();
  await consent();
  assert.deepEqual((await read).request().postDataJSON(), { text });
  await main.getByText("Recipe reading · My Copilot · your plan · fixture-text").waitFor();
  await field("Portions made").fill("4");
  await field("Portions eaten").fill("1");
  const calculated = result("/recipes/review");
  await button("Calculate portions").click();
  await calculated;
  await button("Restaurant").click();
  await button("Barcode").click();
  assert.deepEqual(records.filter((r) => r.provider).map((r) => [r.path, r.model]), [
    ["/inference/food-aliases", "fixture-text"], ["/inference/menu-photo", "fixture-vision-b"], ["/inference/recipe-text", "fixture-text"],
  ]);
  assert.equal(count("/confirm"), 0);
});

test("hosted photo comparison excludes duplicate models and retains the signed first review on quota failure", { timeout: 60_000 }, async (t) => {
  const { page, main, button, field, group, result, count, posted, fixture, pick, hosted, consent, analyze, open } = await editor(t, mixedIntakeAccount);
  await reportPhotoProvenance(page);
  await button("Chat about this meal").click();
  await open("Chat");
  await button("Local · Ollama", group("Chat")).click();
  await button("Meal photo").click();
  await pick();
  await hosted("Photo", "gpt-6.2-sol");
  await field("Photo reasoning effort").selectOption("max");
  await button("Analyze photo").click();
  await consent(false);
  await pick();
  assert.equal(count("/analyze"), 0, "canceling and replacing the photo needs fresh consent");
  const first = await (await analyze(true)).json();
  await button("Compare with another model").click();
  await button("My Copilot", group("Second opinion")).click();
  const next = field("Second opinion GitHub model");
  assert.equal(await next.locator('option[value="gpt-6.2-sol"]').count(), 0);
  await next.selectOption("fixture-vision-b");
  fixture.failure = { status: 429, code: "ai_quota", wait: "2" };
  const refused = result("/analyze", 429);
  await button("Get a second opinion").click();
  await consent();
  await refused;
  await main.getByRole("alert").getByText(/No second review was added.*limit/).waitFor();
  const retry = button("Retry estimate B");
  assert.ok(await retry.isDisabled(), "Retry-After is enforced");
  await main.getByText(/Retry available after/).waitFor();
  await button("Close comparison").click();
  const review = main.getByTestId("proposal-review");
  await review.getByText("My Copilot · your plan · gpt-6.2-sol · max reasoning · Not logged", { exact: true }).waitFor();
  await button("Compare with another model").click();
  await retry.click();
  await page.getByRole("dialog").getByText(/Last manual retry.*additional Copilot credits/).waitFor();
  await consent(false);
  assert.equal(count("/analyze"), 2, "a cooldown or canceled confirmation does not spend the retry");
  const refusedAgain = result("/analyze", 429);
  await retry.click();
  await consent();
  await refusedAgain;
  await main.getByText(/Both attempts used.*first review/).waitFor();
  assert.equal(await retry.count(), 0, "no third attempt after two failures");
  await button("Close comparison").click();
  const saved = result(posted()[0].path.replace(/\/analyze$/, ""));
  await button("Apply to draft").click();
  assert.deepEqual((await saved).request().postDataJSON(), {
    expectedRevision: first.baseRevision, document: first.document, proposalToken: first.proposalToken,
  });
  assert.deepEqual(posted().map(({ model }) => model), ["gpt-6.2-sol", "fixture-vision-b", "fixture-vision-b"],
    "one approved retry, no rerun of A or fallback");
  await button("Chat model · Local · Ollama").waitFor();
  assert.equal(count("/confirm"), 0);
});

test("photo diagnostics distinguish preparing the draft from a gateway timeout without resending the photo", { timeout: 45_000 }, async (t) => {
  const { page, main, field, button, group, hosted, consent, result, base } = await editor(t, mixedIntakeAccount);
  const encoded = await page.evaluate(() => {
    const c = document.createElement("canvas"); c.width = c.height = 16;
    c.getContext("2d").fillRect(4, 4, 8, 8);
    return c.toDataURL("image/jpeg").split(",")[1];
  });
  await field("Meal photo file").setInputFiles({ name: "private-fixture.jpg", mimeType: "image/jpeg", buffer: Buffer.from(encoded, "base64") });
  await hosted("Photo", "gpt-6.2-sol");
  await field("Photo reasoning effort").selectOption("max");
  const drafts = `${base}/api/v1/drafts`, writes = [];
  const stills = await observeUploads(page);
  page.on("request", r => { if (r.method() !== "GET") writes.push(r); });
  const send = async () => { await button("Analyze photo").click(); await consent(); };
  // Use the real mounted Kestrel error/trace ID, not arbitrary fields from an error-page fixture.
  await page.route(drafts, route => route.continue({ postData: JSON.stringify({ ...route.request().postDataJSON(), title: "" }) }), { times: 1 });
  const rejected = result("/drafts", 422);
  await send();
  const problem = await (await rejected).json();
  assert.equal(problem.code, "invalid_diary");
  const alert = main.getByRole("alert");
  await alert.getByText(`Support: create-draft · api · HTTP 422 · invalid_diary · request ${problem.requestId}`).waitFor();
  assert.equal(writes.length, 1, "failed to create the unlogged draft; the image wasn't submitted");

  await page.route("**/api/v1/drafts/*/analyze", route => route.fulfill({ status: 504, contentType: "text/html",
    body: "<html><title>504 Gateway Time-out</title><p>private gateway detail</p></html>" }), { times: 1 });
  const timedOut = result("/analyze", 504);
  await button("Analyze photo").click();
  await page.getByRole("dialog").waitFor();
  assert.equal(writes.length, 1, "selection and opening the consent dialog don't create or submit anything");
  await consent();
  const timed = await timedOut;
  await alert.getByText(/gateway stopped waiting for photo analysis.*may or may not have finished.*Nothing was retried or applied/).waitFor();
  const details = alert.getByText("Support: analyze-photo · http · HTTP 504 · request_failed");
  await details.waitFor();
  assert.notEqual(await details.evaluate(el => getComputedStyle(el).userSelect), "none");
  const text = await alert.innerText();
  assert.doesNotMatch(text, /private gateway detail|private-fixture|\/drafts\//);
  const path = new URL(timed.url()).pathname;
  assert.match(path, /\/drafts\/[a-f0-9-]{36}\/analyze$/);
  assert.deepEqual(writes.map(r => [r.method(), r.url(), r.headers()[model], r.headers()[effort]]), [
    ["POST", drafts, undefined, undefined], ["POST", drafts, undefined, undefined],
    ["POST", timed.url(), "gpt-6.2-sol", "max"],
  ]);
  assert.equal(timed.request().headers()[provider], "github-copilot");
  assert.equal(timed.request().headers()[sourceHeader], "personal");
  assert.ok(timed.request().headers()["x-csrf-token"]);
  const input = await form(timed);
  assert.equal(input.form.get("baseRevision"), "1");
  const signatures = await stills.evaluate(images => Promise.all(images.map(async image =>
    [...new Uint8Array(await image.slice(0, 3).arrayBuffer())])));
  assert.deepEqual(signatures, [[0xff, 0xd8, 0xff]]);
  await stills.dispose();

  const syntheticTrace = "0H00000000001:00000002";
  await page.route(timed.url(), route => route.fulfill({ status: 502, contentType: "application/problem+json",
    json: { status: 502, type: "urn:nomnomcam:problem:photo-review-model-response",
      code: "ai_invalid_output", requestId: syntheticTrace, detail: "private SDK text" } }), { times: 1 });
  await send();
  await alert.getByText(/photo model returned an unexpected reply/).waitFor();
  await alert.getByText(`Support: analyze-photo · api · HTTP 502 · ai_invalid_output · model-response · request ${syntheticTrace}`).waitFor();
  assert.doesNotMatch(await alert.innerText(), /private SDK text|local model/);
  await page.route(timed.url(), route => route.fulfill({ status: 200, contentType: "application/json", body: "{" }), { times: 1 });
  await send();
  await alert.getByText("Support: analyze-photo · response · HTTP 200 · invalid_response").waitFor();
  await hosted("Photo", "gpt-6.2-sol", "Notebook Copilot");
  await field("Photo reasoning effort").selectOption("medium");
  const changes = await page.evaluateHandle(() => {
    const observed = [];
    window.addEventListener("nomnomcam:copilot-connection-changed", event => observed.push(event.detail));
    return observed;
  });
  for (const code of ["copilot_authentication_failed", "copilot_not_connected"]) {
    await page.route(timed.url(), route => route.fulfill({ status: 409, json: { code } }), { times: 1 });
    await button("Analyze photo").click();
    await page.getByRole("dialog").getByText(/Notebook Copilot · organization plan · gpt-6\.2-sol · medium reasoning/).waitFor();
    await consent();
    await alert.getByText(`Support: analyze-photo · api · HTTP 409 · ${code}`).waitFor();
    if (code === "copilot_authentication_failed") await alert.getByText(/authenticate the notebook credential.*My Copilot was not used/).waitFor();
  }
  assert.deepEqual(await changes.jsonValue(), [], "a notebook SDK rejection or mismatched error cannot revoke My Copilot");
  await changes.dispose();
  await button("My Copilot", group("Photo")).click();
  await field("Photo reasoning effort").waitFor();
  assert.deepEqual([await field("Photo GitHub model").inputValue(), await field("Photo reasoning effort").inputValue()], ["gpt-6.2-sol", "max"]);
  assert.deepEqual(writes.slice(3).map(r => [r.url(), r.headers()[sourceHeader]]), [
    [timed.url(), "personal"], [timed.url(), "personal"], [timed.url(), "notebook"], [timed.url(), "notebook"],
  ], "same draft; each send uses the payer in its own consent dialog");
  await button("Manual entry").click();
  assert.ok(await field("Meal name").isEditable());
  await button("Describe meal in chat").click();
  await button("Chat model · Local · Ollama").waitFor();
  assert.equal(writes.length, 7, "no Apply, Log or automatic retry");
});
