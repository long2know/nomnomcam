import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const mount = new URL(process.argv[2] ?? 'http://127.0.0.1:8920/nomnomcam');
const basePath = mount.pathname === '/' ? '' : mount.pathname.replace(/\/$/, '');
const fixture = await readRepoJson('contracts/examples/rice-correction.v1.json');

async function readRepoJson(path) {
  return JSON.parse(await readFile(new URL(`../${path}`, import.meta.url), 'utf8'));
}

async function request(path, { status = 200, contentType, ...options } = {}) {
  const response = await fetch(new URL(path, mount), {
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
    ...options,
  });
  assert.equal(response.status, status, `${options.method ?? 'GET'} ${path} status`);
  assert.ok(response.headers.get('x-request-id'), `${path} must assign a request ID`);
  if (contentType) assert.match(response.headers.get('content-type') ?? '', contentType, path);
  return response;
}

for (const name of ['live', 'ready']) {
  const response = await request(`${basePath}/health/${name}`, { contentType: /^application\/json\b/ });
  assert.deepEqual(await response.json(), { status: name });
}

const html = /^text\/html\b/;
const entry = await request(`${basePath}/`, { contentType: html });
assert.equal(entry.headers.get('cache-control'), 'no-store', 'the SPA entry must load the current build');
const index = await entry.text();
assert.match(index, /<!doctype html>/i);
assert.match(index, /id=["']root["']/, 'Expo index should contain its React mount');

const iconLinks = [...index.matchAll(/<link\b[^>]*\srel\s*=\s*["']icon["'][^>]*>/gi)];
assert.equal(iconLinks.length, 1, 'Expo index must link exactly one tab icon');
const [iconLink] = iconLinks;
const iconPath = `${basePath}/favicon.ico`;
assert.equal(iconLink[0].match(/\shref\s*=\s*["']([^"']+)["']/i)?.[1], iconPath, 'the tab icon must use the build mount');
assert.ok(iconLink.index < index.search(/<\/head>/i) && iconLink.index < index.search(/<script\b/i),
  'the tab icon must be linked in the initial head before scripts');
const favicon = await request(iconPath, { contentType: /^image\/(?:x-icon|vnd\.microsoft\.icon)\b/ });
const iconBytes = Buffer.from(await favicon.arrayBuffer());
assert.deepEqual([...iconBytes.subarray(0, 4)], [0, 0, 1, 0], `${iconPath} must contain an ICO image, not a fallback page`);

for (const route of ['/history', '/add-meal', '/sample', '/account', '/meal/00000000-0000-0000-0000-000000000001', '/index.html', ...(basePath ? [''] : [])]) {
  const direct = await request(`${basePath}${route}`, { contentType: html });
  assert.equal(direct.headers.get('cache-control'), 'no-store', `${route} must load the current build`);
  assert.equal(await direct.text(), index, `${route} must serve the exported SPA entry`);
}

const scripts = [...index.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi)]
  .map((match) => match[1]);
assert.ok(scripts.length > 0, 'Expo index must reference its exported scripts');
for (const src of scripts) {
  assert.ok(src.startsWith(`${basePath}/_expo/`) && src.endsWith('.js'), src);
  const asset = await request(src, { contentType: /^(?:application|text)\/javascript\b/ });
  const js = await asset.text();
  assert.ok(js.length > 100 && !/^\s*</.test(js), `${src} must contain JavaScript, not a fallback page`);
}

const manifest = await request(`${basePath}/build-base.json`, { contentType: /^application\/json\b/ });
assert.deepEqual(await manifest.json(), { baseUrl: basePath || '/' });
const sample = await request(`${basePath}/api/v1/sample`, { contentType: /^application\/json\b/ });
assert.deepEqual(await sample.json(), fixture);
const api = await request(`${basePath}/api/v1/openapi.json`, { contentType: /^application\/json\b/ });
assert.deepEqual(await api.json(), await readRepoJson('contracts/openapi.v1.json'));

for (const [path, status, code, method] of [
  ['/api', 404, 'not_found', 'GET'],
  ['/api/v1/no-such-route', 404, 'not_found', 'GET'],
  ['/api/v1/sample', 405, 'method_not_allowed', 'POST'],
]) {
  const problem = await request(`${basePath}${path}`, {
    status,
    method,
    headers: { Accept: 'text/html', 'X-Request-ID': 'not-server-assigned' },
    contentType: /^application\/problem\+json\b/,
  });
  const requestId = problem.headers.get('x-request-id');
  assert.notEqual(requestId, 'not-server-assigned');
  assert.notEqual(requestId, sample.headers.get('x-request-id'));
  assert.deepEqual(await problem.json(), {
    type: 'about:blank', title: status === 404 ? 'Not Found' : 'Method Not Allowed', status, code, requestId,
  });
}

const missing = [
  `${basePath}/no-such-screen`,
  `${basePath}/meal/not-a-meal-id`,
  `${basePath}/meal/00000000-0000-0000-0000-000000000001/extra`,
  `${basePath}/_expo/static/js/web/missing.js`,
  `${basePath}/assets/missing-with-no-extension`,
];
if (basePath) {
  missing.push('/', '/api/v1/sample', `${basePath}-adjacent/`, `${basePath}${basePath}/history`);
}
for (const path of missing) {
  const response = await request(path, { status: 404 });
  assert.doesNotMatch(response.headers.get('content-type') ?? '', html, path);
  assert.doesNotMatch(await response.text(), /<!doctype html>|id=["']root["']/i, path);
}

console.log(`HTTP smoke passed: ${mount.href} (${scripts.length} real Expo scripts, ${iconPath}).`);
