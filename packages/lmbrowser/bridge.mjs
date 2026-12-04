import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'

// Two transports, one request(endpoint, payload) interface, so every verb works against either:
//   bridge (default): the local extension's loopback server, http://127.0.0.1:8767
//   relay: LMBROWSER_RELAY_NAME=browser-xxxx-1 [LMBROWSER_RELAY=https://lmctl.ai]
//          credential = the same app key `lmctl` uses: LMBROWSER_RELAY_TOKEN, else LMCTL_APPKEY, else LMCTL_APPKEY_FILE, else ~/.config/lmctl/appkey.json
//          the call goes outbound to the relay; the user's control tab picks it up. No port on the browser box.

export function bridgeTab(env) {
  const id = env.LMBRIDGE_TAB ?? ''
  if (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id))) {
    throw Error('Set LMBRIDGE_TAB to an explicitly granted tab ID from GET /tabs')
  }

  return id
}

export const relayConfigured = env => Boolean(env.LMBROWSER_RELAY || env.LMBROWSER_RELAY_NAME || env.LMBROWSER_BACKEND === 'relay')

// The credential, found the way `lmctl` finds it (lmctl remote): an app key, never printed.
export function relayToken(env) {
  const direct = env.LMBROWSER_RELAY_TOKEN ?? env.LMCTL_APPKEY
  if (direct) return direct.trim()
  const file = env.LMCTL_APPKEY_FILE ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'lmctl', 'appkey.json')
  try { return String(JSON.parse(readFileSync(file, 'utf8')).appkey ?? '').trim() || null } catch { return null }
}

function relayClient(env) {
  const base = new URL(env.LMBROWSER_RELAY ?? env.LMCTL_SITE_API_URL ?? 'https://lmctl.ai')
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw Error('Set LMBROWSER_RELAY to the relay base URL')
  let name = env.LMBROWSER_RELAY_NAME            // optional: without it the one online browser of this account is used (see listBrowsers)
  if (name && !/^[A-Za-z0-9_.-]{1,64}$/.test(name)) throw Error('LMBROWSER_RELAY_NAME is not a valid browser name')
  const token = relayToken(env)
  if (!token) throw Error('No relay credential. Run `lmctl login`, or set LMCTL_APPKEY (or LMBROWSER_RELAY_TOKEN).')
  const auth = { Authorization: 'Bearer ' + token }
  const timeout = Math.min(Number(env.LMBROWSER_TIMEOUT_S ?? 60), 120)
  // Who is driving: the control page shows this ("driven by litebook"). Set LMBROWSER_CLIENT to name the AI session/site; default is this machine's host name.
  const client = String(env.LMBROWSER_CLIENT ?? env.LMCTL_SITE ?? hostname()).replace(/[^\x20-\x7e]/g, '').trim().slice(0, 80) || 'unknown'
  async function request(endpoint, payload) {
    if (!name) {
      const online = (await listBrowsers(env)).filter(b => b.online)
      if (online.length === 1) name = online[0].name
      else throw Object.assign(Error(online.length === 0
        ? 'No browser of yours is online. Open https://lmctl.ai/browser in the browser you want to drive (with the LM Bridge extension) and keep that tab open.'
        : 'Several browsers are online (' + online.map(b => `${b.name}${b.label ? ' = ' + b.label : ''}`).join('; ') + '). Set LMBROWSER_RELAY_NAME to the one to drive.'), { status: 409 })
    }
    const response = await fetch(new URL(`/v1/rpc/${encodeURIComponent(name)}?timeout_s=${timeout}`, base), {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ method: payload ? 'POST' : 'GET', path: endpoint, headers: { 'x-lmbrowser-client': client + ' (lmbrowser)' }, body: payload ?? null }),
      redirect: 'error', signal: AbortSignal.timeout((timeout + 10) * 1000),
    })
    const envelope = await response.json().catch(() => ({}))
    if (response.status === 504) {
      throw Object.assign(Error(envelope.error === 'agent_offline'
        ? `Relay: browser "${name}" is offline. Open its control tab (and keep it open).`
        : `Relay: browser "${name}" did not answer in ${timeout}s`), { status: 504 })
    }
    if (response.status === 401) throw Object.assign(Error('Relay: the app key was refused. Run `lmctl login` again.'), { status: 401 })
    if (response.status === 404 && envelope.error === 'mailbox_not_found') throw Object.assign(Error(`Relay: no browser named "${name}". Open the control page (https://lmctl.ai/browser) and connect with that name.`), { status: 404 })
    if (!response.ok) throw Object.assign(Error(`Relay HTTP ${response.status}: ${envelope.error ?? 'Invalid response'}`), { status: response.status })
    let result = envelope.body ?? {}
    if (result.blob && result.truncated) {          // a big page: the whole result sits in a JSON blob
      result = await (await fetch(new URL('/v1/blobs/' + result.blob, base), { headers: auth })).json()
    }
    if (result.ok !== true) {
      throw Object.assign(Error(`Bridge HTTP ${envelope.status ?? 502}: ${result.error ?? 'Invalid response'}`), { status: envelope.status ?? 502 })
    }
    if (result.blob) result.fetchBlob = async () => {
      const got = await fetch(new URL('/v1/blobs/' + result.blob, base), { headers: auth })
      if (!got.ok) throw Error(got.status === 404 ? 'The file is gone or belongs to another account (blob 404; a file can be read once, for 10 minutes)' : `Could not read the file (blob ${got.status})`)
      return Buffer.from(await got.arrayBuffer())
    }
    return result
  }
  return request
}

