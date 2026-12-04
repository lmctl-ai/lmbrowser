// POC test: AI host --(outbound only)--> relay <--(outbound long-poll)-- control TAB --(postMessage)--> extension --> target tab.
// No native host and no port opened by the browser side. Needs headed Chrome (Xvfb) and: npm run build.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createFixture } from '../fixtures/server.mjs';
import { createRelay } from '../packages/relay-dev/server.mjs';

const chromeBin = process.env.LMBRIDGE_TEST_CHROME ?? 'google-chrome';
const extension = await realpath(fileURLToPath(new URL('../extensions/lmbridge/dist/chrome', import.meta.url)));
const work = await mkdtemp(join(tmpdir(), 'lmbridge-relay-'));
const relayPort = 8790, name = 'browser-poc1';
const { server: fixture } = createFixture();
await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
const fixtureUrl = 'http://127.0.0.1:' + fixture.address().port;
const { server: relay } = createRelay({ agentTtlMs: 4000, acceptTokens: ['testkey', 'someone-else', 'ID-TOKEN-1'] });
await new Promise(resolve => relay.listen(relayPort, '127.0.0.1', resolve));
const relayUrl = 'http://127.0.0.1:' + relayPort;
let xvfb, chrome;

async function until(check, label, tries = 100) {
  for (let i = 0; i < tries; i++) { try { const r = await check(); if (r) return r; } catch {} await delay(200); }
  throw Error('timed out: ' + label);
}
// The AI host: plain HTTP client, outbound to the relay only.
async function call(method, path, body, query = '') {
  const r = await fetch(`${relayUrl}/v1/rpc/${name}?timeout_s=30${query}`, { method: 'POST', headers: { Authorization: 'Bearer testkey' }, body: JSON.stringify({ method, path, body }) });
  const j = await r.json();
  return { http: r.status, ...j };
}

