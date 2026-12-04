import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { fileURLToPath } from 'node:url'
import { endianness, tmpdir } from 'node:os'
import { join } from 'node:path'
import { trustedDirectory } from '../packages/host/directory.mjs'
import { bridgeClient } from '../packages/lmbrowser/bridge.mjs'

const root = await mkdtemp(join(tmpdir(), 'lmbridge-security-'))
try {
  const target = join(root, 'target')
  await mkdir(target)
  await symlink(target, join(root, 'alias'))
  await assert.rejects(trustedDirectory(join(root, 'alias', 'child'), { create: true }), /Unsafe directory/)
  await chmod(target, 0o777)
  await assert.rejects(trustedDirectory(join(target, 'child'), { create: true }), /Unsafe directory/)
  await chmod(target, 0o755)
  await assert.rejects(trustedDirectory(target, { privateLeaf: true }), /Unsafe directory/)
  await trustedDirectory(target, {})
} finally {
  await rm(root, { force: true, recursive: true })
}

const request = bridgeClient({ LMBRIDGE_URL: 'http://127.0.0.1:54321', LMBRIDGE_TOKEN: 'a'.repeat(64) })
await assert.rejects(request('//127.0.0.1:54322/status'), /Invalid bridge endpoint/)

const host = spawn(process.execPath, [fileURLToPath(new URL('../packages/host/host.mjs', import.meta.url)), '--strict'])
const exited = once(host, 'exit')
const messages = host.stdout[Symbol.asyncIterator]()
let buffered = Buffer.alloc(0)
const little = endianness() === 'LE'
async function nextMessage() {
  async function fill(size) {
    while (buffered.length < size) {
      const { done, value } = await messages.next()
      assert.equal(done, false)
      buffered = Buffer.concat([buffered, value])
    }
  }
  await fill(4)
  const length = little ? buffered.readUInt32LE() : buffered.readUInt32BE()
  await fill(length + 4)
  const message = JSON.parse(buffered.subarray(4, length + 4))
  buffered = buffered.subarray(length + 4)
  return message
}
try {
  const { url, token } = await nextMessage()
  const auth = { Authorization: 'Bearer ' + token }
  const denied = await new Promise((resolve, reject) => {
    httpRequest(url + '/status', { headers: { ...auth, Host: 'fixture.invalid' } }, response => {
      response.resume()
      resolve(response.statusCode)
    }).on('error', reject).end()
  })
  assert.equal(denied, 403)
  const preflight = await fetch(url + '/fetch', {
    method: 'OPTIONS', headers: { Origin: 'null', 'Access-Control-Request-Method': 'POST' },
  })
  assert.equal(preflight.status, 403)
  assert.equal(preflight.headers.get('access-control-allow-origin'), null)
  assert.equal((await fetch(url + '/save', { method: 'POST', headers: auth, body: '{}' })).status, 415)

  const pending = fetch(url + '/status', { headers: auth, signal: AbortSignal.timeout(5000) })
  const { id } = await nextMessage()
  const payload = Buffer.from(JSON.stringify({ id, ok: true, connected: true }))
  const header = Buffer.alloc(4)
  if (little) header.writeUInt32LE(payload.length)
  else header.writeUInt32BE(payload.length)
  for (const fragment of [header.subarray(0, 1), header.subarray(1), payload.subarray(0, 2), payload.subarray(2)]) {
    await new Promise(resolve => host.stdin.write(fragment, resolve))
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.deepEqual(await (await pending).json(), { ok: true, connected: true })
} finally {
  host.kill()
  await exited
}
