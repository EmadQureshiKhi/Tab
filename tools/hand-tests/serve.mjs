#!/usr/bin/env node
// Zero-dependency static server for the hand-test page, for local testing only.
// Usage: node tools/hand-tests/serve.mjs            (http://127.0.0.1:44090)
//        PORT=44091 node tools/hand-tests/serve.mjs  (any port from 44090 to 44099)
//        HOST=0.0.0.0 node tools/hand-tests/serve.mjs (reachable from a phone on the same network)
// It serves only the page's own files and nothing else from the disk.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.env.PORT ?? 44090);
const HOST = process.env.HOST ?? '127.0.0.1';

if (!Number.isInteger(PORT) || PORT < 44090 || PORT > 44099) {
  console.error(`PORT must be a whole number from 44090 to 44099 (got ${process.env.PORT}).`);
  process.exit(1);
}

const FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/fake-bridge.js', ['fake-bridge.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

const COMMON_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const server = createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  const entry = FILES.get(path);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...COMMON_HEADERS, Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed\n');
    return;
  }
  if (!entry) {
    res.writeHead(404, { ...COMMON_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found\n');
    return;
  }
  try {
    const body = await readFile(join(ROOT, entry[0]));
    res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': entry[1], 'Content-Length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (e) {
    res.writeHead(500, { ...COMMON_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Could not read ${entry[0]}: ${e.code ?? e.message}\n`);
  }
});

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Try PORT=${PORT + 1 <= 44099 ? PORT + 1 : 44090}.` : e.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  console.log(`Hand-test page on http://${shown}:${PORT}/ (pid ${process.pid}). Stop with Ctrl+C.`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
