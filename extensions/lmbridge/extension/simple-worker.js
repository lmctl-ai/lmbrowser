import { openTransport } from './transport.js';

const api = globalThis.browser ?? globalThis.chrome;
const responses = new Map();
let connection, ready, connectionError;
let enabled = true;
let navigationQueue = Promise.resolve();
const http = url => /^https?:\/\//i.test(url ?? '');

api.webRequest.onBeforeRequest.addListener(({ tabId }) => responses.delete(tabId),
  { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] });
api.webRequest.onHeadersReceived.addListener(({ tabId, url, statusCode }) => {
  responses.set(tabId, { url, status: statusCode });
}, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] });
api.tabs.onRemoved.addListener(id => responses.delete(id));

function challenge(text) {
  return /datadome captcha|access is temporarily restricted|verify (that )?you are human|checking your browser|captcha-delivery\.com|cf-chl-|challenges\.cloudflare\.com/i.test(text);
}

async function pageOperation(operation, options) {
  const links = root => Array.from(root.querySelectorAll('a[href]'), a => ({
    url: a.href, text: (a.innerText || a.textContent || '').trim(),
    rel: a.getAttribute('rel') ?? '', eligible: a.origin === location.origin,
  }));
  if (operation === 'click') {
    const labelOf = el => (el.innerText || el.value || el.textContent || '').trim();
    const candidates = options.selector ? [] : [...document.querySelectorAll('a, button, input, [role="button"], [role="link"]')];
    // by label: the exact one, else the only one that contains the text (a person says "Open the inner page" for a longer label)
    const partial = candidates.filter(el => labelOf(el).includes(options.text));
    const target = options.selector ? document.querySelector(options.selector)
      : candidates.find(el => labelOf(el) === options.text) ?? (partial.length === 1 ? partial[0] : null);
    if (!target) return { __error: (partial.length > 1 ? partial.length + ' elements contain the text ' : 'No element to click for ') + JSON.stringify(options.selector ?? options.text) };
    const box = target.getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, view: window, button: 0,
      clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      target.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, at));
    }
    target.click();
    return { url: location.href };
  }
  if (operation === 'links') return { url: location.href, links: links(document) };
  if (options.waitFor) {
    const deadline = performance.now() + 15000;
    while (!document.querySelector(options.waitFor)) {
      if (performance.now() >= deadline) throw Error('Timed out waiting for selector');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  if (options.settleMs) await new Promise(resolve => setTimeout(resolve, options.settleMs));
  const html = document.documentElement.outerHTML;
  const text = document.body?.innerText ?? '';
  return {
    url: location.href, title: document.title, html, text,
    status: performance.getEntriesByType('navigation')[0]?.responseStatus || null,
    challenge: Boolean(document.querySelector('iframe[title*="captcha" i], iframe[src*="captcha"], .g-recaptcha, .h-captcha, .cf-turnstile')),
  };
}

// Firefox reports a tab that has just started to navigate (a form submit) as loading with a non-web address: wait that out.
async function webTab(id) {
  let tab = await api.tabs.get(id);
  for (let waited = 0; !http(tab.url) && tab.status === 'loading' && waited < 10000; waited += 100) {
    await new Promise(resolve => setTimeout(resolve, 100));
    tab = await api.tabs.get(id);
  }
  return tab;
}


// The frames of a tab (not the page itself): each one's current URL and what its <iframe> says (src, id, name, title; readable when it is
// same-origin with its parent). A page may rewrite a frame's URL (history.replaceState), so the URL alone is not always the src.
async function listFrames(id) {
  const found = await api.scripting.executeScript({ target: { tabId: id, allFrames: true }, injectImmediately: true, func: () => {
    let owner = [];
    try { const e = window.frameElement; if (e) owner = [e.getAttribute('src'), e.id, e.getAttribute('name'), e.title]; } catch (error) { /* cross-origin parent */ }
    return { href: location.href, owner: owner.filter(Boolean) };
  } });
  return found.filter(item => item.frameId !== 0 && item.result && typeof item.result.href === 'string')
    .map(item => ({ frameId: item.frameId, url: item.result.href, owner: item.result.owner }));
}
const describeFrame = item => item.url + (item.owner.length ? ' [' + item.owner.join(' | ') + ']' : '');

// Work inside an iframe: `frame` is part of the frame's URL (or "top" for the page itself). Frames of other sites are fine: the extension has
// host access to every http(s) site, so no cross-site rule stops it. The frame is found by asking every frame of the tab for its URL and its <iframe>'s src, id, name and title.
async function frameTarget(id, frame) {
  if (frame === undefined || frame === null || frame === '' || frame === 'top') return { tabId: id };
  if (typeof frame !== 'string') throw Error('Expected frame as part of the frame URL');
  const frames = await listFrames(id);
  const hit = frames.find(item => item.url.includes(frame) || item.owner.some(value => value.includes(frame)));
  if (!hit) throw Error('No frame has "' + frame + '" in its URL, src, id, name or title (frames: ' + frames.map(describeFrame).join(', ') + ')');
  return { tabId: id, frameIds: [hit.frameId] };
}

async function read(id, op, options = {}) {
  if (!http((await webTab(id)).url)) throw Error('This operation requires an HTTP(S) tab');
  const { frame: wanted, ...rest } = options;
  const [frame] = await api.scripting.executeScript({ target: await frameTarget(id, wanted), injectImmediately: true, func: pageOperation, args: [op, rest] });
  if (!frame?.result) throw Error(frame?.error?.message ?? 'Page did not return data');
  if (frame.result.__error) throw Error(frame.result.__error);
  const result = frame.result;
  if (op !== 'html') return result;
  const status = responses.get(id);
  if (status && status.url === result.url) result.status = status.status;
  result.challenge ||= result.status === 403 || challenge(result.html);
  return result;
}

async function navigate(id, url) {
  const before = await api.tabs.get(id);
  const withoutHash = value => value.split('#', 1)[0];
  if (before.status === 'complete' && before.url !== url && withoutHash(before.url ?? '') === withoutHash(url)) {
    const tab = await api.tabs.update(id, { url });
    return { tabId: id, url: tab.url, title: tab.title, status: null, loaded: true, challenge: false };
  }
  let onUpdate, onRemove, timer;
  try {
    const loaded = new Promise((resolve, reject) => {
      onUpdate = (tabId, change, tab) => {
        // A new tab's own about:blank can finish after we start listening (Firefox): that is not the page asked for.
        if (tabId === id && change.status === 'complete' && (tab.url !== 'about:blank' || url === 'about:blank')) resolve(tab);
      };
      onRemove = tabId => { if (tabId === id) reject(Error('Tab closed during navigation')); };
      api.tabs.onUpdated.addListener(onUpdate);
      api.tabs.onRemoved.addListener(onRemove);
      timer = setTimeout(() => reject(Error('Navigation timed out')), 25000);
    });
    await Promise.all([api.tabs.update(id, { url }), loaded]);
    const tab = await api.tabs.get(id);
    const page = http(tab.url) ? await read(id, 'html').catch(() => null) : null;
    const status = page?.status ?? responses.get(id)?.status ?? null;
    return { tabId: id, url: tab.url, title: tab.title, loaded: true, status,
      challenge: page?.challenge ?? (status === 403) };
  } finally {
    clearTimeout(timer);
    api.tabs.onUpdated.removeListener(onUpdate);
    api.tabs.onRemoved.removeListener(onRemove);
  }
}

// A click often starts a navigation that has not happened yet when click() returns, so answering at once reported the OLD page.
// Watch for the page request, which leaves at once (the tab only reports "loading" when the response arrives, which can take seconds),
// then wait for the load to finish and answer with where the tab is then.
async function clickAndSettle(id, options) {
  let loading = false, loaded;
  const finished = new Promise(resolve => { loaded = resolve; });
  const onUpdate = (tabId, change) => {
    if (tabId !== id) return;
    if (change.status === 'loading') loading = true;
    if (change.status === 'complete' && loading) loaded();
  };
  const onRequest = () => { loading = true; };
  api.tabs.onUpdated.addListener(onUpdate);
  api.webRequest.onBeforeRequest.addListener(onRequest, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'], tabId: id });
  try {
    const result = await read(id, 'click', options);
    for (let waited = 0; waited < 600 && !loading; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
    let timer;
    if (loading) await Promise.race([finished, new Promise(resolve => { timer = setTimeout(resolve, 15000); })]);
    clearTimeout(timer);
    const tab = await api.tabs.get(id).catch(() => null);          // the click may have closed the tab
    return tab ? { ...result, url: tab.url, title: tab.title, navigated: loading || tab.url !== result.url } : { ...result, closed: true };
  } finally {
    api.tabs.onUpdated.removeListener(onUpdate);
    api.webRequest.onBeforeRequest.removeListener(onRequest);
  }
}

// Binary responses (PDF, images, zip) come back as base64 in `base64`, with empty `text`.
async function readBody(response) {
  const type = (response.headers.get('content-type') ?? '').toLowerCase();
  if (/^(text\/|application\/(json|xml|xhtml|javascript))|\+(json|xml)/.test(type) || !type) return { text: await response.text() };
  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { text: '', base64: btoa(binary) };
}

async function fetchPage(url) {
  const response = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(25000) });
  const { text, base64 } = await readBody(response);
  return { url: response.url, status: response.status, contentType: response.headers.get('content-type') ?? '',
    text, ...(base64 ? { base64 } : {}), challenge: response.status === 403 || response.headers.get('cf-mitigated') === 'challenge' || challenge(text) };
}

async function fetchInTab(url) {
  const response = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(25000) });
  const type = (response.headers.get('content-type') ?? '').toLowerCase();
  let text = '', base64;
  if (/^(text\/|application\/(json|xml|xhtml|javascript))|\+(json|xml)/.test(type) || !type) text = await response.text();
  else {
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    base64 = btoa(binary);
  }
  return { url: response.url, status: response.status, contentType: response.headers.get('content-type') ?? '',
    text, ...(base64 ? { base64 } : {}), challenge: response.headers.get('cf-mitigated') === 'challenge' };
}

