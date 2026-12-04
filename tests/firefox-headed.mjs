import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
const xdotool = process.env.LMBRIDGE_TEST_XDOTOOL ?? 'xdotool'
const xclip = process.env.LMBRIDGE_TEST_XCLIP ?? 'xclip'
const work = await mkdtemp(join(tmpdir(), 'lmbridge-ff-headed-'))
const profile = join(work, 'profile')
const saved = join(work, 'saved')
const { server, requests } = createFixture()
let xvfb, firefox, ws
let firefoxLog = ''
let xEnv = process.env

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

const key = async (...keys) => { await execute(xdotool, ['key', ...keys], { env: xEnv }) }
const clipboard = async () => {
  try { return (await execute(xclip, ['-selection', 'clipboard', '-o'], { env: xEnv })).stdout } catch { return '' }
}

try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const fixture = `http://127.0.0.1:${server.address().port}`
  const env = { ...process.env, HOME: work, LMBRIDGE_SAVE_DIR: saved }
  await execute(process.execPath, [join(hostRoot, 'lmbridge-install'), '--strict', '--browser', 'firefox'], { env })

  await mkdir(profile, { recursive: true })
  await writeFile(join(profile, 'user.js'), [
    'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    '',
  ].join('\n'))

  xvfb = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'pipe', 'inherit'] })
  const [display] = await once(xvfb.stdout, 'data')
  env.DISPLAY = ':' + display.toString().trim()
  delete env.WAYLAND_DISPLAY
  delete env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS
  xEnv = { ...process.env, DISPLAY: env.DISPLAY }

  firefox = spawn(binary, [
    '-no-remote', '-profile', profile, '--remote-debugging-port=0', 'about:blank',
  ], { env, stdio: ['ignore', 'ignore', 'pipe'] })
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

  await bidi('session.new', { capabilities: {} })
  const initial = (await (bidi('browsingContext.getTree', {}))).result.contexts[0].context
  if (process.env.LMBRIDGE_HEADED_DEBUG_NONAV !== '1') {
    await bidi('browsingContext.navigate', { context: initial, url: fixture + '/', wait: 'complete' }, 60_000)
  }

  // Clean extension: no patched host permission, so the only permission that
  // can allow scripting into the tab is a genuine activeTab grant from the
  // user opening the action popup.
  const installed = await bidi('webExtension.install', { extensionData: { type: 'path', path: join(packageRoot, 'dist/strict/firefox') } })
  assert.equal(installed.result.extension, 'lmbridge-ff@dev.lmbridge')
  await delay(1000)

  // The action popup is a separate X window, so it can be detected and
  // measured with xdotool. Firefox panels under Xvfb (no window manager) do
  // not take keyboard focus reliably, so the test drives the popup with
  // deterministic mouse clicks computed from the window geometry. Keyboard
  // shortcuts only open and close the popup.
  const windows = async () => (await execute(xdotool, ['search', '--onlyvisible', '--pid', String(firefox.pid)], { env: xEnv }))
    .stdout.trim().split('\n').filter(Boolean).sort()
  const main = await until(async () => (await windows())[0], 'Firefox window not visible')
  await execute(xdotool, ['windowfocus', '--sync', main], { env: xEnv })
  const popupWindow = async () => (await windows()).find(id => id !== main)
  const geometry = async id => {
    const shell = (await execute(xdotool, ['getwindowgeometry', '--shell', String(id)], { env: xEnv })).stdout
    const values = Object.fromEntries(shell.trim().split('\n').map(line => line.split('=')))
    return { X: Number(values.X), Y: Number(values.Y), WIDTH: Number(values.WIDTH), HEIGHT: Number(values.HEIGHT) }
  }
  const openPopup = async () => {
    for (let press = 0; press < 3; press++) {
      await key('alt+shift+y')
      for (let i = 0; i < 15; i++) {
        const id = await popupWindow()
        if (id) {
          await delay(500)
          return geometry(id)
        }
        await delay(100)
      }
    }
    throw Error('Action popup window did not open')
  }
  const click = async (x, y) => {
    await execute(xdotool, ['mousemove', String(Math.round(x)), String(Math.round(y)), 'click', '1'], { env: xEnv })
    await delay(350)
  }
  const closePopup = async () => {
    if (await popupWindow()) await key('Escape')
    await delay(300)
  }
  // The popup is ~350 CSS px wide, but text wrapping under Xvfb shifts the
  // button row, and no accessibility bridge is available. Scan a grid of
  // click candidates and verify each click through its observable effect
  // (host process, REST state). Misses land on inert labels.
  const grid = (box, fx0, fx1, y0, y1) => {
    const points = []
    for (let fy = y0; fy <= y1; fy += 12) {
      for (let fx = fx0; fx <= fx1 + 1e-9; fx += 0.05) {
        points.push([box.X + box.WIDTH * fx, box.Y + fy])
      }
    }
    return points
  }
  const connectX = box => grid(box, 0.05, 0.25, 96, 170)
  const grantX = box => grid(box, 0.26, 0.55, 96, 170)
  const disconnectX = box => grid(box, 0.62, 0.88, 96, 170)
  const textareaX = box => [[box.X + box.WIDTH * 0.5, box.Y + box.HEIGHT - 40],
    [box.X + box.WIDTH * 0.5, box.Y + box.HEIGHT - 60], [box.X + box.WIDTH * 0.5, box.Y + box.HEIGHT - 25]]

  let settings
  async function rest(url, payload) {
    const response = await fetch(settings.LMBRIDGE_URL + url, {
      method: payload ? 'POST' : 'GET', signal: AbortSignal.timeout(25000),
      headers: { Authorization: 'Bearer ' + settings.LMBRIDGE_TOKEN, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
    })
    return { status: response.status, data: await response.json() }
  }

  const hostPath = join(hostRoot, 'host.mjs')
  const hosts = async () => {
    const { stdout } = await execute('ps', ['-eo', 'pid,args'])
    const candidates = stdout.split('\n').filter(line => line.trim().split(/\s+/)[2] === hostPath)
    for (const line of candidates) {
      const pid = line.trim().split(/\s+/, 1)[0]
      const environment = await readFile('/proc/' + pid + '/environ', 'utf8').catch(() => '')
      if (environment.split('\0').includes('LMBRIDGE_SAVE_DIR=' + saved)) return true
    }
    return false
  }

  // Click Connect; verify by the native host process appearing.
  let box = await openPopup()
  let connected = false
  for (const [x, y] of connectX(box)) {
    if (!(await popupWindow())) box = await openPopup()
    await click(x, y)
    if (await hosts()) { connected = true; break }
  }
  assert.ok(connected, 'Could not click Connect in the real popup')
  // Watch the host for early death to diagnose flaky disconnects.
  for (let i = 0; i < 5; i++) {
    await delay(200)
    if (!(await hosts())) { console.error('HOST-DIED at +', (i + 1) * 200, 'ms after connect detection'); break }
  }
  // The credentials textarea may be in the same popup or in a reopened one.
  // Keyboard copy does not reliably reach panel inputs, so fall back to a
  // mouse drag selection: X keeps drag selections in the PRIMARY selection,
  // which xclip can read directly.
  let credentials = ''
  for (let attempt = 0; attempt < 3 && !credentials; attempt++) {
    if (!(await popupWindow())) box = await openPopup()
    else box = await geometry(await popupWindow())
    // Only touch the lower popup area once the credentials section is
    // present: before the "ready" handshake the popup is short, and clicks
    // aimed at the textarea would land on the button row instead.
    for (let i = 0; i < 10 && box.HEIGHT < 220; i++) {
      await delay(300)
      if (!(await popupWindow())) box = await openPopup()
      else box = await geometry(await popupWindow())
    }
    if (box.HEIGHT < 220) { await closePopup(); continue }
    for (const [x, y] of textareaX(box)) {
      await click(x, y)
      await key('ctrl+a')
      await key('ctrl+c')
      const text = await clipboard()
      if (text.startsWith('export LMBRIDGE_URL=')) { credentials = text; break }
    }
    if (!credentials) {
      const x1 = box.X + 24, y1 = box.Y + box.HEIGHT - 55
      const x2 = box.X + box.WIDTH - 24, y2 = box.Y + box.HEIGHT - 22
      await execute(xdotool, ['mousemove', String(Math.round(x1)), String(Math.round(y1)), 'mousedown', '1',
        'mousemove', String(Math.round(x2)), String(Math.round(y2)), 'mouseup', '1'], { env: xEnv })
      await delay(300)
      try {
        const primary = (await execute(xclip, ['-o'], { env: xEnv })).stdout
        if (primary.startsWith('export LMBRIDGE_URL=')) credentials = primary
      } catch { /* No selection yet. */ }
    }
    if (!credentials) await closePopup()
  }
  if (!credentials) {
  }
  assert.ok(credentials, 'Could not copy credentials from the real popup')
  settings = Object.fromEntries(credentials.trim().split('\n').map(line => line.slice(7).split('=')))
  console.log('Real action popup connected through the mouse and produced credentials')

  // Reopen the popup: opening the action is what grants activeTab in Firefox.
  let granted = false
  for (let attempt = 0; attempt < 3 && !granted; attempt++) {
    let popup = await openPopup()
    for (const [x, y] of grantX(popup)) {
      if (!(await popupWindow())) popup = await openPopup()
      await click(x, y)
      try {
        const reply = await rest('/tabs')
        if (reply.status === 200 && reply.data.tabs?.length === 1) { granted = true; break }
      } catch { /* Not connected yet; keep scanning. */ }
    }
    await closePopup()
  }
  assert.ok(granted, 'Could not grant the tab through the real popup')
  const { tabs } = (await rest('/tabs')).data
  const tabId = tabs[0].id
  assert.equal(tabs[0].url, fixture + '/')
  assert.equal(tabs[0].title, 'LM Bridge fixture')

  // With no host permission in the manifest, this read only works because
  // opening the popup granted activeTab for this tab.
  const html = await rest('/tabs/' + tabId + '/html')
  assert.equal(html.status, 200)
  assert.match(html.data.html, /LM Bridge fixture/)
  assert.match(html.data.text, /Company/)

  const cookie = await rest('/fetch', { tabId, url: fixture + '/cookie' })
  assert.equal(cookie.status, 200)
  assert.match(cookie.data.text, /Session cookie received/)
  const blocked = await rest('/fetch', { tabId, url: fixture + '/blocked' })
  assert.equal(blocked.status, 423)
  assert.equal((await rest('/status')).data.paused, 'Fetch returned HTTP 403')
  assert.equal(requests.filter(entry => entry.path === '/blocked').length, 1)

  // Click Disconnect and watch the REST listener close with the bridge.
  let disconnected = false
  for (let attempt = 0; attempt < 3 && !disconnected; attempt++) {
    let popup = await openPopup()
    for (const [x, y] of disconnectX(popup)) {
      if (!(await popupWindow())) popup = await openPopup()
      await click(x, y)
      try { await rest('/status') } catch { disconnected = true; break }
    }
    await closePopup()
  }
  assert.ok(disconnected, 'Could not disconnect through the real popup')
  console.log('LM Bridge Firefox headed smoke passed: real shortcut popup, mouse connect/grant/disconnect, activeTab-only script reads, cookie fetch, and 403 pause')
} catch (error) {
  console.error(firefoxLog)
  throw error
} finally {
  ws?.close()
  await terminate(firefox)
  await terminate(xvfb)
  server.close()
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
