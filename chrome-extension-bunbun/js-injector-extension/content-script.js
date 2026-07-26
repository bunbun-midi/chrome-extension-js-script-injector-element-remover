// content-script.js — runs in the ISOLATED world on every page/frame at document_start.
// Responsibilities:
//  1. Relay window.postMessage bridge requests from MAIN-world scripts to the
//     background service worker, so those scripts can fetch() without hitting CORS.
//  2. Provide an `extFetch` helper for ISOLATED-world scripts (direct chrome.runtime access).
//  3. Auto-run any saved scripts whose autoRunDomains match this page's hostname.
//  4. Listen for custom per-script keyboard shortcuts and run the matching script.

(function () {
  const hostname = location.hostname;

  // ---- 1. MAIN-world fetch bridge relay ----
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || !e.data.__extBridgeRequest) return;
    const { __extBridgeRequest: id, url, opts } = e.data;
    chrome.runtime.sendMessage({ type: 'FETCH_PROXY', url, options: opts }, (resp) => {
      if (chrome.runtime.lastError) {
        window.postMessage({ __extBridgeResponse: id, error: chrome.runtime.lastError.message }, '*');
        return;
      }
      if (!resp || !resp.ok) {
        window.postMessage({ __extBridgeResponse: id, error: (resp && resp.error) || 'fetch failed' }, '*');
        return;
      }
      window.postMessage({ __extBridgeResponse: id, result: resp.result }, '*');
    });
  });

  // ---- 2. extFetch helper for ISOLATED-world scripts ----
  async function extFetch(url, opts) {
    const resp = await chrome.runtime.sendMessage({ type: 'FETCH_PROXY', url, options: opts || {} });
    if (!resp || !resp.ok) throw new Error((resp && resp.error) || 'fetch failed');
    const r = resp.result;
    return {
      ok: r.ok,
      status: r.status,
      statusText: r.statusText,
      headers: r.headers,
      json: async () => (r.body.__json ? r.body.value : JSON.parse(r.body.value)),
      text: async () => (r.body.__json ? JSON.stringify(r.body.value) : r.body.value),
    };
  }

  function runIsolatedCode(code) {
    try {
      // eslint-disable-next-line no-new-func
      const fn = new Function('extFetch', 'console', code);
      fn(extFetch, console);
    } catch (err) {
      console.error('[Script Injector] error running script:', err);
    }
  }

  // Let the background worker ask us to eval code in this isolated world
  // (used so ISOLATED-world scripts get the extFetch helper).
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'RUN_ISOLATED_CODE') {
      runIsolatedCode(msg.code);
      sendResponse({ ok: true });
    }
  });

  // ---- 3. Auto-run scripts for this domain ----
  function domainMatches(pattern, host) {
    if (pattern === host) return true;
    if (pattern.startsWith('*.')) {
      const base = pattern.slice(2);
      return host === base || host.endsWith('.' + base);
    }
    return false;
  }

  async function runAutoScripts() {
    try {
      const data = await chrome.storage.local.get('scripts');
      const scripts = data.scripts || {};
      const toRun = Object.values(scripts).filter(
        (s) => Array.isArray(s.autoRunDomains) && s.autoRunDomains.some((d) => domainMatches(d, hostname))
      );
      for (const script of toRun) {
        if (script.world === 'MAIN') {
          chrome.runtime.sendMessage({ type: 'RUN_SCRIPT', scriptId: script.id });
        } else {
          runIsolatedCode(script.code);
          chrome.runtime.sendMessage({ type: 'RUN_SCRIPT', scriptId: script.id, _historyOnly: true });
        }
      }
    } catch (err) {
      // storage may not be ready in rare edge cases; fail silently
    }
  }
  runAutoScripts();

  // ---- 4. Custom keyboard shortcuts ----
  function comboFromEvent(e) {
    return {
      key: e.key.length === 1 ? e.key.toLowerCase() : e.key,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
    };
  }

  function comboMatches(a, b) {
    if (!a || !b) return false;
    return (
      a.key === b.key &&
      !!a.ctrlKey === !!b.ctrlKey &&
      !!a.shiftKey === !!b.shiftKey &&
      !!a.altKey === !!b.altKey &&
      !!a.metaKey === !!b.metaKey
    );
  }

  document.addEventListener(
    'keydown',
    async (e) => {
      // ignore bare modifier presses / typing in inputs unless a modifier is held
      const isEditable =
        e.target &&
        (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable);
      if (isEditable && !(e.ctrlKey || e.metaKey || e.altKey)) return;

      const combo = comboFromEvent(e);
      // require at least one modifier so normal typing is never hijacked
      if (!(combo.ctrlKey || combo.metaKey || combo.altKey)) return;

      const data = await chrome.storage.local.get(['scripts', 'removerHotkey']);
      const scripts = data.scripts || {};
      const match = Object.values(scripts).find(
        (s) =>
          s.shortcut &&
          comboMatches(s.shortcut, combo) &&
          (!s.shortcutDomain || domainMatches(s.shortcutDomain, hostname))
      );
      if (match) {
        e.preventDefault();
        e.stopPropagation();
        chrome.runtime.sendMessage({ type: 'RUN_SCRIPT', scriptId: match.id });
        return;
      }

      if (data.removerHotkey && comboMatches(data.removerHotkey, combo)) {
        e.preventDefault();
        e.stopPropagation();
        runRemoverForThisDomain();
      }
    },
    true
  );
  // ---- 5. Element Remover: recursive deletion by CSS selector list ----

  function normalizeSelectorEntry(raw) {
    const s = raw.trim();
    if (!s) return null;
    // A bare word (letters/digits/-/_ only) is treated as a class name.
    if (/^[a-zA-Z0-9_-]+$/.test(s)) return '.' + s;
    return s;
  }

  function removeMatchingElements(rawSelectors) {
    const selectors = (rawSelectors || [])
      .map(normalizeSelectorEntry)
      .filter(Boolean);
    if (!selectors.length) return 0;
    const combined = selectors.join(', ');
    let removed = 0;

    function processRoot(root) {
      let matches;
      try {
        matches = root.querySelectorAll(combined);
      } catch (err) {
        return; // invalid selector in the list — skip rather than throw
      }
      matches.forEach((el) => {
        el.remove();
        removed++;
      });
      // Recurse into any open shadow roots still present under this root,
      // so nested web components get traversed too.
      root.querySelectorAll('*').forEach((el) => {
        if (el.shadowRoot) processRoot(el.shadowRoot);
      });
    }

    processRoot(document);
    return removed;
  }

  async function runRemoverForThisDomain() {
    const data = await chrome.storage.local.get('removerConfigs');
    const configs = data.removerConfigs || {};
    const config = configs[hostname];
    if (!config || !config.selectors || !config.selectors.length) return 0;
    return removeMatchingElements(config.selectors);
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'RUN_ELEMENT_REMOVER') {
      const removed = removeMatchingElements(msg.selectors);
      sendResponse({ ok: true, removed });
      return true;
    }
  });
})();
