import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { MessageChannel, Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { trustedDirectory } from '../host/directory.mjs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { readPage } from '../../extensions/lmbridge/extension/page.js'
import { bridgeClient, selectBridgeTab } from './bridge.mjs'
import { startBrowser as startCDP } from './backends/cdp.mjs'
import { startBrowser as startBiDi } from './backends/bidi.mjs'

const schemaPath = fileURLToPath(new URL('./lmcode/schema.json', import.meta.url))
const hostPath = fileURLToPath(new URL('./lmcode/host', import.meta.url))

class Paused extends Error {}

function webURL(value) {
  const url = new URL(value)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw Error('Expected an HTTP(S) URL without credentials')
  }
  return url
}

async function headlessBackend(kind) {
  const binary = process.env.LMBROWSER_BIN ?? (kind === 'bidi' ? 'firefox' : undefined)
  if (!binary) throw Error('Set LMBROWSER_BIN to Chrome Headless Shell')
  const start = webURL(process.env.LMBROWSER_START_URL)
  const browser = kind === 'bidi' ? await startBiDi(binary, { diagnostics: false }) : await startCDP(binary, start.origin)
  const { origin } = start
  const expected = process.env.LMBROWSER_EXPECTED_TAB_URL

  async function inspect(op, destination = null) {
    const args = JSON.stringify([origin, op, destination, { captureLinks: true }])
    const value = await browser.inspect(`(${readPage.toString()})(...${args})`)
    if (value.pause) throw new Paused(value.pause)
    if (value.error) throw Error(value.error)
    return value
  }

  try {
    const page = await browser.run({ op: 'goto', url: start.href })
    if (page.status === 403) throw new Paused('Initial navigation returned HTTP 403')
    if (expected && page.url !== expected) throw Error('The selected results tab changed')
    if (!page.loaded || webURL(page.url).origin !== origin) throw Error('Initial navigation left the granted origin or did not load')
    await inspect('inspect')
    return {
      origin,
      tabs: async () => [(await inspect('inspect')).url],
      validate: () => inspect('inspect'),
      html: async () => (await inspect('html')).html,
      links: async () => (await inspect('links')).links,
      fetch: async url => inspect('fetch', url),
      close: browser.close,
    }
  } catch (error) {
    await browser.close()
    throw error
  }
}

async function bridgeBackend() {
  const request = bridgeClient(process.env)
  const id = await selectBridgeTab(process.env, request)
  const base = '/tabs/' + id
  async function rpc(endpoint, payload) {
    try {
      const result = await request(endpoint, payload)
      if (result.challenge || result.status === 403) throw new Paused('Capture encountered an access challenge; no retry')
      return result
    } catch (error) {
      if (error.status === 423) throw new Paused(error.message)
      // A bridge 403 can mean a revoked tab or an invalid URL. Either stops this invocation.
      throw error
    }
  }
  let worker
  const { tabs } = await rpc('/tabs')
  const selected = tabs.find(tab => String(tab.id) === id)
  if (!selected) throw Error('Grant the selected tab in the extension popup')
  const origin = selected.origin ?? webURL(selected.url).origin
  const expected = process.env.LMBROWSER_EXPECTED_TAB_URL
  if (expected && selected.url !== expected) throw Error('The selected results tab changed')
  async function readTab(suffix) {
    const page = await rpc(base + suffix)
    if (webURL(page.url).origin !== origin || (expected && page.url !== expected)) throw Error('The selected results tab changed')
    return page
  }
  async function selectedTab() {
    const current = (await rpc('/tabs')).tabs.find(tab => String(tab.id) === id)
    if (!current || (current.origin ?? webURL(current.url).origin) !== origin || (expected && current.url !== expected)) throw Error('Selected tab grant changed')
    return current
  }
  return {
    origin,
    tabs: async () => [(await selectedTab()).url],
    validate: selectedTab,
    html: async () => (await readTab('/html')).html,
    links: async () => (await readTab('/links')).links,
    fetch: async url => rpc('/fetch', { tabId: Number(id), url, captureLinks: true }),
    // Render in a private worker tab (the selected tab is never navigated): goto, wait until idle (and for `waitText`), read the DOM.
    render: async (url, waitText) => {
      worker ??= (await rpc('/tabs/new', { url: 'about:blank' })).tabId
      const nav = await rpc(`/tabs/${worker}/goto`, { url })
      if (nav.status === 403) return { status: 403, text: '', links: [] }
      await rpc(`/tabs/${worker}/wait`, { idle: true, timeoutMs: 30000, ...(waitText ? { text: waitText } : {}) })
      const page = await rpc(`/tabs/${worker}/html`)
      const full = page            // the relay client already follows a blob for big pages
      const links = (await rpc(`/tabs/${worker}/links`)).links
      return { status: nav.status ?? 200, text: full.html, links, url: full.url }
    },
    download: async url => rpc('/fetch', { tabId: Number(id), url }),
    postback: async target => rpc(`${base}/postback`, { target }),
    close: async () => { if (worker) await request(`/tabs/${worker}/close`, {}).catch(() => {}) },
  }
}

