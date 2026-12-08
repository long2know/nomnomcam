import { once } from 'node:events';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { GateError, privateClient, require } from './private-api.mjs';

const app = new URL('http://127.0.0.1:8080');
const origin = `https://${app.host}`; // The same private hop as the W6 TLS terminator.
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
// Eight-by-eight solid RGB pixels; no file metadata or real photo.
const pixels = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGMosJDAihiGlgQA19YwAdfXSpcAAAAASUVORK5CYII=', 'base64');

async function localProposals(browser, requests) {
  const { data: availability } = await browser.call('/inference/availability');
  require(['analyzePhoto', 'proposeEdit'].every(route => availability[route]?.available === true &&
    availability[route].code === 'ready'), 'Headerless local photo and edit routes must both be ready');
  const now = new Date().toISOString();
  const { data: draft } = await browser.call('/drafts', { method: 'POST', status: 201,
    body: { title: 'Release fixture', diaryDate: now.slice(0, 10), eatenAtUtc: now, items: [] } });
  require(uuid.test(draft.draftId) && draft.revision === 1, 'Expected a fresh private draft');
  const path = `/drafts/${draft.draftId}`;
  const analyze = () => {
    const form = new FormData();
    form.set('baseRevision', String(draft.revision));
    form.set('image', new Blob([pixels], { type: 'image/png' }), 'fixture.png');
    return form;
  };
  const before = requests.generations;
  const { data: photo } = await browser.call(`${path}/analyze`, { method: 'POST', body: analyze() });
  const rice = photo.preview?.items?.find(item => /\brice\b/i.test(item.name) && item.food?.foodId);
  const coverage = photo.preview?.nutritionCoverage;
  require(requests.generations === before + 1 && photo.schemaVersion === 'photo-proposal.v1' &&
    photo.decision === 'proposal' && photo.baseRevision === draft.revision && uuid.test(rice?.id) &&
    rice.portion.quantity === 1 && rice.portion.unit === 'cup_cooked' && typeof photo.proposalToken === 'string',
    'Expected a real, local photo proposal');
  require(rice.origins.kcalMilli.kind === 'catalog' && coverage?.coveredCount === 1 &&
    coverage.subtotal?.kcalMilli === 205400 && coverage.missingNames.includes('Vegetable curry') &&
    coverage.missingNames.includes('Mango chutney') && photo.preview.totals.kcalMilli === null,
    'Expected the sourced rice subtotal, not a complete meal or zero for unidentified nutrition');

  const chat = { baseRevision: draft.revision, message: 'Set rice to half a cup.',
    sourceProposal: { document: photo.document, proposalToken: photo.proposalToken } };
  const { data: edit } = await browser.call(`${path}/chat`, { method: 'POST', body: chat });
  const edited = edit.preview?.items?.find(item => item.id === rice.id);
  require(requests.generations === before + 2 && edit.schemaVersion === 'edit-proposal.v1' &&
    edit.decision === 'proposal' && edit.baseRevision === draft.revision && edited?.portion.quantity === 0.5 &&
    edited.portion.unit === 'cup_cooked', 'Expected a real, local correction of the proposed portion');
  return { path, analyze, chat };
}

async function rejectHosted(mode, browser, guest, path, analyze, chat, requests) {
  const headers = { 'X-NomNomCam-Inference-Provider': 'github-copilot',
    'X-NomNomCam-Inference-Model': 'fixture-model', 'X-NomNomCam-Reasoning-Effort': 'low' };
  const denied = mode === 'default' ? { status: 503, reason: 'copilot_unavailable' } :
    { status: 409, reason: 'copilot_not_connected' };
  const before = requests.total;
  await browser.call('/account/copilot/models', denied);
  const notebook = { 'X-NomNomCam-Copilot-Source': 'notebook' };
  const unlisted = { status: 403, reason: 'copilot_notebook_unavailable' };
  await browser.call('/account/copilot/models', { headers: notebook, ...unlisted });
  await browser.call('/inference/availability', { headers: { ...headers, ...notebook }, ...unlisted });
  await browser.call('/inference/availability', { headers, ...denied });
  for (const [client, problem] of [[guest, { status: 401, reason: 'authentication_required' }], [browser, denied]]) {
    await client.call(`${path}/analyze`, { method: 'POST', headers, body: analyze(), ...problem });
    await client.call(`${path}/chat`, { method: 'POST', headers, body: chat, ...problem });
  }
  require(requests.total === before, 'Rejected hosted selection unexpectedly contacted the local model');
}

