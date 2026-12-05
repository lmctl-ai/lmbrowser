// Dev stand-in for the lmctl.ai mediator's relay, matching the REAL contract (lmctl-ai/mediator/src/server.mjs, store.mjs) closely enough
// that the control page and the lmbrowser client behave the same against either:
//   auth      every /v1 call needs  Authorization: Bearer <token>   (any non-empty token here; the token IS the owner id)
//   mailbox   POST /v1/mailboxes {name} -> 201 {name,created:true} | 200 {created:false} | 409 name_taken | 400 invalid_name   (names are global)
//   operator  POST /v1/rpc/{name}?timeout_s=20  {method, path, headers?, body?}  -> 200 {id, status, headers, body} | 504 agent_offline/agent_timeout
//   agent     GET  /v1/rpc/{name}/next?wait_s=2  -> 200 {id, request} | 204        (the hold is capped at 2 s, like RELAY_POLL_MAX_MS)
//   agent     POST /v1/rpc/{name}/{id}/response   {status, headers, body}
//   blobs     PUT /v1/blobs/{id} raw bytes -> 201 {id,size};  GET /v1/blobs/{id} streams once, then deletes;  10 min life, 20 MB each, 200 MB per owner
// In memory. Not for exposure: a POC and the test double. Also serves the control page (/browser, /browser/control.js, /browser/control.css) and a stand-in /auth-keepalive.js.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const controlDir = new URL('../../control/', import.meta.url);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css' };
// Stand-in for lmctl.ai's /auth-keepalive.js (the real one refreshes the Cognito session): the same lmctlAuthKeepalive.authFetch contract, reading the same localStorage key.
const KEEPALIVE_STUB = `globalThis.lmctlAuthKeepalive = { fresh: async () => {}, authFetch: async (url, init = {}) => {
  let s = null; try { s = JSON.parse(localStorage.getItem('lmctl-next.authSession.v1')); } catch {}
  if (!s?.idToken) return Object.assign(new Response(null, { status: 401 }), { authOutcome: 'none' });
  return fetch(url, { ...init, headers: { ...init.headers, Authorization: 'Bearer ' + s.idToken } });
} };`;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, BLOB_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const POLL_MAX_MS = 2000, JOB_LIFE_MS = 120_000, BLOB_LIFE_MS = 600_000, BLOB_MAX = 20 * 1024 * 1024, OWNER_BLOB_MAX = 200 * 1024 * 1024;

