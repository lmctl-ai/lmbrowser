import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, symlink, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromeId, chromeKey, firefoxId, hostName } from '../extensions/lmbridge/identity.mjs'

const run = promisify(execFile)
const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '../extensions/lmbridge')
const host = join(here, '../packages/host')
const command = (file, args = [], env = process.env) => run(process.execPath, [join(file.startsWith('lmbridge-') ? host : root, file), ...args], { env })
const packageNames = ['lmbridge-chrome.zip', 'lmbridge-firefox.xpi', 'lmbridge-edge.zip']
const sourceNames = [...[16, 32, 48, 128].map(size => 'icon-' + size + '.png'), 'page.js', 'popup.css', 'popup.html', 'popup.js', 'transport.js', 'worker.js']
const home = await mkdtemp(join(tmpdir(), 'lmbridge-package-'))
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, 'config') }

function unzipStored(bytes) {
  let at = 0
  const entries = new Map()
  while (bytes.readUInt32LE(at) === 0x04034b50) {
    assert.equal(bytes.readUInt16LE(at + 8), 0)
    const size = bytes.readUInt32LE(at + 18)
    const nameLength = bytes.readUInt16LE(at + 26)
    const extraLength = bytes.readUInt16LE(at + 28)
    const data = at + 30 + nameLength + extraLength
    entries.set(bytes.toString('utf8', at + 30, at + 30 + nameLength), bytes.subarray(data, data + size))
    at = data + size
  }
  assert.equal(bytes.readUInt32LE(at), 0x02014b50)
  assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50)
  return entries
}

