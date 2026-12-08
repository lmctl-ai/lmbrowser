// LM Bridge control page, served at https://lmctl.ai/browser. It uses the visitor's existing lmctl.ai sign-in: /auth-keepalive.js keeps the Cognito
// session in localStorage fresh and lmctlAuthKeepalive.authFetch sends it as  Authorization: Bearer <ID token>  (the mediator verifies ID tokens).
// This page is the relay's "agent": it polls OUTBOUND for jobs (GET /v1/rpc/{name}/next), has the LM Bridge extension run each one in the user's
// other tabs (window.postMessage -> content script -> extension), and posts the answer. Nothing listens. No third-party scripts.
const SESSION_KEY = 'lmctl-next.authSession.v1';          // the site's own session record (see auth-keepalive.js)
const NAME_KEY = 'lmbridge.name.v1', NOTICE_KEY = 'lmbridge.notice.v1', AUTOLOGIN_KEY = 'lmbridge.autologin.v1';
const LOGIN_URL = '/console?mode=login&return_to=%2Fbrowser';
const INLINE_LIMIT = 200 * 1024;       // the relay carries 256 KiB bodies: bigger results and every file go through a blob (PUT /v1/blobs/{id}, read once)
const MIN_POLL_GAP_MS = 1000;          // the mediator holds /next for 2 s; never poll faster than once a second
const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const loopback = ['127.0.0.1', 'localhost'].includes(location.hostname);
const devKey = loopback ? params.get('key') : null;       // the dev relay accepts any token: lets the tests run without a site session
const REDIRECT_DELAY_MS = (loopback && Number(params.get('redirect_ms'))) || 4000;

const store = {
  get: (area, key) => { try { return JSON.parse(area.getItem(key)); } catch { return null; } },
  set: (area, key, value) => { try { area.setItem(key, JSON.stringify(value)); } catch { /* storage blocked */ } },
  del: (area, key) => { try { area.removeItem(key); } catch { /* ignore */ } },
};
const randomText = n => { const a = new Uint8Array(n); crypto.getRandomValues(a); return Array.from(a, b => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join(''); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const session = () => { const s = store.get(localStorage, SESSION_KEY); return s?.idToken ? s : null; };

// ---------- sign-in (the site's own) ----------
// authFetch renews the token and retries once on 401. A failed response says why: refused / none (the sign-in is over), unavailable
// (Cognito cannot be reached now: wait, do not sign out), rejected (a freshly renewed token was refused too).
// Every call has a deadline: a fetch that hangs on a dead connection (PC sleep, Wi-Fi change, a frozen socket) never fails by itself, and one hung poll
// stopped this page from claiming jobs for minutes while the relay still showed the browser online. The race also covers a token refresh that hangs.
const API_TIMEOUT_MS = 20000, POLL_TIMEOUT_MS = 12000;      // the relay holds /next for 2 s
const withDeadline = (promise, ms) => { let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('timed out after ' + ms / 1000 + ' s')), ms); })]).finally(() => clearTimeout(timer)); };
async function api(path, options = {}, ms = API_TIMEOUT_MS) {
  const withSignal = { ...options, signal: AbortSignal.timeout(ms) };
  if (devKey) return withDeadline(fetch(path, { ...withSignal, headers: { ...options.headers, Authorization: 'Bearer ' + devKey } }), ms + 1000);
  const response = await withDeadline(globalThis.lmctlAuthKeepalive.authFetch(path, withSignal), ms + 1000);
  if (response.status !== 401) return response;
  if (response.authOutcome === 'refused' || response.authOutcome === 'none') throw Error('expired');
  if (response.authOutcome === 'unavailable') throw Error('unavailable');
  throw Error('The server rejected the sign-in (401). Sign in again from the site menu.');
}

