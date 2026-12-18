// A page with an iframe of another site, to try driving a frame directly:
//   node fixtures/iframe-demo.mjs
//   lmctl browser new http://127.0.0.1:8791/        (prints tabId; the host page)
//   lmctl browser --tab ID text                      (the host page only)
//   lmctl browser --tab ID --frame localhost:8792 text              (the lesson inside the frame)
//   lmctl browser --tab ID --frame localhost:8792 fill '#answer' blue
//   lmctl browser --tab ID --frame localhost:8792 click '#check'
//   lmctl browser --tab ID --frame localhost:8792 text '#result'    ("correct")
// The frame is chosen by part of its URL. The host page is on 127.0.0.1 and the lesson on localhost: different origins, as for a real course site.
import { createServer } from 'node:http';
const lesson = `<!doctype html><title>Lesson</title><h1>Lesson one</h1><p>Pick the colour of the sky.</p>
<input id=answer><button id=check>Check</button><button id=next>Next</button><div id=result></div><script src=/lesson.js></script>`;
const script = `check.onclick=()=>{result.textContent=answer.value==='blue'?'correct':'wrong'};next.onclick=()=>{document.querySelector('h1').textContent='Lesson two';answer.value='';result.textContent=''}`;
const serve = (port, pages) => createServer((req, res) => {
  const page = pages[req.url.split('?')[0]];
  res.writeHead(page ? 200 : 404, { 'content-type': page?.[0] ?? 'text/plain' }); res.end(page?.[1] ?? 'not found');
}).listen(port, '127.0.0.1');
serve(8791, { '/': ['text/html', '<!doctype html><title>Host</title><h1>Host page</h1><iframe src="http://localhost:8792/lesson" width=500 height=300></iframe>'] });
serve(8792, { '/lesson': ['text/html', lesson], '/lesson.js': ['text/javascript', script] });
console.log('host http://127.0.0.1:8791/  lesson (the iframe) http://localhost:8792/lesson');
