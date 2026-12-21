import { parseArgs } from 'node:util'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromeId, chromeKey, firefoxId } from './identity.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
const { values } = parseArgs({
  options: { strict: { type: 'boolean' }, output: { type: 'string' }, 'chrome-key': { type: 'string' }, 'chrome-store': { type: 'boolean' }, 'edge-key': { type: 'string' }, 'edge-store': { type: 'boolean' } },
})
if (values['chrome-key'] && values['chrome-store']) throw Error('Choose a public Chrome key or a keyless store ZIP')
if (values['edge-key'] && values['edge-store']) throw Error('Choose a public Edge key or a keyless store ZIP')
const key = values['chrome-store'] ? undefined : await chromeKey(values['chrome-key'])
const edgeKey = values['edge-store'] ? undefined : await chromeKey(values['edge-key'])
const source = join(root, 'extension')
const sizes = [16, 32, 48, 128]
const icons = Object.fromEntries(sizes.map(size => [size, 'icon-' + size + '.png']))
const sourceNames = [...Object.values(icons), 'page.js', 'popup.css', 'popup.html', 'popup.js', 'transport.js', 'worker.js']
const strict = values.strict || values['chrome-store'] || values['edge-store'] || process.env.LMBRIDGE_STRICT === '1';
const simpleExtras = ['relay-content.js'];
const controlMatches = (process.env.LMBRIDGE_CONTROL_MATCHES ?? 'https://lmctl.ai/browser*,http://127.0.0.1:8790/*,http://localhost:8790/*').split(',');
// Firefox rejects a port in a match pattern and then drops the whole content script, so the dev addresses (which have one) are left out of its package.
const firefoxMatches = controlMatches.filter(match => !/^[^/]+\/\/[^/]*:\d+\//.test(match));
const simpleFiles = { 'worker.js': 'simple-worker.js', 'popup.js': 'simple-popup.js', 'popup.html': 'simple-popup.html' };
const names = strict ? sourceNames : [...sourceNames.filter(name => name !== 'page.js'), ...simpleExtras];
// LMBRIDGE_EVAL=0 removes the raw-JavaScript `eval` operation from the package itself (not just disables it): use it for relay and store builds.
const keepEval = process.env.LMBRIDGE_EVAL !== '0';
const stripEval = text => text.replace(/[ \t]*\/\/ EVAL-BEGIN[\s\S]*?\/\/ EVAL-END\n/, '');
const files = await Promise.all(names.map(async name => {
  const data = await readFile(join(source, strict ? name : simpleFiles[name] ?? name));
  return [name, keepEval || strict || name !== 'worker.js' ? data : Buffer.from(stripEval(data.toString()))];
}));
const common = {
  manifest_version: 3, incognito: 'not_allowed',
  name: 'LM Bridge',
  version: '0.3.9', icons,
  description: 'Share a tab you choose with a client on your Linux computer. Requires the LM Bridge companion host.',
  permissions: strict ? ['activeTab', 'scripting', 'nativeMessaging', 'webNavigation', 'declarativeNetRequest']
    : ['tabs', 'scripting', 'nativeMessaging', 'webRequest', 'storage'],
  ...(!strict ? { host_permissions: ['http://*/*', 'https://*/*'],
    content_scripts: [{ matches: controlMatches, js: ['relay-content.js'], run_at: 'document_start' }] } : {}),
  action: { default_icon: icons, default_popup: 'popup.html', default_title: 'LM Bridge' },
  commands: { _execute_action: { suggested_key: { default: 'Alt+Shift+Y' } } },
}
const chromium = publicKey => ({
  ...common, permissions: strict ? [...common.permissions, 'storage'] : common.permissions, minimum_chrome_version: '121',
  background: { service_worker: 'worker.js', type: 'module' },
  ...(publicKey ? { key: publicKey } : {}),
})
const targets = [
  ['chrome', 'lmbridge-chrome.zip', chromium(key)],
  ['edge', 'lmbridge-edge.zip', chromium(edgeKey)],
  ['firefox', 'lmbridge-firefox.xpi', {
    ...common, ...(!strict ? { content_scripts: common.content_scripts.map(entry => ({ ...entry, matches: firefoxMatches })) } : {}),
    background: { scripts: ['worker.js'], type: 'module' },
    browser_specific_settings: { gecko: {
      id: firefoxId, strict_min_version: '140.0',
      data_collection_permissions: { required: ['browsingActivity', 'websiteContent', 'searchTerms'] },
    } },
  }],
]

// ZIP store method, fixed timestamps and deterministic member order.
function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}
function archive(entries) {
  let offset = 0
  const locals = [], directory = []
  for (const [file, data] of entries) {
    const name = Buffer.from(file)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(33, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(33, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, data)
    directory.push(central, name)
    offset += local.length + name.length + data.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.reduce((n, entry) => n + entry.length, 0), 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...directory, end])
}

for (const [browser, filename, manifest] of targets) {
  const extras = !strict || browser === 'firefox' ? [] : await Promise.all(['session.html', 'session.js'].map(async name => [name, await readFile(join(source, name))]))
  const entries = [['manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')], ...files, ...extras]
  const dist = join(values.output ?? join(root, 'dist'), browser)
  await mkdir(dist, { recursive: true })
  const included = new Set(entries.map(([name]) => name));
  for (const name of ['page.js', 'session.html', 'session.js']) {
    if (!included.has(name)) await rm(join(dist, name), { force: true });
  }
  await Promise.all(entries.map(([name, bytes]) => writeFile(join(dist, name), bytes)))
  await writeFile(join(values.output ?? join(root, 'dist'), filename), archive(entries))
}
console.log(JSON.stringify({ chrome: key ? chromeId(key) : null, edge: edgeKey ? chromeId(edgeKey) : null, firefox: firefoxId }))