function createSession() {
  let backend
  let fetched
  const observedLinks = new Set()
  let lastFetch = -Infinity
  let pause
  const paceMs = Number(process.env.LMBROWSER_PACE_MS ?? 0)
  const linkedOnly = process.env.LMBROWSER_LINKED_ONLY === '1'

  async function run(op, arg, extra) {
    if (pause) throw pause
    if (op === 'pause_for_human') {
      if (process.env.LMBROWSER_BACKEND === 'bridge' && process.env.LMBRIDGE_TOKEN) {
        try {
          const request = bridgeClient(process.env)
          await request('/tabs/' + await selectBridgeTab(process.env, request) + '/pause', {})
        } catch (error) {
          if (error.status !== 423) throw new Paused('Invocation stopped. Bridge session pause could not be confirmed')
        }
      }
      throw new Paused('Human review requested')
    }
    if (!Number.isSafeInteger(paceMs) || paceMs < 0) throw Error('LMBROWSER_PACE_MS must be a nonnegative integer')
    if (!backend) {
      const kind = process.env.LMBROWSER_BACKEND ?? (process.env.LMBROWSER_RELAY || process.env.LMBROWSER_RELAY_NAME ? 'relay' : 'cdp')
      if (kind === 'bridge' || kind === 'relay') backend = await bridgeBackend()
      else if (kind === 'cdp' || kind === 'bidi') backend = await headlessBackend(kind)
      else throw Error('LMBROWSER_BACKEND must be cdp, bidi, or bridge')
    }
    if (fetched && ['save', 'html', 'links'].includes(op)) await backend.validate?.()
    switch (op) {
      case 'tabs':
        return backend.tabs()
      case 'html':
        return [fetched?.text ?? await backend.html()]
      case 'links': {
        const links = fetched ? fetched.links ?? [] : await backend.links()
        const matching = links.filter(link => arg === undefined || link.rel.split(/\s+/).includes(arg))
        if (linkedOnly) for (const link of matching) {
          const target = new URL(link.url)
          target.hash = ''
          observedLinks.add(target.href)
        }
        return matching.map(link => link.url)
      }
      case 'fetch': {
        const destination = webURL(arg)
        destination.hash = ''
        if (destination.origin !== backend.origin) throw Error('URL is outside the granted tab origin')
        if (linkedOnly && !observedLinks.has(destination.href)) {
          throw Error('URL was not returned by links() in this invocation')
        }
        const remaining = paceMs - (performance.now() - lastFetch)
        if (remaining > 0) await delay(remaining)
        try {
          const response = await backend.fetch(destination.href)
          if (response.status === 403) throw new Paused('Fetch returned HTTP 403')
          if (response.status >= 400) throw Error('Fetch returned HTTP ' + response.status)
          fetched = response
          return [response.text]
        } finally {
          lastFetch = performance.now()
        }
      }
      case 'render': {
        if (!backend.render) throw Error('render needs the bridge or relay backend')
        const destination = webURL(arg)
        destination.hash = ''
        if (destination.origin !== backend.origin) throw Error('URL is outside the granted tab origin')
        const remaining = paceMs - (performance.now() - lastFetch)
        if (remaining > 0) await delay(remaining)
        try {
          const response = await backend.render(destination.href, extra)
          if (response.status === 403) throw new Paused('Render returned HTTP 403')
          if (response.status >= 400) throw Error('Render returned HTTP ' + response.status)
          fetched = response
          return [response.text]
        } finally {
          lastFetch = performance.now()
        }
      }
      case 'download':
      case 'postback': {
        if (!backend[op]) throw Error(op + ' needs the bridge or relay backend')
        const name = extra
        const root = process.env.LMBROWSER_CAPTURE_DIR
        if (!root || !isAbsolute(root)) throw Error('Set an absolute LMBROWSER_CAPTURE_DIR to authorize saves')
        if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) throw Error('Expected a simple capture filename')
        let result
        if (op === 'download') {
          const destination = webURL(arg)
          if (destination.origin !== backend.origin) throw Error('URL is outside the granted tab origin')
          result = await backend.download(destination.href)
        } else result = await backend.postback(arg)
        if (result.status >= 400) throw Error(op + ' returned HTTP ' + result.status)
        const bytes = result.base64 ? Buffer.from(result.base64, 'base64') : result.fetchBlob ? await result.fetchBlob() : Buffer.from(result.text ?? '')
        if (!bytes.length) throw Error(op + ' returned no data')
        await trustedDirectory(resolve(root), { create: true })
        await writeFile(join(root, name), bytes, { flag: 'wx', mode: 0o600 })
        return []
      }
      case 'save': {
        const root = process.env.LMBROWSER_CAPTURE_DIR
        if (!root || !isAbsolute(root)) throw Error('Set an absolute LMBROWSER_CAPTURE_DIR to authorize saves')
        if (typeof arg !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(arg)) throw Error('Expected a simple capture filename')
        await trustedDirectory(resolve(root), { create: true })
        await writeFile(join(root, arg), fetched?.text ?? await backend.html(), { flag: 'wx', mode: 0o600 })
        return []
      }
      default:
        throw Error('Unknown browser host operation')
    }
  }

  return {
    async execute(op, arg, extra) {
      try {
        return await run(op, arg, extra)
      } catch (error) {
        if (error instanceof Paused) pause = error
        throw error
      }
    },
    close: async () => { await backend?.close() },
  }
}

