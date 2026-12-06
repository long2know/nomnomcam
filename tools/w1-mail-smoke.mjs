import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const mount = new URL(process.argv[2] ?? 'http://127.0.0.1:8920/nomnomcam');
const mailpit = new URL(process.argv[3] ?? 'http://127.0.0.1:8025');
for (const service of [mount, mailpit]) {
  assert.equal(service.hostname, '127.0.0.1', 'Use the local development Compose services');
  assert.equal(service.protocol, 'http:', 'Use the local development Compose services');
}
const api = `${mount.pathname.replace(/\/$/, '')}/api/v1`;
const syntheticAddress = `${randomUUID()}@example.test`;
const cookies = new Map();
let csrf;

async function request(path, status, method = 'GET', body) {
  const headers = {};
  if (method !== 'GET') {
    headers.Origin = mount.origin;
    headers['X-CSRF-Token'] = csrf;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookies.size) headers.Cookie = [...cookies].map(([key, value]) => `${key}=${value}`).join('; ');
  const response = await fetch(new URL(`${api}${path}`, mount), {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual', signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, status, `${method} ${path}`);
  assert.ok(response.headers.get('x-request-id'), `${path} must assign a request ID`);
  assert.equal(response.headers.get('cache-control'), 'private, no-store', `${path} must not be cached`);
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(';', 1);
    const separator = pair.indexOf('=');
    if (pair.substring(separator + 1)) cookies.set(pair.substring(0, separator), pair.substring(separator + 1));
    else cookies.delete(pair.substring(0, separator));
  }
  return status === 204 ? undefined : await response.json();
}

async function bootstrap(authenticated) {
  const session = await request('/auth/session', 200);
  assert.equal(session.authenticated, authenticated);
  assert.equal(session.available, true);
  assert.equal(session.timeZone, authenticated ? 'Etc/UTC' : null);
  assert.ok(session.csrfToken, 'Session bootstrap must return the antiforgery token');
  csrf = session.csrfToken;
}

async function readCode() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const list = await fetch(new URL('/api/v1/messages', mailpit), { signal: AbortSignal.timeout(2000) });
    assert.ok(list.ok, 'Mailpit must expose its local message list');
    const { messages } = await list.json();
    const item = messages.find(message => message.To.some(recipient => recipient.Address === syntheticAddress));
    if (item) {
      const response = await fetch(new URL(`/api/v1/message/${encodeURIComponent(item.ID)}`, mailpit), {
        signal: AbortSignal.timeout(2000),
      });
      assert.ok(response.ok, 'Mailpit must contain the captured message');
      const match = /\bcode is ([0-9]{6})\b/.exec((await response.json()).Text);
      assert.ok(match, 'The captured message must contain a six-digit code');
      return match[1];
    }
    await delay(250);
  }
  assert.fail('Mailpit did not receive the synthetic delivery');
}

await bootstrap(false);
const challenge = await request('/auth/code', 202, 'POST', { email: syntheticAddress });
assert.deepEqual(Object.keys(challenge).sort(), ['challengeId', 'expiresInSeconds', 'status']);
assert.equal(challenge.status, 'requested');
await request('/auth/verify', 200, 'POST', { challengeId: challenge.challengeId, code: await readCode() });
await bootstrap(true);
await request('/auth/sign-out', 204, 'POST');
await bootstrap(false);
console.log('W1 SMTP smoke passed: delivery, verification, cookie session, and sign-out.');
