import { lstat, readFile, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromeId, chromeKey, firefoxId, hostName, simpleHostName } from '../../extensions/lmbridge/identity.mjs'

import { trustedDirectory } from './directory.mjs'

const launcherMarker = '# Managed by lmbridge-pkg'
const description = 'LM Bridge local Native Messaging host (lmbridge-pkg)'
const browsers = {
  chrome: 'google-chrome',
  chromium: 'chromium',
  edge: 'microsoft-edge',
  brave: 'BraveSoftware/Brave-Browser',
  firefox: null,
  'chrome-for-testing': 'google-chrome-for-testing',
}

function locations(browser, config) {
  const home = homedir()
  const xdg = process.env.XDG_CONFIG_HOME
  if (config) return resolve(config)
  if (browser === 'firefox') return join(home, '.mozilla/native-messaging-hosts')
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, '.config'), browsers[browser], 'NativeMessagingHosts')
}

async function target(browser, values) {
  const name = values.strict ? hostName : simpleHostName
  const firefox = browser === 'firefox'
  const id = values.id ?? (firefox ? firefoxId : chromeId(await chromeKey()))
  if (firefox ? !/^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$/.test(id) : !/^[a-p]{32}$/.test(id)) {
    throw Error(`Invalid extension ID for ${browser}`)
  }
  const directory = locations(browser, values['manifest-dir'])
  const launcher = join(directory, name + '.sh')
  const manifest = join(directory, name + '.json')
  const spec = { name, description, path: launcher, type: 'stdio',
    ...(firefox ? { allowed_extensions: [id] } : { allowed_origins: [`chrome-extension://${id}/`] }),
  }
  return { directory, launcher, manifest, spec }
}

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"

async function install(entries, strict) {
  const created = []
  const host = fileURLToPath(new URL('./host.mjs', import.meta.url))
  const script = '#!/bin/sh\n' + launcherMarker + '\nexec ' + quote(process.execPath) + ' ' + quote(host) + (strict ? ' --strict' : '') + ' "$@"\n'
  try {
    for (const { directory, launcher, manifest, spec } of entries) {
      await trustedDirectory(directory, { create: true })
      await writeFile(launcher, script, { flag: 'wx', mode: 0o700 })
      created.push(launcher)
      await writeFile(manifest, JSON.stringify(spec, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      created.push(manifest)
    }
  } catch (error) {
    for (const file of created.reverse()) await unlink(file)
    throw error
  }
  for (const { manifest } of entries) console.log(manifest)
}

async function owned(file, predicate) {
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.uid !== process.getuid() || !predicate(await readFile(file, 'utf8'))) {
      throw Error('Refusing to remove an unmanaged file: ' + file)
    }
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function uninstall(entries) {
  const files = []
  for (const { directory, launcher, manifest, spec: expected } of entries) {
    try { await trustedDirectory(directory, { create: false }) }
    catch (error) { if (error.code === 'ENOENT') continue; throw error }
    if (await owned(manifest, text => {
      const spec = JSON.parse(text)
      return spec.name === expected.name && spec.path === launcher && spec.description === description
    })) files.push(manifest)
    if (await owned(launcher, text => text.startsWith('#!/bin/sh\n' + launcherMarker + '\n'))) files.push(launcher)
  }
  for (const file of files) {
    await unlink(file)
    console.log(file)
  }
}

export async function registry(action) {
  try {
    const { values } = parseArgs({ options: {
      browser: { type: 'string', default: 'all' }, strict: { type: 'boolean' },
      id: { type: 'string' }, 'manifest-dir': { type: 'string' }, help: { type: 'boolean' },
    } })
    if (values.help) {
      console.log(`lmbridge-${action} [--browser all|chrome|chromium|edge|brave|firefox|chrome-for-testing] [--strict] [--id ID] [--manifest-dir ABSOLUTE_DIR]`)
      return
    }
    if (process.platform !== 'linux') throw Error('The installer currently supports Linux')
    if (values.browser !== 'all' && !Object.hasOwn(browsers, values.browser)) throw Error('Unknown browser')
    if (values.browser === 'all' && (values.id || values['manifest-dir'])) {
      throw Error('--id and --manifest-dir require one browser')
    }
    if (values['manifest-dir'] && !isAbsolute(values['manifest-dir'])) throw Error('--manifest-dir must be absolute')
    const selected = values.browser === 'all'
      ? Object.keys(browsers).filter(name => name !== 'chrome-for-testing') : [values.browser]
    const entries = await Promise.all(selected.map(browser => target(browser, values)))
    await (action === 'install' ? install(entries, values.strict) : uninstall(entries))
  } catch (error) {
    console.error(error.code === 'EEXIST' ? `Existing registration: ${error.path}. No files were replaced.` : error.message)
    process.exitCode = 1
  }
}
