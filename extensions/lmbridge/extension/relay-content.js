// Relay mode: runs ONLY on the control origins listed in the manifest (lmctl.ai and the dev relay).
// It lets the control page drive the extension with window.postMessage: no native host, no network port.
//   page -> { lmbridge: 'req', id, message: {op, ...} }      (message = the worker's dispatch() input)
//   page -> { lmbridge: 'ping' }  ->  page <- { lmbridge: 'hello', id: <extension id> }
//   page <- { lmbridge: 'res', id, ok, ...result }  and  { lmbridge: 'hello', id: <extension id> }
const api = globalThis.browser ?? globalThis.chrome;
const hello = () => window.postMessage({ lmbridge: 'hello', id: api.runtime.id, version: api.runtime.getManifest().version }, location.origin);
window.addEventListener('message', async ({ source, origin, data }) => {
  if (source !== window || origin !== location.origin) return;
  if (data?.lmbridge === 'ping') return hello();          // the page asks, because this script runs before the page's own
  if (data?.lmbridge !== 'req') return;
  let reply;
  // Firefox unloads an extension's background page after 30 s without events, even with a request still running (a long wait).
  const alive = setInterval(() => api.runtime.sendMessage({ lmbridgeAlive: true }).catch(() => {}), 10000);
  try { reply = await api.runtime.sendMessage({ lmbridgeRelay: true, message: data.message }); }
  catch (error) { reply = { ok: false, status: 400, error: String(error.message ?? error) }; }
  finally { clearInterval(alive); }
  window.postMessage({ lmbridge: 'res', id: data.id, ...reply }, location.origin);
});
hello();
