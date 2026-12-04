// Chromium session owner. All credentials and checkpoints die with this page.
const runtime = chrome.runtime;
let host;
const requests = new Map();
let worker, ready, available = false, closed = false;
let checkpoint = { grants: [], pause: null };

function reply(message) {
  host.postMessage(message);
}

function attach() {
  if (closed) return;
  const current = runtime.connect({ name: 'lmbridge-session' });
  worker = current;
  available = false;
  current.onMessage.addListener(message => {
    if (closed || worker !== current) return;
    if (message.control === 'denied' || message.control === 'close') {
      closed = true;
      host?.disconnect();
      current.disconnect();
      document.querySelector('p').textContent = 'Disconnected. You can close this tab.';
      return;
    }
    if (message.control === 'start') {
      if (!host) startHost();
      else if (ready) { current.postMessage({ ...ready, checkpoint }); available = true; }
      return;
    }
    if (message.control === 'checkpoint') {
      checkpoint = { ...message.state, pause: checkpoint.pause || message.state.pause };
      current.postMessage({ event: 'checkpointed', sequence: message.sequence });
      return;
    }
    if (!requests.delete(message.id)) return;
    if (message.pause) checkpoint.pause = message.pause;
    delete message.pause;
    reply(message);
  });
  current.onDisconnect.addListener(() => {
    void runtime.lastError;
    if (worker !== current || closed) return;
    worker = undefined;
    for (const [id, op] of requests) {
      if (op !== 'status') checkpoint.pause = 'Worker interrupted an operation. Review the session in the browser';
      reply({ id, ok: false, status: 503, error: 'Extension worker restarted' });
    }
    requests.clear();
    setTimeout(() => { if (!worker) attach(); }, 100);
  });
}

function startHost() {
  host = runtime.connectNative('dev.lmbridge.host');
  host.onMessage.addListener(message => {
    if (message.event === 'ready') {
      ready = message;
      if (worker) { worker.postMessage({ ...ready, checkpoint }); available = true; }
    } else if (worker && available) {
      requests.set(message.id, message.op);
      worker.postMessage(message);
    } else {
      if (!worker) attach();
      reply({ id: message.id, ok: false, status: 503, error: 'Extension worker restarting' });
    }
  });
  host.onDisconnect.addListener(() => {
    closed = true;
    worker?.postMessage({ event: 'closed', error: runtime.lastError?.message });
  });
}
addEventListener('pagehide', () => {
  closed = true;
  host?.disconnect();
  worker?.disconnect();
}, { once: true });
attach();
