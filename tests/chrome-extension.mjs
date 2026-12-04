import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readPage } from '../extensions/lmbridge/extension/page.js';
import { maryland } from '../fixtures/maryland.mjs';
import { rehearse } from './rehearsal.mjs';
import { createFixture } from '../fixtures/server.mjs';
import { runRecipe } from './lmcode.mjs';
import { runMarylandFixture } from './recipes.mjs';

const execute = promisify(execFile);
const here = fileURLToPath(new URL('.', import.meta.url));
const packageRoot = fileURLToPath(new URL('../extensions/lmbridge/', import.meta.url));
const hostRoot = fileURLToPath(new URL('../packages/host/', import.meta.url));
const target = process.env.LMBRIDGE_TEST_BROWSER === 'edge' ? 'edge' : 'chrome';
const usePipe = process.env.LMBRIDGE_TEST_CDP_LOAD === '1';
const simple = process.env.LMBRIDGE_TEST_SIMPLE === '1';
let extension = await realpath(join(packageRoot, 'dist', ...(simple ? [] : ['strict']), target));
const extensionManifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
const chromeBin = process.env.LMBRIDGE_TEST_CHROME;
assert.ok(chromeBin, 'Set LMBRIDGE_TEST_CHROME to a Chrome for Testing executable');
const xdotool = process.env.LMBRIDGE_TEST_XDOTOOL ?? 'xdotool';
const headless = process.env.LMBRIDGE_TEST_HEADLESS === '1';
const work = await mkdtemp(join(tmpdir(), 'lmbridge-test-'));
if (headless && !simple) {
  const copy = join(work, 'headless-extension');
  await cp(extension, copy, { recursive: true });
  extension = copy;
  await writeFile(join(copy, 'manifest.json'), JSON.stringify({
    ...extensionManifest, host_permissions: ['http://127.0.0.1/*'],
  }));
}
const profile = join(work, 'profile');
const saved = join(work, 'saved');
const extensionId = [...createHash('sha256').update(extensionManifest.key ? Buffer.from(extensionManifest.key, 'base64') : extension).digest('hex').slice(0, 32)]
  .map(digit => String.fromCharCode(97 + Number.parseInt(digit, 16))).join('');
const scenario = process.env.LMBRIDGE_REHEARSAL;
let clock = Date.now();
const { server, requests } = createFixture({ marylandHandler: scenario && maryland({
  idleSeconds: scenario === 'expiry' ? 1 : 120, now: () => clock,
  challengeAt: scenario === 'challenge' ? 3 : 0, drift: scenario === 'drift',
}) });
let xvfb, chrome, ws;
let chromeLog = '';

async function until(check, label) {
  let lastError;
  for (let i = 0; i < 100; i++) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) { lastError = error; }
    await delay(100);
  }
  throw Error(label + (lastError ? ': ' + lastError.message : ''), { cause: lastError });
}

async function terminate(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  const force = setTimeout(() => child.kill('SIGKILL'), 2000);
  await exited;
  clearTimeout(force);
}

