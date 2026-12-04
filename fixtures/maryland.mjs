// Synthetic records and markup. The handler is mounted only on the fixture server.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export function maryland({ idleSeconds = 120, challengeAt = 0, drift = false, now = Date.now } = {}) {
  const sessions = new Map();
  const records = Array.from({ length: 501 }, (_, i) => ({
    id: 'DEMO-' + (1001 + i), party: i < 3 ? 'Fixture Cedar' : 'Fixture Quartz',
  }));
  const table = (id, headers, rows) => '<table id="' + id + '"><thead><tr>' +
    headers.map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' +
    rows.map(row => '<tr>' + row.map(v => '<td>' + v + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
  return (req, res, url) => {
    res.setHeader('Cache-Control', 'no-store');
    const page = (title, body) => res.end('<!doctype html><title>' + title + '</title><main>' + body + '</main>');
    const path = url.pathname;
    if (path === '/md/captcha') return page('Synthetic challenge', 'Fixture access verification');
    if (path === '/md/') return page('Synthetic disclaimer', '<form action="/md/accept" method="post">Synthetic rehearsal only. <button>Accept fixture terms</button></form>');
    if (path === '/md/accept' && req.method === 'POST') {
      const key = randomUUID();
      sessions.set(key, { last: now(), count: 0 });
      res.setHeader('Set-Cookie', 'md_session=' + key + '; Path=/; HttpOnly; SameSite=Strict');
      return page('Synthetic search', '<form action="/court/results-search"><label>Company <input name="name" required></label><button>Search</button></form>');
    }
    const key = /(?:^|; )md_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const session = sessions.get(key);
    if (!session || now() - session.last >= idleSeconds * 1000) {
      sessions.delete(key);
      return page('Session expired', '<h1>Search session has expired</h1>');
    }
    session.last = now();
    if (++session.count === challengeAt) session.blocked = true;
    if (session.blocked) {
      res.statusCode = 403;
      return page('Access challenge', '<iframe title="captcha" src="/md/captcha"></iframe>');
    }
    if (path === '/court/results-search') {
      const query = url.searchParams.get('name') ?? '';
      if (!/^[a-z ]+%?$/i.test(query)) return page('Invalid search', 'Use a name with an optional trailing %.');
      const name = query.toLowerCase();
      session.rows = records.filter(r => name.endsWith('%') ? r.party.toLowerCase().startsWith(name.slice(0, -1)) : r.party.toLowerCase() === name);
    }
    if (!session.rows) return page('Search required', 'Submit a search first.');
    const visible = session.rows.slice(0, 500);
    if (path.startsWith('/court/results-')) {
      const offset = path === '/court/results-search' ? 0 : Number(path.slice('/court/results-'.length));
      if (!Number.isSafeInteger(offset) || offset < 0) return res.writeHead(404).end();
      const rows = visible.slice(offset, offset + 2).map(r => [
        '<a rel="item" href="/court/detail-' + r.id + '">' + r.id + '</a>', r.party, 'Fixture Court', 'Sample', '2026-01-01', 'Open',
      ]);
      return page('Synthetic results', (session.rows.length > 500 ? '<p>Result set exceeds the limit of 500 records</p>' : '') +
        table('results', [drift ? 'Reference' : 'Case Number', 'Party', 'Court', 'Case Type', 'Filing Date', 'Status'], rows) +
        (offset + 2 < visible.length ? '<a rel="next" href="/court/results-' + (offset + 2) + '">Next</a>' : ''));
    }
    const record = visible.find(r => path === '/court/detail-' + r.id);
    if (!record) return res.writeHead(404).end();
    res.end('<!doctype html><title>Synthetic detail</title><main data-case-id="' + record.id + '">' +
      table('parties', ['Party Name', 'Role', 'Attorney'], [[record.party, 'Applicant', '']]) +
      table('docket', ['Event Code', 'Date', 'Comment'], [['DEMO', '2026-01-01', 'Synthetic event']]) +
      table('charges', ['Charge', 'Disposition'], [['Fixture charge', 'Sample disposition']]) + '</main>');
  };
}

// Interactive rehearsal: node fixtures/maryland.mjs [port]
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { createFixture } = await import('./server.mjs');
  const { server } = createFixture({ marylandHandler: maryland({
    idleSeconds: Number(process.env.MD_FIXTURE_IDLE_SECONDS ?? 120),
    challengeAt: Number(process.env.MD_FIXTURE_CHALLENGE_AT ?? 0),
    drift: process.env.MD_FIXTURE_DRIFT === '1',
  }) });
  server.listen(Number(process.argv[2] ?? 8765), '127.0.0.1', () =>
    console.log('Open http://127.0.0.1:' + server.address().port + '/md/'));
}
