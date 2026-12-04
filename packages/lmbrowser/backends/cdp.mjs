import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function startBrowser(binary, documentOrigin) {
  const profile = await mkdtemp(join(tmpdir(), 'cdp-driver-'))
  const browser = spawn(binary, [
    '--remote-debugging-pipe', '--user-data-dir=' + profile,
    '--window-size=1280,900', 'about:blank',
  ], { stdio: ['ignore', 'ignore', documentOrigin ? 'ignore' : 'inherit', 'pipe', 'pipe'] })
  const pending = new Map()
  const loaded = new Set()
  const responses = new Map()
  let nextId = 0
  let failure
  let buffer = ''
  let sessionId
  let nextRef = 0
  const refs = new Map()

  function fail(error) {
    failure ??= error
    for (const request of pending.values()) request.reject(failure)
    pending.clear()
  }

  const closed = new Promise(resolve => {
    browser.once('error', (error) => { fail(error); resolve() })
    browser.once('exit', (code, signal) => {
      fail(new Error(`Browser exited: ${code ?? signal}`))
      resolve()
    })
  })
  browser.stdio[3].on('error', fail)
  browser.stdio[4].on('error', fail)
  browser.stdio[4].setEncoding('utf8')
  browser.stdio[4].on('data', chunk => {
    buffer += chunk
    const frames = buffer.split('\0')
    buffer = frames.pop()
    for (const frame of frames) {
      const message = JSON.parse(frame)
      if (message.sessionId === sessionId && message.method === 'Page.lifecycleEvent' &&
          message.params.name === 'load') loaded.add(message.params.loaderId)
      if (message.sessionId === sessionId && message.method === 'Network.responseReceived' &&
          message.params.type === 'Document') responses.set(message.params.loaderId, message.params.response.status)
      if (documentOrigin && message.sessionId === sessionId && message.method === 'Fetch.requestPaused') {
        const { requestId, request } = message.params
        let allowed = false
        try {
          const url = new URL(request.url)
          allowed = url.origin === documentOrigin && !url.username && !url.password
        } catch {}
        const decision = allowed ? cdp('Fetch.continueRequest', { requestId })
          : cdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
        decision.catch(fail)
      }
      const request = pending.get(message.id)
      if (!request) continue
      pending.delete(message.id)
      if (message.error) request.reject(new Error(message.error.message))
      else request.resolve(message.result)
    }
  })

  async function cdp(method, params = {}, session = sessionId) {
    if (failure) throw failure
    const id = ++nextId
    let timer
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${method} timed out`)), 30_000)
        pending.set(id, { resolve, reject })
        browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId: session }) + '\0')
      })
    } finally {
      clearTimeout(timer)
      pending.delete(id)
    }
  }

  async function evaluate(expression, awaitPromise = false) {
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value ?? result.unserializableValue ?? null
  }

  async function snapshot() {
    const { nodes } = await cdp('Accessibility.getFullAXTree')
    const byId = new Map(nodes.map(node => [node.nodeId, node]))
    const lines = []
    refs.clear()
    function visit(node, depth) {
      if (!node) return
      const role = node.role?.value
      const name = node.name?.value
      const value = node.value?.value
      const properties = Object.fromEntries((node.properties ?? []).map(p => [p.name, p.value.value]))
      const visible = !node.ignored && !['InlineTextBox', 'none'].includes(role) &&
        (name || value !== undefined || properties.focusable || !['generic', 'StaticText'].includes(role))
      if (visible) {
        const ref = node.backendDOMNodeId && role !== 'StaticText' ? 'e' + ++nextRef : ''
        if (ref) refs.set(ref, node.backendDOMNodeId)
        const state = ['selected', 'checked', 'expanded', 'disabled', 'focused', 'required']
          .filter(key => properties[key] !== undefined).map(key => `${key}=${properties[key]}`)
        lines.push('  '.repeat(depth) + [
          ref && `[${ref}]`, role, name && JSON.stringify(name),
          value !== undefined && `value=${JSON.stringify(value)}`, ...state,
        ].filter(Boolean).join(' '))
      }
      for (const childId of node.childIds ?? []) visit(byId.get(childId), depth + Number(visible))
    }
    visit(nodes[0], 0)
    return { url: await evaluate('location.href'), text: lines.join('\n') }
  }

  async function click(ref) {
    const backendNodeId = refs.get(ref)
    if (!backendNodeId) throw new Error('Unknown element ref. Take a fresh snapshot.')
    await cdp('DOM.scrollIntoViewIfNeeded', { backendNodeId })
    const { quads } = await cdp('DOM.getContentQuads', { backendNodeId })
    if (!quads?.length) throw new Error('Element has no visible coordinates')
    const quad = quads[0]
    const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4
    const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
    refs.clear()
  }

  async function run({ op, url, ref, text, path, expression }) {
    switch (op) {
      case 'goto': {
        refs.clear()
        loaded.clear()
        responses.clear()
        const { errorText, loaderId } = await cdp('Page.navigate', { url })
        if (errorText) throw new Error(errorText)
        for (let attempt = 0; loaderId && !loaded.has(loaderId) && attempt < 150; attempt++) await delay(100)
        return { url: await evaluate('location.href'), status: responses.get(loaderId), loaded: !loaderId || loaded.has(loaderId) }
      }
      case 'snapshot':
        return snapshot()
      case 'click':
        await click(ref)
        return {}
      case 'type':
        if (typeof text !== 'string') throw new Error('type requires text')
        await cdp('Input.insertText', { text })
        refs.clear()
        return {}
      case 'eval':
        try {
          return { value: await evaluate(expression, true) }
        } finally {
          refs.clear()
        }
      case 'html': {
        const html = await evaluate('Array.from(document.childNodes, node => node.outerHTML ?? new XMLSerializer().serializeToString(node)).join("\\n")')
        if (path === undefined) return { html }
        await writeFile(path, html)
        return { path, bytes: Buffer.byteLength(html) }
      }
      case 'screenshot': {
        const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
        const png = Buffer.from(data, 'base64')
        await writeFile(path, png)
        return { path, bytes: png.length }
      }
      default:
        throw new Error(`Unknown operation: ${op}`)
    }
  }

  async function close() {
    if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
      browser.kill()
      const force = setTimeout(() => browser.kill('SIGKILL'), 2000)
      await closed
      clearTimeout(force)
    }
    await rm(profile, { recursive: true, force: true })
  }

  try {
    const { targetInfos } = await cdp('Target.getTargets')
    const { targetId } = targetInfos.find(target => target.type === 'page')
    const attached = await cdp('Target.attachToTarget', { targetId, flatten: true })
    sessionId = attached.sessionId
    if (documentOrigin) await cdp('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] })
    await cdp('Page.enable')
    await cdp('Page.setLifecycleEventsEnabled', { enabled: true })
    await cdp('Network.enable')
    await cdp('Accessibility.enable')
    async function inspect(expression) {
      const { frameTree } = await cdp('Page.getFrameTree')
      const { executionContextId } = await cdp('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id, worldName: 'lmbridge-reader',
      })
      const { result, exceptionDetails } = await cdp('Runtime.evaluate', {
        contextId: executionContextId, expression, awaitPromise: true, returnByValue: true,
      })
      if (exceptionDetails) throw Error('Page inspection failed')
      return result.value
    }
    return { run, close, closed, inspect }
  } catch (error) {
    await close()
    throw error
  }
}
