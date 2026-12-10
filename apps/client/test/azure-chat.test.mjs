import assert from "node:assert/strict";
import { test } from "node:test";
import { embedBrowserFixture, launchTestBrowser } from "./browser-helpers.mjs";

test("signed chat checks only local Azure configuration and sends one reviewed text turn per consent", { timeout: 150_000 }, async t => {
  const bundle = await embedBrowserFixture(t, "test/azure-chat-harness.tsx");
  const browser = await launchTestBrowser(t, process.env.CHROMIUM_PATH);
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  await page.clock.install();
  page.setDefaultTimeout(8000);
  const origin = "http://127.0.0.1:4567", deployment = "gpt-6.2-sol";
  const path = "/api/v1/drafts/00000000-0000-4000-8000-000000000001/meal-chat";
  const modelStatus = "/api/v1/inference/azure-chat", requests = [], unexpected = [], errors = [];
  const input = { name: "Pear", included: true, portion: { quantity: 1, unit: "piece" } };
  const document = { title: "Synthetic lunch", eatenAtUtc: "2030-01-01T12:00:00Z", diaryDate: "2030-01-01", items: [input] };
  const totals = { kcalMilli: null, carbsMg: null, proteinMg: null, fatMg: null };
  const preview = { ...document, entryTimeZone: "UTC", questions: [], assumptions: [], totals, items: [{ ...input,
    id: "00000000-0000-4000-8000-000000000002", nutrition: totals, food: null, origins: Object.fromEntries(
      ["name", "portion", "included", "group", ...Object.keys(totals)].map(k => [k, { kind: "estimated", pinned: false }])) }] };
  let ready = false, rejectDeployment = false;
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", async r => {
    const request = r.request(), url = new URL(request.url());
    if (url.origin === origin) {
      if (url.pathname === "/") return r.fulfill({ contentType: "text/html", body:
        '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/fixture.js"></script>' });
      if (url.pathname === "/fixture.js") return r.fulfill({ contentType: "application/javascript", path: bundle });
      const headers = request.headers(), body = request.postDataJSON();
      requests.push({ path: url.pathname, method: request.method(), body, headers });
      if (url.pathname === "/api/v1/auth/session") return r.fulfill({ json: { authenticated: true, available: true, timeZone: "UTC", csrfToken: "fixture-csrf" } });
      if (url.pathname === modelStatus && request.method() === "GET") return r.fulfill({ json: ready ?
        { code: "ready", deployment, guidance: "Configured locally. Image capability has not been checked." } :
        { code: "azure_not_configured", guidance: "Ask the notebook operator to configure the Azure deployment." } });
      if (url.pathname === path && request.method() === "POST") {
        const common = { baseRevision: 1, hosted: { source: "azure-openai", model: deployment } };
        if (rejectDeployment) return r.fulfill({ status: 422, json: { code: "azure_deployment_changed" } });
        return r.fulfill({ json: body.mode === "initial" ? { ...common, schemaVersion: "meal-intake.v1", decision: "proposal",
          proposal: { kind: "initialItems", foods: [{ name: "Pear", included: true }] }, document, preview, proposalToken: "fixture-proof", question: null } :
          { ...common, schemaVersion: "edit-proposal.v1", decision: "answer", answer: { message: "The reviewed meal contains a pear." },
            document: null, preview: null, proposal: null, proposalToken: null, question: null } });
      }
    }
    unexpected.push(`${request.method()} ${request.url()}`);
    return r.abort();
  });
  await page.goto(origin);
  const button = name => page.getByRole("button", { name, exact: true });
  await button("Photo model · Local · Ollama").click();
  await button("Azure OpenAI").click();
  await page.getByText("Ask the notebook operator to configure the Azure deployment.").waitFor();
  assert.equal(requests.filter(r => r.method !== "GET").length, 0, "checking the photo chooser sends nothing");
  await button("Open test draft chat").click();
  await button("Chat model · Local · Ollama").click();
  const composer = page.getByRole("textbox", { name: "Meal message" });
  const message = "I ate one pear.";
  await composer.fill(message);
  await button("Azure OpenAI").click();
  await page.getByText("Ask the notebook operator to configure the Azure deployment.").waitFor();
  assert.ok(await button("Send").isDisabled());
  ready = true;
  await button("Check Azure deployment again").click();
  await button(`Chat model · Azure OpenAI · notebook operator’s deployment · ${deployment}`).waitFor();
  const posts = () => requests.filter(r => r.method !== "GET");
  await button("Send").click();
  const dialog = page.getByRole("dialog");
  assert.match(await dialog.innerText(), /Microsoft Azure OpenAI.*no photo.*no capture GPS[\s\S]*gpt-6.2-sol[\s\S]*I ate one pear[\s\S]*notebook operator pays/i);
  await button("Cancel").click();
  assert.deepEqual(posts(), []);
  await button("Send").click();
  await dialog.waitFor();
  await page.clock.fastForward(15 * 60_000 + 1);
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(posts(), [], "an expired approval does not send anything");
  const localButton = await button("Local · Ollama").elementHandle();
  await button("Send").click();
  await dialog.waitFor();
  await localButton.evaluate(e => e.click()); // A queued source change invalidates an already open approval.
  await dialog.waitFor({ state: "hidden" });
  await button("Chat model · Local · Ollama").waitFor();
  assert.deepEqual(posts(), []);
  await button("Azure OpenAI").click();
  await button("Send").click();
  await button("Send once to Azure OpenAI").click();
  await page.getByText(/Review the foods you described:[\s\S]*Pear/).first().waitFor();
  assert.equal(posts().length, 1);
  assert.deepEqual(posts()[0].body, { baseRevision: 1, message, mode: "initial" });
  const next = "Which fruit was in my meal?";
  await composer.fill(next);
  await button("Send").click();
  await dialog.waitFor();
  assert.equal(posts().length, 1, "initial approval must not carry over to follow-ups");
  await button("Send once to Azure OpenAI").click();
  await page.getByText("The reviewed meal contains a pear.", { exact: true }).waitFor();
  assert.deepEqual(posts()[1].body, { baseRevision: 1, message: next, mode: "conversation", sourceProposal: { document, proposalToken: "fixture-proof" } });
  rejectDeployment = true;
  await composer.fill("Which food did I mention?");
  await button("Send").click();
  await button("Send once to Azure OpenAI").click();
  await page.getByText(/Check the Azure deployment again before sending anything/).waitFor();
  assert.ok(await button("Send").isDisabled());
  assert.equal(posts().length, 3);
  for (const r of posts()) {
    assert.equal(r.path, path);
    assert.equal(r.headers["x-csrf-token"], "fixture-csrf");
    assert.deepEqual(Object.fromEntries(Object.entries(r.headers).filter(([k]) => k.startsWith("x-nomnomcam-"))), {
      "x-nomnomcam-inference-provider": "azure-openai", "x-nomnomcam-inference-model": deployment });
  }
  assert.ok(requests.filter(r => r.path === modelStatus).every(r => r.method === "GET" && r.body === null));
  assert.deepEqual(unexpected, [], "no Copilot, Ollama, external request or diary write");
  assert.deepEqual(errors, []);
});
