// Runs in the granted tab's top frame in the isolated scripting world.
export async function readPage(origin, operation, destination, options = {}) {
  if (window !== window.top || !['http:', 'https:'].includes(location.protocol) || location.origin !== origin) return { error: 'Tab left its granted origin' };
  if (options.marker && (globalThis.__lmbridgeDocument !== options.marker || location.href !== options.href)) {
    return { error: 'The granted document changed' };
  }
  // Reserve the native reply envelope. Zero disables the optional operator limit.
  const wireLimit = options.marker ? 64 * 1024 * 1024 - 1024 : Infinity;
  const limit = Math.min(options.maxBytes || Infinity, wireLimit);
  const encoder = new TextEncoder();
  let remaining = limit;
  const tooLarge = () => { throw new RangeError('Page exceeds the configured or native reply size'); };
  function charge(value) {
    if (value.length > remaining) tooLarge();
    for (let i = 0; i < value.length; i += 8192) {
      remaining -= encoder.encode(JSON.stringify(value.slice(i, i + 8192))).length - 2;
      if (remaining < 0) tooLarge();
    }
    return value;
  }
  function collector() {
    const blocks = [];
    let fragments = [], length = 0;
    function flush() {
      if (fragments.length) blocks.push(fragments.join(''));
      fragments = [];
      length = 0;
    }
    return {
      add(value) {
        if (!value) return;
        fragments.push(charge(value));
        length += value.length;
        if (length >= 32768) flush();
      },
      finish() { flush(); return blocks.join(''); },
    };
  }
  function boundedText(root, length) {
    if (!root) return '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let text = '', previous;
    for (let node; text.length < length && (node = walker.nextNode());) {
      const parent = node.parentElement;
      if (parent?.closest('style,script,template') ||
          (parent?.checkVisibility && !parent.checkVisibility({ visibilityProperty: true }) &&
           getComputedStyle(parent).display !== 'contents')) continue;
      if (previous && previous !== parent) text += ' ';
      text += node.substringData(0, length - text.length);
      previous = parent;
    }
    return text;
  }
  // Bound DOM-derived strings before asking the browser to flatten a subtree.
  function checkTextSize(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let length = 0;
    for (let node; (node = walker.nextNode());) {
      length += node.length;
      if (length > remaining) tooLarge();
    }
  }
  try {
    const challenge = /datadome captcha|access is temporarily restricted|verify (that )?you are human|checking your browser|captcha-delivery\.com|cf-chl-|challenges\.cloudflare\.com|hcaptcha\.com\/(?:captcha|1\/api)|g-recaptcha/i;
    const navigationStatus = performance.getEntriesByType('navigation')[0]?.responseStatus;
    if (navigationStatus === 403) return { pause: 'Possible access challenge on the granted page (HTTP 403)' };
    const titleElement = document.querySelector('title');
    if (titleElement) checkTextSize(titleElement);
    if (challenge.test(document.title + '\n' + boundedText(document.body, 16384)) ||
        document.querySelector('iframe[src*="captcha"], iframe[title*="captcha" i], .g-recaptcha, .h-captcha, .cf-turnstile')) {
      return { pause: `Possible access challenge on the granted page${navigationStatus ? ' (HTTP ' + navigationStatus + ')' : ''}` };
    }

    function anchorURL(anchor, base = document.baseURI) {
      const href = anchor.getAttribute('href');
      if (href.length > remaining) tooLarge();
      try {
        const url = new URL(href, base);
        if (url.username || url.password) return null;
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        return url;
      } catch { return null; }
    }

    function linkList(doc, base, visibleOnly) {
      // A fetched document has no layout. Resolve its anchors against its response URL (and HTML base).
      const baseHref = doc.querySelector('base[href]')?.getAttribute('href');
      let effectiveBase = base;
      if (baseHref && baseHref.length > remaining) tooLarge();
      if (baseHref) try { effectiveBase = new URL(baseHref, base).href; } catch {}
      const links = [];
      const walker = document.createTreeWalker(doc, NodeFilter.SHOW_ELEMENT);
      for (let anchor; (anchor = walker.nextNode());) {
        if (!anchor.matches('a[href]')) continue;
        if (visibleOnly && !anchor.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        const url = anchorURL(anchor, effectiveBase);
        if (!url) continue;
        remaining -= 64;
        if (remaining < 0) tooLarge();
        checkTextSize(anchor);
        links.push({
          url: charge(url.href), eligible: url.origin === origin,
          text: charge((anchor.innerText || anchor.textContent || '').trim()),
          rel: charge(anchor.getAttribute('rel') ?? ''),
        });
      }
      return links;
    }
    if (operation === 'links') {
      return { url: charge(location.href), links: linkList(document, location.href, options.visibleOnly) };
    }
    if (operation === 'html') {
      const doctype = document.doctype ? new XMLSerializer().serializeToString(document.doctype) + '\n' : '';
      // Serialize one shallow tag or character-data slice at a time. Use the
      // browser serializer for attribute quoting, void elements and raw-text tags.
      const inert = document.implementation.createHTMLDocument('');
      const html = collector();
      html.add(doctype);
      const stack = [];
      let node = document.documentElement;
      while (node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          let attributes = 0;
          for (const attr of node.attributes) {
            attributes += attr.name.length + attr.value.length + 4;
            if (attributes > remaining) tooLarge();
          }
          const shell = inert.importNode(node, false).outerHTML;
          const closeAt = shell.lastIndexOf('</');
          const hasClose = closeAt > shell.indexOf('>');
          html.add(hasClose ? shell.slice(0, closeAt) : shell);
          const child = (node.content instanceof DocumentFragment ? node.content : node).firstChild;
          if (child) {
            stack.push([node.nextSibling, hasClose ? shell.slice(closeAt) : '']);
            node = child;
            continue;
          }
          if (hasClose) html.add(shell.slice(closeAt));
        } else if (node.nodeType === Node.TEXT_NODE) {
          if (node.length > remaining) tooLarge();
          const raw = node.parentElement?.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
            /^(SCRIPT|STYLE|XMP|IFRAME|NOEMBED|NOFRAMES|PLAINTEXT|NOSCRIPT)$/.test(node.parentElement.tagName);
          for (let pos = 0; pos < node.length; pos += 8192) {
            let part = node.substringData(pos, 8192);
            if (!raw) part = part.replaceAll('&', '&amp;').replaceAll('\u00a0', '&nbsp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
            html.add(part);
          }
        } else {
          if (node.length > remaining) tooLarge();
          html.add(new XMLSerializer().serializeToString(node));
        }
        node = stack.length ? node.nextSibling : null;
        while (!node && stack.length) {
          const [next, close] = stack.pop();
          html.add(close);
          node = stack.length ? next : null;
        }
      }
      return { url: charge(location.href), title: charge(document.title), html: html.finish(), text: charge(boundedText(document.body, 65536)) };
    }
    if (operation === 'inspect') return { url: charge(location.href), title: charge(document.title) };
    const target = new URL(destination);
    if (target.origin !== origin || target.username || target.password) {
      return { error: 'Fetch must stay in the granted tab origin' };
    }
    if (options.linkedOnly && !linkList(document, location.href, true).some(link => {
      const url = new URL(link.url);
      url.hash = '';
      return link.eligible && url.href === destination;
    })) {
      return { error: 'URL is not a same-origin link on the granted page' };
    }
    if (operation === 'navigate') {
      location.assign(target.href);
      return { url: destination };
    }
    if (operation === 'goto') return { url: destination };

    const response = await fetch(destination, {
      credentials: 'same-origin', mode: 'same-origin', redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    if (response.type === 'opaqueredirect' || response.redirected) return { pause: 'Fetch returned a redirect. Review it in your browser' };
    if (response.status === 403) return { pause: `Fetch returned HTTP ${response.status}` };
    if (response.headers.get('cf-mitigated') === 'challenge') {
      await response.body?.cancel();
      return { pause: `Fetch returned a challenge header (HTTP ${response.status})` };
    }
    const contentType = response.headers.get('content-type') ?? '';
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    const body = collector();
    let tail = '';
    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const part = decoder.decode(value, { stream: true });
          if (challenge.test(tail + part)) {
            await reader.cancel();
            return { pause: 'Fetch returned a possible access challenge (HTTP ' + response.status + ')' };
          }
          tail = (tail + part).slice(-128);
          body.add(part);
        }
        body.add(decoder.decode());
      } catch (error) {
        await reader.cancel();
        throw error;
      }
    }

    const text = body.finish();
    let links;
    if (options.captureLinks && contentType.toLowerCase().includes('html')) {
      const template = document.createElement('template');
      template.innerHTML = text;
      links = linkList(template.content, response.url, false);
    }
    return { url: charge(response.url), status: response.status, contentType: charge(contentType), text, links };
  } catch (error) {
    if (error instanceof RangeError) return { error: error.message, status: 413 };
    throw error;
  }
}
