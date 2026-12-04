import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createFixture } from '../fixtures/server.mjs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const cli = fileURLToPath(new URL('../packages/lmbrowser/lmbrowser', import.meta.url))
const work = await mkdtemp(join(tmpdir(), 'lmbrowser-test-'))
const backend = process.argv[2] ?? 'cdp'
const binary = process.env.LMBROWSER_BIN
const env = {
  ...process.env,
  LMBROWSER_BACKEND: backend,
  TMPDIR: work,
  LMBROWSER_BIN: binary?.includes('/') ? resolve(binary) : binary,
}
const { server } = createFixture()

async function call(...args) {
  const { stdout } = await execute(cli, args, { cwd: work, env, timeout: 75_000 })
  const result = JSON.parse(stdout)
  assert.equal(result.ok, true)
  return result
}

function ref(tree, role, name) {
  const line = tree.split('\n').find(line => line.includes(`] ${role} "${name}"`))
  assert.ok(line, `Missing ${role} "${name}"\n${tree}`)
  return line.match(/\[(e\d+)\]/)[1]
}

async function heading(text) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const { text: tree } = await call('snapshot')
    if (tree.includes(`heading "${text}"`)) return tree
  }
  assert.fail(`Missing heading "${text}"`)
}

try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/`
  assert.equal((await call('open', url)).status, 200)
  await assert.rejects(call('open'), error => {
    assert.match(JSON.parse(error.stdout).error, /already exists/)
    return error.code === 1
  })
  let tree = (await call('snapshot')).text
  await call('click', ref(tree, 'textbox', 'Company'))
  await call('type', 'Example Works')
  assert.equal((await call('eval', 'Promise.resolve(document.querySelector("input").value)')).value, 'Example Works')
  tree = (await call('snapshot')).text
  await call('click', ref(tree, 'button', 'Search'))

  for (let page = 1; page <= 3; page++) {
    tree = await heading(`Results page ${page}`)
    await call('html', `page-${page}.html`)
    assert.match(await readFile(join(work, `page-${page}.html`), 'utf8'), new RegExp(`<h1>Results page ${page}</h1>`))
    if (page < 3) await call('click', ref(tree, 'link', 'Next page'))
  }
  assert.doesNotMatch(tree, /Next page/)
  assert.match((await call('html')).html, /Results page 3/)
  await call('screenshot', 'page.png')
  const png = await readFile(join(work, 'page.png'))
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  await call('goto', 'data:text/html,<h1>Data ok</h1>')
  assert.equal((await call('eval', 'document.querySelector("h1").textContent')).value, 'Data ok')
  assert.equal((await call('goto', url)).status, 200)
  await call('close')
  await assert.rejects(call('snapshot'), error => {
    assert.equal(JSON.parse(error.stdout).ok, false)
    return error.code === 1
  })
  console.log(backend + ' lmbrowser smoke passed: form submission, three result pages, HTML, screenshot, eval, and session lifecycle')
} finally {
  try { await call('close') } catch {}
  server.close()
  await rm(work, { recursive: true, force: true })
}
