import assert from 'node:assert/strict';
import test from 'node:test';
import { checkNotebookOwnerStatus } from './offline-inference.mjs';

test('owner-overlay receipt proves actual status for both sessions and never discovers authorized models', async t => {
  const cookies = ['fixture=owner', 'fixture=other'], calls = [];
  let fault;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const cookie = options.headers.Cookie;
    assert.equal(url.origin, 'http://127.0.0.1:8080');
    assert.equal(options.method, 'GET');
    calls.push([cookie, url.pathname]);
    const owner = cookie === cookies[0];
    let status = 200, body;
    if (url.pathname === '/nomnomcam/api/v1/account/copilot' && cookie) {
      const available = owner ? fault !== 'disabled' : fault === 'shared';
      body = { accountId: owner ? 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' : 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        status: fault === 'byo' ? 'not_connected' : 'disabled', canDisconnect: false,
        notebook: { available, billing: available ? (fault === 'wrong_payer' ? 'organization' : 'operator_personal') : null } };
    } else if (url.pathname === '/nomnomcam/api/v1/account/copilot' && !cookie) {
      status = fault === 'guest_access' ? 200 : 401; body = { code: 'authentication_required', status, requestId: 'w6' };
    } else {
      assert.equal(url.pathname, '/nomnomcam/api/v1/account/copilot/models');
      assert.equal(cookie, cookies[1]);
      assert.equal(options.headers['X-NomNomCam-Copilot-Source'], 'notebook');
      status = fault === 'model_access' ? 200 : 403;
      body = { code: 'copilot_notebook_unavailable', status, requestId: 'w6' };
    }
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: {
      'Cache-Control': 'private, no-store', 'X-Request-ID': 'w6', 'Content-Type': status === 200 ? 'application/json' : 'application/problem+json',
    } }));
  });
  await checkNotebookOwnerStatus(cookies);
  assert.deepEqual(calls.map(c => c[0]), [cookies[0], cookies[1], '', cookies[1]]);
  for (fault of ['disabled', 'shared', 'byo', 'wrong_payer', 'model_access', 'guest_access']) {
    await assert.rejects(checkNotebookOwnerStatus(cookies), /Signed Account status|expected 40[13]/);
  }
});
