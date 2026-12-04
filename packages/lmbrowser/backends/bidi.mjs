import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const pageWalker = String.raw`
  const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE', 'BASE', 'SVG', 'MATH']);
  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : 'generic';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4' || tag === 'H5' || tag === 'H6') return 'heading';
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'hidden') return null;
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image' || type === 'file') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      return 'textbox';
    }
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'OPTION') return 'option';
    if (tag === 'OPTGROUP' || tag === 'FIELDSET') return 'group';
    if (tag === 'IMG') return 'img';
    if (tag === 'IFRAME' || tag === 'FRAME') return 'iframe';
    if (tag === 'P') return 'paragraph';
    if (tag === 'LI') return 'listitem';
    if (tag === 'UL' || tag === 'OL') return 'list';
    if (tag === 'TABLE') return 'table';
    if (tag === 'TR') return 'row';
    if (tag === 'TD' || tag === 'TH') return 'cell';
    if (tag === 'NAV') return 'navigation';
    if (tag === 'MAIN') return 'main';
    if (tag === 'SECTION' || tag === 'ARTICLE' || tag === 'ASIDE') return 'region';
    return 'generic';
  }
  function collapse(text) { return String(text).replace(/\s+/g, ' ').trim() }
  function nameOf(el, role) {
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const text = labelledby.split(/\s+/).map(id => document.getElementById(id))
        .filter(Boolean).map(node => collapse(node.textContent)).filter(Boolean).join(' ');
      if (text) return text;
    }
    const aria = el.getAttribute('aria-label');
    if (aria) return collapse(aria);
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
      if (el.labels && el.labels.length) return collapse(el.labels[0].textContent);
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) return collapse(placeholder);
    }
    if (tag === 'IMG') return collapse(el.getAttribute('alt') || el.getAttribute('title') || '');
    if (tag === 'IFRAME' || tag === 'FRAME') return collapse(el.getAttribute('title') || '');
    if (role === 'heading' || role === 'link' || role === 'button' || role === 'option' ||
        role === 'paragraph' || role === 'listitem') return collapse(el.textContent);
    return '';
  }
  function statesOf(el, role) {
    const states = [];
    if (el.tabIndex >= 0) states.push(['focusable', true]);
    if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') states.push(['disabled', true]);
    if ((role === 'checkbox' || role === 'radio') && el.checked) states.push(['checked', true]);
    if (el.tagName === 'OPTION' && el.selected) states.push(['selected', true]);
    if (el.required === true) states.push(['required', true]);
    if (document.activeElement === el) states.push(['focused', true]);
    const expanded = el.getAttribute('aria-expanded');
    if (expanded !== null) states.push(['expanded', expanded === 'true']);
    return states;
  }
  function valueOf(el) {
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      const value = el.value;
      if (typeof value === 'string') return value;
    }
    return undefined;
  }
  function rendered(el) {
    try { return el.checkVisibility ? el.checkVisibility() : true } catch { return true }
  }
  const entries = [];
  const nodes = [];
  function walk(node, depth) {
    if (node.nodeType === 3) {
      const text = collapse(node.textContent);
      if (text) entries.push({ d: depth, r: 'StaticText', n: text });
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node;
    if (skipTags.has(el.tagName)) return;
    const role = roleOf(el);
    if (role === null) return;
    if (!rendered(el)) return;
    const name = nameOf(el, role);
    const value = valueOf(el);
    const states = statesOf(el, role);
    const shown = name !== '' || value !== undefined ||
      states.some(([key]) => key === 'focusable') || role !== 'generic';
    if (shown) {
      const index = nodes.push(el) - 1;
      entries.push({ d: depth, r: role, n: name, v: value, s: states, i: index });
    }
    const children = el.contentDocument && el.contentDocument.documentElement
      ? [el.contentDocument.documentElement] : Array.from(el.childNodes);
    for (const child of children) walk(child, depth + (shown ? 1 : 0));
  }
  walk(document.body || document.documentElement, 0);
`

const treeFunction = `() => { ${pageWalker}; return JSON.stringify({ url: location.href, entries }) }`
const nodesFunction = `() => { ${pageWalker}; return nodes }`
const serializeExpression = 'Array.from(document.childNodes, node => node.outerHTML ?? new XMLSerializer().serializeToString(node)).join("\\n")'

