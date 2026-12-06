import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { apiResponse, connectToLocalServices, runLive } from "./e2e-helpers.mjs";

test("the browser signs in with real mail, saves time zone, signs out and verifies deletion", {
  skip: !runLive && "set W3_URL and W3_MAILPIT_URL for the local live services",
  timeout: 145_000,
}, async (t) => {
  const { app, prefix, browser, getCode } = await connectToLocalServices(t);
  const requests = [];
  const pageErrors = [];
  async function openAccount(fromToday = false) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: "en-US" });
    page.setDefaultTimeout(10_000);
    page.on("request", (request) => requests.push(request));
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const bootstrap = apiResponse(page, app, prefix, "/auth/session", "GET", 200);
    if (fromToday) {
      await page.goto(`${app.origin}${prefix}/`);
      await page.getByRole("link", { name: "Sign in", exact: true }).click();
    } else {
      await page.goto(`${app.origin}${prefix}/account`);
    }
    const session = await sessionBody(await bootstrap, false);
    assert.equal(new URL(page.url()).pathname, `${prefix}/account`);
    await page.getByRole("heading", { name: "Sign in with email" }).waitFor();
    return { page, csrf: session.csrfToken };
  }

  async function signIn(page, csrf, email, checkBadCode = false) {
    await page.getByLabel("Email address", { exact: true }).fill(email);
    const challenge = apiResponse(page, app, prefix, "/auth/code", "POST", 202);
    const requestedAt = Date.now();
    await page.getByRole("button", { name: "Request email code" }).click();
    assertCsrf((await challenge).request(), csrf);
    const message = await getCode(email);
    const code = page.getByLabel("Six-digit code", { exact: true });
    const verify = page.getByRole("button", { name: "Verify and sign in" });
    await page.getByRole("status").getByText("Code requested. Check your email for six digits.").waitFor();
    assert.ok(await page.getByRole("button", { name: "Request another code" }).isDisabled());
    await page.getByText(/^Code expires in /).waitFor();
    if (checkBadCode) {
      await code.fill(message.code === "000000" ? "000001" : "000000");
      const wrong = apiResponse(page, app, prefix, "/auth/verify", "POST", 400);
      await verify.click();
      assert.equal((await (await wrong).json()).code, "invalid_challenge");
      await page.getByRole("alert").getByText(/couldn’t be verified/).waitFor();
      assert.equal(await page.getByRole("heading", { name: "Signed in", exact: true }).count(), 0);
    }
    await code.fill(message.code);
    const verification = apiResponse(page, app, prefix, "/auth/verify", "POST", 200);
    const bootstrap = apiResponse(page, app, prefix, "/auth/session", "GET", 200);
    await verify.click();
    assertCsrf((await verification).request(), csrf);
    const session = await sessionBody(await bootstrap, true);
    assert.ok(session.csrfToken !== csrf, "the authenticated antiforgery token must be refreshed");
    await page.getByRole("heading", { name: "Signed in", exact: true }).waitFor();
    return { csrf: session.csrfToken, messageId: message.id, requestedAt };
  }

  const first = await openAccount(true);
  const firstAuth = await signIn(first.page, first.csrf, `${randomUUID()}@example.test`, true);
  const zone = first.page.getByLabel("IANA time zone", { exact: true });
  await first.page.getByText("Current time zone: Etc/UTC").waitFor();
  await zone.fill("America/New_York");
  const saved = apiResponse(first.page, app, prefix, "/account/preferences", "PATCH", 200);
  await first.page.getByRole("button", { name: "Save time zone" }).click();
  assertCsrf((await saved).request(), firstAuth.csrf);
  await first.page.getByRole("status").getByText("Time zone saved.").waitFor();
  const restored = apiResponse(first.page, app, prefix, "/auth/session", "GET", 200);
  await first.page.reload();
  const restoredSession = await sessionBody(await restored, true);
  assert.equal(restoredSession.timeZone, "America/New_York");
  await first.page.getByText("Current time zone: America/New_York").waitFor();
  const signOut = apiResponse(first.page, app, prefix, "/auth/sign-out", "POST", 204);
  const anonymous = apiResponse(first.page, app, prefix, "/auth/session", "GET", 200);
  await first.page.getByRole("button", { name: "Sign out", exact: true }).click();
  assertCsrf((await signOut).request(), restoredSession.csrfToken);
  await sessionBody(await anonymous, false);
  await first.page.getByRole("status").getByText("You’ve signed out.").waitFor();
  assert.equal(await first.page.getByText("Current time zone: America/New_York").count(), 0);
  assert.equal(await first.page.getByLabel("Email address", { exact: true }).inputValue(), "");

  const second = await openAccount();
  const deleteEmail = `${randomUUID()}@example.test`;
  const deleteAuth = await signIn(second.page, second.csrf, deleteEmail);
  await second.page.getByRole("button", { name: "Begin account deletion" }).click();
  await second.page.getByRole("button", { name: "Cancel deletion" }).click();
  assert.equal(await second.page.getByLabel("Account email").count(), 0);
  await second.page.getByRole("button", { name: "Begin account deletion" }).click();
  await second.page.getByLabel("Account email").fill(deleteEmail);

  // The actual W1 address cooldown applies across both code purposes.
  await delay(Math.max(0, deleteAuth.requestedAt + 61_000 - Date.now()));
  const deleteChallenge = apiResponse(second.page, app, prefix, "/auth/code", "POST", 202);
  await second.page.getByRole("button", { name: "Request email code" }).click();
  const issue = (await deleteChallenge).request();
  assertCsrf(issue, deleteAuth.csrf);
  assert.equal(issue.postDataJSON().purpose, "delete_account");
  const fresh = await getCode(deleteEmail, deleteAuth.messageId);
  await second.page.getByLabel("Six-digit code").fill(fresh.code);
  const removed = apiResponse(second.page, app, prefix, "/account", "DELETE", 204);
  const afterDelete = apiResponse(second.page, app, prefix, "/auth/session", "GET", 200);
  await second.page.getByRole("button", { name: "Permanently delete account" }).click();
  assertCsrf((await removed).request(), deleteAuth.csrf);
  await sessionBody(await afterDelete, false);
  await second.page.getByRole("status").getByText("Your account was deleted.").waitFor();
  assert.equal(await second.page.getByLabel("Email address", { exact: true }).inputValue(), "");

  for (const page of [first.page, second.page]) {
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  }
  assert.deepEqual(pageErrors, []);
  assert.ok(requests.every((request) => new URL(request.url()).origin === app.origin));
  assert.ok(requests.every((request) => !request.headers().authorization), "the web client must never send a bearer token");
});

async function sessionBody(response, authenticated) {
  assert.equal(response.headers()["cache-control"], "private, no-store");
  const body = await response.json();
  assert.equal(body.authenticated, authenticated);
  assert.equal(body.available, true, "use the Mailpit development configuration for live sign-in");
  if (!authenticated) assert.equal(body.timeZone, null);
  assert.ok(body.csrfToken);
  return body;
}

function assertCsrf(request, expected) {
  assert.ok(request.headers()["x-csrf-token"] === expected, "the write must use its current bootstrap token");
}