// A sign-in that cannot continue: show WHY, keep it readable, and send the user to sign in again by themselves. The message is kept in case the
// page is shown again. Never redirects twice within two minutes, so a server that keeps refusing cannot cause a redirect loop.
let redirecting = false;
function redirectToLogin(reason) {
  if (redirecting) return;
  const last = Number(store.get(sessionStorage, AUTOLOGIN_KEY)) || 0;
  store.set(sessionStorage, NOTICE_KEY, reason);
  $('signin').hidden = false; $('session').hidden = true; running = false;
  if (Date.now() - last < 120_000) { say(reason + ' (not redirecting again: use the sign-in link below.)'); return; }
  redirecting = true;
  say(reason + ' Taking you to sign in in ' + Math.max(1, Math.round(REDIRECT_DELAY_MS / 1000)) + ' seconds.');
  setTimeout(() => { store.set(sessionStorage, AUTOLOGIN_KEY, Date.now()); location.assign(LOGIN_URL); }, REDIRECT_DELAY_MS);
}

// ---------- extension bridge ----------
let extensionId = null, nextId = 1;
const pending = new Map();
window.addEventListener('message', ({ source, origin, data }) => {
  if (source !== window || origin !== location.origin) return;
  if (data?.lmbridge === 'hello') { extensionId = data.id; $('ext').textContent = 'connected'; $('ext').className = 'ok'; }
  if (data?.lmbridge === 'res') pending.get(data.id)?.(data);
});
// Debug trace: every exchange with the extension and the relay, in a ring buffer that is always kept (so an incident can be read afterwards) and shown when Debug is on.
const TRACE_MAX = 300, TRACE_CLIP = 600;
const traceLines = [];
const clip = (value, n = TRACE_CLIP) => { let t; try { t = typeof value === 'string' ? value : JSON.stringify(value, (k, v) => (k === 'base64' || k === 'html') && typeof v === 'string' ? `<${k} ${v.length} chars>` : v); } catch { t = String(value); } return t.length > n ? t.slice(0, n) + `… (${t.length} chars)` : t; };
const stamp = () => { const d = new Date(); return d.toLocaleTimeString([], { hour12: false }) + '.' + String(d.getMilliseconds()).padStart(3, '0'); };
function trace(line) {
  traceLines.push(stamp() + ' ' + line); if (traceLines.length > TRACE_MAX) traceLines.shift();
  if ($('trace') && $('debug')?.checked) { const el = $('trace'); const atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 20; el.textContent = traceLines.join('\n'); if (atEnd) el.scrollTop = el.scrollHeight; }
}
const ask = (message, who = 'job') => new Promise((resolve, reject) => {
  const id = nextId++, began = performance.now(), timer = setTimeout(() => { pending.delete(id); trace(`ext #${id} TIMEOUT after 60 s (${who})`); reject(Error('extension did not answer (is LM Bridge installed and enabled?)')); }, 60000);
  pending.set(id, reply => {
    clearTimeout(timer); pending.delete(id);
    trace(`ext #${id} <- ${Math.round(performance.now() - began)} ms ${clip(reply)}`);
    // URL check (debug only): does the tab still have the URL the reply reports? A reply that disagrees with the tab is the stale-answer symptom.
    if ($('debug')?.checked && who === 'job' && message.tabId != null && typeof reply.url === 'string' && message.op !== 'tabs')
      ask({ op: 'tabs' }, 'check').then(t => { const tab = (t.tabs ?? []).find(x => x.id === message.tabId); if (tab && tab.url !== reply.url) trace(`ext #${id} URL DIFFERS: reply says ${reply.url} but tab ${message.tabId} is now ${tab.url}`); }).catch(() => {});
    resolve(reply);
  });
  trace(`ext #${id} -> (${who}) ${clip(message)}`);
  window.postMessage({ lmbridge: 'req', id, message }, location.origin);
});

// ---------- jobs ----------
async function putBlob(data, type) {
  const id = randomText(32);
  const response = await api('/v1/blobs/' + id, { method: 'PUT', headers: { 'Content-Type': type }, body: data });
  if (!response.ok) throw Error('blob upload failed (' + response.status + ')');
  return { id, size: (await response.json()).size };
}
const bytesOf = base64 => Uint8Array.from(atob(base64), c => c.charCodeAt(0));

