import { readPage } from './page.js';
import { openTransport } from './transport.js';

const api = globalThis.browser ?? globalThis.chrome;

const grants = new Map();
let port, credentials, pauseReason, connectionError;
let lastRequest = -Infinity;
let queue = Promise.resolve();
let pending = 0;

function webURL(raw) {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw Error('Only HTTP(S) pages without URL credentials can be shared');
  }
  return url;
}

function badge() {
  const ready = credentials && port;
  api.action.setBadgeText({ text: ready ? pauseReason ? 'PAUSE' : 'LLM' : '' });
  api.action.setBadgeBackgroundColor({ color: pauseReason ? '#975315' : '#245c49' });
  api.action.setTitle({ title: ready ? pauseReason ? 'LLM connected · paused' : 'LLM connected' : 'LM Bridge' });
}

async function disconnect(closeOwner = true) {
  const previous = port;
  port = credentials = pauseReason = undefined;
  grants.clear();
  if (closeOwner) await previous?.close();
  badge();
}

function publicStatus() {
  return { connected: Boolean(credentials), connecting: Boolean(port && !credentials), paused: pauseReason ?? null, grants: grants.size };
}

let creating;
async function connect() {
  if (port) return;
  connectionError = undefined;
  if (!api.runtime.getManifest().background.service_worker) return useTransport(openTransport(api.runtime));
  creating ??= (async () => {
    const { owner } = await api.storage.session.get('owner');
    if (owner) {
      const tab = await api.tabs.get(owner.tabId).catch(() => null);
      const frame = tab && await api.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }).catch(() => null);
      if (frame?.url === api.runtime.getURL('session.html') && frame.documentId === owner.documentId) return;
    }
    const tab = await api.tabs.create({ url: 'about:blank', active: false });
    try {
      await api.storage.session.set({ owner: { tabId: tab.id } });
      await api.tabs.update(tab.id, { url: api.runtime.getURL('session.html'), autoDiscardable: false });
    } catch (error) {
      await api.tabs.remove(tab.id).catch(() => {});
      throw error;
    }
  })().finally(() => { creating = undefined; });
  await creating;
}

async function checkpoint() {
  if (!port?.checkpoint) return;
  const entries = [];
  for (const [id, grant] of grants) {
    if (grant.saved) entries.push({ id, origin: grant.origin, ...grant.saved });
  }
  await port.checkpoint({ grants: entries, pause: pauseReason ?? null });
}

api.runtime.onConnect.addListener(channel => {
  if (channel.name !== 'lmbridge-session' || channel.sender?.id !== api.runtime.id ||
      channel.sender.url !== api.runtime.getURL('session.html')) return;
  void acceptOwner(channel).catch(() => channel.disconnect());
});

async function acceptOwner(channel) {
  const { owner } = await api.storage.session.get('owner');
  const { tab, documentId, frameId } = channel.sender;
  if (!owner || tab?.incognito || tab?.id !== owner.tabId || frameId !== 0 || !documentId ||
      (owner.documentId && owner.documentId !== documentId) || port) {
    channel.postMessage({ control: 'denied' });
    return;
  }
  if (!owner.documentId) await api.storage.session.set({ owner: { tabId: tab.id, documentId } });
  let sequence = 0;
  const waiting = new Map();
  const current = {
    send: message => channel.postMessage(message),
    close: async () => {
      try { channel.postMessage({ control: 'close' }); } catch { /* Owner already closed. */ }
      const saved = (await api.storage.session.get('owner')).owner;
      if (saved?.documentId === documentId) await api.storage.session.remove('owner');
      const frame = await api.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }).catch(() => null);
      if (frame?.documentId === documentId) await api.tabs.remove(tab.id).catch(() => {});
    },
    checkpoint(state) {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        channel.postMessage({ control: 'checkpoint', sequence: id, state });
      });
    },
    onMessage(callback) {
      channel.onMessage.addListener(message => {
        if (message.event === 'checkpointed') {
          waiting.get(message.sequence)?.resolve();
          waiting.delete(message.sequence);
        } else if (message.event === 'closed') {
          if (port === current) {
            connectionError = message.error;
            void disconnect();
          }
        } else callback(message);
      });
    },
    onDisconnect(callback) {
      channel.onDisconnect.addListener(() => {
        for (const waiter of waiting.values()) waiter.reject(Error('Session closed'));
        callback(api.runtime.lastError?.message);
      });
    },
  };
  useTransport(current);
  channel.postMessage({ control: 'start' });
}

