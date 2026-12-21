// Drive simple-worker.js with a fake chrome API: a click that navigates late, one that does not, and a wait whose frame is removed once.
import assert from 'node:assert/strict';
const requests = new Map(); const leaves = () => requests.forEach((filter, f) => { if (filter.tabId === 7) f({ tabId: 7 }); });
const listeners = { updated: new Set() }; let relayListener; const ev = () => ({ addListener() {}, removeListener() {} });
const tab = { id: 7, url: 'https://a.test/', title: 'A', status: 'complete' }; let mode, frameErrors = 0;
const emit = change => listeners.updated.forEach(f => f(7, change, tab));
const targets = []; let winState = 'minimized'; const shown = [];
globalThis.chrome = {
  webRequest: { onBeforeRequest: { addListener: (f, filter) => requests.set(f, filter), removeListener: f => requests.delete(f) }, onHeadersReceived: ev() }, action: { setBadgeText() {} },
  storage: { local: { get: async () => ({ enabled: false }), set: async () => {} } },
  runtime: { id: 'x', getManifest: () => ({ content_scripts: [{ matches: ['https://lmctl.ai/browser*'] }] }), getURL: p => p, onStartup: ev(), onInstalled: ev(),
    onMessage: { addListener(f) { relayListener ??= f; } } },
  windows: { get: async () => ({ id: 1, state: winState }), update: async (_id, o) => { winState = o.state; return { id: 1, state: winState }; } },
  tabs: { update: async (_id, o) => { shown.push(o); return { ...tab, windowId: 1 }; }, onRemoved: ev(), get: async () => ({ ...tab }), onUpdated: { addListener: f => listeners.updated.add(f), removeListener: f => listeners.updated.delete(f) } },
  scripting: { executeScript: async ({ args, target }) => {
    if (target.allFrames) return [{ frameId: 0, result: { href: 'https://a.test/', owner: [] } }, { frameId: 5, result: { href: 'https://other.test/lesson?x=1', owner: [] } }, { frameId: 9, result: { href: 'https://a.test/', owner: ['https://a.test/plugins/maui/index.html', 'sandbox-maui-container', 'Content body'] } }];
    if (target.frameIds) targets.push(target.frameIds[0]);
    if (args[0] === 'click') { if (mode === 'navigates') { setTimeout(leaves, 50); setTimeout(() => emit({ status: 'loading' }), 1500); setTimeout(() => { tab.url = 'https://b.test/'; tab.title = 'B'; emit({ status: 'complete' }); }, 1700); } return [{ result: { url: 'https://a.test/' } }]; }
    if (frameErrors++ === 0) throw Error('Frame with ID 0 was removed.');
    return [{ result: { ok: true } }];
  } },
};
await import('../extensions/lmbridge/extension/simple-worker.js');
const ask = message => new Promise(r => relayListener({ lmbridgeRelay: true, message }, { id: 'x', tab: {}, url: 'https://lmctl.ai/browser' }, r));
mode = 'navigates'; let r = await ask({ op: 'click', tabId: 7, selector: 'a' }); assert.deepEqual([r.ok, r.url, r.navigated], [true, 'https://b.test/', true]);
mode = 'stays'; tab.url = 'https://a.test/'; const t = Date.now(); r = await ask({ op: 'click', tabId: 7, selector: 'button' }); assert.deepEqual([r.url, r.navigated], ['https://a.test/', false]); assert.ok(Date.now() - t < 1500);
r = await ask({ op: 'wait', tabId: 7, idle: true }); assert.equal(r.ok, true); assert.equal(frameErrors, 2);
frameErrors = 0; r = await ask({ op: 'fill', tabId: 7, selector: 'i', value: 'v' }); assert.equal(r.ok, false);
assert.equal(listeners.updated.size, 0);
r = await ask({ op: 'show', tabId: 7 }); assert.deepEqual([r.ok, r.active, r.window], [true, true, 'normal']); assert.deepEqual(shown.at(-1), { active: true });
r = await ask({ op: 'maximize', tabId: 7 }); assert.deepEqual([r.ok, r.window], [true, 'maximized']);
r = await ask({ op: 'show', tabId: 7 }); assert.equal(r.window, 'maximized');   // show never shrinks a window
// An iframe of another site: found by part of its URL, then every operation runs in that frame only.
frameErrors = 1; r = await ask({ op: 'text', tabId: 7, selector: 'body', frame: 'other.test/lesson' }); assert.equal(r.ok, true); assert.deepEqual(targets, [5]);
r = await ask({ op: 'click', tabId: 7, selector: 'button', frame: 'lesson' }); assert.deepEqual(targets, [5, 5]);
r = await ask({ op: 'frames', tabId: 7 }); assert.deepEqual(r.frames.map(f => f.frameId), [5, 9]); assert.deepEqual(r.frames[1].owner, ['https://a.test/plugins/maui/index.html', 'sandbox-maui-container', 'Content body']);
// A page rewrote this frame's URL to the parent's: it is still found by its <iframe> src, id or title.
for (const part of ['plugins/maui', 'sandbox-maui-container', 'Content body']) { targets.length = 0; frameErrors = 1; r = await ask({ op: 'text', tabId: 7, selector: 'body', frame: part }); assert.equal(r.ok, true); assert.deepEqual(targets, [9]); }
targets.splice(0, targets.length, 5, 5);
r = await ask({ op: 'text', tabId: 7, selector: 'body', frame: 'nowhere.test' }); assert.equal(r.ok, false); assert.match(r.error, /No frame has "nowhere.test".*other.test/);
frameErrors = 1; r = await ask({ op: 'text', tabId: 7, selector: 'body' }); assert.deepEqual(targets, [5, 5]);   // no frame option: the page itself
// Firefox: a tab that has just started to navigate is briefly "loading" with no web address.
let blank = 2; const get = chrome.tabs.get;
chrome.tabs.get = async () => blank-- > 0 ? { ...tab, url: 'about:blank', status: 'loading' } : get();
r = await ask({ op: 'wait', tabId: 7, idle: true }); assert.equal(r.ok, true);
// Firefox: a new tab's own about:blank can report "complete" after the navigation is being watched.
chrome.tabs.get = get; chrome.tabs.create = async () => ({ id: 7 });
chrome.tabs.update = async () => { listeners.updated.forEach(f => f(7, { status: 'complete' }, { ...tab, url: 'about:blank' })); setTimeout(() => { tab.url = 'https://c.test/'; emit({ status: 'complete' }); }, 50); };
r = await ask({ op: 'new', url: 'https://c.test/' }); assert.deepEqual([r.ok, r.url], [true, 'https://c.test/']);
console.log('click, wait and navigation tests pass');
process.exit(0);