function extractLinks(text, url) {
  // MV3 workers have no DOM. The matching tab can parse a template without inserting it.
  return api.tabs.query({}).then(tabs => tabs.find(tab => http(tab.url) && new URL(tab.url).origin === new URL(url).origin))
    .then(async tab => {
      if (!tab) return [];
      const [frame] = await api.scripting.executeScript({ target: { tabId: tab.id }, args: [text, url], func: (html, base) => {
        const template = document.createElement('template');
        template.innerHTML = html;
        try { base = new URL(template.content.querySelector('base[href]')?.getAttribute('href') ?? base, base).href; } catch {}
        return [...template.content.querySelectorAll('a[href]')].flatMap(a => {
          try {
            return [{ url: new URL(a.getAttribute('href'), base).href, text: a.textContent.trim(),
              rel: a.getAttribute('rel') ?? '' }];
          } catch { return []; }
        });
      } });
      return frame?.result ?? [];
    });
}

// Playwright-style actions. Runs in the isolated world of the user's real, signed-in tab.
// Selectors: CSS, or  text=Exact label  (falls back to substring).
async function act(op, o) {
  try { return await (async () => {
  const find = (sel, all) => {
    if (typeof sel !== 'string') throw Error('Expected selector');
    if (!sel.startsWith('text=')) return all ? [...document.querySelectorAll(sel)] : document.querySelector(sel);
    const want = sel.slice(5).trim(), own = el => (el.innerText || el.value || el.textContent || '').trim();
    const every = [...document.body.querySelectorAll('*')].filter(el => !['SCRIPT', 'STYLE'].includes(el.tagName));
    const exact = every.filter(el => own(el) === want);
    let found = exact.filter(el => !exact.some(other => other !== el && el.contains(other)));   // deepest element
    if (!found.length) found = every.filter(el => !el.children.length && own(el).includes(want));
    return all ? found : found[0] ?? null;
  };
  const visible = el => { const b = el.getBoundingClientRect(), c = getComputedStyle(el); return b.width > 0 && b.height > 0 && c.visibility !== 'hidden' && c.display !== 'none'; };
  const need = sel => find(sel) ?? (() => { throw Error('No element matches ' + sel); })();
  const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  if (op === 'state') {
    const nav = performance.getEntriesByType('navigation')[0];
    return { url: location.href, title: document.title, readyState: document.readyState, httpStatus: nav?.responseStatus || null,
      loadMs: nav ? Math.round(nav.loadEventEnd) || null : null, resources: performance.getEntriesByType('resource').length, textLength: document.body?.innerText.length ?? 0 };
  }
  if (op === 'wait' && o.idle) {
    // "Done rendering": load complete AND no DOM change AND no new network request for quietMs (default 400), optional text conditions too.
    const quiet = o.quietMs ?? 400, deadline = performance.now() + (o.timeoutMs ?? 20000), started = performance.now();
    let last = performance.now(), seen = performance.getEntriesByType('resource').length, mutations = 0;
    const watcher = new MutationObserver(list => { mutations += list.length; last = performance.now(); });
    watcher.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    try {
      for (;;) {
        const now = performance.now(), count = performance.getEntriesByType('resource').length;
        if (count !== seen) { seen = count; last = now; }
        const text = document.body?.innerText ?? '';
        const textOk = (!o.text || text.includes(o.text)) && (!o.textGone || !text.includes(o.textGone));
        if (document.readyState === 'complete' && textOk && now - last >= quiet) return { ok: true, waitedMs: Math.round(now - started), mutations, readyState: document.readyState, url: location.href };
        if (now > deadline) throw Error('Page never went idle (readyState ' + document.readyState + ', ' + (textOk ? 'still changing' : 'text condition unmet') + ')');
        await sleep(50);
      }
    } finally { watcher.disconnect(); }
  }
  if (op === 'wait') {
    const deadline = performance.now() + (o.timeoutMs ?? 15000), state = o.state ?? 'visible';
    for (;;) {
      const el = o.selector ? find(o.selector) : null;
      const ok = o.selector ? (state === 'attached' ? el : state === 'detached' ? !el : state === 'hidden' ? !el || !visible(el) : el && visible(el))
        : o.textGone ? !document.body.innerText.includes(o.textGone) : o.text ? document.body.innerText.includes(o.text) : true;
      if (ok) return { ok: true, url: location.href };
      if (performance.now() > deadline) throw Error('Timed out waiting for ' + (o.selector ?? o.text ?? o.textGone));
      await sleep(50);
    }
  }
  if (op === 'query') {
    const els = find(o.selector, true);
    return { count: els.length, items: els.slice(0, o.limit ?? 50).map(el => ({ tag: el.tagName.toLowerCase(), text: (el.innerText || el.textContent || '').trim().slice(0, 200),
      value: el.value ?? undefined, href: el.href ?? undefined, id: el.id || undefined, name: el.getAttribute('name') ?? undefined, visible: visible(el) })) };
  }
  if (op === 'text') return { text: need(o.selector)[o.raw ? 'textContent' : 'innerText'] };
  if (op === 'attr') return { value: need(o.selector).getAttribute(o.name) };
  if (op === 'fill') {
    const el = need(o.selector); el.focus();
    if (el.closest('.xterm')) {   // web terminals (xterm.js: AWS Session Manager, cloud shells) read typed input, not the hidden box's value
      for (const [i, line] of String(o.value).split(/\r\n|\r|\n/).entries()) {
        if (i) for (const type of ['keydown', 'keyup']) el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        el.value = '';
        if (line && !document.execCommand('insertText', false, line)) throw Error('This terminal refused the text');
      }
      return { ok: true, typed: true, terminal: true };
    }
    if (el.isContentEditable) {   // rich-text boxes (chat sites, editors) have no value setter: replace their content as typed text, which their editors observe
      const selection = getSelection(), range = document.createRange();
      range.selectNodeContents(el); selection.removeAllRanges(); selection.addRange(range);
      if (!document.execCommand('insertText', false, String(o.value))) throw Error('This editor refused the text');
      return { ok: true, typed: true, text: (el.innerText || '').slice(0, 80) };
    }
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    (Object.getOwnPropertyDescriptor(proto, 'value')?.set ?? ((v) => { el.value = v; })).call(el, String(o.value));
    fire(el, 'input'); fire(el, 'change'); return { ok: true };
  }
  if (op === 'select') {
    const el = need(o.selector), opt = [...el.options].find(x => x.value === o.value || x.text.trim() === o.value);
    if (!opt) throw Error('No option ' + o.value);
    el.value = opt.value; fire(el, 'input'); fire(el, 'change'); return { ok: true, value: el.value };
  }
  if (op === 'check') { const el = need(o.selector), want = o.checked !== false; if (el.checked !== want) el.click(); return { ok: true, checked: el.checked }; }
  if (op === 'press') {
    const el = o.selector ? need(o.selector) : document.activeElement ?? document.body; el.focus?.();
    // "Enter", "a", "Control+C", "Shift+Tab". Pages that read keyCode (terminals, older widgets) ignore an event without it.
    const parts = o.key.length > 1 ? o.key.split('+') : [o.key], key = parts.pop() || '+', mods = parts.map(m => m.toLowerCase());
    const codes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ' ': 32, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34 };
    const keyCode = codes[key] ?? (/^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0);
    const init = { key, code: /^[a-z]$/i.test(key) ? 'Key' + key.toUpperCase() : key === ' ' ? 'Space' : key, keyCode, which: keyCode, bubbles: true, cancelable: true,
      ctrlKey: mods.includes('control') || mods.includes('ctrl'), shiftKey: mods.includes('shift'), altKey: mods.includes('alt'), metaKey: mods.includes('meta') };
    const unhandled = el.dispatchEvent(new KeyboardEvent('keydown', init));   // as a real browser: a handled keydown has no keypress and no submit
    if (unhandled) el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    if (unhandled && key === 'Enter') { const f = el.form; if (f) (f.requestSubmit ? f.requestSubmit() : f.submit()); }
    return { ok: true };
  }
  if (op === 'postback') {
    // ASP.NET __doPostBack download/navigation, replayed with the tab's own session. Playwright cannot do this against a human's open tab.
    const form = document.querySelector(o.form ?? 'form'); if (!form) throw Error('No form');
    const data = new FormData(form);
    data.set('__EVENTTARGET', o.target ?? ''); data.set('__EVENTARGUMENT', o.argument ?? '');
    for (const [k, v] of Object.entries(o.fields ?? {})) data.set(k, v);
    const r = await fetch(form.action || location.href, { method: 'POST', body: new URLSearchParams(data), credentials: 'include' });
    const type = r.headers.get('content-type') ?? '', bytes = new Uint8Array(await r.arrayBuffer());
    const named = /filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(r.headers.get('content-disposition') ?? '');
    const out = { url: r.url, status: r.status, contentType: type, filename: named ? decodeURIComponent(named[1]) : undefined, size: bytes.length };
    if (/^(text\/|application\/(json|xml))/i.test(type)) return { ...out, text: new TextDecoder().decode(bytes) };
    let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { ...out, text: '', base64: btoa(bin) };
  }
  throw Error('Unknown action');
  })(); } catch (error) { return { __error: error.message }; }
}

