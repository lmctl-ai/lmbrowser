import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createFixture } from '../fixtures/server.mjs'

const execute = promisify(execFile)
const here = fileURLToPath(new URL('.', import.meta.url))
const packageRoot = fileURLToPath(new URL('../extensions/lmbridge/', import.meta.url))
const hostRoot = fileURLToPath(new URL('../packages/host/', import.meta.url))
const binary = process.env.LMBRIDGE_TEST_FIREFOX ?? 'firefox'
const work = await mkdtemp(join(tmpdir(), 'lmbridge-ff-test-'))
const profile = join(work, 'profile')
const saved = join(work, 'saved')
const patched = join(work, 'extension')
const { server, requests } = createFixture()
let firefox, ws
let firefoxLog = ''

async function until(check, label) {
  let lastError
  for (let i = 0; i < 100; i++) {
    try {
      const result = await check()
      if (result) return result
    } catch (error) { lastError = error }
    await delay(100)
  }
  throw Error(label + (lastError ? ': ' + lastError.message : ''), { cause: lastError })
}

async function terminate(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill()
  const force = setTimeout(() => child.kill('SIGKILL'), 2000)
  await exited
  clearTimeout(force)
}

try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const fixture = `http://127.0.0.1:${server.address().port}`
  const env = { ...process.env, HOME: work, LMBRIDGE_SAVE_DIR: saved }

  // The headless test patches the extension copy with a loopback host
  // permission (temporary add-ons install permissions without prompts, and
  // headless Firefox cannot open the real action popup to grant activeTab)
  // and with the "lmb_bridge_popup_tab" flag that exposes popup.html in an
  // inactive tab for BiDi to drive.
  await cp(join(packageRoot, 'dist/strict/firefox'), patched, { recursive: true })
  const manifest = JSON.parse(await readFile(join(patched, 'manifest.json'), 'utf8'))
  {
    manifest.host_permissions = ['http://127.0.0.1/*']
    manifest.background.scripts.push('test-popup.js')
    await writeFile(join(patched, 'test-popup.js'), `browser.runtime.onInstalled.addListener(() => {
      browser.tabs.create({ url: browser.runtime.getURL('popup.html'), active: false });
    });`)
  }
  await writeFile(join(patched, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  await execute(process.execPath, [join(hostRoot, 'lmbridge-install'), '--strict', '--browser', 'firefox'], { env })

  await mkdir(profile, { recursive: true })
  firefox = spawn(binary, [
    '--headless', '-no-remote', '-profile', profile,
    '--remote-debugging-port=0', 'about:blank',
  ], { env: { ...env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' }, stdio: ['ignore', 'ignore', 'pipe'] })
  firefox.stderr.on('data', chunk => { firefoxLog = (firefoxLog + chunk).slice(-12000) })
  const wsPort = await until(async () =>
    JSON.parse(await readFile(join(profile, 'WebDriverBiDiServer.json'), 'utf8')).ws_port,
    'Firefox BiDi server did not start')
  ws = new WebSocket(`ws://127.0.0.1:${wsPort}/session`)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  let nextId = 0
  const pending = new Map()
  ws.addEventListener('message', ({ data }) => {
    const reply = JSON.parse(data)
    if (reply.id !== undefined && pending.has(reply.id)) { pending.get(reply.id)(reply); pending.delete(reply.id) }
  })
  function bidi(method, params = {}, timeout = 30_000) {
    return new Promise((resolve, reject) => {
      const id = ++nextId
      const timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' timed out')) }, timeout)
      pending.set(id, reply => {
        clearTimeout(timer)
        if (reply.type === 'error') reject(Error(`${reply.error}: ${reply.message}`))
        else resolve(reply)
      })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async function evaluate(context, expression) {
    const response = await bidi('script.evaluate', { expression, target: { context }, awaitPromise: false, resultOwnership: 'none' })
    const details = response.result.exceptionDetails
    if (details) throw Error(details.exception?.value ?? details.exception?.description ?? details.text)
    return response.result.result.value
  }
  const contexts = async () => (await bidi('browsingContext.getTree', {})).result.contexts

  await bidi('session.new', { capabilities: {} })
  const initial = (await contexts())[0].context
  await bidi('browsingContext.navigate', { context: initial, url: fixture + '/', wait: 'complete' }, 60_000)
  assert.equal(await evaluate(initial, 'document.title'), 'LM Bridge fixture')

  {
    const stock = await bidi('webExtension.install', { extensionData: {
      type: 'archivePath', path: join(packageRoot, 'dist/strict/lmbridge-firefox.xpi'),
    } })
    assert.equal(stock.result.extension, 'lmbridge-ff@dev.lmbridge')
    await bidi('webExtension.uninstall', { extension: stock.result.extension })
    console.log('Firefox Headless loaded the unmodified MV3 XPI')
  }
  const installed = await bidi('webExtension.install', { extensionData: { type: 'path', path: patched } })
  assert.equal(installed.result.extension, 'lmbridge-ff@dev.lmbridge')
  console.log('Firefox installed the patched extension as a temporary add-on via WebDriver BiDi')

  const popupTab = await until(async () =>
    (await contexts()).find(entry => entry.url?.startsWith('moz-extension://') && entry.url.endsWith('popup.html'))?.context,
    'Popup tab did not open')
  const evalPopup = expression => evaluate(popupTab, expression)
  const click = id => evalPopup(`document.getElementById(${JSON.stringify(id)}).click(), true`)
  await until(() => evalPopup('document.getElementById("tab").textContent.includes("127.0.0.1")'), 'Popup did not see the fixture tab')

  async function connectPopup() {
    await click('connect')
    return until(async () => {
      const value = await evalPopup('document.getElementById("settings").value')
      if (!value) return null
      return Object.fromEntries(value.split('\n').map(line => line.slice(7).split('=')))
    }, 'Native host did not produce credentials')
  }
  let settings = await connectPopup()

  async function request(path, payload, { token = settings.LMBRIDGE_TOKEN, headers = {} } = {}) {
    if (path === '/fetch') payload = { linkedOnly: true, paceMs: 2000, ...payload }
    const response = await fetch(settings.LMBRIDGE_URL + path, {
      method: payload ? 'POST' : 'GET', signal: AbortSignal.timeout(25000),
      headers: { Authorization: 'Bearer ' + token, ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: payload ? JSON.stringify(payload) : undefined,
    })
    return { status: response.status, data: await response.json() }
  }
  assert.equal((await request('/status', null, { token: 'invalid' })).status, 401)
  assert.equal((await request('/status', null, { headers: { Origin: 'http://example.invalid' } })).status, 403)
  assert.deepEqual((await request('/tabs')).data.tabs, [])
  await click('grant')
  const tabId = await until(async () => (await request('/tabs')).data.tabs[0]?.id, 'Tab was not granted')
  assert.equal((await request('/tabs/' + (tabId + 1) + '/html')).status, 403)
  await until(() => evalPopup('document.getElementById("grant").textContent === "Revoke this tab"'), 'Revoke control not ready')
  await click('grant')
  await until(async () => (await request('/tabs')).data.tabs.length === 0, 'Tab grant was not revoked')
  assert.equal((await request('/tabs/' + tabId + '/html')).status, 403)
  await until(() => evalPopup('document.getElementById("grant").textContent === "Grant this tab"'), 'Grant control not ready')
  await click('grant')
  await until(async () => (await request('/tabs')).data.tabs[0]?.id === tabId, 'Tab was not regranted')
  assert.equal((await request('/save', { name: '../escape', text: 'x' })).status, 400)
  // The fixture form is submitted by Firefox's page UI, outside the bridge.
  await evaluate(initial, 'document.querySelector("input").value = "Example Works"; document.querySelector("form").requestSubmit(); true')
  const root = '/tabs/' + tabId
  await until(async () => (await request(root + '/html')).data.html?.includes('Results page 1'), 'Form results missing')

  const cli = join(here, '../packages/lmbrowser/lmbrowser')
  const cliEnv = { ...env, ...settings, LMBROWSER_BACKEND: 'bridge', LMBRIDGE_TAB: String(tabId) }
  async function verb(...args) {
    const { stdout } = await execute(cli, args, { env: cliEnv, cwd: work })
    const reply = JSON.parse(stdout)
    assert.equal(reply.ok, true)
    return reply
  }
  assert.equal((await verb('open')).tabId, tabId)
  const first = await verb('snapshot-lite')
  assert.match(first.text, /Results page 1/)
  const next = snapshot => snapshot.links.find(link => link.text === 'Next page').url
  const cookieLink = first.links.find(link => link.text === 'Cookie proof').url
  const outside = first.links.find(link => link.text === 'Different origin')
  assert.equal(outside.eligible, false)
  assert.equal((await request('/fetch', { tabId, url: fixture + '/unlinked-target' })).status, 403)
  assert.equal((await request('/fetch', { tabId, url: outside.url })).status, 403)
  const start = requests.length
  const two = await Promise.all([request('/fetch', { tabId, url: cookieLink }), request('/fetch', { tabId, url: next(first) })])
  assert.ok(two.every(result => result.status === 200))
  assert.match(two[0].data.text, /Session cookie received/)
  assert.match(two[1].data.text, /Results page 2/)
  const sent = requests.slice(start).filter(entry => entry.path === '/cookie' || entry.path.includes('page=2'))
  assert.equal(sent.length, 2)
  assert.ok(sent[1].time - sent[0].time >= 2000, JSON.stringify(sent))
  assert.equal((await verb('goto', next(first))).loaded, true)
  const second = await verb('snapshot')
  assert.match(second.text, /Results page 2/)
  await verb('goto', next(second))
  assert.equal((await verb('eval-lite', 'document.title')).value, 'Results page 3')
  const html = (await verb('html')).html
  assert.match(html, /Results page 3/)
  await verb('html', 'client.html')
  assert.equal(await readFile(join(work, 'client.html'), 'utf8'), html)
  await assert.rejects(verb('eval-lite', 'alert(1)'), error => {
    assert.match(JSON.parse(error.stdout).error, /Bridge eval-lite accepts/)
    return error.code === 1
  })
  assert.equal((await verb('close')).detached, true)
  const save = await request('/save', { name: 'page-3.html', text: html })
  assert.equal(save.status, 200)
  assert.equal(await readFile(join(saved, 'page-3.html'), 'utf8'), html)
  assert.equal((await request('/save', { name: 'page-3.html', text: 'different' })).status, 409)
  const third = await verb('snapshot-lite')
  const blocked = third.links.find(link => link.text === 'Blocked link').url
  assert.equal((await request('/fetch', { tabId, url: blocked })).status, 423)
  assert.equal((await request('/status')).data.paused, 'Fetch returned HTTP 403')
  assert.equal((await request('/fetch', { tabId, url: blocked })).status, 423)
  assert.equal(requests.filter(entry => entry.path === '/blocked').length, 1)

  await until(async () => /LLM connected.*Paused/.test(await evalPopup('document.getElementById("status").textContent') ?? ''), 'Popup did not show the pause')

  async function disconnectPopup() {
    await click('disconnect')
    await until(async () => {
      try { await request('/status'); return false } catch { return true }
    }, 'REST listener did not close')
    await until(() => evalPopup('document.getElementById("status").textContent === "Disconnected"'), 'Popup did not show disconnect')
  }
  await disconnectPopup()
  for (const [label, reason] of [['Challenge link', /possible access challenge/], ['Redirect link', /redirect/]]) {
    const previous = settings.LMBRIDGE_TOKEN
    settings = await connectPopup()
    assert.notEqual(settings.LMBRIDGE_TOKEN, previous)
    assert.deepEqual((await request('/tabs')).data.tabs, [])
    await click('grant')
    await until(async () => (await request('/tabs')).data.tabs.length === 1, 'Tab was not regranted')
    const link = third.links.find(entry => entry.text === label)
    assert.equal((await request('/fetch', { tabId, url: link.url })).status, 423)
    assert.match((await request('/status')).data.paused, reason)
    await disconnectPopup()
  }
  assert.equal(requests.filter(entry => entry.path === '/challenge').length, 1)
  assert.equal(requests.filter(entry => entry.path === '/redirect').length, 1)
  assert.equal(requests.filter(entry => entry.path === '/unlinked-target').length, 0)
  settings = await connectPopup()
  await click('grant')
  await until(async () => (await request('/tabs')).data.tabs.length === 1, 'Blank navigation test needs a grant')
  await bidi('browsingContext.navigate', { context: initial, url: 'about:blank', wait: 'complete' })
  assert.equal((await request(root + '/html')).status, 403)
  await bidi('browsingContext.navigate', { context: initial, url: fixture + '/', wait: 'complete' })
  assert.deepEqual((await request('/tabs')).data.tabs, [])
  await disconnectPopup()
  console.log('LM Bridge Firefox headless smoke passed: BiDi temporary add-on, grant, cookies, pacing, pagination, save, 403/challenge/redirect pause, and disconnect')
} catch (error) {
  console.error(firefoxLog)
  throw error
} finally {
  ws?.close()
  await terminate(firefox)
  server.close()
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
