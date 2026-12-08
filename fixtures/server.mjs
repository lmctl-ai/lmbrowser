// Loopback demo site for store reviewers and manual checks: node fixtures/server.mjs [port]
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, 'http://127.0.0.1');
  const send = (status, body) => response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
  if (pathname === '/' || pathname === '/store-demo') return send(200, await readFile(new URL('./store-demo.html', import.meta.url)));
  if (pathname === '/blocked') return send(403, '<!doctype html><title>Blocked</title><h1>Blocked</h1>');
  send(404, 'Not found');
});
server.listen(Number(process.argv[2] ?? 8765), '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/store-demo`));
