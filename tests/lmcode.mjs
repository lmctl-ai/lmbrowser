import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createFixture } from '../fixtures/server.mjs'

const execute = promisify(execFile)
const project = fileURLToPath(new URL('../', import.meta.url))

export async function runRecipe(work, base, env = process.env) {
  const capture = join(work, 'capture')
  const output = join(work, 'parsed')
  const { stdout } = await execute('lmscript', [
    join(project, 'packages/lmbrowser/lmcode/capture-court.lms'), capture,
    join(project, 'packages/recipes/parse-court.lms'), output,
  ], { env, timeout: 45_000 })
  assert.equal(JSON.parse(stdout).pages, 6)
  const records = JSON.parse(await readFile(join(output, 'records.json'), 'utf8'))
  assert.deepEqual(records.cases.map(row => row.case_id), ['SYNTH-001', 'SYNTH-002', 'SYNTH-003'])
  assert.equal(records.parties.length, 3)
  assert.equal(records.docket.length, 3)
  assert.ok(records.pages.every(page => page.source_url.startsWith(base + '/court/')))
  assert.deepEqual((await readdir(capture)).sort(), [
    'detail-1.html', 'detail-2.html', 'detail-3.html', 'pages.json',
    'results-1.html', 'results-2.html', 'results-3.html',
  ])
  for (const [name, length] of [['cases', 3], ['parties', 3], ['docket', 3]]) {
    const csv = await readFile(join(output, name + '.csv'), 'utf8')
    assert.equal(csv.trim().split('\n').length, length + 1)
    assert.match(csv, /source_url/)
  }
}

async function verifyStop(work, base, env, requests) {
  const blocked = base + '/blocked'
  const marker = join(work, 'should-not-be-written.html')
  const script = join(work, 'blocked.lms')
  await writeFile(script, `p = _lmcode_ cli="lmbrowser";
browser.fetch(${JSON.stringify(blocked)});
browser.save(${JSON.stringify(marker)});
end _lmcode_
r = run_lmcode(p);
println(json_stringify(r));
`)
  const { stdout } = await execute('lmscript', [script], {
    env: { ...env, LMBROWSER_LINKED_ONLY: '0' }, timeout: 15_000,
  })
  const reply = JSON.parse(stdout)
  assert.equal(reply.ok, false)
  assert.match(JSON.stringify(reply), /APP_FAIL.*HTTP 403/)
  assert.equal(requests.filter(request => request.path === '/blocked').length, 1)
  assert.ok(!(await readdir(work)).includes('should-not-be-written.html'))

  const requestCount = requests.length
  await writeFile(script, `p = _lmcode_ cli="lmbrowser";
browser.pause_for_human("fixture needs a human");
browser.save(${JSON.stringify(marker)});
end _lmcode_
println(json_stringify(run_lmcode(p)));
`)
  const paused = await execute('lmscript', [script], { env, timeout: 15_000 })
  assert.match(JSON.stringify(JSON.parse(paused.stdout)), /APP_FAIL.*Human review requested/)
  assert.equal(requests.length, requestCount)
  assert.ok(!(await readdir(work)).includes('should-not-be-written.html'))
}

async function verifyCapabilities(work, env) {
  const script = join(work, 'capabilities.lms')
  const capture = join(work, 'capture')
  async function program(code) {
    await writeFile(script, 'p = _lmcode_ cli="lmbrowser";\n' + code + '\nend _lmcode_\nprintln(json_stringify(run_lmcode(p)));\n')
    const { stdout } = await execute('lmscript', [script], { env: { ...env, LMBROWSER_CAPTURE_DIR: capture } })
    return JSON.parse(stdout)
  }
  for (const code of ['let value = file_read("fixture.txt");', 'file_write("fixture.txt", "fixture");', 'rest_serve();']) {
    assert.equal((await program(code)).code, 'CAPABILITY_DENIED')
  }
  const sentinel = join(work, 'sentinel')
  await writeFile(sentinel, 'preserve')
  await symlink(sentinel, join(capture, 'alias.html'))
  for (const name of ['../sentinel', sentinel, 'alias.html', 'results-1.html']) {
    assert.equal((await program('browser.save(' + JSON.stringify(name) + ');')).ok, false)
  }
  assert.equal(await readFile(sentinel, 'utf8'), 'preserve')
  const reply = await program('$return = browser.html();')
  assert.equal(reply.result.data_trust, 'untrusted_program_and_page_data')
  assert.match(reply.result.data, /Synthetic Case Search/)
}

async function verifyBridgeScope(work) {
  let revoked = false
  const origin = 'http://fixture.invalid'
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/tabs') {
      const tabs = revoked ? [] : [
        { id: 1, origin, url: origin + '/selected' },
        { id: 2, origin, url: origin + '/other' },
      ]
      res.end(JSON.stringify({ ok: true, tabs }))
    } else if (req.url === '/fetch') {
      revoked = true
      res.end(JSON.stringify({ ok: true, status: 200, text: 'fixture capture' }))
    } else res.writeHead(404).end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const env = { ...process.env, LMBROWSER_BACKEND: 'bridge', LMBRIDGE_TAB: '1',
      LMBRIDGE_URL: 'http://127.0.0.1:' + server.address().port, LMBRIDGE_TOKEN: 'a'.repeat(64),
      LMBROWSER_CAPTURE_DIR: work }
    const script = join(work, 'scope.lms')
    async function run(body) {
      await writeFile(script, 'p = _lmcode_ cli="lmbrowser";\n' + body + '\nend _lmcode_\nprintln(json_stringify(run_lmcode(p)));')
      return JSON.parse((await execute('lmscript', [script], { env })).stdout)
    }
    assert.deepEqual((await run('$return = browser.tabs();')).result.data, [origin + '/selected'])
    const denied = await run('browser.fetch("http://fixture.invalid/page"); browser.save("revoked.html");')
    assert.equal(denied.code, 'BROWSER_ERROR')
    assert.equal((await readdir(work)).includes('revoked.html'), false)
    const stopped = await run('browser.pause_for_human("fixture");')
    assert.equal(stopped.code, 'APP_FAIL')
    assert.match(stopped.message, /pause could not be confirmed/)
  } finally { server.close() }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server, requests } = createFixture()
  const work = await mkdtemp(join(tmpdir(), 'lmbrowser-lmcode-'))
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + server.address().port
    const env = {
      ...process.env,
      LMBROWSER_BACKEND: 'cdp',
      LMBROWSER_START_URL: base + '/court/results-1.html?company=Example+Works',
    }
    await runRecipe(work, base, env)
    await verifyStop(work, base, env, requests)
    await verifyCapabilities(work, env)
    await verifyBridgeScope(work)
    console.log('LMCode CDP smoke passed: six captures, parsed JSON/CSV, and HTTP 403 stopped before save')
  } finally {
    server.close()
    await rm(work, { recursive: true, force: true })
  }
}