// The same REST shapes as the local bridge, so the AI host's client code does not change.
async function route({ method, path, body }, name) {
  const url = new URL(path, 'http://x'), parts = url.pathname.split('/').filter(Boolean), q = url.searchParams, b = body ?? {};
  let message;
  if (method === 'GET' && url.pathname === '/status') return { ok: true, mode: 'relay', name, extension: extensionId, label: browserLabel() };
  if (method === 'GET' && url.pathname === '/tabs') message = { op: 'tabs' };
  else if (method === 'POST' && url.pathname === '/tabs/new') message = { op: 'new', url: b.url };
  else if (parts[0] === 'tabs' && parts[1] && parts[2]) {
    const tabId = Number(parts[1]);
    if (method === 'GET' && parts[2] === 'html') message = { op: 'html', tabId, waitFor: q.get('waitFor') ?? undefined, settleMs: Number(q.get('settleMs') ?? 0) };
    else if (method === 'GET' && parts[2] === 'state') message = { op: 'state', tabId };
    else if (method === 'GET' && parts[2] === 'links') message = { op: 'links', tabId };
    else if (method === 'POST' && parts[2] === 'goto') message = { op: 'goto', tabId, url: b.url };
    else if (method === 'POST' && parts[2] === 'click') message = { op: 'click', tabId, selector: b.selector, text: b.text };
    else if (method === 'POST' && parts[2] === 'eval') message = { op: 'eval', tabId, expr: b.expr };
    else if (method === 'POST' && ['wait', 'query', 'text', 'attr', 'fill', 'select', 'check', 'press', 'postback'].includes(parts[2])) message = { ...b, op: parts[2], tabId };
    else if (method === 'POST' && parts[2] === 'close') message = { op: 'close', tabId };
  } else if (method === 'POST' && url.pathname === '/fetch') message = { op: 'fetch', tabId: b.tabId, url: b.url, captureLinks: Boolean(b.captureLinks) };
  if (!message) return { error: 'unknown_endpoint', status: 404 };
  const reply = await ask(message);
  const { id: _id, lmbridge: _l, ...result } = reply;
  if (result.base64) {                                   // a file: raw bytes go to a blob, the job answer stays small
    const stored = await putBlob(bytesOf(result.base64), result.contentType || 'application/octet-stream');
    const { base64: _b, text: _t, ...rest } = result;
    return { ...rest, blob: stored.id, size: stored.size };
  }
  const text = JSON.stringify(result);
  if (text.length > INLINE_LIMIT) {                      // a big page: the whole result as a JSON blob
    const stored = await putBlob(text, 'application/json');
    return { ok: result.ok, status: result.status, blob: stored.id, size: stored.size, truncated: true };
  }
  return result;
}

