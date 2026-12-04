import { spawnSync } from 'node:child_process'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const flags = new Set(process.argv.slice(2))
for (const flag of flags) {
  if (!['--chrome', '--firefox', '--edge', '--packages-only', '--recipes', '--rehearsal'].includes(flag)) {
    throw Error('Unknown test option: ' + flag)
  }
}
const targets = ['chrome', 'firefox', 'edge'].filter(name => flags.has('--' + name))
const selected = targets.length ? targets : ['chrome']
const env = { ...process.env, PATH: join(root, 'packages/lmbrowser') + delimiter + process.env.PATH }
function run(script, args = [], options = {}) {
  const result = spawnSync(process.execPath, [join(root, 'tests', script), ...args], {
    cwd: root, env: { ...env, ...options }, stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
run('test-package.mjs')
run('security.mjs')
if (!flags.has('--packages-only')) {
  const recipes = flags.has('--recipes')
  for (const target of selected) {
    if (target === 'firefox') {
      const firefox = env.LMBRIDGE_TEST_FIREFOX ?? 'firefox'
      run('direct.mjs', ['bidi'], { LMBROWSER_BIN: firefox })
      run('firefox-headless.mjs')
      run('firefox-headed.mjs')
      continue
    }
    if (target === 'chrome') {
      const shell = { LMBROWSER_BIN: env.LMBROWSER_BIN ?? 'chrome-headless-shell' }
      run('direct.mjs', ['cdp'], shell)
      if (recipes) {
        run('lmcode.mjs', [], shell)
        run('recipes.mjs', [], shell)
      }
    }
    const browser = target === 'edge'
      ? env.LMBRIDGE_TEST_EDGE ?? 'microsoft-edge' : env.LMBRIDGE_TEST_CHROME ?? 'google-chrome'
    if (target === 'chrome' && flags.has('--rehearsal')) {
      run('maryland-session.mjs')
      for (const mode of ['0', '1']) {
        for (const scenario of ['happy', 'cap', 'expiry', 'challenge', 'drift']) {
          run('chrome-extension.mjs', [], { LMBRIDGE_TEST_CHROME: browser, LMBRIDGE_TEST_CDP_LOAD: '1',
            LMBRIDGE_TEST_HEADLESS: mode, LMBRIDGE_REHEARSAL: scenario });
        }
      }
    }
    if (target === 'chrome') for (const mode of ['1', '0']) {
      run('chrome-extension.mjs', [], { LMBRIDGE_TEST_CHROME: browser,
        LMBRIDGE_TEST_CDP_LOAD: '1', LMBRIDGE_TEST_HEADLESS: mode, LMBRIDGE_TEST_SIMPLE: '1' })
    }
    if (target === 'chrome') run('chrome-extension.mjs', [], {
      LMBRIDGE_TEST_CHROME: browser, LMBRIDGE_TEST_CDP_LOAD: '1', LMBRIDGE_TEST_HEADLESS: '1', LMBRIDGE_TEST_LMCODE: recipes ? '1' : '0',
    })
    run('chrome-extension.mjs', [], {
      LMBRIDGE_TEST_BROWSER: target, LMBRIDGE_TEST_CHROME: browser, LMBRIDGE_TEST_CDP_LOAD: '1',
      LMBRIDGE_TEST_LMCODE: recipes ? '1' : '0', LMBRIDGE_TEST_RECIPE: recipes ? '1' : '0',
    })
  }
}