export function bridgeClient(env) {
  if (relayConfigured(env)) return relayClient(env)
  const base = new URL(env.LMBRIDGE_URL ?? ('http://127.0.0.1:' + (env.LMBRIDGE_PORT ?? 8767)))
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || !base.port ||
      base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw Error('Set LMBRIDGE_URL to the 127.0.0.1 URL displayed in LM Bridge')
  }
  async function request(endpoint, payload) {
    const url = new URL(endpoint, base)
    if (url.origin !== base.origin || url.username || url.password) throw Error('Invalid bridge endpoint')
    const headers = env.LMBRIDGE_TOKEN ? { Authorization: 'Bearer ' + env.LMBRIDGE_TOKEN } : {}
    if (payload) headers['Content-Type'] = 'application/json'
    const response = await fetch(url, {
      method: payload ? 'POST' : 'GET',
      body: payload ? JSON.stringify(payload) : undefined,
      headers, redirect: 'error', signal: AbortSignal.timeout(200_000),
    })
    const result = await response.json()
    if (!response.ok || result.ok !== true) {
      throw Object.assign(Error(`Bridge HTTP ${response.status}: ${result.error ?? 'Invalid response'}`), { status: response.status })
    }
    return result
  }

  return request
}

export async function selectBridgeTab(env, request) {
  const selected = env.LMBRIDGE_TAB;
  if (selected) return bridgeTab(env);
  const tabs = (await request('/tabs')).tabs;
  if (tabs.length === 1) return String(tabs[0].id);
  throw Error('Set LMBRIDGE_TAB (or pass --tab ID) to a tab ID from `lmbrowser tabs`');
}

// Bytes of a file result: inline base64 (loopback) or a blob reference (relay).
async function fileBytes(result) {
  if (result.base64) return Buffer.from(result.base64, 'base64')
  if (result.fetchBlob) return result.fetchBlob()
  throw Error(`The response was not a file (${result.contentType ?? 'unknown type'}, status ${result.status})`)
}

async function saveFile(result, path, extra = {}) {
  if (!path) {
    const { base64, fetchBlob, ...rest } = result
    return { ...rest, ...extra, file: Boolean(base64 || fetchBlob), saved: false }
  }
  const bytes = await fileBytes(result)
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })       // never overwrite
  return { ok: true, path, bytes: bytes.length, status: result.status, contentType: result.contentType, filename: result.filename, ...extra }
}

const ACTIONS = new Set(['wait', 'query', 'text', 'attr', 'fill', 'select', 'check', 'press'])