// ---------- relay loop ----------
let running = false, handled = 0, connected = null;
// Liveness, shown on the page: the time of the last COMPLETED poll (the relay's own "online" comes only from these polls) and of the last job.
let lastPollAt = 0, lastJobAt = 0;
const seenJobs = new Set();
const ago = at => !at ? 'never' : Math.max(0, Math.round((Date.now() - at) / 1000)) + ' s ago';
const showLiveness = () => { if (!$('poll')) return; $('poll').textContent = ago(lastPollAt); $('poll').className = lastPollAt && Date.now() - lastPollAt < 15000 ? 'ok' : 'bad'; $('job').textContent = ago(lastJobAt); };
setInterval(showLiveness, 1000);
// A poll that resumes after a long gap means the tab was frozen or throttled, or the network was down: say so, here and in the log.
function notePoll() {
  const now = Date.now(), gap = lastPollAt ? now - lastPollAt : 0;
  lastPollAt = now;
  if (gap > 15000) { const text = 'Polling resumed after a ' + Math.round(gap / 1000) + ' s gap (the tab was frozen or throttled, or the network was down).'; log(text); say(text); }
  showLiveness();
}
// Chrome freezes and discards background tabs; a page holding a Web Lock is not frozen. The lock is held for the life of the page and does nothing else.
try { navigator.locks?.request('lmbridge-control-keepalive', () => new Promise(() => {})); } catch { /* not available: the gap notice still tells */ }
document.addEventListener('freeze', () => log('tab frozen by the browser'));
document.addEventListener('resume', () => log('tab resumed'));
const setRelay = (text, good) => { $('rel').textContent = text; $('rel').className = good ? 'ok' : 'bad'; };
const log = line => { const el = $('log'); el.textContent = (new Date().toLocaleTimeString() + ' ' + line + '\n' + el.textContent).slice(0, 6000); };
const say = text => { $('message').textContent = text; };
// Which AI sessions are driving this browser: lmbrowser names its machine/site in the job's x-lmbrowser-client header. Shown as text only.
const drivers = new Map();
const browserLabel = () => { const brand = (navigator.userAgentData?.brands ?? []).map(b => b.brand).find(b => !/not.?a.?brand|chromium/i.test(b)) ?? 'Browser'; return `${navigator.userAgentData?.platform || navigator.platform || 'unknown OS'} · ${brand}`; };
function seenDriver(request) {
  if (String(request.headers?.['x-lmbrowser-client'] ?? '').includes('(probe)')) return;        // `lmbrowser browsers` only asks who is online
  const who = String(request.headers?.['x-lmbrowser-client'] ?? 'unnamed client').replace(/[^\x20-\x7e]/g, '').slice(0, 80);
  drivers.delete(who); drivers.set(who, Date.now());
  const recent = [...drivers].reverse().slice(0, 4).map(([name, at]) => `${name} (${new Date(at).toLocaleTimeString()})`);
  $('driver').textContent = recent.join(', '); $('driver').className = 'ok';
}

async function claim(name) {
  const response = await api('/v1/mailboxes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
  if (response.status === 409) throw Error('That browser name is taken by another account. Choose another name.');
  if (response.status === 400) throw Error('Use 1-64 letters, digits, dot, dash or underscore, starting with a letter or digit.');
  if (!response.ok) throw Error('Could not claim the name (' + response.status + ').');
}

async function loop(name) {
  let failures = 0, iterationEnd = 0;
  while (running && connected === name) {
    const started = Date.now();
    // Say which kind of dropout it was: the page did not run between polls (frozen, throttled, PC asleep), or a request was slow (network, relay, sign-in).
    const visibility = () => document.visibilityState ?? 'unknown';
    if (iterationEnd && started - iterationEnd > 8000) log(`page did not run for ${Math.round((started - iterationEnd) / 1000)} s between polls (tab ${visibility()})`);
    try {
      const response = await api(`/v1/rpc/${encodeURIComponent(name)}/next?wait_s=2`, {}, POLL_TIMEOUT_MS);
      if (Date.now() - started > 8000) log(`slow poll: the request took ${Math.round((Date.now() - started) / 1000)} s (tab ${visibility()})`);
      setRelay('connected (' + name + ')', true); failures = 0; notePoll();
      if (response.status === 404) { await claim(name); continue; }
      if (response.status !== 204) {
        if (!response.ok) throw Error('relay ' + response.status);
        const { id, request } = await response.json();
        seenDriver(request);
        if (seenJobs.has(id)) trace(`job ${id} DELIVERED AGAIN (duplicate): ${request.method} ${request.path}`);
        seenJobs.add(id); if (seenJobs.size > 500) seenJobs.delete(seenJobs.values().next().value);
        trace(`job ${id} <- relay ${request.method} ${request.path} ${clip(request.body, 300)} from ${request.headers?.['x-lmbrowser-client'] ?? '?'}`);
        let answer;
        try { const result = await route(request, name); answer = { status: result.status === 404 && result.error ? 404 : 200, body: result }; }
        catch (error) { if (error.message === 'expired') throw error; answer = { status: 502, body: { ok: false, error: String(error.message) } }; }
        trace(`job ${id} -> relay ${answer.status} ${clip(answer.body, 300)}`);
        await api(`/v1/rpc/${encodeURIComponent(name)}/${id}/response`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(answer) });
        lastJobAt = Date.now(); $('count').textContent = ++handled; log(`${request.method} ${request.path} -> ${answer.status}`);
      }
      // The server holds /next for ~2 s, which paces the loop. Sleep ONLY when it answered instantly with nothing (a misbehaving hold): a timer in a hidden tab is
      // throttled by Chrome to about once a minute, so a routine sleep here made background control tabs slow to take jobs.
      if (response.status === 204 && Date.now() - started < 500) await sleep(MIN_POLL_GAP_MS);
    } catch (error) {
      if (error.message === 'expired') { setRelay('signed out', false); redirectToLogin('Your sign-in expired.'); return; }
      if (error.message.startsWith('The server rejected')) { running = false; connected = null; setRelay('rejected', false); say(error.message); return; }   // retrying will not help
      setRelay('disconnected', false); log('relay error: ' + error.message);     // a network blip or Cognito being unreachable: keep the session, back off, try again
      await sleep(Math.min(2000 * 2 ** failures++, 10000));
    } finally { iterationEnd = Date.now(); }
  }
}