try {
  const env = { ...process.env }; delete env.WAYLAND_DISPLAY;
  xvfb = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'pipe', 'inherit'] });
  env.DISPLAY = ':' + (await once(xvfb.stdout, 'data'))[0].toString().trim();
  chrome = spawn(chromeBin, ['--user-data-dir=' + join(work, 'profile'), '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync', '--ozone-platform=x11', 'about:blank'],
  { env, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let id = 0, buffered = ''; const pending = new Map();
  chrome.stdio[4].setEncoding('utf8');
  chrome.stdio[4].on('data', chunk => { const frames = (buffered + chunk).split('\0'); buffered = frames.pop(); for (const f of frames) { const m = JSON.parse(f); pending.get(m.id)?.(m); } });
  chrome.stdio[3].on('error', () => {}); chrome.stdio[4].on('error', () => {});
  const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const n = ++id, timer = setTimeout(() => reject(Error(method + ' timed out')), 8000);
    pending.set(n, m => { clearTimeout(timer); m.error ? reject(Error(m.error.message)) : resolve(m.result); });
    chrome.stdio[3].write(JSON.stringify({ id: n, method, params, sessionId }) + '\0');
  });
  const evalIn = async (targetId, expression) => {
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  console.log('extension id', (await cdp('Extensions.loadUnpacked', { path: extension })).id);
  const fixtureTab = (await cdp('Target.createTarget', { url: fixtureUrl + '/' })).targetId;
  const controlTab = (await cdp('Target.createTarget', { url: `${relayUrl}/browser?name=${name}&key=testkey` })).targetId;
  await delay(1500);
  await until(() => evalIn(controlTab, `document.getElementById('ext').textContent === 'connected' && document.getElementById('rel').textContent.startsWith('connected')`), 'control tab connected');
  console.log('PASS control tab sees the extension and the relay');

  // 1. list tabs through the relay
  const tabs = await call('GET', '/tabs');
  assert.equal(tabs.http, 200); assert.equal(tabs.status, 200);
  const fx = tabs.body.tabs.find(t => t.url === fixtureUrl + '/');
  assert.ok(fx, 'fixture tab listed'); console.log('PASS GET /tabs via relay');

  // 2. read a target tab's rendered DOM
  const page = await call('GET', `/tabs/${fx.id}/html?settleMs=200`);
  assert.match(page.body.html, /LM Bridge fixture/); console.log('PASS GET /tabs/{id}/html');

  // 3. open a new tab, wait, read, run JS, close
  const created = await call('POST', '/tabs/new', { url: fixtureUrl + '/results?company=Example+Works' });
  assert.equal(created.body.ok, true);
  const results = await call('GET', `/tabs/${created.body.id ?? created.body.tabId}/html?settleMs=200`);
  assert.match(results.body.html, /Next page/);
  const title = await call('POST', `/tabs/${created.body.id ?? created.body.tabId}/eval`, { expr: 'document.title' });
  assert.ok(title.body.value); await call('POST', `/tabs/${created.body.id ?? created.body.tabId}/close`, {});
  console.log('PASS new tab, read, eval, close');

  // 4. file transfer: browser fetches with its own session, bytes go control tab -> relay blob -> AI host
  const expected = Buffer.alloc(3 * 1024 * 1024); for (let i = 0; i < expected.length; i++) expected[i] = i * 31 % 256; expected.write('%PDF-1.7\n');
  const file = await call('POST', '/fetch', { tabId: fx.id, url: fixtureUrl + '/file.bin' });
  assert.equal(file.body.status, 200); assert.ok(file.body.blob, 'file returned as blob reference'); assert.equal(file.body.base64, undefined);
  const got = Buffer.from(await (await fetch(`${relayUrl}/v1/blobs/${file.body.blob}`, { headers: { Authorization: 'Bearer testkey' } })).arrayBuffer());
  assert.equal(got.length, expected.length);
  assert.equal(createHash('sha256').update(got).digest('hex'), createHash('sha256').update(expected).digest('hex'));
  console.log(`PASS 3 MiB binary file arrived intact via blob (${got.length} bytes, sha256 equal)`);
  // 4a. the real relay's rules: auth, global names, owner-only blobs read once
  const bare = await fetch(`${relayUrl}/v1/whoami`); assert.equal(bare.status, 401, 'no token -> 401');
  const other = { Authorization: 'Bearer someone-else' };
  assert.equal((await fetch(`${relayUrl}/v1/mailboxes`, { method: 'POST', headers: other, body: JSON.stringify({ name }) })).status, 409, 'another account cannot take a claimed name');
  assert.equal((await fetch(`${relayUrl}/v1/rpc/${name}`, { method: 'POST', headers: other, body: JSON.stringify({ method: 'GET', path: '/tabs' }) })).status, 403, 'another account cannot call it');
  assert.equal((await fetch(`${relayUrl}/v1/mailboxes`, { method: 'POST', headers: { Authorization: 'Bearer testkey' }, body: JSON.stringify({ name: 'bad name' }) })).status, 400);
  { const id = 'blobtest' + 'x'.repeat(12), mine = { Authorization: 'Bearer testkey' };
    assert.equal((await fetch(`${relayUrl}/v1/blobs/${id}`, { method: 'PUT', headers: mine, body: 'hello' })).status, 201);
    assert.equal((await fetch(`${relayUrl}/v1/blobs/${id}`, { headers: other })).status, 404, 'blobs are owner-only');
    assert.equal(await (await fetch(`${relayUrl}/v1/blobs/${id}`, { headers: mine })).text(), 'hello');
    assert.equal((await fetch(`${relayUrl}/v1/blobs/${id}`, { headers: mine })).status, 404, 'a blob is deleted after it is read'); }
  console.log('PASS relay contract: 401 without a token, global names (409), owner-only calls (403), blobs owner-only and read once')
  // 4a2. the page on the site's own sign-in (lmctl.ai: /auth-keepalive.js; the relay here stands in for it): it sends the ID token, connects by itself,
  // shows the account next to the email, and on trouble shows why. A server 401 keeps the user signed in; a dead session redirects to sign-in by itself.
  const session = idToken => `localStorage.removeItem('lmbridge.name.v1'); localStorage.setItem('lmctl-next.authSession.v1', JSON.stringify({ idToken: '${idToken}', accessToken: 'ACCESS-TOKEN-1', refreshToken: 'r', expiresAt: Date.now() + 3600e3, user: { email: 'tester@example.com', sub: 'sub12345-abcd' } }))`;
  const openPage = async (query, seed) => {
    const target = seed ? `${relayUrl}/auth-keepalive.js` : `${relayUrl}/browser?${query}`;       // seed the session on a neutral same-origin document first: no race with the page's own redirect
    const tab = (await cdp('Target.createTarget', { url: target })).targetId;
    if (seed) { await until(() => evalIn(tab, `document.readyState === 'complete'`), 'seed page loaded'); await evalIn(tab, `${seed}; location.href = '/browser?${query}'`); }
    return tab;
  };
  { // signed in with an accepted token: connects with no click, name from the account, who shown with the account id
    const tab = await openPage('redirect_ms=1500', session('ID-TOKEN-1'));
    await until(() => evalIn(tab, `document.getElementById('rel').textContent.startsWith('connected')`), 'connected by itself');
    assert.equal(await evalIn(tab, `document.getElementById('who').textContent`), 'tester@example.com (account sub12345)');
    assert.match(await evalIn(tab, `document.getElementById('name').value`), /^browser-sub12345-[a-z0-9]{4}$/, 'default name: account + random suffix, so two browsers never share one');
    // the session ends while connected: the page says so, then sends the user to sign in by itself and the reason survives
    await evalIn(tab, `localStorage.removeItem('lmctl-next.authSession.v1')`);
    await until(() => evalIn(tab, `document.getElementById('message').textContent.includes('expired') && document.getElementById('message').textContent.includes('sign in')`), 'expired message before the redirect');
    await until(async () => (await cdp('Target.getTargets')).targetInfos.some(x => x.targetId === tab && x.url.includes('/console?mode=login&return_to=%2Fbrowser')), 'automatic redirect to sign-in');
    assert.match(await evalIn(tab, `sessionStorage.getItem('lmbridge.notice.v1')`), /expired/, 'the message survived the redirect');
    await cdp('Target.closeTarget', { targetId: tab });
  }
  { // a token the server rejects: an error is shown, the user stays signed in, nothing redirects
    const tab = await openPage('name=poc-rejected', session('BAD-TOKEN'));
    await until(() => evalIn(tab, `document.getElementById('message').textContent.includes('rejected')`), 'rejected message');
    assert.equal(await evalIn(tab, `document.getElementById('session').hidden`), false, 'still signed in');
    assert.match(await evalIn(tab, `location.href`), /\/browser\?/, 'no redirect');
    await evalIn(tab, `localStorage.removeItem('lmctl-next.authSession.v1')`); await cdp('Target.closeTarget', { targetId: tab });
  }
  { // not signed in at all: why, then the automatic redirect to sign in (return_to this page)
    const tab = await openPage('redirect_ms=1500');
    await until(() => evalIn(tab, `document.getElementById('message').textContent.includes('not signed in') && !document.getElementById('signin').hidden`), 'not-signed-in message');
    await until(async () => (await cdp('Target.getTargets')).targetInfos.some(x => x.targetId === tab && x.url.includes('/console?mode=login&return_to=%2Fbrowser')), 'redirect to sign-in');
    await cdp('Target.closeTarget', { targetId: tab });
  }
  console.log('PASS site sign-in: connects by itself with the ID token, shows the account, errors are shown, dead sessions redirect to sign-in with the reason kept')

  // 4b. Playwright-style actions, and a form postback download, in the real tab
  const wf = await call('POST', '/tabs/new', { url: fixtureUrl + '/webform' }); const wid = wf.body.tabId;
  const T = (act, b) => call('POST', `/tabs/${wid}/${act}`, b);
  assert.equal((await T('wait', { selector: '#late' })).body.ok, true);
  { const r = await T('wait', { selector: 'text=Late content', state: 'attached' }); assert.equal(r.body.ok, true, JSON.stringify(r)); }
  { const st = await call('GET', `/tabs/${wid}/state`); assert.equal(st.body.readyState, 'complete'); assert.equal(st.body.httpStatus, 200); }
  { const r = await T('wait', { idle: true, quietMs: 300, text: 'Late content' }); assert.equal(r.body.ok, true, JSON.stringify(r)); assert.ok(r.body.waitedMs < 5000); }
  { const r = await T('wait', { idle: true, text: 'never appears', timeoutMs: 600 }); assert.equal(r.body.ok, false); }
  assert.equal((await T('fill', { selector: '#who', value: 'Ada' })).body.ok, true);
  await T('fill', { selector: '#tracked', value: 'xyz' }); assert.equal((await T('text', { selector: '#rx' })).body.text, 'changed:xyz', 'React-style tracked input saw the fill');
  assert.equal((await T('select', { selector: '#kind', value: 'Beta' })).body.value, 'b');
  assert.equal((await T('check', { selector: '#agree' })).body.checked, true);
  await T('click', { selector: 'text=Go' });
  assert.equal((await T('text', { selector: '#out' })).body.text, 'hello Ada');
  assert.equal((await T('query', { selector: 'option' })).body.count, 2);
  assert.equal((await T('attr', { selector: '#who', name: 'id' })).body.value, 'who');
  const missing = await T('text', { selector: '#nope' }); assert.equal(missing.body.ok, false);
  const wrong = await T('wait', { selector: '#nope', timeoutMs: 300 }); assert.equal(wrong.body.ok, false);
  console.log('PASS wait/fill/select/check/click/text/query/attr (Playwright-style) via relay');
  const pb = await T('postback', { target: 'ctl00$dl' });
  assert.equal(pb.body.status, 200); assert.equal(pb.body.filename, 'Report.pdf'); assert.ok(pb.body.blob, 'postback file as blob');
  const pdf = Buffer.from(await (await fetch(`${relayUrl}/v1/blobs/${pb.body.blob}`, { headers: { Authorization: 'Bearer testkey' } })).arrayBuffer());
  assert.equal(pdf.length, 300 * 1024); assert.equal(pdf.subarray(0, 8).toString(), '%PDF-1.4');
  console.log('PASS form postback download (session + hidden state) arrived via blob');
  // 4c. the lmbrowser CLI over the relay (what an AI host actually runs): verbs, file download to disk, idle goto
  const cliDir = await mkdtemp(join(tmpdir(), 'lmrelaycli-'));
  const cliEnv = { ...process.env, LMBROWSER_RELAY: relayUrl, LMBROWSER_RELAY_NAME: name, LMBROWSER_RELAY_TOKEN: 'testkey', LMBROWSER_TIMEOUT_S: '30', LMBROWSER_CLIENT: 'litebook-test' };
  const cli = async (...args) => { try { const r = await promisify(execFile)('node', ['packages/lmbrowser/lmbrowser', ...args], { env: cliEnv }); return JSON.parse(r.stdout); } catch (e) { return JSON.parse(e.stdout || '{"ok":false,"error":"' + e.message + '"}'); } };
  const L = (...a) => cli('--tab', String(wid), ...a);
  assert.equal((await cli('tabs')).tabs.some(x => x.id === wid), true);
  // no name given: `lmbrowser browsers` finds this account's browsers and the one online browser is used automatically
  const auto = async (...args) => { try { const r = await promisify(execFile)('node', ['packages/lmbrowser/lmbrowser', ...args], { env: { ...cliEnv, LMBROWSER_RELAY_NAME: '', LMBROWSER_BACKEND: 'relay' } }); return JSON.parse(r.stdout); } catch (e) { return JSON.parse(e.stdout || '{"ok":false}'); } };
  const listed = await auto('browsers'); assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal(listed.browsers.some(b => b.name === name && b.online && /·/.test(b.label ?? '')), true, 'browsers lists the control tab, online, with a label: ' + JSON.stringify(listed));
  assert.equal((await auto('tabs')).tabs.some(x => x.id === wid), true, 'tabs without a name uses the one online browser');
  assert.match(await evalIn(controlTab, `document.getElementById('driver').textContent`), /litebook-test \(lmbrowser\)/, 'the control page shows which session drives it');
  assert.equal((await L('state')).readyState, 'complete');
  assert.equal((await L('fill', '#who', 'Ada')).ok, true);
  await L('click', 'text=Go'); assert.equal((await L('text', '#out')).text, 'hello Ada');
  assert.equal((await L('query', 'option')).count, 2);
  assert.equal((await L('wait', '--idle', '--text', 'Late content')).ok, true);
  const bad = await L('fill', '#nope', 'x'); assert.equal(bad.ok, false); assert.match(bad.error, /No element matches/);
  const pdfPath = join(cliDir, 'report.pdf');
  const saved = await L('postback', 'ctl00$dl', pdfPath);
  assert.equal(saved.ok, true, JSON.stringify(saved)); assert.equal(saved.bytes, 300 * 1024); assert.equal(saved.filename, 'Report.pdf'); assert.equal((await readFile(pdfPath)).subarray(0, 8).toString(), '%PDF-1.4');
  const again = await L('postback', 'ctl00$dl', pdfPath); assert.equal(again.ok, false, 'never overwrites an existing file');
  const bigPath = join(cliDir, 'big.bin');
  const big = await L('fetch', fixtureUrl + '/file.bin', bigPath);
  assert.equal(big.bytes, 3 * 1024 * 1024); assert.equal(createHash('sha256').update(await readFile(bigPath)).digest('hex'), createHash('sha256').update(expected).digest('hex'));
  const nav = await L('goto', fixtureUrl + '/webform'); assert.equal(nav.ok, true); assert.equal(nav.idle, true, 'goto waited for idle');
  console.log('PASS lmbrowser CLI over relay: tabs/state/fill/click/text/query/wait/postback/fetch to disk, goto idle');
  await rm(cliDir, { recursive: true, force: true });
  // 4d. one trigger, every file: the lmscript + lmcode automation, on each LMCode host (JS = lmcode-js, no build; C++ = compiled adapter). Skipped when absent.
  const haveLms = await promisify(execFile)('lmscript', ['--help']).then(() => true, () => false);
  const hosts = [];
  if (existsSync(join(homedir(), 'repos/lmctl-ai/lmcode-js/src/index.mjs'))) hosts.push('js');
  if (existsSync(fileURLToPath(new URL('../packages/lmbrowser/lmcode/host', import.meta.url)))) hosts.push('cpp');
  if (!haveLms || !hosts.length) console.log('SKIP lmscript/lmcode host not installed');
  for (const host of haveLms ? hosts : []) {
    const list = await call('POST', '/tabs/new', { url: fixtureUrl + '/downloads' }); const lid = list.body.tabId;
    const outDir = await mkdtemp(join(tmpdir(), 'lmdl-'));
    const lms = async (...a) => { try { return (await promisify(execFile)('lmscript', ['packages/recipes/download-all.lms', ...a], { env: { ...cliEnv, LMBRIDGE_TAB: String(lid), LMCODE_HOST: host === 'cpp' ? 'cpp' : 'js', PATH: process.env.PATH + ':' + fileURLToPath(new URL('../packages/lmbrowser', import.meta.url)) } })).stdout; } catch (e) { return 'FAILED ' + e.stdout + e.stderr; } };
    const out1 = await lms(join(outDir, 'pages'), '/slow-detail', 'render', 'Case Number:', 'id=');
    assert.match(out1, /"saved":2/, out1);
    for (const id of ['A100', 'B200']) assert.match((await readFile(join(outDir, 'pages', id + '.html'), 'utf8')), new RegExp('Case Number: ' + id), 'rendered after the placeholder');
    const out2 = await lms(join(outDir, 'files'), '/file.bin', 'file', '', 'n=', '.pdf');
    assert.match(out2, /"saved":2/, out2);
    for (const n of ['1', '2']) assert.equal(createHash('sha256').update(await readFile(join(outDir, 'files', n + '.pdf'))).digest('hex'), createHash('sha256').update(expected).digest('hex'));
    const again = await lms(join(outDir, 'files'), '/file.bin', 'file', '', 'n=', '.pdf'); assert.match(again, /FAILED/, 'does not overwrite');
    console.log(`PASS lmscript+lmcode (${host} host): one trigger saved 2 rendered pages and 2 binary files (sha256 equal), no overwrite`);
    await rm(outDir, { recursive: true, force: true }); await call('POST', `/tabs/${lid}/close`, {});
  }

  await call('POST', `/tabs/${wid}/close`, {});

  // 5. a 403 is reported as data
  const blocked = await call('POST', '/fetch', { tabId: fx.id, url: fixtureUrl + '/blocked' });
  assert.equal(blocked.body.status, 403); assert.equal(blocked.body.challenge, true); console.log('PASS 403 reported as data');

  // 6. origin gate: a page that is not a control origin cannot reach the extension
  const reached = await evalIn(fixtureTab, `new Promise(resolve => { window.addEventListener('message', e => { if (e.data?.lmbridge === 'res') resolve(true); });
    window.postMessage({ lmbridge: 'req', id: 99, message: { op: 'tabs' } }, location.origin); setTimeout(() => resolve(false), 1500); })`);
  assert.equal(reached, false); console.log('PASS a non-control page gets no answer from the extension');

  // 7. closing the control tab takes the browser offline for the AI host
  await cdp('Target.closeTarget', { targetId: controlTab });
  await delay(5000);
  const offline = await call('GET', '/tabs');
  assert.equal(offline.http, 504); assert.equal(offline.error, 'agent_offline');
  { const cliOffline = await cli('tabs'); assert.equal(cliOffline.ok, false); assert.match(cliOffline.error, /offline/); } console.log('PASS closing the control tab -> 504 agent_offline');
  console.log('ALL RELAY POC TESTS PASSED');
} catch (error) {
  console.error('FAIL', error); process.exitCode = 1;
} finally {
  for (const p of [chrome, xvfb]) if (p && p.exitCode === null) { p.kill(); await once(p, 'exit').catch(() => {}); }
  await delay(300); await rm(work, { recursive: true, force: true }).catch(() => {});
  process.exit(process.exitCode ?? 0);
}