export async function runBridge(command, env = process.env) {
  const { op, url, path, expression, ref } = command
  if (op === 'tabs') return bridgeClient(env)('/tabs')
  if (op === 'close') return { ok: true, detached: true }
  const legacy = ['open', 'goto', 'html', 'snapshot', 'snapshot-lite', 'eval', 'eval-lite', 'click']
  const extra = ['new', 'state', 'postback', 'fetch', 'links', ...ACTIONS]
  if (![...legacy, ...extra].includes(op)) throw Error(`Bridge mode does not support ${op}`)
  const request = bridgeClient(env)
  if (op === 'new' || (op === 'open' && url && !env.LMBRIDGE_TAB && !env.LMBRIDGE_TOKEN)) {
    const result = await request('/tabs/new', { url });
    return { ...result, tabId: result.tabId ?? result.id };
  }
  if (op === 'fetch') {                                  // a download using the browser's own session
    const result = await request('/fetch', { url, ...(env.LMBRIDGE_TAB ? { tabId: Number(env.LMBRIDGE_TAB) } : {}) })
    return saveFile(result, path, { url: result.url })
  }
  const id = await selectBridgeTab(env, request)

  const tab = '/tabs/' + id
  if (op === 'goto' || (op === 'open' && url)) {
    const result = await request(tab + '/goto', {
      url, paceMs: Number(env.LMBROWSER_PACE_MS ?? 0), linkedOnly: env.LMBROWSER_LINKED_ONLY === '1',
    })
    // "Loaded" is not "rendered": wait until the DOM and network are quiet, unless asked not to. Old extensions without `wait` are tolerated.
    if (env.LMBROWSER_NO_IDLE !== '1' && !env.LMBRIDGE_TOKEN && !result.challenge) {
      const idle = await request(tab + '/wait', { idle: true, quietMs: Number(env.LMBROWSER_QUIET_MS ?? 400), timeoutMs: Number(env.LMBROWSER_IDLE_MS ?? 15000) }).catch(error => ({ ok: false, error: error.message }))
      return { ...result, loaded: result.loaded ?? true, idle: idle.ok === true, ...(idle.ok === true ? { settledMs: idle.waitedMs } : { idleNote: idle.error }) }
    }
    return { ...result, loaded: result.loaded ?? true }
  }
  if (op === 'open') {
    const { tabs } = await request('/tabs')
    const granted = tabs.find(entry => entry.id === Number(id))
    if (!granted) throw Error('Grant this tab in the extension popup first')
    return { ok: true, url: granted.url, tabId: granted.id }
  }
  if (op === 'click') {
    const result = await request(tab + '/click', { selector: ref })
    if (command.idle) await request(tab + '/wait', { idle: true, timeoutMs: 15000 }).catch(() => {})
    return result
  }
  if (op === 'state') return request(tab + '/state')
  if (op === 'links') return request(tab + '/links')
  if (op === 'postback') {
    const result = await request(tab + '/postback', { target: command.target, argument: command.argument, form: command.form })
    return saveFile(result, path, { url: result.url })
  }
  if (ACTIONS.has(op)) return request(tab + '/' + op, command.body)
  if (op === 'eval' && !env.LMBRIDGE_TOKEN) return request(tab + '/eval', { expr: expression })
  if (op === 'eval' || op === 'eval-lite') {
    const fields = new Map([['location.href', 'url'], ['document.title', 'title'], ['document.body.innerText', 'text']])
    const field = fields.get(expression)
    if (!field) throw Error('Bridge eval-lite accepts location.href, document.title, or document.body.innerText')
    const page = await request(tab + '/html')
    return { ok: true, value: page[field] }
  }

  const page = await request(tab + '/html')
  if (op === 'html') {
    if (!path) return page
    await writeFile(path, page.html)
    return { ok: true, path, bytes: Buffer.byteLength(page.html) }
  }
  const links = await request(tab + '/links')
  if (links.url !== page.url) throw Error('The tab navigated while taking a snapshot')
  return { ok: true, url: page.url, text: page.text, title: page.title, links: links.links }
}

/** The browsers of this account: names from GET /v1/mailboxes that start with "browser-", each probed with /status (offline = no control tab polling). */
export async function listBrowsers(env = process.env) {
  const base = new URL(env.LMBROWSER_RELAY ?? env.LMCTL_SITE_API_URL ?? 'https://lmctl.ai')
  const token = relayToken(env)
  if (!token) throw Error('No relay credential. Run `lmctl login`, or set LMCTL_APPKEY (or LMBROWSER_RELAY_TOKEN).')
  const auth = { Authorization: 'Bearer ' + token }
  const listed = await fetch(new URL('/v1/mailboxes', base), { headers: auth, redirect: 'error', signal: AbortSignal.timeout(15000) })
  if (listed.status === 401) throw Error('Relay: the app key was refused. Run `lmctl login` again.')
  if (!listed.ok) throw Error(`Relay HTTP ${listed.status} listing browsers`)
  const names = ((await listed.json()).mailboxes ?? []).filter(n => /^browser-[A-Za-z0-9_.-]{1,64}$/.test(n))
  return Promise.all(names.map(async name => {
    try {
      const r = await fetch(new URL(`/v1/rpc/${encodeURIComponent(name)}?timeout_s=5`, base), {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, redirect: 'error', signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ method: 'GET', path: '/status', headers: { 'x-lmbrowser-client': 'lmbrowser (probe)' }, body: null }),
      })
      const body = r.ok ? (await r.json()).body ?? {} : {}
      return { name, online: r.ok && body.ok === true && Boolean(body.extension), extension: Boolean(body.extension), label: body.label ?? null }
    } catch { return { name, online: false, extension: false, label: null } }
  }))
}