try {
  await command('build.mjs')
  for (const name of packageNames) {
    const simple = unzipStored(await readFile(join(root, 'dist', name)))
    assert.deepEqual(JSON.parse(simple.get('manifest.json')).host_permissions, ['http://*/*', 'https://*/*'])
    assert.deepEqual(simple.get('worker.js'), await readFile(join(root, 'extension/simple-worker.js')))
    assert.ok(!simple.has('session.js'))
  }
  const strictDir = join(root, 'dist/strict')
  const strictBuild = (...args) => command('build.mjs', ['--strict', '--output', strictDir, ...args])
  await strictBuild()
  const archives = await Promise.all(packageNames.map(name => readFile(join(strictDir, name))))
  await strictBuild()
  assert.deepEqual(await Promise.all(packageNames.map(name => readFile(join(strictDir, name)))), archives)
  const decoded = archives.map(unzipStored)
  for (const entries of decoded) {
    const chromium = entries !== decoded[1]
    assert.deepEqual([...entries.keys()], ['manifest.json', ...sourceNames, ...(chromium ? ['session.html', 'session.js'] : [])])
    const manifest = JSON.parse(entries.get('manifest.json'))
    for (const size of [16, 32, 48, 128]) {
      const png = entries.get(manifest.icons[size])
      assert.equal(png.readUInt32BE(16), size)
      assert.equal(png.readUInt32BE(20), size)
    }
    assert.equal(manifest.manifest_version, 3)
    assert.equal(manifest.incognito, 'not_allowed')
    assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'nativeMessaging', 'webNavigation', 'declarativeNetRequest', ...(chromium ? ['storage'] : [])])
    for (const key of ['host_permissions', 'optional_host_permissions', 'content_scripts', 'externally_connectable', 'web_accessible_resources']) {
      assert.ok(!Object.hasOwn(manifest, key), key)
    }
    for (const name of [...entries.keys()].filter(name => name !== 'manifest.json')) assert.deepEqual(entries.get(name), await readFile(join(root, 'extension', name)))
  }
  assert.equal(JSON.parse(decoded[0].get('manifest.json')).key, await chromeKey())
  assert.deepEqual(decoded[0], decoded[2])
  assert.equal(JSON.parse(decoded[1].get('manifest.json')).browser_specific_settings.gecko.id, firefoxId)
  assert.deepEqual(JSON.parse(decoded[1].get('manifest.json')).browser_specific_settings.gecko.data_collection_permissions.required, ['browsingActivity', 'websiteContent', 'searchTerms'])
  // The default flavor drives the browser through a content script on the control page. Firefox drops the whole script if a match has a port.
  const relayDir = await mkdtemp(join(tmpdir(), 'lmbridge-relay-'))
  try {
    const plain = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('LMBRIDGE_')))
    await run(process.execPath, [join(root, 'build.mjs'), '--output', relayDir], { env: plain })
    const matches = async browser => JSON.parse(await readFile(join(relayDir, browser, 'manifest.json'))).content_scripts[0].matches
    for (const browser of ['chrome', 'edge', 'firefox']) assert.ok((await matches(browser)).includes('https://lmctl.ai/browser*'), browser)
    for (const match of await matches('firefox')) assert.doesNotMatch(match, /^[^/]+\/\/[^/]*:\d/)
  } finally { await rm(relayDir, { recursive: true, force: true }) }
  try {
    await strictBuild('--chrome-store', '--edge-store')
    const store = unzipStored(await readFile(join(strictDir, packageNames[0])))
    assert.ok(!Object.hasOwn(JSON.parse(store.get('manifest.json')), 'key'))
    assert.deepEqual(store.get('worker.js'), decoded[0].get('worker.js'))
    const edge = unzipStored(await readFile(join(strictDir, packageNames[2])))
    assert.ok(!Object.hasOwn(JSON.parse(edge.get('manifest.json')), 'key'))
    assert.deepEqual(edge.get('worker.js'), decoded[0].get('worker.js'))
    for (const archive of [store, edge]) {
      assert.deepEqual([...archive.keys()], [...decoded[0].keys()])
      const manifest = JSON.parse(archive.get('manifest.json'))
      assert.equal(manifest.host_permissions, undefined)
      assert.equal(manifest.optional_host_permissions, undefined)
      for (const [name, bytes] of archive) {
        if (name !== 'manifest.json') assert.deepEqual(bytes, decoded[0].get(name))
      }
    }
  } finally {
    await strictBuild()
  }

  const alias = join(home, 'aliased-manifest-parent')
  await symlink(home, alias)
  await assert.rejects(command('lmbridge-install', ['--strict', '--browser', 'chrome', '--manifest-dir', join(alias, 'native')], env),
    error => /Unsafe directory/.test(error.stderr))
  const installed = (await command('lmbridge-install', ['--strict'], env)).stdout.trim().split('\n')
  assert.deepEqual(installed.map(file => file.slice(home.length)), [
    '/config/google-chrome/NativeMessagingHosts/' + hostName + '.json',
    '/config/chromium/NativeMessagingHosts/' + hostName + '.json',
    '/config/microsoft-edge/NativeMessagingHosts/' + hostName + '.json',
    '/config/BraveSoftware/Brave-Browser/NativeMessagingHosts/' + hostName + '.json',
    '/.mozilla/native-messaging-hosts/' + hostName + '.json',
  ])
  const registrations = await Promise.all(installed.map(async file => JSON.parse(await readFile(file, 'utf8'))))
  const id = chromeId(await chromeKey())
  for (const manifest of registrations.slice(0, -1)) assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${id}/`])
  assert.deepEqual(registrations.at(-1).allowed_extensions, [firefoxId])
  await assert.rejects(command('lmbridge-install', ['--strict'], env), error => /No files were replaced/.test(error.stderr))
  await command('lmbridge-uninstall', ['--strict'], env)
  for (const file of installed) assert.deepEqual(await readdir(dirname(file)), [])
  await command('lmbridge-install', ['--strict', '--browser', 'edge', '--id', 'a'.repeat(32)], env)
  const edge = JSON.parse(await readFile(installed[2], 'utf8'))
  assert.deepEqual(edge.allowed_origins, ['chrome-extension://' + 'a'.repeat(32) + '/'])
  await command('lmbridge-uninstall', ['--strict', '--browser', 'edge'], env)
  const unrelated = installed.at(-1)
  await writeFile(unrelated, '{"description":"other host"}')
  await assert.rejects(command('lmbridge-uninstall', ['--strict', '--browser', 'firefox'], env),
    error => /Refusing to remove an unmanaged file/.test(error.stderr))
  assert.equal(await readFile(unrelated, 'utf8'), '{"description":"other host"}')
  console.log('Package smoke passed: three deterministic MV3 archives, stable IDs, minimal grants, and five Linux registrations')
} finally {
  await rm(home, { recursive: true, force: true })
}
