import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:https';

const [cert, key, backend, address, port] = process.argv.slice(2);
const upstream = new URL(backend);
const hopByHop = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function stripHopByHop(headers) {
  const excluded = [...hopByHop, ...(headers.connection ?? '').split(',').map(token => token.trim().toLowerCase())];
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !excluded.includes(name)));
}

const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (incoming, outgoing) => {
  const { host, origin } = incoming.headers;
  const path = incoming.url;
  if (!/^127\.0\.0\.1(?::[0-9]{1,5})?$/.test(host ?? '') || !path?.startsWith('/') || path.startsWith('//')) {
    outgoing.writeHead(400).end();
    return;
  }
  const headers = stripHopByHop(incoming.headers);
  for (const name of Object.keys(headers)) {
    if (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-') || name.startsWith('x-original-')) {
      delete headers[name];
    }
  }
  headers.host = host;
  if (origin !== undefined) headers.origin = origin;
  headers['x-forwarded-for'] = incoming.socket.remoteAddress;
  headers['x-forwarded-proto'] = 'https';
  const request = httpRequest({ hostname: upstream.hostname, port: upstream.port, path, headers, method: incoming.method },
    response => {
      outgoing.writeHead(response.statusCode, stripHopByHop(response.headers));
      response.on('error', () => outgoing.destroy());
      response.pipe(outgoing);
    });
  request.on('error', () => {
    if (outgoing.headersSent) outgoing.destroy();
    else outgoing.writeHead(502).end();
  });
  request.setTimeout(15_000, () => request.destroy());
  incoming.on('aborted', () => request.destroy());
  incoming.pipe(request);
});

server.listen(Number(port), address, () => console.log(server.address().port));
