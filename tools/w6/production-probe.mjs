import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getMailCode, localServiceUrl, readMailCode, readMailpit } from '../../apps/client/test/e2e-helpers.mjs';

const [phase, work, extra] = process.argv.slice(2);
const apiBase = '/api/v1';
const api = `/nomnomcam${apiBase}`;
const sessionCookie = '__Secure-NomNomCam.Session.v1';
const stateFile = join(work, 'accounts.json');
const syntheticAddress = /[a-z0-9._%+-]+@example\.test\b/i;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const nutrition = { kcalMilli: 123000, carbsMg: 18000, proteinMg: 7000, fatMg: 3000 };
const totalsMatch = value => Object.entries(nutrition).every(([key, amount]) => value?.[key] === amount);
let app;
let mailpit;

class GateError extends Error {}

function require(condition, message) {
  if (!condition) throw new GateError(message);
}

function containsCode(text, code) {
  return new RegExp(`(?<![a-f0-9])${code}(?![a-f0-9])`, 'i').test(text);
}

async function request(path, { status = 200, method = 'GET', body, headers, reason, target = app } = {}) {
  const label = `${method} ${path.replace(/[a-f0-9-]{36}/g, ':id')}`;
  let response;
  try {
    response = await fetch(new URL(`${api}${path}`, target), {
      method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new GateError(`${label} did not reach the local app`);
  }
  require(response.status === status, `${label} returned ${response.status}, expected ${status}`);
  const requestId = response.headers.get('x-request-id');
  require(requestId && response.headers.get('cache-control') === 'private, no-store', `${label} is missing the request ID or private no-store`);
  const text = await response.text();
  const wire = `${text}\n${[...response.headers].map(([key, value]) => `${key}: ${value}`).join('\n')}`;
  require(!syntheticAddress.test(wire), `${label} echoed a synthetic address`);
  const cookies = response.headers.getSetCookie();
  if (status === 204) {
    require(!text, `${label} returned a body with 204`);
    return { cookies };
  }
  const type = status >= 400 ? /^application\/problem\+json\b/ : /^application\/json\b/;
  require(type.test(response.headers.get('content-type') ?? ''), `${label} returned the wrong content type`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new GateError(`${label} did not return valid JSON`);
  }
  if (reason) require(data.code === reason && data.status === status && data.requestId === requestId,
    `${label} did not return the expected safe problem`);
  return { data, cookies, wire };
}

function client(initialCookie = '') {
  const jar = new Map(initialCookie.split('; ').filter(Boolean).map(pair => pair.split(/=(.*)/s, 2)));
  const header = () => [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
  let csrf;
  return {
    cookie: header,
    async call(path, options = {}) {
      const { method = 'GET', headers = {} } = options;
      const write = method !== 'GET';
      const result = await request(path, { ...options, headers: {
        ...(write ? { Origin: app.origin, 'X-CSRF-Token': csrf } : {}), Cookie: header(), ...headers,
      } });
      for (const raw of result.cookies) {
        const [name, value] = raw.split(';', 1)[0].split(/=(.*)/s, 2);
        if (value) jar.set(name, value);
        else jar.delete(name);
      }
      return result;
    },
    async bootstrap(authenticated, zone = authenticated ? 'Etc/UTC' : null, headers) {
      const { data } = await this.call('/auth/session', { headers });
      require(data.authenticated === authenticated && data.available === true && data.timeZone === zone &&
        typeof data.csrfToken === 'string' && data.csrfToken.length > 0, 'HTTPS sign-in bootstrap did not match the account state');
      csrf = data.csrfToken;
    },
  };
}

async function challenge(browser, email, purpose, previous) {
  const { data, wire } = await browser.call('/auth/code', { method: 'POST', status: 202, body: { email, purpose } });
  const requestedAt = Date.now();
  require(data.status === 'requested' && uuid.test(data.challengeId) && data.expiresInSeconds === 600 &&
    Object.keys(data).length === 3, 'OTP challenge returned unexpected fields');
  let message;
  try {
    message = await getMailCode(mailpit, email, previous);
  } catch {
    throw new GateError('The disposable Mailpit did not supply the expected fresh code');
  }
  require(!containsCode(wire, message.code), 'OTP challenge response echoed its mail code');
  return { verification: { challengeId: data.challengeId, code: message.code }, requestedAt, messageId: message.id };
}

async function signIn(browser, email, zone = 'Etc/UTC', previous, checkIsolation = false) {
  await browser.bootstrap(false);
  const { verification, requestedAt, messageId } = await challenge(browser, email, 'sign_in', previous);
  if (checkIsolation) {
    const anotherBrowser = client();
    await anotherBrowser.bootstrap(false);
    await anotherBrowser.call('/auth/verify', { method: 'POST', body: verification, status: 400, reason: 'invalid_challenge' });
  }
  const { data, cookies, wire } = await browser.call('/auth/verify', { method: 'POST', body: verification });
  require(data.status === 'verified' && data.timeZone === zone && Object.keys(data).length === 2 &&
    !containsCode(wire, verification.code), 'Verified sign-in did not return a minimal private response');
  const cookie = cookies.find(value => value.startsWith(`${sessionCookie}=`));
  const attributes = new Set(cookie?.split(';').slice(1).map(attribute => attribute.trim().toLowerCase()));
  require(['secure', 'httponly', 'samesite=lax', 'path=/nomnomcam/api'].every(attribute => attributes.has(attribute)) &&
    ![...attributes].some(attribute => attribute.startsWith('domain=')), 'Session cookie is not secure, HttpOnly, Lax and host/path-scoped');
  await browser.bootstrap(true, zone);
  return { requestedAt, messageId };
}

async function seedMeal(browser, title, checkInference = false) {
  const eatenAtUtc = new Date().toISOString();
  const day = eatenAtUtc.slice(0, 10);
  const body = { title, diaryDate: day, eatenAtUtc, items: [
    { included: true, name: 'Synthetic beans', portion: { quantity: 1, unit: 'serving' }, manualPerUnit: nutrition },
  ] };
  const { data: draft } = await browser.call('/drafts', { method: 'POST', status: 201, body });
  require(uuid.test(draft.draftId) && draft.revision === 1 && totalsMatch(draft.document?.totals), 'Manual draft did not preserve entered nutrition');
  if (checkInference) {
    const availabilityPath = '/inference/availability';
    const contractPath = `${apiBase}${availabilityPath}`;
    const { data: contract } = await browser.call('/openapi.json');
    require(contract?.paths?.[contractPath]?.get, `OpenAPI is missing GET ${contractPath}`);
    const { data: availability } = await browser.call(availabilityPath, { status: 200 });
    require(['analyzePhoto', 'proposeEdit'].every(route => availability?.[route]?.available === false &&
      availability[route].code === 'ai_disabled'), 'Independent production mode must return ai_disabled for both inference routes');
    for (const route of ['analyze', 'chat']) {
      await browser.call(`/drafts/${draft.draftId}/${route}`, { method: 'POST', body: {}, status: 503, reason: 'ai_disabled' });
    }
  }
  const { data: meal } = await browser.call(`/drafts/${draft.draftId}/confirm`, {
    method: 'POST', headers: { 'Idempotency-Key': randomUUID() }, body: { expectedRevision: draft.revision },
  });
  require(uuid.test(meal.mealId) && meal.version === 1, 'Manual confirmation did not produce a versioned meal');
  return { id: meal.mealId, day, title };
}

async function checkDiary(browser, meal) {
  const { data: detail } = await browser.call(`/meals/${meal.id}`);
  require(detail.mealId === meal.id && detail.version === 1 && detail.document?.title === meal.title &&
    detail.document?.items?.length === 1 && detail.document.items[0].name === 'Synthetic beans' &&
    totalsMatch(detail.document.totals), 'Confirmed meal content changed or was not owned by the account');
  const { data: history } = await browser.call(`/meals?from=${meal.day}&to=${meal.day}`);
  require(history.meals?.length === 1 && history.meals[0].mealId === meal.id, 'Account history did not contain exactly its confirmed meal');
  const { data: daily } = await browser.call(`/diary?date=${meal.day}`);
  require(daily.mealCount === 1 && totalsMatch(daily.totals), 'Confirmed meal did not contribute the expected daily totals');
}

async function checkAnonymous(cookie, meal) {
  const browser = client(cookie);
  await browser.bootstrap(false);
  await browser.call(`/meals/${meal.id}`, { status: 401, reason: 'authentication_required' });
  await browser.call(`/meals?from=${meal.day}&to=${meal.day}`, { status: 401, reason: 'authentication_required' });
}

async function seed() {
  const spoofed = { 'X-Forwarded-Proto': 'http, https', 'X-Forwarded-For': '203.0.113.1, 203.0.113.2',
    'X-Forwarded-Host': 'foreign.example.test', 'X-Forwarded-Prefix': '/other' };
  const anonymous = client();
  await anonymous.bootstrap(false, null, spoofed);
  await anonymous.call('/auth/code', { method: 'POST', body: {}, headers: { Origin: 'https://127.0.0.1:1' },
    status: 403, reason: 'invalid_origin' });
  await anonymous.call('/auth/code', { method: 'POST', body: {}, headers: { 'X-CSRF-Token': 'invalid' },
    status: 403, reason: 'invalid_csrf' });
  // Bypass the test proxy on the runner-only port so it cannot sanitize this hostile chain.
  const direct = localServiceUrl('W6_DIRECT_URL', ['http:']);
  const forwarded = { ...spoofed, 'X-Forwarded-Proto': 'http', 'X-Forwarded-For': '203.0.113.1',
    Forwarded: 'for=203.0.113.1;proto=http;host=foreign.example.test' };
  const { data, cookies } = await request('/auth/session', { target: direct, headers: forwarded });
  require(data.available === true && data.authenticated === false && typeof data.csrfToken === 'string' &&
    data.csrfToken.length > 0 && cookies.some(cookie => /;\s*secure(?:;|$)/i.test(cookie)),
    'The private HTTPS hop must retain secure bootstrap regardless of client forwarding headers');
  await request('/auth/code', { target: direct, method: 'POST', body: {},
    headers: { ...forwarded, Origin: 'https://foreign.example.test' }, status: 403, reason: 'invalid_origin' });
  await request('/auth/code', { target: direct, method: 'POST', body: {},
    headers: { ...forwarded, Origin: `https://${direct.host}`, 'X-CSRF-Token': 'invalid' },
    status: 403, reason: 'invalid_csrf' });

  const survivor = client();
  const erased = client();
  const survivorAddress = `${randomUUID()}@example.test`;
  const erasedAddress = `${randomUUID()}@example.test`;
  const first = await signIn(survivor, survivorAddress, 'Etc/UTC', undefined, true);
  await survivor.call('/account/preferences', { method: 'PATCH', body: { timeZone: 'UTC' } });
  await survivor.bootstrap(true, 'UTC');
  const kept = await seedMeal(survivor, 'Keep this synthetic meal', true);
  const second = await signIn(erased, erasedAddress);
  const removed = await seedMeal(erased, 'Delete this synthetic meal');
  await checkDiary(survivor, kept);
  await checkDiary(erased, removed);
  await erased.call(`/meals/${kept.id}`, { status: 404, reason: 'not_found' });
  await survivor.call(`/meals/${removed.id}`, { status: 404, reason: 'not_found' });
  await writeFile(stateFile, JSON.stringify({
    survivor: { address: survivorAddress, cookie: survivor.cookie(), meal: kept, ...first },
    erased: { address: erasedAddress, cookie: erased.cookie(), meal: removed, ...second },
  }), { mode: 0o600, flag: 'wx' });
}

async function lifecycle() {
  const { survivor: saved, erased: doomed } = JSON.parse(await readFile(stateFile, 'utf8'));
  const survivor = client(saved.cookie);
  const erased = client(doomed.cookie);
  if (phase === 'after-restart') {
    await survivor.bootstrap(true, 'UTC');
    await erased.bootstrap(true);
    await checkDiary(survivor, saved.meal);
    await checkDiary(erased, doomed.meal);
  } else if (phase === 'delete-after-backup') {
    await survivor.bootstrap(true, 'UTC');
    await survivor.call('/auth/sign-out', { method: 'POST', status: 204 });
    await checkAnonymous(saved.cookie, saved.meal);
    await erased.bootstrap(true);
    // The address cooldown also applies between login and account deletion.
    await delay(Math.max(0, doomed.requestedAt + 61_000 - Date.now()));
    const { verification, messageId } = await challenge(erased, doomed.address, 'delete_account', doomed.messageId);
    await erased.call('/account', { method: 'DELETE', body: verification, status: 204 });
    await checkAnonymous(doomed.cookie, doomed.meal);
    doomed.messageId = messageId;
    await writeFile(stateFile, JSON.stringify({ survivor: saved, erased: doomed }), { mode: 0o600 });
  } else if (phase === 'after-restore') {
    await checkAnonymous(saved.cookie, saved.meal);
    await checkAnonymous(doomed.cookie, doomed.meal);
    const retained = client();
    await signIn(retained, saved.address, 'UTC', saved.messageId);
    await checkDiary(retained, saved.meal);
    await retained.call(`/meals/${doomed.meal.id}`, { status: 404, reason: 'not_found' });
    const newAccount = client();
    await signIn(newAccount, doomed.address, 'Etc/UTC', doomed.messageId);
    const { data: history } = await newAccount.call(`/meals?from=${doomed.meal.day}&to=${doomed.meal.day}`);
    require(history.meals?.length === 0, 'Signing in again at the erased address restored old history');
    await newAccount.call(`/meals/${doomed.meal.id}`, { status: 404, reason: 'not_found' });
    await newAccount.call(`/meals/${saved.meal.id}`, { status: 404, reason: 'not_found' });
  } else throw new GateError('Unknown lifecycle phase');
}

async function audit() {
  const logs = await readFile(extra, 'utf8');
  require(!syntheticAddress.test(logs) && !logs.includes('Local inference '),
    'Application telemetry logged a synthetic address or attempted inference');
  const { messages } = await readMailpit(mailpit, '/api/v1/messages');
  for (const message of messages) {
    require(!containsCode(logs, await readMailCode(mailpit, message.ID)), 'Application telemetry logged a delivered code');
  }
}

try {
  app = localServiceUrl('W3_URL', ['https:']);
  mailpit = localServiceUrl('W3_MAILPIT_URL', ['http:']);
  require(app.pathname === '/nomnomcam', 'The candidate must use the production mount');
  if (phase === 'audit') await audit();
  else if (phase === 'seed') await seed();
  else await lifecycle();
  console.log(`HTTPS lifecycle ${phase}: passed`);
} catch (error) {
  console.error(`HTTPS lifecycle ${phase}: ${error instanceof GateError ? error.message : 'local fixture or test runtime failed'}`);
  process.exitCode = 1;
}
