import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export async function rehearse({ scenario, work, env, requests, request }) {
  const output = join(work, 'trial');
  const args = ['packages/recipes/run.py', '--fixture', 'packages/recipes/maryland-case-search.yaml', output];
  const start = requests.length;
  const run = promisify(execFile)('python3', args, { env, timeout: 60000 });
  if (scenario === 'happy') {
    await run;
    const records = JSON.parse(await readFile(join(output, 'records.json')));
    for (const name of ['cases', 'parties', 'docket']) {
      assert.deepEqual(records[name].map(r => r.case_id), ['DEMO-1001', 'DEMO-1002', 'DEMO-1003']);
    }
    assert.equal(records.pages.length, 5);
    assert.match(await readFile(join(output, 'capture/detail-1.html'), 'utf8'), /id="charges"/);
  } else {
    const expected = { challenge: /bridge paused on HTTP 403/, expiry: /re-run the search manually/, cap: /results capped/, drift: /schema drift/ };
    await assert.rejects(run, error => {
      assert.match(error.stderr, expected[scenario]);
      return error.code === 1;
    });
    if (scenario === 'drift') {
      assert.ok(!(await readdir(work)).includes('trial'));
    } else {
      const partial = JSON.parse(await readFile(join(output, 'PARTIAL.json')));
      assert.equal(partial.status, 'partial');
      assert.ok(!(await readdir(output)).includes('records.json'));
      const paths = requests.slice(start).map(r => r.path).filter(p => p.startsWith('/court/'));
      assert.deepEqual(paths, { cap: [], expiry: ['/court/detail-DEMO-1001'],
        challenge: ['/court/detail-DEMO-1001', '/court/detail-DEMO-1002'] }[scenario]);
      assert.equal((await request('/tabs')).status, 423);
      if (scenario === 'challenge') assert.deepEqual(partial.files, ['detail-1.html', 'results-1.html']);
    }
  }
  console.log('Maryland rehearsal passed:', scenario, process.env.LMBRIDGE_TEST_HEADLESS === '1' ? 'headless' : 'headed');
}