const hex = value => Buffer.from(value).toString('hex')

// Locate the lmcode-js SDK (pure ESM, no native build). LMCODE_JS_DIR overrides; LMCODE_HOST=cpp forces the compiled host.
function lmcodeJsDir() {
  if (process.env.LMCODE_HOST === 'cpp') return null
  const dir = process.env.LMCODE_JS_DIR ?? join(homedir(), 'repos', 'lmctl-ai', 'lmcode-js')
  return existsSync(join(dir, 'src', 'index.mjs')) ? dir : null
}

async function runLmcodeJs(sdk, args) {
  const dryFlag = args[0] === '--dry-run'
  const rest = dryFlag ? args.slice(1) : args
  const signaturesOnly = rest.length === 1 && rest[0] === '--lmcode-signatures'
  if (!signaturesOnly && (rest[0] !== '--lmcode' || rest.length < 2 || rest.slice(1).some(f => !f || f.startsWith('--')))) {
    process.stdout.write('LMCODE_RETURN_BEGIN\n{"ok":false,"phase":"cli","code":"CLI_USAGE","message":"expected [--dry-run] --lmcode FILE [FILE ...]"}\nLMCODE_RETURN_END\n')
    return 2
  }
  const flag = new SharedArrayBuffer(4)
  const signal = new Int32Array(flag)
  const { port1: replies, port2: workerReplies } = new MessageChannel()
  const session = createSession()
  const worker = new Worker(new URL('./lmcode-js-worker.mjs', import.meta.url), {
    workerData: { sdk, schemaPath, files: rest.slice(1), dry: dryFlag, signaturesOnly, flag, replies: workerReplies },
    transferList: [workerReplies], stdout: false, stderr: false,
  })
  let queue = Promise.resolve()
  try {
    return await new Promise((resolve, reject) => {
      worker.on('error', reject)
      worker.on('message', message => {
        if (message.type === 'done') { process.stdout.write(message.stdout); resolve(message.code); return }
        queue = queue.then(async () => {
          let reply
          try { reply = { values: await session.execute(message.op, message.args[0], message.args[1]) } }
          catch (error) { reply = { error: error.message, pause: error instanceof Paused } }
          replies.postMessage(reply)
          Atomics.store(signal, 0, 1)
          Atomics.notify(signal, 0)
        })
      })
    })
  } finally {
    await queue
    await session.close()
    replies.close()
    await worker.terminate()
  }
}

export async function runLmcode(args) {
  if (args[0] === '--lmcode-schema' && (args.length === 1 || (args.length === 2 && args[1] === '--json'))) {
    process.stdout.write(await readFile(schemaPath))
    return 0
  }
  const sdk = lmcodeJsDir()
  if (sdk) return runLmcodeJs(sdk, args)
  const env = {}
  if (process.env.LMCODE_INVOCATION_FILE) env.LMCODE_INVOCATION_FILE = process.env.LMCODE_INVOCATION_FILE
  for (const name of ['LMBROWSER_VM_CPU_SECONDS', 'LMBROWSER_VM_MEMORY_BYTES']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  const child = spawn(hostPath, [schemaPath, '--restricted-v1', ...args], { env, stdio: ['ignore', 'inherit', 'ignore', 'pipe', 'pipe'] })
  const completed = once(child, 'close')
  // A missing runner can fail before the transport reader has started.
  completed.catch(() => {})
  const session = createSession()
  child.stdio[4].on('error', () => {})
  const requests = createInterface({ input: child.stdio[3] })
  try {
    for await (const line of requests) {
      let reply
      try {
        const [op, arg, extra] = JSON.parse(line)
        const result = await session.execute(op, arg, extra)
        reply = ['ok', String(result.length), ...result.map(hex)]
      } catch (error) {
        reply = [error instanceof Paused ? 'pause' : 'error', hex(error.message)]
      }
      child.stdio[4].write(reply.join('\n') + '\n')
    }
    const [code] = await completed
    return code ?? 3
  } finally {
    requests.close()
    child.stdio[4].end()
    await session.close()
  }
}