function useTransport(current) {
  port = current;
  let recovering = Promise.resolve();
  current.onMessage(message => {
    if (port !== current) return;
    if (message.event === 'ready') {
      current.maxBytes = message.maxBytes ?? 0;
      recovering = (async () => {
        pauseReason = message.checkpoint?.pause ?? undefined;
        for (const entry of message.checkpoint?.grants ?? []) {
          if (port !== current) return;
          const grant = { origin: entry.origin, connection: current, generation: 0 };
          grants.set(entry.id, grant);
          try {
            const doc = await bindDocument(entry.id, grant);
            if (!doc.documentId || doc.documentId !== entry.documentId || doc.marker !== entry.marker ||
                doc.href !== entry.href) throw Error('Document changed');
            grant.saved = doc;
          } catch { if (grants.get(entry.id) === grant) grants.delete(entry.id); }
        }
        if (port !== current) return;
        await checkpoint();
        if (port !== current) return;
        credentials = { url: message.url, token: message.token };
        badge();
      })();
      return;
    }
    const reply = response => {
      if (port === current) current.send({ id: message.id, ...response });
    };
    if (message.op === 'status') {
      void recovering.then(() => reply({ ok: true, ...publicStatus() }));
      return;
    }
    if (pending >= 8) {
      reply({ ok: false, error: 'Bridge queue is full', status: 503 });
      return;
    }
    pending++;
    queue = queue.then(async () => {
      try {
        await recovering;
        if (port !== current) return;
        reply({ ok: true, ...await dispatch(message, current) });
      } catch (error) {
        reply({ ok: false, error: error.message, status: error.status ?? 400, ...(pauseReason && current.checkpoint ? { pause: pauseReason } : {}) });
      } finally {
        pending--;
      }
    });
  });
  current.onDisconnect(error => {
    if (port !== current) return;
    connectionError = error ?? 'Native host disconnected';
    void disconnect(false);
  });
}

function pause(message) {
  pauseReason = message;
  if (port?.checkpoint) void checkpoint().catch(() => {});
  badge();
  throw rejected(message, 423);
}

function rejected(message, status) {
  return Object.assign(Error(message), { status });
}

async function grantedTab(tabId) {
  const grant = grants.get(tabId);
  if (!grant) throw rejected('Tab is not granted in the extension popup', 403);
  const tab = await api.tabs.get(tabId).catch(() => null);
  let origin;
  try { origin = webURL(tab?.url).origin; } catch {}
  if (tab?.status === 'loading' && !origin) throw rejected('Tab navigation is still in progress', 503);
  if (origin !== grant.origin || grants.get(tabId) !== grant) {
    if (grants.get(tabId) === grant) grants.delete(tabId);
    throw rejected('Tab left its granted origin', 403);
  }
  return { tab, grant };
}

// The marker lives in the extension's isolated top-frame world. pagehide also
// invalidates it when the same Document is subsequently restored from BFCache.
function activeDocument() {
  if (!globalThis.__lmbridgeDocument) {
    globalThis.__lmbridgeDocument = crypto.getRandomValues(new Uint32Array(4)).join('-');
    addEventListener('pagehide', () => { delete globalThis.__lmbridgeDocument; }, { once: true });
  }
  return { marker: globalThis.__lmbridgeDocument, href: location.href };
}

