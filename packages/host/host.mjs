import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { endianness, homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { trustedDirectory } from './directory.mjs';

const MAX_REQUEST = 3 * 1024 * 1024;
const MAX_NATIVE_REPLY = 64 * 1024 * 1024;
const maxBytes = Number(process.env.LMBRIDGE_MAX_PAGE_BYTES ?? 0);
if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw Error('Invalid LMBRIDGE_MAX_PAGE_BYTES');
const littleEndian = endianness() === 'LE';
const strict = process.argv.includes('--strict') || process.env.LMBRIDGE_STRICT === '1';
const port = strict ? 0 : Number(process.env.LMBRIDGE_PORT ?? 8767);
if (!strict && (!Number.isInteger(port) || port < 1 || port > 65535)) throw Error('Invalid LMBRIDGE_PORT');
const token = strict ? randomBytes(32).toString('hex') : undefined;
const saveDirectory = resolve(process.env.LMBRIDGE_SAVE_DIR ?? join(homedir(), 'lmbridge-downloads'));
const pending = new Map();
let nextId = 0;

function send(message) {
  const payload = Buffer.from(JSON.stringify(message));
  if (payload.length >= 1024 * 1024) throw Error('Native request exceeds Chrome’s message limit');
  const header = Buffer.alloc(4);
  if (littleEndian) header.writeUInt32LE(payload.length);
  else header.writeUInt32BE(payload.length);
  process.stdout.write(Buffer.concat([header, payload]));
}

const header = Buffer.alloc(4);
let headerBytes = 0, remaining = 0, fragments = [];
process.stdin.on('data', chunk => {
  while (chunk.length) {
    if (headerBytes < 4) {
      const copied = chunk.copy(header, headerBytes, 0, 4 - headerBytes);
      headerBytes += copied;
      chunk = chunk.subarray(copied);
      if (headerBytes < 4) return;
      remaining = littleEndian ? header.readUInt32LE() : header.readUInt32BE();
      if (!remaining || remaining > MAX_NATIVE_REPLY) return stop();
    }
    const count = Math.min(chunk.length, remaining);
    if (count) fragments.push(chunk.subarray(0, count));
    chunk = chunk.subarray(count);
    remaining -= count;
    if (remaining) return;
    try {
      const message = JSON.parse(Buffer.concat(fragments).toString('utf8'));
      pending.get(message.id)?.(message);
    } catch { return stop(); }
    fragments = [];
    headerBytes = 0;
  }
});

function failure(status, message) {
  return Object.assign(Error(message), { status });
}

function ask(op, args = {}) {
  if (pending.size >= (op === 'status' ? 12 : 9)) throw failure(503, 'Bridge queue is full');
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(failure(504, 'Timed out waiting for the extension'));
    }, 195000);
    pending.set(id, message => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.ok === true) {
        const { id: ignored, ...reply } = message;
        resolve(reply);
      } else reject(failure(message.status ?? 502, message.error ?? 'Extension request failed'));
    });
    try {
      send({ id, op, ...args });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
}

async function body(request) {
  if (strict && request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw failure(415, 'Expected application/json');
  }
  let length = 0;
  const chunks = [];
  // Keep the connection open long enough to return a JSON error on oversized bodies.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_REQUEST) {
      request.resume();
      throw failure(413, 'Request exceeds 3 MiB');
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw failure(400, 'Expected a JSON object');
}

async function save({ name, text }) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) || typeof text !== 'string') {
    throw failure(400, 'Expected a simple filename and text');
  }
  if (strict && Buffer.byteLength(text) > 2 * 1024 * 1024) throw failure(413, 'File exceeds 2 MiB');
  if (strict) {
    await ask('authorizeSave');
    await trustedDirectory(saveDirectory, { create: true, privateLeaf: true });
  } else await mkdir(saveDirectory, { recursive: true });
  const path = join(saveDirectory, name);
  try {
    await writeFile(path, text, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') throw failure(409, 'File already exists');
    throw error;
  }
  return { ok: true, path, bytes: Buffer.byteLength(text) };
}

function tabId(raw) {
  const id = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw failure(400, 'Expected a positive tab ID');
  return id;
}

function destination(url) {
  if (typeof url !== 'string' || url.length > 8192) throw failure(400, 'Expected a URL of at most 8192 characters');
  return url;
}