function plainValue(remote) {
  if (!remote) return null
  switch (remote.type) {
    case 'undefined': case 'null': return null
    case 'string': case 'boolean': return remote.value
    case 'number': return remote.value
    case 'bigint': return String(remote.value)
    case 'array': case 'list': return (remote.value ?? []).map(plainValue)
    case 'object': return Object.fromEntries((remote.value ?? []).map(([key, item]) => [key, plainValue(item)]))
    default: return null
  }
}

export async function startBrowser(binary, { diagnostics = true } = {}) {
  const profile = await mkdtemp(join(tmpdir(), 'lmbrowser-bidi-'))
  const browser = spawn(binary, [
    '--headless', '-no-remote', '-profile', profile,
    '--remote-debugging-port=0', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  const pending = new Map()
  let nextId = 0
  let failure
  let contextId
  let nextRef = 0
  const refs = new Map()

  function fail(error) {
    failure ??= error
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(failure) }
    pending.clear()
  }

  const closed = new Promise(resolve => {
    browser.once('error', error => { fail(error); resolve() })
    browser.once('exit', (code, signal) => { fail(new Error(`Browser exited: ${code ?? signal}`)); resolve() })
  })

  let stderrTail = ''
  browser.stderr.setEncoding('utf8')
  browser.stderr.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-2000) })

  const serverInfo = join(profile, 'WebDriverBiDiServer.json')
  let wsPort
  for (let attempt = 0; attempt < 300 && !wsPort; attempt++) {
    if (browser.exitCode !== null || browser.signalCode !== null) break
    try { wsPort = JSON.parse(await readFile(serverInfo, 'utf8')).ws_port } catch {}
    if (!wsPort) await delay(100)
  }
  if (!wsPort) {
    browser.kill('SIGKILL')
    await closed
    await rm(profile, { recursive: true, force: true })
    throw new Error(diagnostics ? `Firefox WebDriver BiDi server did not start. stderr: ${stderrTail.slice(-400)}` : 'Firefox WebDriver BiDi server did not start')
  }

  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/session`)
  ws.onmessage = event => {
    const message = JSON.parse(event.data)
    if (message.id === undefined || !pending.has(message.id)) return
    const request = pending.get(message.id)
    pending.delete(message.id)
    clearTimeout(request.timer)
    if (message.type === 'error') request.reject(new Error(`${message.error}: ${message.message}`))
    else request.resolve(message)
  }
  ws.onclose = () => fail(new Error('WebDriver BiDi connection closed'))
  ws.onerror = () => fail(new Error('WebDriver BiDi connection error'))
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebDriver BiDi connection timed out')), 15_000)
    ws.addEventListener('open', () => { clearTimeout(timer); resolve() })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WebDriver BiDi connection failed')) })
  })

  function bidi(method, params = {}, timeout = 30_000) {
    if (failure) throw failure
    const id = ++nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)) }, timeout)
      pending.set(id, { resolve, reject, timer })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async function evaluate(expression, { awaitPromise = false, timeout = 30_000, sandbox } = {}) {
    const response = await bidi('script.evaluate', {
      expression, target: { context: contextId, sandbox }, awaitPromise, resultOwnership: 'none',
      serializationOptions: { maxObjectDepth: 8, maxArrayLength: 10_000, maxDomDepth: 0 },
    }, timeout)
    const payload = response.result
    if (payload.exceptionDetails) throw new Error(describeException(payload.exceptionDetails))
    return plainValue(payload.result)
  }

  function describeException(details) {
    const exception = details.exception
    const text = exception?.value ?? exception?.description ?? exception?.type ?? details.text
    return `${text}${details.stackTrace?.callFrames?.length ? '\n' + details.stackTrace.callFrames.map(frame => `    at ${frame.functionName || '<anonymous>'} (${frame.url}:${frame.lineNumber}:${frame.columnNumber})`).join('\n') : ''}`
  }

  async function goto(url) {
    refs.clear()
    await bidi('browsingContext.navigate', { context: contextId, url, wait: 'complete' }, 60_000)
    let status
    try {
      status = await evaluate('performance.getEntriesByType("navigation")[0]?.responseStatus ?? null')
      if (!(Number.isInteger(status) && status >= 100)) status = undefined
    } catch {}
    return { url: await evaluate('location.href'), status, loaded: true }
  }

  async function snapshot() {
    const previous = [...refs.values()]
    refs.clear()
    const nodesResponse = await bidi('script.callFunction', {
      functionDeclaration: nodesFunction, target: { context: contextId },
      awaitPromise: false, resultOwnership: 'root',
      serializationOptions: { maxDomDepth: 0, maxArrayLength: 10_000 },
    })
    const sharedIds = (nodesResponse.result.result.value ?? []).map(item => item.sharedId)
    const treeResponse = await bidi('script.callFunction', {
      functionDeclaration: treeFunction, target: { context: contextId },
      awaitPromise: false, resultOwnership: 'none',
    })
    const payload = JSON.parse(treeResponse.result.result.value)
    const refEntries = payload.entries.filter(entry => entry.i !== undefined)
    if (sharedIds.length !== refEntries.length) throw new Error('Page changed during snapshot. Take another snapshot.')
    const lines = []
    for (const entry of payload.entries) {
      let ref = ''
      if (entry.i !== undefined) {
        const sharedId = sharedIds[entry.i]
        if (!sharedId) throw new Error('Page changed during snapshot. Take another snapshot.')
        ref = 'e' + ++nextRef
        refs.set(ref, sharedId)
      }
      lines.push('  '.repeat(entry.d) + [
        ref && `[${ref}]`, entry.r, entry.n && JSON.stringify(entry.n),
        entry.v !== undefined && `value=${JSON.stringify(entry.v)}`,
        ...(entry.s ?? []).map(([key, value]) => `${key}=${value}`),
      ].filter(Boolean).join(' '))
    }
    if (previous.length) bidi('script.disown', { handles: previous }).catch(() => {})
    return { url: payload.url, text: lines.join('\n') }
  }

  async function click(ref) {
    const sharedId = refs.get(ref)
    if (!sharedId) throw new Error('Unknown element ref. Take a fresh snapshot.')
    const response = await bidi('script.callFunction', {
      functionDeclaration: 'el => { el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } }',
      arguments: [{ sharedId }],
      target: { context: contextId }, awaitPromise: false, resultOwnership: 'none',
    })
    const center = Object.fromEntries((response.result.result.value ?? []).map(([key, item]) => [key, plainValue(item)]))
    if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) throw new Error('Element has no visible coordinates')
    await bidi('input.performActions', { context: contextId, actions: [{
      type: 'pointer', id: 'lmbrowser-pointer', parameters: { pointerType: 'mouse' },
      actions: [
        { type: 'pointerMove', x: center.x, y: center.y, duration: 0 },
        { type: 'pointerDown', button: 0 },
        { type: 'pointerUp', button: 0 },
      ],
    }] })
    refs.clear()
  }

  async function type(text) {
    if (typeof text !== 'string') throw new Error('type requires text')
    const actions = [...text].flatMap(ch => [{ type: 'keyDown', value: ch }, { type: 'keyUp', value: ch }])
    if (actions.length) {
      await bidi('input.performActions', { context: contextId, actions: [{
        type: 'key', id: 'lmbrowser-keyboard', actions,
      }] })
    }
    refs.clear()
  }

  async function run({ op, url, ref, text, path, expression }) {
    switch (op) {
      case 'goto':
        return goto(url)
      case 'snapshot':
        return snapshot()
      case 'click':
        await click(ref)
        return {}
      case 'type':
        await type(text)
        return {}
      case 'eval':
        try {
          return { value: await evaluate(expression, { awaitPromise: true }) }
        } finally {
          refs.clear()
        }
      case 'html': {
        const html = await evaluate(serializeExpression)
        if (path === undefined) return { html }
        await writeFile(path, html)
        return { path, bytes: Buffer.byteLength(html) }
      }
      case 'screenshot': {
        const response = await bidi('browsingContext.captureScreenshot', { context: contextId, format: { type: 'image/png' } })
        const png = Buffer.from(response.result.data, 'base64')
        await writeFile(path, png)
        return { path, bytes: png.length }
      }
      default:
        throw new Error(`Unknown operation: ${op}`)
    }
  }

  async function close() {
    try { ws.close() } catch {}
    if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
      browser.kill()
      const force = setTimeout(() => browser.kill('SIGKILL'), 2000)
      await closed
      clearTimeout(force)
    }
    await rm(profile, { recursive: true, force: true })
  }

  try {
    await bidi('session.new', { capabilities: {} })
    const tree = await bidi('browsingContext.getTree', {})
    contextId = tree.result.contexts[0].context
    return { run, close, closed, inspect: expression => evaluate(expression, { awaitPromise: true, sandbox: 'lmbridge-reader' }) }
  } catch (error) {
    await close()
    throw error
  }
}