async function bindDocument(tabId, grant) {
  const generation = grant.generation;
  const [frame] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: activeDocument });
  const committed = await api.webNavigation.getFrame({ tabId, frameId: 0 });
  if (!committed || committed.url !== frame?.result?.href ||
      (frame.documentId && committed.documentId !== frame.documentId) ||
      (committed.documentLifecycle && committed.documentLifecycle !== 'active') ||
      generation !== grant.generation) throw rejected('The committed document changed', 403);
  const state = frame?.result;
  if (!state || frame.frameId !== 0 || webURL(state.href).origin !== grant.origin || grants.get(tabId) !== grant) {
    throw rejected('The granted document changed', 403);
  }
  return { ...state, documentId: frame.documentId, generation: grant.generation };
}

async function inspect(tabId, grant, operation, destination, options = {}, bound) {
  const doc = bound ?? await bindDocument(tabId, grant);
  const target = doc.documentId ? { tabId, documentIds: [doc.documentId] } : { tabId, frameIds: [0] };
  let onChange, onClose;
  const invalidated = new Promise((_, reject) => {
    const discard = () => reject(rejected('The granted document changed during the request', 403));
    onChange = event => { if (event.tabId === tabId && event.frameId === 0) discard(); };
    onClose = id => { if (id === tabId) discard(); };
  });
  let frame;
  try {
    if (operation !== 'navigate') {
      api.webNavigation.onBeforeNavigate.addListener(onChange);
      api.webNavigation.onCommitted.addListener(onChange);
      api.tabs.onRemoved.addListener(onClose);
    }
    if (doc.generation !== grant.generation || grants.get(tabId) !== grant) throw rejected('Grant changed', 403);
    [frame] = await Promise.race([invalidated, api.scripting.executeScript({
      target, func: readPage, args: [grant.origin, operation, destination ?? null, {
        ...options, marker: doc.marker, href: doc.href, maxBytes: grant.connection.maxBytes,
      }],
    }).then(frames => {
      // A late reply may still report a challenge after navigation discarded
      // its data. Keep the latch scoped to the original native session.
      if (frames[0]?.result?.pause && grant.connection === port) pause(frames[0].result.pause);
      return frames;
    }, () => { throw rejected('The granted document became unavailable', 403); })]);
  } finally {
    api.webNavigation.onBeforeNavigate.removeListener(onChange);
    api.webNavigation.onCommitted.removeListener(onChange);
    api.tabs.onRemoved.removeListener(onClose);
  }
  const result = frame?.result;
  if (!result) throw rejected('Browser returned no page data', 403);
  if (result.error) throw rejected(result.error, result.status ?? 403);
  if (operation === 'navigate') return result;
  const active = await bindDocument(tabId, grant);
  if (active.marker !== doc.marker || active.href !== doc.href || active.documentId !== doc.documentId ||
      active.generation !== doc.generation || grants.get(tabId) !== grant) {
    throw rejected('The granted document changed during the request', 403);
  }
  return result;
}

// Rules survive a worker suspend. Remove them only after a top-frame load has
// terminated, including when the REST request has already timed out.
const guards = new Map();
const abandoned = new Set();
const rules = api.declarativeNetRequest;
const restored = rules.getSessionRules().then(async existing => {
  for (const rule of existing) {
    const id = rule.condition.tabIds[0];
    if (!guards.has(id)) guards.set(id, []);
    guards.get(id).push(rule.id);
  }
  for (const [id, ids] of guards) {
    const tab = await api.tabs.get(id).catch(() => null);
    if (!tab || tab.status === 'complete') {
      await rules.updateSessionRules({ removeRuleIds: ids });
      guards.delete(id);
    } else abandoned.add(id);
  }
});
async function releaseGuard(id) {
  await restored;
  abandoned.delete(id);
  const ids = guards.get(id);
  if (!ids) return;
  await rules.updateSessionRules({ removeRuleIds: ids });
  if (guards.get(id) === ids) guards.delete(id);
}