function accessOptions(payload) {
  const { paceMs = 0, linkedOnly = false } = payload;
  if (!Number.isInteger(paceMs) || paceMs < 0 || paceMs > 10000 || typeof linkedOnly !== 'boolean') {
    throw failure(400, 'Expected paceMs (0–10000) and boolean linkedOnly');
  }
  return { paceMs, linkedOnly };
}

async function route(request) {
  const { method } = request;
  const address = new URL(request.url, 'http://127.0.0.1');
  const url = strict ? request.url : address.pathname;
  if (!strict) {
    if (method === 'POST' && url === '/tabs/new') {
      const result = await ask('new', { url: destination((await body(request)).url) });
      return { ...result, id: result.tabId };
    }
    const play = /^\/tabs\/(\d+)\/(wait|query|text|attr|fill|select|check|press|postback)$/.exec(url);
    if (play && method === 'POST') {
      const { op: _op, id: _id, tabId: _tab, ...fields } = await body(request);   // a body must not override the operation or the message id
      return ask(play[2], { ...fields, tabId: tabId(play[1]) });
    }
    const state = /^\/tabs\/(\d+)\/state$/.exec(url);
    if (state && method === 'GET') return ask('state', { tabId: tabId(state[1]) });
    const action = /^\/tabs\/(\d+)\/(click|eval|close)$/.exec(url);
    if (action && method === 'POST') {
      const payload = action[2] === 'close' ? {} : await body(request);
      return ask(action[2], { tabId: tabId(action[1]), selector: payload.selector, text: payload.text, expr: payload.expr });
    }
  }
  if (method === 'GET' && url === '/status') return ask('status');
  if (method === 'GET' && url === '/tabs') return ask('tabs');
  const tab = /^\/tabs\/(\d+)\/(html|links|goto|pause)$/.exec(url);
  if (tab && method === 'GET' && ['html', 'links'].includes(tab[2])) return ask(tab[2], {
    tabId: tabId(tab[1]),
    ...(!strict && tab[2] === 'html' ? { waitFor: address.searchParams.get('waitFor'),
      settleMs: Number(address.searchParams.get('settleMs') ?? 0) } : {}),
  });
  if (tab && method === 'POST' && tab[2] === 'pause') {
    await body(request);
    if (!strict) throw failure(404, 'Unknown endpoint');
    return ask('pause', { tabId: tabId(tab[1]) });
  }
  if (tab && method === 'POST' && tab[2] === 'goto') {
    const payload = await body(request);
    return ask('goto', { tabId: tabId(tab[1]), url: destination(payload.url), ...(strict ? accessOptions(payload) : {}) });
  }
  if (method === 'POST' && url === '/fetch') {
    const payload = await body(request);
    const { captureLinks = false } = payload;
    if (typeof captureLinks !== 'boolean') throw failure(400, 'Expected boolean captureLinks');
    return ask('fetch', {
      tabId: strict || payload.tabId !== undefined ? tabId(payload.tabId) : undefined, url: destination(payload.url), captureLinks, ...(strict ? accessOptions(payload) : {}),
    });
  }
  if (method === 'POST' && url === '/save') return save(await body(request));
  throw failure(404, 'Unknown endpoint');
}

const server = createServer(async (request, response) => {
  const write = (status, result) => {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.end(JSON.stringify(result));
  };
  try {
    if (strict) {
      if (request.headers.host !== `127.0.0.1:${server.address().port}` || Object.hasOwn(request.headers, 'origin')) {
        throw failure(403, 'Only direct loopback clients are allowed');
      }
      const supplied = Buffer.from(request.headers.authorization ?? '');
      const expected = Buffer.from('Bearer ' + token);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        throw failure(401, 'Bearer token required');
      }
    }
    write(200, await route(request));
  } catch (error) {
    write(error.status ?? 500, { ok: false, error: error.status ? error.message : 'Local bridge error' });
  }
});

function stop() {
  server.close();
  server.closeAllConnections();
  process.exit(0);
}

process.stdin.on('end', stop);
process.stdin.on('error', stop);
process.stdout.on('error', stop);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
server.listen(port, '127.0.0.1', () => {
  send({ event: 'ready', mode: strict ? 'strict' : 'simple', maxBytes, url: `http://127.0.0.1:${server.address().port}`, token });
});