async function connect() {
  let name = $('name').value.trim();
  if (name && !name.startsWith('browser-')) name = ('browser-' + name).slice(0, 64);       // `lmbrowser browsers` finds browsers by this prefix
  $('name').value = name;
  say('');
  try { await claim(name); }
  catch (error) { if (error.message === 'expired') { redirectToLogin('Your sign-in expired.'); return; } say(error.message); return; }
  store.set(localStorage, NAME_KEY, name);
  running = true; connected = name; $('toggle').hidden = false; $('toggle').textContent = 'Pause';
  loop(name);
}


// ---------- debug: trace view and a console for the extension ----------
const savedDebug = store.get(localStorage, 'lmbridge.debug.v1') === true || params.get('debug') === '1';
if ($('debug')) { $('debug').checked = savedDebug; $('debugbox').hidden = !savedDebug; }
$('debug')?.addEventListener('change', () => { store.set(localStorage, 'lmbridge.debug.v1', $('debug').checked); $('debugbox').hidden = !$('debug').checked; if ($('debug').checked) { $('trace').textContent = traceLines.join('\n'); $('trace').scrollTop = $('trace').scrollHeight; refreshTabs(); } });
$('copytrace')?.addEventListener('click', () => navigator.clipboard?.writeText(traceLines.join('\n')).then(() => say('Trace copied.'), () => say('Could not copy; select the trace text instead.')));
$('cleartrace')?.addEventListener('click', () => { traceLines.length = 0; $('trace').textContent = ''; });

