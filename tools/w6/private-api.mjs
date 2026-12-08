export class GateError extends Error {}

export function require(condition, message) {
  if (!condition) throw new GateError(message);
}

export const syntheticAddress = /[a-z0-9._%+-]+@example\.test\b/i;

export async function privateRequest(target, path, { status = 200, method = 'GET', body, headers, reason, checkEcho = false } = {}) {
  const label = `${method} ${path.replace(/[a-f0-9-]{36}/g, ':id')}`;
  const json = body !== undefined && !(body instanceof FormData);
  let response;
  try {
    response = await fetch(new URL(`/nomnomcam/api/v1${path}`, target), {
      method, headers: { ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: json ? JSON.stringify(body) : body, redirect: 'manual', signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new GateError(`${label} did not reach the local app`);
  }
  require(response.status === status, `${label} returned ${response.status}, expected ${status}`);
  const requestId = response.headers.get('x-request-id');
  require(requestId && response.headers.get('cache-control') === 'private, no-store', `${label} is missing the request ID or private no-store`);
  const text = await response.text();
  require(!syntheticAddress.test(text) && [...response.headers.values()].every(value => !syntheticAddress.test(value)),
    `${label} echoed a synthetic address`);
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
  if (checkEcho) {
    const wire = `${text}\n${[...response.headers].map(([key, value]) => `${key}: ${value}`).join('\n')}`;
    return { data, cookies, wire };
  }
  return { data, cookies };
}

export function privateClient(app, initialCookie = '', origin = app.origin) {
  const jar = new Map(initialCookie.split('; ').filter(Boolean).map(pair => pair.split(/=(.*)/s, 2)));
  const header = () => [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
  let csrf;
  return {
    cookie: header,
    async call(path, options = {}) {
      const { method = 'GET', headers = {} } = options;
      const write = method !== 'GET';
      const result = await privateRequest(app, path, { ...options, headers: {
        ...(write ? { Origin: origin, 'X-CSRF-Token': csrf } : {}), Cookie: header(), ...headers,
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