export function createRelay({ agentTtlMs = 60000, blobLifeMs = BLOB_LIFE_MS, requireAuth = true, acceptTokens = null } = {}) {
  const queues = new Map(), jobs = new Map(), waiting = new Map(), blobs = new Map(), seen = new Map(), mailboxes = new Map();
  const queue = name => queues.get(name) ?? queues.set(name, []).get(name);
  const readBody = async (request, limit) => {
    const chunks = []; let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > limit) { const error = new Error('too_large'); error.status = 413; throw error; } chunks.push(chunk); }
    return Buffer.concat(chunks);
  };
  const json = (response, status, value) => response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(value));
  const wake = name => { const list = waiting.get(name) ?? []; waiting.set(name, []); for (const w of list) w(); };   // wake every poller: stale ones re-check and sleep
  const sweep = () => { const now = Date.now(); for (const [id, blob] of blobs) if (blob.expires <= now) blobs.delete(id); };
  const ownerBytes = owner => [...blobs.values()].filter(b => b.owner === owner).reduce((sum, b) => sum + b.data.length, 0);
  function owned(owner, name) {                       // the real requireOwner: 404 unknown, 403 someone else's
    const mailbox = mailboxes.get(name);
    if (!mailbox) { const error = new Error('mailbox_not_found'); error.status = 404; throw error; }
    if (mailbox !== owner) { const error = new Error('forbidden'); error.status = 403; throw error; }
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://x');
      const parts = url.pathname.split('/').filter(Boolean);
      // The page as lmctl.ai serves it: /browser, /browser/control.js, /browser/control.css; plus a stand-in for the site's /auth-keepalive.js.
      if (request.method === 'GET' && url.pathname === '/auth-keepalive.js') return response.writeHead(200, { 'Content-Type': types['.js'], 'Cache-Control': 'no-store' }).end(KEEPALIVE_STUB);
      if (request.method === 'GET' && (url.pathname === '/' || parts[0] === 'browser')) {
        const file = parts[0] === 'browser' && parts[1] ? parts[1] : 'index.html';
        if (parts.length > 2 || !['index.html', 'control.js', 'control.css'].includes(file)) return json(response, 404, { error: 'not_found' });
        const body = await readFile(new URL(file, controlDir));
        return response.writeHead(200, { 'Content-Type': types[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream', 'Cache-Control': 'no-store' }).end(body);
      }
      if (parts[0] !== 'v1') return json(response, 404, { error: 'not_found' });
      const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1];
      if (requireAuth && !token) return json(response, 401, { error: 'unauthorized' });
      if (acceptTokens && token && !acceptTokens.includes(token)) return json(response, 401, { error: 'invalid_token' });   // test double: only these tokens verify
      const owner = token ?? 'anonymous';
      sweep();

      if (parts[1] === 'whoami' && request.method === 'GET') return json(response, 200, { user_id: owner });
      if (parts[1] === 'mailboxes' && request.method === 'GET' && !parts[2]) return json(response, 200, { mailboxes: [...mailboxes].filter(([, o]) => o === owner).map(([n]) => n).sort() });
      if (parts[1] === 'mailboxes' && request.method === 'POST' && !parts[2]) {
        const { name } = JSON.parse((await readBody(request, 4096)).toString() || '{}');
        if (!NAME_RE.test(String(name ?? ''))) return json(response, 400, { error: 'invalid_name' });
        if (!mailboxes.has(name)) { mailboxes.set(name, owner); return json(response, 201, { name, created: true }); }
        return mailboxes.get(name) === owner ? json(response, 200, { name, created: false }) : json(response, 409, { error: 'name_taken' });
      }
      if (parts[1] === 'blobs' && parts[2] && BLOB_ID_RE.test(parts[2]) && parts.length === 3) {
        if (request.method === 'PUT') {
          if (blobs.has(parts[2])) return json(response, 409, { error: 'exists' });
          const data = await readBody(request, BLOB_MAX);
          if (ownerBytes(owner) + data.length > OWNER_BLOB_MAX) return json(response, 413, { error: 'owner_quota' });
          blobs.set(parts[2], { data, owner, type: request.headers['content-type'] ?? 'application/octet-stream', expires: Date.now() + blobLifeMs });
          return json(response, 201, { id: parts[2], size: data.length });
        }
        if (request.method === 'GET') {
          const blob = blobs.get(parts[2]);
          if (!blob || blob.owner !== owner) return json(response, 404, { error: 'not_found' });
          blobs.delete(parts[2]);                       // delete after read
          return response.writeHead(200, { 'Content-Type': blob.type, 'Content-Length': blob.data.length, 'Cache-Control': 'no-store' }).end(blob.data);
        }
      }
      if (parts[1] !== 'rpc' || !parts[2]) return json(response, 404, { error: 'not_found' });
      const name = parts[2];
      owned(owner, name);
      if (request.method === 'GET' && parts[3] === 'status' && parts.length === 4) { const at = seen.get(name); return json(response, 200, { online: Boolean(at) && Date.now() - at <= agentTtlMs, last_poll_at: at ?? null, age_s: at ? Math.round((Date.now() - at) / 1000) : null }); }
      if (request.method === 'POST' && parts.length === 3) {            // operator call
        const call = JSON.parse((await readBody(request, 256 * 1024)).toString() || '{}');
        if (!/^\/[^\s]*$/.test(String(call.path ?? '')) || !/^[A-Z]{3,7}$/.test(String(call.method ?? 'GET'))) return json(response, 400, { error: 'invalid_request' });
        if (Date.now() - (seen.get(name) ?? 0) > agentTtlMs) return json(response, 504, { error: 'agent_offline' });
        const id = randomUUID(), timeout = Math.min(Number(url.searchParams.get('timeout_s') ?? 20), 120) * 1000;
        const job = { id, state: 'pending', request: { method: call.method ?? 'GET', path: call.path, headers: call.headers ?? {}, body: call.body ?? null } };
        jobs.set(id, job); queue(name).push(id); wake(name);
        const result = await new Promise(resolve => { job.finish = resolve; setTimeout(() => resolve(null), Math.min(timeout, JOB_LIFE_MS)); });
        jobs.delete(id);
        if (!result) return json(response, 504, { error: job.state === 'pending' ? 'agent_offline' : 'agent_timeout' });
        return json(response, 200, { id, ...result });
      }
      if (request.method === 'GET' && parts[3] === 'next' && parts.length === 4) {   // agent poll
        seen.set(name, Date.now());
        const deadline = Date.now() + Math.min(Number(url.searchParams.get('wait_s') ?? 0) * 1000, POLL_MAX_MS);
        for (;;) {
          const job = jobs.get(queue(name).shift());
          if (job) { job.state = 'claimed'; return json(response, 200, { id: job.id, request: job.request }); }
          const left = deadline - Date.now();
          if (left <= 0 || request.destroyed) { seen.set(name, Date.now()); return response.writeHead(204).end(); }
          await new Promise(resolve => { const list = waiting.get(name) ?? waiting.set(name, []).get(name); list.push(resolve); setTimeout(resolve, left); });
          seen.set(name, Date.now());
        }
      }
      if (request.method === 'POST' && parts[4] === 'response' && parts.length === 5) {   // agent answer
        const job = jobs.get(parts[3]);
        if (!job) return json(response, 404, { error: 'unknown_job' });
        const answer = JSON.parse((await readBody(request, 256 * 1024 * 8)).toString());
        job.finish({ status: Number(answer.status) || 502, headers: answer.headers ?? {}, body: answer.body ?? null });
        return json(response, 200, { ok: true });
      }
      return json(response, 404, { error: 'not_found' });
    } catch (error) { json(response, error.status ?? 500, { error: error.status ? error.message : 'internal' }); }
  });
  return { server, blobs, mailboxes };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] ?? 8790);
  createRelay().server.listen(port, '127.0.0.1', () => console.log(`relay-dev on http://127.0.0.1:${port}  control page: /?name=browser1&key=dev  (any token works)`));
}