async function qualify(mode, requests, cookie) {
  const browser = privateClient(app, cookie, origin);
  await browser.bootstrap(true, 'UTC');
  const { data: account } = await browser.call('/account/copilot');
  require(account.status === (mode === 'default' ? 'disabled' : 'not_connected') &&
    account.canDisconnect === false && Object.keys(account).length === 4 &&
    uuid.test(account.accountId) &&
    account.notebook?.available === false && account.notebook?.billing === null &&
    Object.keys(account.notebook).length === 2, 'Connector configuration did not match the disconnected fixture');
  const guest = privateClient(app, '', origin);
  await guest.bootstrap(false);
  await guest.call('/account/copilot/models', { status: 401, reason: 'authentication_required' });
  require(requests.total === 0, 'Account bootstrap or model enumeration contacted the local model');
  const { path, analyze, chat } = await localProposals(browser, requests);
  await rejectHosted(mode, browser, guest, path, analyze, chat, requests);
  const { data: saved } = await browser.call(path);
  require(saved.revision === 1 && saved.document?.items?.length === 0, 'Provider review changed the saved draft');
}

export async function checkInference(mode, cookie) {
  require(['default', 'disconnected'].includes(mode), 'Unknown qualification mode');
  await writeFile(join(process.env.W5_FIXTURE_CONTROL, 'mode'), 'ready\n', { flag: 'wx' });
  const { server } = await import('../w5-fixtures/fake-ollama.mjs');
  try {
    if (!server.listening) await once(server, 'listening');
    const requests = { total: 0, generations: 0 };
    server.prependListener('request', request => {
      ++requests.total;
      if (request.url === '/api/chat') ++requests.generations;
    });
    await qualify(mode, requests, cookie);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export async function checkNotebookOwnerStatus(cookies) {
  require(Array.isArray(cookies) && cookies.length === 2 && cookies[0] !== cookies[1] &&
    cookies.every(c => typeof c === 'string' && c.length > 0 && c.length <= 8192), 'Expected two distinct synthetic sessions');
  const [owner, other] = cookies.map(cookie => privateClient(app, cookie, origin));
  const status = async (browser, allowed) => {
    const { data } = await browser.call('/account/copilot');
    require(data.status === 'disabled' && data.canDisconnect === false && uuid.test(data.accountId) &&
      Object.keys(data).length === 4 && data.notebook?.available === allowed &&
      data.notebook?.billing === (allowed ? 'operator_personal' : null) && Object.keys(data.notebook).length === 2,
      'Signed Account status did not match the owner overlay and disabled My Copilot');
    return data.accountId;
  };
  require(await status(owner, true) !== await status(other, false), 'Expected independent verified accounts');
  await privateClient(app).call('/account/copilot', { status: 401, reason: 'authentication_required' });
  // Never ask the allowed owner for models. A forged selection by the other owner must stop before credentials.
  await other.call('/account/copilot/models', { headers: { 'X-NomNomCam-Copilot-Source': 'notebook' },
    status: 403, reason: 'copilot_notebook_unavailable' });
}

if (import.meta.main) {
  try {
    require((await readdir('/sys/class/net')).join() === 'lo', 'Refusing to run outside a loopback-only network namespace');
    const mode = process.argv[2], input = (await text(process.stdin)).trim();
    if (mode === 'notebook-owner') await checkNotebookOwnerStatus(JSON.parse(input));
    else await checkInference(mode, input);
    console.log(`W6 offline inference (${mode}): passed`);
  } catch (error) {
    console.error(`W6 offline inference: ${error instanceof GateError ? error.message : 'synthetic fixture failed (details withheld)'}`);
    process.exitCode = 1;
  }
}