async function refreshTabs() {
  try {
    const reply = await ask({ op: 'tabs' }, 'console'), keep = $('tabsel').value;
    $('tabsel').replaceChildren(...(reply.tabs ?? []).map(t => Object.assign(document.createElement('option'), { value: t.id, textContent: `${t.id}  ${String(t.title || '').slice(0, 40)}  ${t.url}` })));
    if ([...$('tabsel').options].some(o => o.value === keep)) $('tabsel').value = keep;
  } catch (error) { out('tabs: ' + error.message); }
}
const out = text => { const el = $('cout'); el.textContent = (text + '\n\n' + el.textContent).slice(0, 20000); };
// One line, one extension message. A bare JSON object is sent as it is. "js EXPR" runs in the page of the chosen tab (when the extension build allows eval).
function parseCommand(line, tabId) {
  const t = line.trim(); if (!t) return null;
  if (t.startsWith('{')) return JSON.parse(t);
  const [verb, ...restWords] = t.split(/\s+/), rest = t.slice(verb.length).trim();
  switch (verb) {
    case 'tabs': return { op: 'tabs' };
    case 'new': return { op: 'new', url: rest };
    case 'goto': return { op: 'goto', tabId, url: rest };
    case 'close': return { op: 'close', tabId };
    case 'state': case 'links': return { op: verb, tabId };
    case 'html': return { op: 'html', tabId, settleMs: 0 };
    case 'js': case 'eval': return { op: 'eval', tabId, expr: rest };
    case 'text': case 'query': case 'click': return { op: verb, tabId, selector: rest };
    case 'wait': return rest === '--idle' || !rest ? { op: 'wait', tabId, idle: true } : { op: 'wait', tabId, selector: rest };
    case 'press': return { op: 'press', tabId, key: restWords[0], selector: restWords.slice(1).join(' ') || undefined };
    case 'fill': case 'select': { const [selector, value = ''] = rest.split(/\s*\|\s*/); return { op: verb, tabId, selector, value }; }
    default: throw Error('commands: tabs | new URL | goto URL | close | state | links | html | text SEL | query SEL | click SEL | fill SEL | VALUE | select SEL | VALUE | press KEY [SEL] | wait [SEL|--idle] | js EXPR | {raw JSON message}. "text=Label" works as a selector.');
  }
}
async function runConsole() {
  const line = $('cmd').value; if (!line.trim()) return;
  $('cmd').value = ''; cmdHistory.unshift(line); historyAt = -1;
  const tabId = Number($('tabsel').value) || undefined;
  try {
    const message = parseCommand(line, tabId);
    if (message.tabId == null && !['tabs', 'new'].includes(message.op)) throw Error('choose a tab first (Refresh tabs)');
    const began = performance.now();
    const { lmbridge: _l, id: _i, ...reply } = await ask(message, 'console');
    out(`> ${line}\n< ${Math.round(performance.now() - began)} ms ` + clip(reply, 4000));
    if (['goto', 'new', 'close'].includes(message.op)) refreshTabs();
  } catch (error) { out('! ' + error.message); }
}
const cmdHistory = []; let historyAt = -1;
$('run')?.addEventListener('click', runConsole);
$('refreshtabs')?.addEventListener('click', refreshTabs);
$('cmd')?.addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); runConsole(); }
  else if (event.key === 'ArrowUp' && cmdHistory.length) { historyAt = Math.min(historyAt + 1, cmdHistory.length - 1); $('cmd').value = cmdHistory[historyAt]; event.preventDefault(); }
  else if (event.key === 'ArrowDown') { historyAt = Math.max(historyAt - 1, -1); $('cmd').value = historyAt < 0 ? '' : cmdHistory[historyAt]; event.preventDefault(); }
});

// ---------- page ----------
function showSession() {
  $('signin').hidden = true; $('session').hidden = false;
  const s = session(), short = id => String(id ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  const sub = s?.user?.sub;
  $('label').textContent = browserLabel();
  $('who').textContent = devKey ? 'dev key' : `${s?.user?.email ?? 'you'} (account ${short(sub)})`;
  // Each browser needs its own name (two browsers on one name would share jobs): a random suffix, kept in this browser's storage once connected.
  $('name').value = params.get('name') || store.get(localStorage, NAME_KEY) || `browser-${short(sub) || randomText(6)}-${randomText(4)}`;
}

$('connect').onclick = () => { if (running && connected) { running = false; connected = null; } connect(); };
$('toggle').onclick = () => { running = !running; $('toggle').textContent = running ? 'Pause' : 'Resume'; log(running ? 'resumed' : 'paused'); if (running) loop(connected); else setRelay('paused', false); };

window.postMessage({ lmbridge: 'ping' }, location.origin);
setInterval(() => { if (!extensionId) window.postMessage({ lmbridge: 'ping' }, location.origin); }, 1000);

(() => {
  const notice = store.get(sessionStorage, NOTICE_KEY); store.del(sessionStorage, NOTICE_KEY);
  if (!devKey && !session()) { redirectToLogin(notice ?? 'You are not signed in to lmctl.ai.'); return; }
  showSession();
  connect();                                        // signed in: connect by itself, no click needed
})();