async function navigate(tabId, grant, url, doc) {
  await restored;
  if (guards.has(tabId)) throw rejected('Previous navigation is still in progress', 503);
  const condition = { tabIds: [tabId], resourceTypes: ['main_frame'] };
  const existing = await rules.getSessionRules();
  const first = Math.max(0, ...existing.map(rule => rule.id)) + 1;
  const ids = [first, first + 1];
  await rules.updateSessionRules({ addRules: [
    { id: first, priority: 1, action: { type: 'block' }, condition },
    { id: first + 1, priority: 2, action: { type: 'allow' },
      condition: { ...condition, urlFilter: '|' + grant.origin + '/' } },
  ] });
  guards.set(tabId, ids);
  let began = false, finished = false, timer;
  let resolveLoad, rejectLoad;
  const load = new Promise((resolve, reject) => { resolveLoad = resolve; rejectLoad = reject; });
  const top = event => event.tabId === tabId && event.frameId === 0;
  const before = event => { if (top(event) && event.url === url) began = true; };
  const completed = event => {
    if (!began || !top(event)) return;
    finished = true;
    resolveLoad();
  };
  const failed = event => {
    if (!began || !top(event)) return;
    finished = true;
    rejectLoad(Error('Navigation was blocked or interrupted'));
  };
  const closed = id => { if (id === tabId) rejectLoad(Error('Tab closed')); };
  api.webNavigation.onBeforeNavigate.addListener(before);
  api.webNavigation.onCompleted.addListener(completed);
  api.webNavigation.onErrorOccurred.addListener(failed);
  api.tabs.onRemoved.addListener(closed);
  try {
    timer = setTimeout(() => rejectLoad(Error('Navigation did not finish in 20 seconds')), 20000);
    await Promise.all([inspect(tabId, grant, 'navigate', url, {}, doc), load]);
    const page = await inspect(tabId, grant, 'inspect');
    const finalURL = webURL(page.url);
    finalURL.hash = '';
    if (finalURL.href !== url) throw Error('Navigation redirected');
    return page;
  } catch (error) {
    if (grant.connection === port && began && !pauseReason) pause('Navigation blocked, redirected or interrupted. Review it in your browser');
    throw error;
  } finally {
    clearTimeout(timer);
    api.webNavigation.onBeforeNavigate.removeListener(before);
    api.webNavigation.onCompleted.removeListener(completed);
    api.webNavigation.onErrorOccurred.removeListener(failed);
    api.tabs.onRemoved.removeListener(closed);
    if (!began || finished) await releaseGuard(tabId);
    else abandoned.add(tabId);
  }
}

async function dispatch(message, current) {
  if (pauseReason) throw rejected(pauseReason, 423);
  if (message.op === 'tabs') {
    const reads = [];
    for (const id of grants.keys()) {
      try {
        const { grant } = await grantedTab(id);
        const doc = await bindDocument(id, grant);
        const { url, title } = await inspect(id, grant, 'inspect', null, {}, doc);
        reads.push({ grant, doc, tab: { id, url, title, origin: grant.origin } });
      } catch (error) {
        if (pauseReason) throw rejected(pauseReason, 423);
        // Omit closed or inaccessible tabs.
      }
    }
    return { tabs: reads.filter(({ grant, doc, tab }) =>
      grants.get(tab.id) === grant && doc.generation === grant.generation).map(read => read.tab) };
  }
  if (message.op === 'authorizeSave') {
    for (const id of grants.keys()) {
      try {
        const { grant } = await grantedTab(id);
        await inspect(id, grant, 'inspect');
        if (current === port && !pauseReason) return {};
      } catch { if (pauseReason) throw rejected(pauseReason, 423); }
    }
    throw rejected('Grant a tab first', 403);
  }
  if (message.op === 'pause') {
    await grantedTab(message.tabId);
    if (port !== current) throw rejected('Session changed', 403);
    pause('Human review requested');
  }
  if (!['html', 'links', 'goto', 'fetch'].includes(message.op)) throw Error('Unknown operation');
  const id = message.tabId;
  const { grant } = await grantedTab(id);
  if (message.op === 'html' || message.op === 'links') {
    return inspect(id, grant, message.op, null, { visibleOnly: message.visibleOnly === true });
  }

  const url = webURL(message.url);
  if (url.origin !== grant.origin) throw rejected('URL must be on the granted origin', 403);
  url.hash = '';
  // Monotonic global pacing across tabs and across reconnects in this worker.
  const paceMs = message.paceMs ?? 0;
  while (performance.now() - lastRequest < paceMs) {
    await new Promise(resolve => setTimeout(resolve, paceMs - (performance.now() - lastRequest)));
  }
  if (current !== port || (await grantedTab(id)).grant !== grant) throw rejected('Grant was revoked', 403);
  try {
    const doc = await bindDocument(id, grant);
    const result = await inspect(id, grant, message.op, url.href, {
      linkedOnly: message.linkedOnly === true, captureLinks: message.captureLinks === true,
    }, doc);
    if (message.op !== 'goto') return result;
    if (current !== port || grants.get(id) !== grant) throw rejected('Grant was revoked', 403);
    return await navigate(id, grant, result.url, doc);
  } finally {
    lastRequest = performance.now();
  }
}

