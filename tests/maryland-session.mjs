import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createFixture } from '../fixtures/server.mjs';
import { maryland } from '../fixtures/maryland.mjs';

const { server } = createFixture({ marylandHandler: maryland() });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const accept = async () => (await fetch(base + '/md/accept', { method: 'POST' })).headers.get('set-cookie').split(';')[0];
const read = async (path, cookie = '') => (await fetch(base + path, { headers: { cookie } })).text();
try {
  const a = await accept();
  const b = await accept();
  assert.match(await read('/court/results-search?name=Fixture%25', a), /limit of 500 records/);
  assert.match(await read('/court/results-498', a), /DEMO-1500/);
  assert.doesNotMatch(await read('/court/results-498', a), /rel="next"/);
  assert.doesNotMatch(await read('/court/results-500', a), /rel="item"/);
  assert.match(await read('/court/results-2', b), /Submit a search first/);
  assert.match(await read('/court/results-2'), /session has expired/);
  assert.match(await read('/court/results-search?name=%25Fixture', b), /Invalid search/);
  assert.match(await read('/court/results-search?name=Fix%25ture', b), /Invalid search/);
  assert.doesNotMatch(await read('/court/results-search?name=Fixture', b), /rel="item"/);
  assert.match(await read('/court/results-search?name=Fixture+Cedar', b), /DEMO-1001/);
  assert.match(await read('/court/results-2', b), /DEMO-1003/);
  assert.doesNotMatch(await read('/court/results-2', b), /rel="next"/);
  console.log('Maryland fixture passed session isolation, exact and suffix search, and the 500-row boundary');
} finally {
  server.close();
}