async function run() {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const fixture = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, HOME: work, XDG_CONFIG_HOME: work, LMBRIDGE_SAVE_DIR: saved, LMBRIDGE_MAX_PAGE_BYTES: "1048576" };
  if (simple) {
    const reserve = createServer();
    reserve.listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    env.LMBRIDGE_PORT = String(reserve.address().port);
    await new Promise(resolve => reserve.close(resolve));
  }
  for (const config of [profile, join(work, 'google-chrome-for-testing'), join(work, target === 'edge' ? 'microsoft-edge' : 'google-chrome')]) {
    await execute(process.execPath, [join(hostRoot, 'lmbridge-install'), ...(!simple ? ['--strict'] : []), '--browser', target,
      '--id', extensionId, '--manifest-dir', join(config, 'NativeMessagingHosts')], { env });
  }
  if (headless) {
    delete env.DISPLAY;
  } else {
    xvfb = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const [display] = await once(xvfb.stdout, 'data');
    env.DISPLAY = ':' + display.toString().trim();
  }
  delete env.WAYLAND_DISPLAY;
  chrome = spawn(chromeBin, [
    '--user-data-dir=' + profile,
    ...(process.argv.includes('--store-images') ? ['--window-size=1280,800', '--window-position=0,0', '--test-type'] : []),
    ...(usePipe ? ['--remote-debugging-pipe', '--enable-unsafe-extension-debugging']
      : ['--remote-debugging-port=0', '--load-extension=' + extension, '--disable-extensions-except=' + extension]),
    ...(headless ? ['--headless=new'] : []),
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--ozone-platform=x11',
    ...(process.argv.includes('--store-images') ? [] : ['--host-resolver-rules=MAP localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']), fixture,
  ], { env, stdio: usePipe ? ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe'] });
  chrome.stderr.on('data', chunk => { chromeLog = (chromeLog + chunk).slice(-12000); });
  let id = 0;
  const pending = new Map();
  const receive = data => {
    const reply = JSON.parse(data);
    pending.get(reply.id)?.(reply);

  };
  let send;
  if (usePipe) {
    let buffered = '';
    chrome.stdio[4].setEncoding('utf8');
    chrome.stdio[4].on('data', chunk => {
      const frames = (buffered + chunk).split('\0');
      buffered = frames.pop();
      for (const frame of frames) receive(frame);
    });
    chrome.stdio[3].on('error', () => {});
    chrome.stdio[4].on('error', () => {});
    send = message => chrome.stdio[3].write(message + '\0');
  } else {
    const endpoint = await until(async () => {
      const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n');
      return port && path && `ws://127.0.0.1:${port}${path}`;
    }, 'Chrome debugger did not start');
    ws = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    ws.addEventListener('message', ({ data }) => receive(data));
    send = message => ws.send(message);
  }
  function cdp(method, params = {}, sessionId) {
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(requestId); reject(Error(method + ' timed out')); }, 5000);
      pending.set(requestId, reply => {
        clearTimeout(timer);
        pending.delete(requestId);
        if (reply.error) reject(Error(reply.error.message));
        else resolve(reply.result);
      });
      send(JSON.stringify({ id: requestId, method, params, sessionId }));
    });
  }
  if (usePipe) {
    assert.equal((await cdp('Extensions.loadUnpacked', { path: extension })).id, extensionId);
  }
  const targets = async () => (await cdp('Target.getTargets', { filter: [{}, { exclude: true }] })).targetInfos;
  const attach = async target => (await cdp('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
  async function evalAt(session, expression) {
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
  const pageTarget = await until(async () => (await targets()).find(target => target.url === fixture + '/'), 'Fixture tab unavailable');
  const page = await attach(pageTarget);
  await cdp('Target.activateTarget', { targetId: pageTarget.targetId });
  await until(() => evalAt(page, 'document.title === "LM Bridge fixture"'), 'Fixture did not finish loading');

  if (simple) {
    const base = 'http://127.0.0.1:' + env.LMBRIDGE_PORT;
    async function request(path, payload, headers = {}) {
      const response = await fetch(base + path, {
        ...(payload === undefined ? {} : { method: 'POST', body: JSON.stringify(payload) }),
        headers, signal: AbortSignal.timeout(30000),
      }).catch(error => { throw Error(path + ": " + error.message, { cause: error }); });
      return { code: response.status, ...await response.json() };
    }
    const status = await until(async () => {
      const state = await request('/status');
      return state.connected && state;
    }, 'Simple bridge did not start automatically');
    assert.equal(status.mode, 'simple');
    assert.equal((await request('/tabs', undefined, { Origin: fixture })).code, 200);
    const wrongHost = await new Promise((resolve, reject) => {
      get(base + '/tabs', { headers: { Host: 'other.example' } }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    assert.equal(wrongHost, 200);
    const tabs = (await request('/tabs')).tabs;
    const tab = '/tabs/' + tabs.find(tab => tab.url === fixture + '/').id;
    const created = await request('/tabs/new', { url: fixture + '/simple/list' });
    assert.equal(created.status, 200);
    assert.equal((await request('/tabs')).tabs.length, 2);
    assert.equal((await request('/tabs/' + created.id + '/close', {})).code, 200);
    assert.equal((await request(tab + '/goto', { url: fixture + '/simple/list', linkedOnly: true })).status, 200);
    const detail = (await request(tab + '/links')).links[0].url;
    assert.equal((await request(tab + '/goto', { url: detail })).url, detail);
    const rendered = await request(tab + '/html?waitFor=%23rendered&settleMs=10');
    assert.match(rendered.html, /id="rendered"/);
    assert.equal(rendered.status, 200);
    const links = (await request(tab + '/links')).links;
    assert.equal(links.length, 20);
    assert.equal(new Set(links.map(link => link.url)).size, 10);
    assert.equal((await request(tab + '/click', { text: 'Next page' })).code, 200);
    assert.equal((await request(tab + '/eval', { expr: 'document.querySelector("#rendered").dataset.page' })).value, '2');
    assert.equal((await request('/fetch', { url: fixture + '/cookie' })).text.includes('Session cookie received'), true);
    const blocked = await request(tab + '/goto', { url: fixture + '/blocked' });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.challenge, true);
    assert.equal((await request('/fetch', { url: fixture + '/challenge' })).challenge, true);
    assert.equal((await request(tab + '/goto', { url: fixture + '/' })).status, 200);
    assert.equal((await request('/save', { name: 'local.html', text: rendered.html })).code, 200);
    const popup = await cdp('Target.createTarget', { url: `chrome-extension://${extensionId}/popup.html` });
    const popupSession = await attach(popup);
    await until(() => evalAt(popupSession, 'document.querySelector("#status").textContent.includes("Connected")'), 'Popup did not show status');
    await evalAt(popupSession, 'document.querySelector("#enabled").click()');
    await until(async () => {
      try { await request('/status'); return false; } catch { return true; }
    }, 'Switch did not close listener');
    console.log(`Simple Chrome ${headless ? 'headless' : 'headed'} smoke passed: automatic bridge, rendered HTML, 20 links, pager, and 403 recovery`);
    return;
  }

  async function openPopup() {
    if (headless) {
      await cdp('Target.createTarget', { url: `chrome-extension://${extensionId}/popup.html`, background: true });
    } else {
      const window = await until(async () => {
        const { stdout } = await execute(xdotool, ['search', '--onlyvisible', '--pid', String(chrome.pid)], { env });
        return stdout.trim().split('\n')[0];
      }, 'Chrome window not visible');
  
      await execute(xdotool, ['windowfocus', '--sync', window, 'key', 'alt+shift+y'], { env });
    }
    let available;
    const popup = await until(async () => {
      available = await targets();
      return available.find(target => target.url === `chrome-extension://${extensionId}/popup.html`);
    }, 'Extension popup did not open').catch(error => {
      console.error('Chrome targets:', available?.map(({type, url}) => ({type, url})));
      throw error;
    });
    const session = await attach(popup);
    await until(() => evalAt(session, 'document.getElementById("tab")?.textContent.includes("127.0.0.1")'), 'Popup did not see activeTab').catch(async error => {
      console.error('Popup tab:', await evalAt(session, 'document.getElementById("tab").textContent'));
      console.error('Popup tabs:', await evalAt(session, 'chrome.tabs.query({active:true,currentWindow:true})'));
      throw error;
    });
    return session;
  }

  async function connectPopup(popup) {
    await evalAt(popup, 'document.getElementById("connect").click()');
    return until(async () => {
      const value = await evalAt(popup, 'document.getElementById("settings").value');
      if (!value) return null;
      return Object.fromEntries(value.split('\n').map(line => line.slice(7).split('=')));
    }, 'Native host did not produce credentials').catch(async error => {
      console.error('Popup state:', await evalAt(popup, 'document.getElementById("status").textContent'));
      throw error;
    });
  }

  const storeImages = process.argv.includes('--store-images');
  if (storeImages) {
    assert.ok(!headless);
    await cdp('Page.navigate', { url: fixture + '/store-demo' }, page);
    await until(() => evalAt(page, 'document.title.startsWith("Shipment ledger")'), 'Demo did not load');
  }
  if (scenario) {
    await cdp('Page.navigate', { url: fixture + '/md/' }, page);
    await until(() => evalAt(page, 'document.title === "Synthetic disclaimer"'), 'Missing disclaimer');
    await evalAt(page, 'document.querySelector("button").click()');
    await until(() => evalAt(page, 'document.title === "Synthetic search"'), 'Missing search');
    await evalAt(page, 'document.querySelector("input").value = ' +
      JSON.stringify(scenario === 'cap' ? 'Fixture%' : 'Fixture Cedar') + '; document.querySelector("button").click()');
    await until(() => evalAt(page, 'document.title === "Synthetic results"'), 'Missing results');
  }
  let popup = await openPopup();
  if (storeImages) {
    // Mask the settings control before connecting, before any pixels are saved.
    await evalAt(popup, `(() => { const style = document.createElement('style');
      style.textContent = '#settings{visibility:hidden} #connection{position:relative} #connection::after{content:"Client credentials hidden";position:absolute;left:0;top:24px;white-space:nowrap;color:#45574c;background:#eee;padding:6px}';
      document.head.append(style); return true })()`);
  }
  let settings = await connectPopup(popup);

  async function request(path, payload, { token = settings.LMBRIDGE_TOKEN, headers = {} } = {}) {
    if (path === '/fetch') payload = { linkedOnly: true, paceMs: 2000, ...payload };
    const response = await fetch(settings.LMBRIDGE_URL + path, {
      method: payload ? 'POST' : 'GET', signal: AbortSignal.timeout(25000),
      headers: { Authorization: 'Bearer ' + token, ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    return { status: response.status, data: await response.json() };
  }
  assert.equal((await request('/status', null, { token: 'invalid' })).status, 401);
  assert.equal((await request('/status', null, { headers: { Origin: 'http://example.invalid' } })).status, 403);
  assert.deepEqual((await request('/tabs')).data.tabs, []);
  await evalAt(popup, 'document.getElementById("grant").click()');
  const tabId = await until(async () => (await request('/tabs')).data.tabs[0]?.id, 'Tab was not granted');
  if (scenario) {
    if (scenario === 'expiry') clock += 1001;
    await rehearse({ scenario, work, requests, request, env: { ...env, ...settings,
      LMBROWSER_BACKEND: 'bridge', LMBRIDGE_TAB: String(tabId) } });
    return;
  }
  if (storeImages) {
    async function capture(state) {
      await delay(400);
      assert.ok(await evalAt(popup, 'getComputedStyle(document.querySelector("#settings")).visibility === "hidden"'));
      await execute('python3', [join(packageRoot, 'store/grab.py'), state], { env });
    }
    await until(() => evalAt(popup, 'document.querySelector("#grant").textContent === "Revoke this tab"'), 'Grant indicator missing');
    await capture('granted');
    assert.equal((await request('/fetch', { tabId, url: fixture + '/blocked', linkedOnly: false })).status, 423);
    await until(() => evalAt(popup, 'document.querySelector("#status").textContent.includes("Paused")'), 'Pause indicator missing');
    await capture('paused');
    return;
  }
  if (headless) {
    const root = '/tabs/' + tabId;
    assert.equal((await request(root + '/html')).status, 200);
    const worker = () => targets().then(all => all.find(t => t.type === 'service_worker' &&
      t.url === `chrome-extension://${extensionId}/worker.js`));
    async function restart() {
      const old = await worker();
      assert.ok(old);
      await cdp('ServiceWorker.enable', {}, page);
      await cdp('ServiceWorker.stopAllWorkers', {}, page);
      await until(async () => (await worker())?.targetId !== old.targetId, 'Original worker did not stop');
      await until(async () => (await request('/status')).data.connected === true, 'Session did not recover');
      assert.notEqual((await worker()).targetId, old.targetId);
    }
    assert.deepEqual(await evalAt(popup, 'chrome.storage.session.get(null).then(s => [Object.keys(s), Object.keys(s.owner).sort()])'),
      [['owner'], ['documentId', 'tabId']]);
    const popupTarget = (await targets()).find(t => t.type === 'page' && t.url.endsWith('/popup.html'));
    await cdp('Target.closeTarget', { targetId: popupTarget.targetId });
    await restart();
    assert.equal((await request(root + '/html')).status, 200);
    const duplicate = await cdp('Target.createTarget', {
      url: `chrome-extension://${extensionId}/session.html`, newWindow: true,
    });
    const duplicateSession = await attach({ targetId: duplicate.targetId });
    await until(() => evalAt(duplicateSession, 'document.querySelector("p")?.textContent.includes("Disconnected")'),
      'Second window claimed native-session ownership');
    assert.equal((await request(root + '/html')).status, 200);
    await cdp('Target.closeTarget', { targetId: duplicate.targetId });
    await cdp('Target.activateTarget', { targetId: pageTarget.targetId });
    const previousLoad = await evalAt(page, 'performance.timeOrigin');
    await cdp('Page.reload', {}, page);
    await until(() => evalAt(page, `performance.timeOrigin !== ${previousLoad} && document.readyState === "complete"`), 'Same URL did not reload');
    await restart();
    assert.equal((await request(root + '/html')).status, 403);
    popup = await openPopup();
    await until(() => evalAt(popup, '!document.getElementById("grant").disabled && document.getElementById("grant").textContent === "Grant this tab"'), 'Grant button not ready');
    await evalAt(popup, 'document.getElementById("grant").click()');
    await until(async () => (await request('/tabs')).data.tabs[0]?.url === fixture + '/', 'New document not granted');
    if (process.env.LMBRIDGE_TEST_LMCODE === '1') {
      const results = fixture + '/court/results-1.html?company=Example+Works';
      await cdp('Page.navigate', { url: results }, page);
      await until(async () => (await request('/tabs')).data.tabs[0]?.url === results, 'Court fixture unavailable');
      await runRecipe(work, fixture, { ...env, ...settings, LMBROWSER_BACKEND: 'bridge', LMBRIDGE_TAB: String(tabId) });
    }
    if (process.env.LMBRIDGE_TEST_LMCODE === '1') {
      const program = join(work, 'pause.lms');
      await writeFile(program, 'p = _lmcode_ cli="lmbrowser";\nbrowser.pause_for_human("fixture");\nend _lmcode_\nprintln(json_stringify(run_lmcode(p)));');
      const stopped = await execute('lmscript', [program], {
        env: { ...env, ...settings, LMBROWSER_BACKEND: 'bridge', LMBRIDGE_TAB: String(tabId) },
      });
      assert.equal(JSON.parse(stopped.stdout).code, 'APP_FAIL');
      assert.equal((await request('/status')).data.paused, 'Human review requested');
    } else {
      assert.equal((await request('/fetch', { tabId, url: fixture + '/blocked', linkedOnly: false })).status, 423);
    }
    await restart();
    assert.equal((await request(root + '/html')).status, 423);
    const owner = (await targets()).find(t => t.type === 'page' && t.url === `chrome-extension://${extensionId}/session.html`);
    assert.ok(owner);
    await cdp('Target.closeTarget', { targetId: owner.targetId });
    await until(async () => { try { await request('/status'); return false; } catch { return true; } }, 'Closing session tab did not disconnect');
    await until(() => evalAt(popup, '!document.getElementById("connect").disabled && !document.getElementById("settings").value'), 'Disconnected popup not ready');
    settings = await connectPopup(popup);
    await evalAt(popup, 'document.getElementById("grant").click()');
    await until(async () => (await request('/tabs')).data.tabs.length === 1, 'Interruption fixture needs a grant');
    const started = once(server, 'request');
    const interrupted = request('/fetch', { tabId, url: fixture + '/held', linkedOnly: false });
    const [req, res] = await started;
    assert.equal(req.url, '/held');
    try {
      await restart();
      assert.equal((await interrupted).status, 503);
      assert.equal((await request(root + '/html')).status, 423);
      assert.match((await request('/status')).data.paused, /interrupted/);
    } finally { res.end('fixture released'); }
    console.log('Headless Chrome passed popup grant, worker restart, stale-document denial and pause recovery');
  } else {
    assert.equal((await request('/tabs/' + (tabId + 1) + '/html')).status, 403);
    await until(() => evalAt(popup, 'document.getElementById("grant").textContent === "Revoke this tab"'), 'Revoke control not ready');
    await evalAt(popup, 'document.getElementById("grant").click()');
    await until(async () => (await request('/tabs')).data.tabs.length === 0, 'Tab grant was not revoked');
    assert.equal((await request('/tabs/' + tabId + '/html')).status, 403);
    await until(() => evalAt(popup, 'document.getElementById("grant").textContent === "Grant this tab"'), 'Grant control not ready');
    await evalAt(popup, 'document.getElementById("grant").click()');
    await until(async () => (await request('/tabs')).data.tabs[0]?.id === tabId, 'Tab was not regranted');
    assert.equal((await request('/save', { name: '../escape', text: 'x' })).status, 400);
    await execute(xdotool, ['key', 'Escape'], { env });
    // The fixture form is submitted by Chrome's page UI, outside the bridge.
    await evalAt(page, 'document.querySelector("input").value = "Example Works"');
    await evalAt(page, 'document.querySelector("form").requestSubmit(); true');
    const root = '/tabs/' + tabId;
    await until(async () => (await request(root + '/html')).data.html?.includes('Results page 1'), 'Form results missing');

    const cli = join(here, '../packages/lmbrowser/lmbrowser');
    const cliEnv = { ...env, ...settings, LMBROWSER_BACKEND: 'bridge', LMBRIDGE_TAB: String(tabId) };
    async function verb(...args) {
      const { stdout } = await execute(cli, args, { env: cliEnv, cwd: work });
      const reply = JSON.parse(stdout);
      assert.equal(reply.ok, true);
      return reply;
    }
    assert.equal((await verb('open')).tabId, tabId);
    const first = await verb('snapshot-lite');
    assert.match(first.text, /Results page 1/);
    const next = snapshot => snapshot.links.find(link => link.text === 'Next page').url;
    const cookieLink = first.links.find(link => link.text === 'Cookie proof').url;
    const outside = first.links.find(link => link.text === 'Different origin');
    assert.equal(outside.eligible, false);
    assert.equal((await request('/fetch', { tabId, url: fixture + '/unlinked-target' })).status, 403);
    assert.equal((await request('/fetch', { tabId, url: outside.url })).status, 403);
    const start = requests.length;
    const two = await Promise.all([request('/fetch', { tabId, url: cookieLink }), request('/fetch', { tabId, url: next(first) })]);
    assert.ok(two.every(result => result.status === 200));
    assert.match(two[0].data.text, /Session cookie received/);
    assert.match(two[1].data.text, /Results page 2/);
    const sent = requests.slice(start).filter(entry => entry.path === '/cookie' || entry.path.includes('page=2'));
    assert.equal(sent.length, 2);
    assert.ok(sent[1].time - sent[0].time >= 2000, JSON.stringify(sent));
    assert.equal((await verb('goto', next(first))).loaded, true);
    const second = await verb('snapshot');
    assert.match(second.text, /Results page 2/);
    await verb('goto', next(second));
    assert.equal((await verb('eval-lite', 'document.title')).value, 'Results page 3');
    const html = (await verb('html')).html;
    assert.match(html, /Results page 3/);
    await verb('html', 'client.html');
    assert.equal(await readFile(join(work, 'client.html'), 'utf8'), html);
    await assert.rejects(verb('eval-lite', 'alert(1)'), error => {
      assert.match(JSON.parse(error.stdout).error, /Bridge eval-lite accepts/);
      return error.code === 1;
    });
    assert.equal((await verb('close')).detached, true);
    const save = await request('/save', { name: 'page-3.html', text: html });
    assert.equal(save.status, 200);
    assert.equal(await readFile(join(saved, 'page-3.html'), 'utf8'), html);
    assert.equal((await request('/save', { name: 'page-3.html', text: 'different' })).status, 409);
    await symlink(join(saved, 'page-3.html'), join(saved, 'alias.html'));
    assert.equal((await request('/save', { name: 'alias.html', text: 'replacement' })).status, 409);
    assert.equal(await readFile(join(saved, 'page-3.html'), 'utf8'), html);
    const third = await verb('snapshot-lite');
    const blocked = third.links.find(link => link.text === 'Blocked link').url;
    assert.equal((await request('/fetch', { tabId, url: blocked })).status, 423);
    assert.equal((await request('/tabs')).status, 423);
    assert.equal((await request('/save', { name: 'paused.txt', text: '' })).status, 423);
    assert.equal((await request('/status')).data.paused, 'Fetch returned HTTP 403');
    assert.equal((await request('/fetch', { tabId, url: blocked })).status, 423);
    assert.equal(requests.filter(entry => entry.path === '/blocked').length, 1);

    let popupAfter = await openPopup();
    assert.match(await evalAt(popupAfter, 'document.getElementById("status").textContent'), /LLM connected.*Paused/);

    async function disconnectPopup() {
      await evalAt(popupAfter, 'document.getElementById("disconnect").click()');
      await until(async () => {
        try { await request('/status'); return false; } catch { return true; }
      }, 'REST listener did not close');
      await until(() => evalAt(popupAfter, 'document.getElementById("status").textContent === "Disconnected"'), 'Popup did not show disconnect');
    }
    await disconnectPopup();
    for (const [label, reason] of [['Challenge link', /possible access challenge/], ['Redirect link', /redirect/]]) {
      const previous = settings.LMBRIDGE_TOKEN;
      settings = await connectPopup(popupAfter);
      assert.notEqual(settings.LMBRIDGE_TOKEN, previous);
      assert.deepEqual((await request('/tabs')).data.tabs, []);
      await evalAt(popupAfter, 'document.getElementById("grant").click()');
      await until(async () => (await request('/tabs')).data.tabs.length === 1, 'Tab was not regranted');
      const link = third.links.find(entry => entry.text === label);
      assert.equal((await request('/fetch', { tabId, url: link.url })).status, 423);
      assert.match((await request('/status')).data.paused, reason);
      await disconnectPopup();
    }
    settings = await connectPopup(popupAfter);
    await evalAt(popupAfter, 'document.getElementById("grant").click()');
    await until(async () => (await request('/tabs')).data.tabs.length === 1, 'Redirect test grant unavailable');
    const blockedNavigation = await request(root + '/goto', { url: fixture + '/leave' });
    assert.equal(blockedNavigation.status, 423);
    assert.equal(requests.filter(entry => entry.path === '/other-origin').length, 0);
    await cdp('Page.navigate', { url: fixture + '/' }, page);
    await until(() => evalAt(page, 'document.title === "LM Bridge fixture"'), 'Fixture unavailable after blocked redirect');
    await execute(xdotool, ['key', 'Escape'], { env });
    popupAfter = await openPopup();
    await disconnectPopup();
    assert.equal(requests.filter(entry => entry.path === '/challenge').length, 1);
    assert.equal(requests.filter(entry => entry.path === '/redirect').length, 1);
    assert.equal(requests.filter(entry => entry.path === '/unlinked-target').length, 0);
    settings = await connectPopup(popupAfter);
    await evalAt(popupAfter, 'document.getElementById("grant").click()');
    await until(async () => (await request('/tabs')).data.tabs.length === 1, 'Race fixture grant unavailable');
    await cdp('Page.navigate', { url: fixture + '/large' }, page);
    await until(() => evalAt(page, 'document.title === "Large fixture"'), 'Large fixture unavailable');
    assert.equal((await request(root + '/html')).status, 413);
    assert.equal((await request('/fetch', { tabId, url: fixture + '/large', linkedOnly: false })).status, 413);
    assert.equal((await request('/status')).status, 200);

    // Hold the body until the replacement document has committed. No timer
    // determines which side wins the race.
    async function heldFetch() {
      let release;
      const started = new Promise(resolve => {
        const listener = (req, res) => {
          if (req.url !== '/held') return;
          server.off('request', listener);
          release = () => res.end('STALE-FIXTURE-CONTENT');
          resolve();
        };
        server.on('request', listener);
      });
      const result = request('/fetch', { tabId, url: fixture + '/held', linkedOnly: false });
      await Promise.race([started, result.then(() => { throw Error('Fetch did not reach fixture'); })]);
      return { release, result };
    }
    // Exercise the reader at the actual wire ceiling with the optional cap off.
    const sizes = await evalAt(page, `(async () => {
      const read = ${readPage.toString()};
      globalThis.__lmbridgeDocument = 'test-world';
      const options = { marker: 'test-world', href: location.href };
      const ordinary = await read(location.origin, 'html', null, options);
      const huge = document.createComment('x'.repeat(65 * 1024 * 1024));
      document.body.append(huge);
      try {
        const rejected = await read(location.origin, 'html', null, options);
        return [ordinary.html.length, rejected.status];
      } finally { huge.remove(); }
    })()`);
    assert.ok(sizes[0] > 2 * 1024 * 1024);
    assert.equal(sizes[1], 413);

    const changed = await heldFetch();
    await evalAt(page, 'history.replaceState(null, "", "?changed")');
    changed.release();
    assert.equal((await changed.result).status, 403);
    const held = await heldFetch();
    await cdp('Page.navigate', { url: fixture + '/leave' }, page);
    await until(() => evalAt(page, 'document.title === "Other origin"'), 'Redirect destination did not commit');
    held.release();
    const discarded = await held.result;
    assert.equal(discarded.status, 403);
    assert.deepEqual(Object.keys(discarded.data).sort(), ['error', 'ok']);
    assert.deepEqual((await request('/tabs')).data.tabs, []);
    const history = await cdp('Page.getNavigationHistory', {}, page);
    await cdp('Page.navigateToHistoryEntry', { entryId: history.entries[history.currentIndex - 1].id }, page);
    await until(() => evalAt(page, 'document.title === "Large fixture"'), 'History did not restore original tab');
    assert.equal((await request(root + '/html')).status, 403);
    await cdp('Page.navigate', { url: fixture + '/' }, page);
    await until(() => evalAt(page, 'document.title === "LM Bridge fixture"'), 'Original origin did not return');
    assert.equal((await request(root + '/html')).status, 403);
    await execute(xdotool, ['key', 'Escape'], { env });
    popupAfter = await openPopup();
    await disconnectPopup();
    console.log('LM Bridge headed smoke passed: grant, cookies, pacing, pagination, save, 403/challenge/redirect pause, and disconnect');
    if (process.env.LMBRIDGE_TEST_LMCODE === '1') {
      const results = fixture + '/court/results-1.html?company=Example+Works';
      await cdp('Page.navigate', { url: results }, page);
      await until(() => evalAt(page, 'document.title === "Synthetic Case Search results 1"'), 'Court fixture did not load');
      await execute(xdotool, ['key', 'Escape'], { env });
      popupAfter = await openPopup();
      settings = await connectPopup(popupAfter);
      await evalAt(popupAfter, 'document.getElementById("grant").click()');
      await until(async () => (await request('/tabs')).data.tabs[0]?.url === results, 'Court fixture tab not granted');
      await runRecipe(work, fixture, { ...env, ...settings, LMBROWSER_BACKEND: 'bridge', LMBRIDGE_TAB: String(tabId) });
      await disconnectPopup();
      console.log('LMCode extension headed smoke passed: six local captures and parsed JSON/CSV');
    }
    if (process.env.LMBRIDGE_TEST_RECIPE === '1') {
      const results = fixture + '/court/results-1.html?company=SYNTHETIC';
      await cdp('Page.navigate', { url: results }, page);
      await until(() => evalAt(page, 'document.title === "Synthetic Case Search results 1"'), 'Maryland fixture did not load');
      await execute(xdotool, ['key', 'Escape'], { env });
      popupAfter = await openPopup();
      settings = await connectPopup(popupAfter);
      await evalAt(popupAfter, 'document.getElementById("grant").click()');
      await until(async () => (await request('/tabs')).data.tabs[0]?.url === results, 'Maryland fixture tab not granted');
      await runMarylandFixture(join(work, 'maryland-recipe'), fixture, {
        ...env, ...settings, LMBROWSER_BACKEND: 'bridge', LMBRIDGE_TAB: String(tabId),
      });
      await disconnectPopup();
      console.log('Maryland recipe headed smoke passed using the extension popup grant');
    }
  }
}

try {
  await run();
} catch (error) {
  console.error(chromeLog);
  throw error;
} finally {
  ws?.close();
  await terminate(chrome);
  await terminate(xvfb);
  server.close();
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
