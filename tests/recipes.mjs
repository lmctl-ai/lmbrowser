import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createFixture } from '../fixtures/server.mjs'

const execute = promisify(execFile)
const here = fileURLToPath(new URL('../packages/recipes/', import.meta.url))
const recipe = join(here, 'maryland-case-search.yaml')
const runner = join(here, 'run.py')

export async function runMarylandFixture(output, base, env) {
  await execute('python3', [runner, '--fixture', recipe, output], { env, timeout: 45_000 })
  const records = JSON.parse(await readFile(join(output, 'records.json'), 'utf8'))
  assert.equal(records.data_trust, 'untrusted_page_data')
  const ids = ['SYNTH-001', 'SYNTH-002', 'SYNTH-003']
  for (const name of ['cases', 'parties', 'docket']) {
    assert.deepEqual(records[name].map(row => row.case_id), ids)
    assert.ok(records[name].every(row => row.source_url.startsWith(base + '/court/')))
    const csv = await readFile(join(output, name + '.csv'), 'utf8')
    assert.equal(csv.trim().split('\n').length, 4)
    assert.match(csv, /data_trust/)
    assert.match(csv, /untrusted_page_data/)
    assert.match(csv, /case_id/)
    assert.match(csv, /source_url/)
  }
  assert.equal(records.cases[0].party, 'Synthetic Entity 1')
  assert.equal(records.parties[0].attorney, '')
  assert.equal(records.docket[0].event_comment, 'Synthetic event, "example"')
  assert.deepEqual(records.pages.map(page => page.kind), ['results', 'detail', 'results', 'detail', 'results', 'detail'])
  assert.ok(records.cases[1].source_url.endsWith('results-2.html?company=SYNTHETIC&page=2'))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let hostile = false
  const caseId = '../fixture-record'
  const literal = '=example(); ${page_data} # YAML'
  const { server, requests } = createFixture({ courtHTML: html => hostile
    ? html.replaceAll('SYNTH-001', caseId).replace('Synthetic event, &quot;example&quot;', literal)
    : html })
  const work = await mkdtemp(join(tmpdir(), 'lmbrowser-recipe-'))
  const existsIn = async (dir, filename) => (await readdir(dir)).includes(filename)
  function verifyError(error, message) {
    assert.match(error.stderr, message)
    return error.code === 1
  }
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + server.address().port
    const env = {
      ...process.env,
      LMBROWSER_BACKEND: 'cdp',
      LMBROWSER_START_URL: base + '/court/results-1.html?company=SYNTHETIC',
    }
    await assert.rejects(execute('python3', [runner, '--confirm-live', recipe, join(work, 'live')], { env }),
      error => verifyError(error, /Live selectors need operator validation/))
    assert.equal(requests.length, 0)
    await runMarylandFixture(join(work, 'complete'), base, env)
    const capped = join(work, 'capped.yaml')
    const source = await readFile(recipe, 'utf8')
    const silentCap = join(work, 'silent-cap.yaml')
    await writeFile(silentCap, source.replace('result_ceiling: 500', 'result_ceiling: 3'))
    await assert.rejects(execute('python3', [runner, '--fixture', silentCap, join(work, 'silent-cap')], { env }),
      error => verifyError(error, /Treat them as capped/))
    assert.equal(await existsIn(work, 'silent-cap'), false)
    const changed = join(work, 'unreviewed.yaml')
    await writeFile(changed, source.replace('live_validated: false', 'live_validated: true'))
    await assert.rejects(execute('python3', [runner, '--confirm-live', changed, join(work, 'unapproved')], { env }),
      error => verifyError(error, /approved SHA-256 digest/))
    await writeFile(changed, source + '\nid: duplicate\n')
    await assert.rejects(execute('python3', [runner, '--fixture', changed, join(work, 'duplicate')], { env }),
      error => verifyError(error, /Duplicate recipe key/))
    await writeFile(capped, source.replace('max_pages: null', 'max_pages: 1'))
    const beforeCap = requests.length
    const capRun = join(work, 'cap-run')
    await assert.rejects(execute('python3', [runner, '--fixture', capped, capRun], { env }),
      error => verifyError(error, /stopped during capture/))
    assert.ok(!requests.slice(beforeCap).some(request => request.path.includes('results-2')))
    assert.equal(await existsIn(capRun, 'records.json'), false)
    const drift = join(work, 'drift.yaml')
    await writeFile(drift, source.replace("'Case Number': case_id", "'Unknown Header': case_id"))
    const driftRun = join(work, 'drift-run')
    await assert.rejects(execute('python3', [runner, '--fixture', drift, driftRun], { env }),
      error => verifyError(error, /stopped during offline parsing/))
    assert.equal(await existsIn(work, 'drift-run'), false)
    hostile = true
    const hostileRun = join(work, 'hostile-run')
    const hostileRecipe = join(work, 'literal.yaml')
    const selector = 'main[data-case-id], aside[data-fixture="${page_data}; # literal"]'
    await writeFile(hostileRecipe, source.replace('main[data-case-id]', selector))
    await execute('python3', [runner, '--fixture', hostileRecipe, hostileRun], { env, timeout: 45_000 })
    const hostileRecords = JSON.parse(await readFile(join(hostileRun, 'records.json'), 'utf8'))
    assert.equal(hostileRecords.docket[0].case_id, caseId)
    assert.equal(hostileRecords.docket[0].event_comment, literal)
    assert.ok((await readFile(join(hostileRun, 'docket.csv'), 'utf8')).includes("'" + literal))
    assert.equal(await existsIn(hostileRun, 'fixture-record'), false)
    const redirectStart = base + '/court/results-1.html'
    const routed = createFixture({ courtHTML: html => html })
    routed.server.removeAllListeners('request')
    routed.server.on('request', (req, res) => res.writeHead(302, { Location: redirectStart }).end())
    routed.server.listen(0, '127.0.0.1')
    await once(routed.server, 'listening')
    const beforeRedirect = requests.length
    try {
      await assert.rejects(execute('python3', [runner, '--fixture', recipe, join(work, 'redirect')], {
        env: { ...env, LMBROWSER_START_URL: 'http://127.0.0.1:' + routed.server.address().port + '/court/results-1.html' },
      }), error => verifyError(error, /stopped during capture/))
      assert.equal(requests.length, beforeRedirect)
    } finally { routed.server.close() }
    console.log('Recipe CDP smoke passed: six pages, structured JSON/CSV, caps, schema drift and live lockout')
  } finally {
    server.close()
    await rm(work, { recursive: true, force: true })
  }
}
