import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export function createFixture({ courtHTML = html => html, marylandHandler } = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    requests.push({ path: url.pathname + url.search, time: performance.now(), cookie: request.headers.cookie ?? '' });
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    const page = (title, html) => response.end(`<!doctype html><title>${title}</title><h1>${title}</h1>${html}`);
    if (marylandHandler && (/^\/(md|court)\//.test(url.pathname))) return marylandHandler(request, response, url);
    const court = /^\/court\/(index|results-[123]|detail-[123])\.html$/.exec(url.pathname);
    const fixturePage = court ? new URL('./court/' + court[1] + '.html', import.meta.url) : null;
    if (fixturePage) {
      try {
        const data = await readFile(fixturePage);
        response.setHeader('Cache-Control', 'no-store');
        response.end(courtHTML(data.toString()));
      } catch {
        response.writeHead(404).end('Missing synthetic fixture');
      }
    } else if (url.pathname === '/') {
      response.setHeader('Set-Cookie', 'fixture=authorized; HttpOnly; SameSite=Lax; Path=/');
      page('LM Bridge fixture', '<form action="/results"><label>Company <input name="company" required></label><button>Search</button></form>');
    } else if (url.pathname === '/results' && url.searchParams.get('company') === 'Example Works') {
      const number = Number(url.searchParams.get('page') ?? 1);
      response.setHeader('Cache-Control', 'no-store');
      const base = '/results?company=Example+Works';
      const next = number < 3 ? `<a href="${base}&amp;page=${number + 1}">Next page</a>` : '';
      const links = [
        next,
        '<a href="/cookie">Cookie proof</a>',
        '<a href="/blocked">Blocked link</a>',
        '<a href="/challenge">Challenge link</a>',
        '<a href="/redirect">Redirect link</a>',
        `<a href="http://localhost:${server.address().port}/cookie">Different origin</a>`,
      ];
      page(`Results page ${number}`, links.join(' '));
    } else if (url.pathname === '/store-demo') {
      response.end(await readFile(new URL('./store-demo.html', import.meta.url)));
    } else if (url.pathname === '/large') {
      page('Large fixture', '<pre>' + 'x'.repeat(2 * 1024 * 1024) + '</pre>');
    } else if (url.pathname === '/file.bin') {
      // Deterministic 3 MiB binary with every byte value (a PDF header first), for the relay file-transfer test.
      const bytes = Buffer.alloc(3 * 1024 * 1024); for (let i = 0; i < bytes.length; i++) bytes[i] = i * 31 % 256;
      bytes.write('%PDF-1.7\n');
      response.writeHead(200, { 'Content-Type': 'application/pdf' }).end(bytes);
    } else if (url.pathname === '/downloads') {
      // A results page like a court search: links to slowly rendered detail pages and to files.
      page('Downloads', `<a href="/slow-detail?id=A100">case A100</a> <a href="/slow-detail?id=B200">case B200</a> <a href="/file.bin?n=1">file one</a> <a href="/file.bin?n=2">file two</a>`);
    } else if (url.pathname === '/slow-detail') {
      // Placeholder first (readyState is already complete), the real content after a delay, like Maryland's "Please wait".
      page('Detail', `<div id="c">Please wait</div><script>setTimeout(()=>{document.getElementById('c').textContent='Case Number: ${url.searchParams.get('id')}'},900)</script>`);
    } else if (url.pathname === '/webform') {
      // ASP.NET-style page: a hidden-state form whose "download" is a postback, as on many bank / 401k sites.
      if (request.method === 'POST') {
        let body = ''; for await (const c of request) body += c;
        const f = new URLSearchParams(body);
        if (f.get('__EVENTTARGET') === 'ctl00$dl' && f.get('__VIEWSTATE') === 'state-1' && f.get('who') === 'Ada') {
          const bytes = Buffer.alloc(300 * 1024); for (let i = 0; i < bytes.length; i++) bytes[i] = i * 7 % 256; bytes.write('%PDF-1.4\n');
          response.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment;filename=Report.pdf' }).end(bytes);
        } else response.writeHead(400).end('bad postback');
      } else page('Webform', `<form method="post" action="/webform"><input type="hidden" name="__EVENTTARGET"><input type="hidden" name="__EVENTARGUMENT">
        <input type="hidden" name="__VIEWSTATE" value="state-1"><label>Name <input name="who" id="who"></label>
        <select id="kind"><option value="a">Alpha</option><option value="b">Beta</option></select><input type="checkbox" id="agree">
        <button type="button" id="go" onclick="document.getElementById('out').textContent='hello '+document.getElementById('who').value">Go</button>
        <span id="out"></span><input id="tracked"><span id="rx"></span><a href="javascript:__doPostBack('ctl00$dl','')">Download</a></form>
        <script>{ // React-like value tracker: the page shadows .value on the instance, and only reacts to input events whose native value differs from the tracked one
          const el = document.getElementById('tracked'), nget = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').get, nset = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; let tracked = '';
          Object.defineProperty(el, 'value', { get() { return nget.call(el); }, set(v) { tracked = String(v); nset.call(el, v); }, configurable: true });
          el.addEventListener('input', () => { const v = nget.call(el); if (v !== tracked) { tracked = v; document.getElementById('rx').textContent = 'changed:' + v; } }); }
        setTimeout(()=>{const d=document.createElement('p');d.id='late';d.textContent='Late content';document.body.append(d)},600)</script>`);
    } else if (url.pathname === '/held') {
      response.write('Partial body');
    } else if (url.pathname === '/leave') {
      response.writeHead(302, { Location: 'http://localhost:' + server.address().port + '/other-origin' }).end();
    } else if (url.pathname === '/other-origin') {
      page('Other origin', 'PRIVATE-FIXTURE-CONTENT');
    } else if (url.pathname === '/simple/list') {
      page('Simple list', '<a href="/simple/detail">Detail</a>');
    } else if (url.pathname === '/simple/detail') {
      page('Simple detail', `<button id="pager">Next page</button><script>
        window.addEventListener('load', () => setTimeout(() => {
          const results = document.createElement('div');
          results.id = 'rendered';
          for (let i = 0; i < 20; i++) {
            const a = document.createElement('a');
            a.href = '/simple/detail#' + (i % 10);
            a.textContent = 'Case ' + i;
            a.style.display = i < 3 ? 'none' : 'block';
            if (i >= 11) a.style.marginTop = '900px';
            results.append(a);
          }
          document.body.append(results);
        }, 250));
        document.querySelector('#pager').onclick = () => {
          document.querySelector('#rendered').dataset.page = '2';
        };
      </script>`);
    } else if (url.pathname === '/cookie') {
      page('Cookie proof', request.headers.cookie === 'fixture=authorized' ? 'Session cookie received' : 'No session cookie');
    } else if (url.pathname === '/blocked') {
      response.statusCode = 403;
      page('Forbidden', 'Fixture returned 403');
    } else if (url.pathname === '/challenge') {
      page('Verify that you are human', '<p>Local challenge fixture</p>');
    } else if (url.pathname === '/redirect') {
      response.writeHead(302, { Location: '/unlinked-target' }).end();
    } else {
      response.statusCode = 404;
      page('Not found', '');
    }
  });
  return { server, requests };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server } = createFixture();
  server.listen(Number(process.argv[2] ?? 0), '127.0.0.1', () => {
    console.log(`http://127.0.0.1:${server.address().port}/`);
  });
}