const ACTIONS = ['state', 'wait', 'query', 'text', 'attr', 'fill', 'select', 'check', 'press', 'postback'];

async function dispatch(message) {
  const { op, tabId: id, url } = message;
  if (op === 'status') return status();
  if (op === 'tabs') return { tabs: (await api.tabs.query({})).filter(tab => http(tab.url))
    .map(({ id, url, title }) => ({ id, url, title })) };
  if (op === 'html') {
    const { waitFor, settleMs } = message;
    if (!Number.isSafeInteger(settleMs) || settleMs < 0 || settleMs > 15000) throw Error('settleMs must be 0–15000');
    return read(id, 'html', { waitFor, settleMs });
  }
  if (op === 'links') return read(id, 'links');
  // frames: what `frame` can name (a part of any of these), for a page whose frames are not obvious.
  if (op === 'frames') { if (!http((await webTab(id)).url)) throw Error('This operation requires an HTTP(S) tab'); return { tabId: id, frames: await listFrames(id) }; }
  // show: make the tab the one on screen in its window (a page that is out of sight may not draw, or act on a click).
  // maximize: the same, with the window maximized. Both are only ever done when asked for.
  if (op === 'show' || op === 'maximize') {
    const tab = await api.tabs.update(id, { active: true });
    let { state } = await api.windows.get(tab.windowId);
    const want = op === 'maximize' ? 'maximized' : state === 'minimized' ? 'normal' : null;
    if (want && want !== state) ({ state } = await api.windows.update(tab.windowId, { state: want }));
    return { tabId: id, active: true, window: state };
  }
  if (op === 'click') {
    let { selector, text, frame } = message;
    if (selector?.startsWith('text=')) { text = selector.slice(5).trim(); selector = undefined; }
    if (typeof selector !== 'string' && typeof text !== 'string') throw Error('Expected selector or text');
    return clickAndSettle(id, { selector, text, frame });
  }
  // EVAL-BEGIN (stripped from the build when LMBRIDGE_EVAL=0, e.g. relay / store builds)
  if (op === 'eval') {
    if (typeof message.expr !== 'string') throw Error('Expected expr');
    if (!http((await api.tabs.get(id)).url)) throw Error('Expected an HTTP(S) tab');
    const [frame] = await api.scripting.executeScript({
      target: { tabId: id }, world: 'MAIN', args: [message.expr],
      func: async expr => {
        try { return { value: (await (0, eval)(expr)) ?? null, url: location.href }; }
        catch (error) { return { error: error.message }; }
      },
    });
    if (!frame?.result || frame.result.error) throw Error(frame?.result?.error ?? 'Page evaluation failed');
    return frame.result;
  }
  // EVAL-END
  if (ACTIONS.includes(op)) {
    if (!http((await webTab(id)).url)) throw Error('Expected an HTTP(S) tab');
    const { op: _o, tabId: _t, ...options } = message;
    // ISOLATED world (the default): the page cannot tamper with our helpers, and store review is simpler. Only `eval` uses MAIN.
    const { frame: wanted, ...rest } = options;
    const run = async () => api.scripting.executeScript({ target: await frameTarget(id, wanted), args: [op, rest], func: act, injectImmediately: true });
    let frames;
    for (let attempt = 1; ; attempt++) {
      try { frames = await run(); break; }
      catch (error) {   // only reading and waiting are repeated: the page navigated away under them
        if (attempt >= 3 || !['wait', 'state', 'query', 'text', 'attr'].includes(op) || !/Frame with ID 0 was removed|frame was removed/i.test(error.message)) throw error;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
    }
    const [frame] = frames;
    if (!frame?.result || frame.result.__error) throw Error(frame?.result?.__error ?? frame?.error?.message ?? 'Action failed');
    return frame.result;
  }
  if (op === 'close') { await api.tabs.remove(id); return { tabId: id }; }
  if (op === 'new') {
    const tab = await api.tabs.create({ url: 'about:blank' });
    return navigate(tab.id, url);
  }
  if (op === 'goto') return navigate(id, url);
  if (op === 'fetch') {
    const target = new URL(url);
    if (!http(target.href)) throw Error('Expected HTTP(S)');
    const chosen = id === undefined ? null : await api.tabs.get(id);
    const matching = [chosen, ...await api.tabs.query({})]
      .find(tab => http(tab?.url) && new URL(tab.url).origin === target.origin);
    let result;
    if (matching) {
      const [frame] = await api.scripting.executeScript({
        target: { tabId: matching.id }, func: fetchInTab, args: [url],
      });
      if (!frame?.result) throw Error(frame?.error?.message ?? 'Fetch failed');
      result = frame.result;
    } else result = await fetchPage(url);
    result.challenge ||= result.status === 403 || challenge(result.text);
    if (message.captureLinks && result.contentType.toLowerCase().includes('html')) {
      result.links = await extractLinks(result.text, result.url);
    }
    return result;
  }
  throw Error('Unknown operation');
}

function status() {
  return { mode: 'simple', connected: Boolean(ready), connecting: Boolean(connection && !ready),
    enabled, port: ready ? Number(new URL(ready.url).port) : null, error: connectionError };
}

function badge() {
  void api.action.setBadgeText({ text: ready ? 'ON' : '' });
}

function connect() {
  if (connection || !enabled) return;
  connectionError = undefined;
  const current = openTransport(api.runtime, 'dev.lmbridge.simple');
  connection = current;
  current.onMessage(message => {
    if (connection !== current) return;
    if (message.event === 'ready') {
      ready = message;
      badge();
      return;
    }
    const perform = async () => {
      if (connection !== current) return;
      try {
        const result = await dispatch(message);
        if (connection === current) current.send({ id: message.id, ok: true, ...result });
      } catch (error) {
        if (connection === current) current.send({ id: message.id, ok: false, status: 400, error: error.message });
      }
    };
    if (['goto', 'new', 'fetch'].includes(message.op)) navigationQueue = navigationQueue.then(perform);
    else void perform();
  });
  current.onDisconnect(error => {
    if (connection !== current) return;
    connection = ready = undefined;
    connectionError = error ?? 'Native host disconnected';
    badge();
  });
}

async function initialize() {
  enabled = (await api.storage.local.get({ enabled: true })).enabled;
  connect();
}
const initialized = initialize();
api.runtime.onStartup.addListener(() => void initialized.then(connect));
api.runtime.onInstalled.addListener(() => void initialized.then(connect));
// Relay mode: a control page (lmctl.ai) drives this extension through relay-content.js. Only the content script that the
// manifest injects on the control origins can reach this, and the sender's origin is checked again here.
const controlPages = (api.runtime.getManifest().content_scripts ?? []).flatMap(entry => entry.matches).map(match => { const url = new URL(match.replace(/\*$/, '')); return { origin: url.origin, prefix: url.pathname }; });
const isControlPage = href => { try { const url = new URL(href); return controlPages.some(page => url.origin === page.origin && url.pathname.startsWith(page.prefix)); } catch { return false; } };
api.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message?.lmbridgeRelay || sender.id !== api.runtime.id || !sender.tab || !isControlPage(sender.url)) return false;
  const run = () => dispatch(message.message ?? {}).then(result => ({ ok: true, ...result }), error => ({ ok: false, status: 400, error: error.message }));
  const queued = ['goto', 'new', 'fetch'].includes(message.message?.op);
  const answer = queued ? (navigationQueue = navigationQueue.then(run)) : run();
  void answer.then(respond);
  return true;
});
api.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== api.runtime.id || sender.url !== api.runtime.getURL('popup.html')) return false;
  void initialized.then(async () => {
    if (typeof message.enabled === 'boolean') {
      enabled = message.enabled;
      await api.storage.local.set({ enabled });
      if (enabled) connect();
      else {
        const old = connection;
        connection = ready = connectionError = undefined;
        old?.close();
        badge();
      }
    }
    respond(status());
  });
  return true;
});