function invalidateDocument({ tabId, frameId }) {
  const grant = grants.get(tabId);
  if (frameId === 0 && grant) grant.generation++;
}
api.webNavigation.onBeforeNavigate.addListener(invalidateDocument);
api.webNavigation.onHistoryStateUpdated.addListener(invalidateDocument);
api.webNavigation.onReferenceFragmentUpdated.addListener(invalidateDocument);
api.tabs.onReplaced?.addListener((added, removed) => {
  grants.delete(removed);
  grants.delete(added);
  void releaseGuard(removed);
});
api.webNavigation.onCommitted.addListener(({ tabId, frameId, url }) => {
  const grant = grants.get(tabId);
  if (frameId !== 0 || !grant) return;
  grant.generation++;
  try { if (webURL(url).origin === grant.origin) return; } catch {}
  grants.delete(tabId);
});
api.tabs.onRemoved.addListener(id => {
  grants.delete(id);
  void releaseGuard(id);
});
api.tabs.onUpdated.addListener((id, change) => {
  const grant = grants.get(id);
  if (change.status === 'complete' && abandoned.has(id)) void releaseGuard(id);
  if (!grant) return;
  if (change.status === 'loading' || change.url) grant.generation++;
  // Firefox can publish a provisional blank URL while loading. The committed
  // top-frame event above still revokes an actual about:blank navigation.
  if (!change.url || change.url === 'about:blank') return;
  try { if (webURL(change.url).origin === grant.origin) return; } catch {}
  grants.delete(id);
});

api.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== api.runtime.id || sender.url !== api.runtime.getURL('popup.html')) return false;
  void (async () => {
    try {
      if (message.op === 'connect') await connect();
      if (message.op === 'disconnect') { connectionError = undefined; await disconnect(); }
      if (message.op === 'grant') {
        if (!credentials || pauseReason) throw Error('Connect first and review any pause');
        // activeTab permission originates from opening the action popup.
        const connection = port;
        const [tab] = await api.tabs.query({ active: true, windowId: message.windowId });
        const url = webURL(tab?.url);
        if (tab.incognito || message.windowId !== tab.windowId || message.tabId !== tab.id || message.url !== tab.url) throw Error('The active tab changed. Review it and grant again');
        const [frame] = await api.scripting.executeScript({
          target: { tabId: tab.id }, func: () => location.href,
        });
        if (!credentials || connection !== port || pauseReason || frame?.result !== tab.url) throw Error('The active tab changed');
        const grant = { origin: url.origin, connection, generation: 0 };
        grants.set(tab.id, grant);
        try {
          grant.saved = await bindDocument(tab.id, grant);
          if (grant.saved.href !== tab.url || (frame.documentId && frame.documentId !== grant.saved.documentId)) throw Error('Document changed');
          await checkpoint();
        } catch (error) { grants.delete(tab.id); throw error; }
      }
      if (message.op === 'revoke') {
        if (!credentials) throw Error('Session is reconnecting');
        grants.delete(message.tabId);
        await checkpoint();
      }
      respond({ ok: true, ...publicStatus(), credentials, connectionError, tabIds: [...grants.keys()] });
    } catch (error) {
      respond({ ok: false, error: error.message });
    }
  })();
  return true;
});
