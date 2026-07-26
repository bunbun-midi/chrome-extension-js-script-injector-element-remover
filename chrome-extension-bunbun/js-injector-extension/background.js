// background.js — service worker
// Handles: storage CRUD, running scripts in tabs, keyboard commands,
// and a fetch proxy that lets injected scripts bypass page-level CORS
// (extension-context fetches are not subject to the page's CORS policy
// as long as host_permissions covers the target origin).

const SCRIPTS_KEY = 'scripts';
const HISTORY_KEY = 'history';
const MAX_HISTORY_PER_DOMAIN = 50;

// ---------- storage helpers ----------

async function getScripts() {
  const data = await chrome.storage.local.get(SCRIPTS_KEY);
  return data[SCRIPTS_KEY] || {};
}

async function saveScripts(scripts) {
  await chrome.storage.local.set({ [SCRIPTS_KEY]: scripts });
}

async function getHistory() {
  const data = await chrome.storage.local.get(HISTORY_KEY);
  return data[HISTORY_KEY] || {};
}

async function saveHistory(history) {
  await chrome.storage.local.set({ [HISTORY_KEY]: history });
}

async function addHistoryEntry(domain, scriptId) {
  if (!domain) return;
  const history = await getHistory();
  const list = history[domain] || [];
  const filtered = list.filter((e) => e.scriptId !== scriptId);
  filtered.unshift({ scriptId, timestamp: Date.now() });
  history[domain] = filtered.slice(0, MAX_HISTORY_PER_DOMAIN);
  await saveHistory(history);
}

function domainFromUrl(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

// ---------- script execution ----------

// This function is injected into the page. It optionally installs a
// window.extFetch bridge (for MAIN-world scripts) and then evaluates
// the user's code.
function mainWorldRunner(code, needsBridge) {
  if (needsBridge && !window.__extFetchInstalled) {
    window.__extFetchInstalled = true;
    window.extFetch = function (url, opts) {
      return new Promise((resolve, reject) => {
        const id = 'extfetch_' + Math.random().toString(36).slice(2);
        function handler(e) {
          if (e.source !== window || !e.data || e.data.__extBridgeResponse !== id) return;
          window.removeEventListener('message', handler);
          if (e.data.error) reject(new Error(e.data.error));
          else resolve(e.data.result);
        }
        window.addEventListener('message', handler);
        window.postMessage({ __extBridgeRequest: id, url, opts: opts || {} }, '*');
      });
    };
  }
  try {
    // indirect eval -> runs in global scope of the page
    (0, eval)(code);
  } catch (err) {
    console.error('[Script Injector] error running script:', err);
  }
}

// Given a CSS selector, find that <iframe> in the page's TOP frame and
// return its resolved src URL (the DOM gives us the fully-qualified URL,
// even if the attribute in the HTML was relative).
async function getIframeSrc(tabId, selector) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    world: 'ISOLATED',
    func: (sel) => {
      const el = document.querySelector(sel);
      if (!el || el.tagName !== 'IFRAME') return null;
      return el.src || null; // .src is the browser-resolved absolute URL
    },
    args: [selector],
  });
  return result && result.result;
}

function normalizeUrl(u) {
  try {
    const parsed = new URL(u);
    parsed.hash = '';
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return u;
  }
}

// Match the iframe's src against Chrome's actual frame tree for the tab,
// since a CSS selector only tells us *which element*, not the frameId
// chrome.scripting needs to target that frame's own JS context.
async function resolveIframeFrameId(tabId, selector) {
  const src = await getIframeSrc(tabId, selector);
  if (!src) return { error: `No <iframe> found matching selector "${selector}" on the top-level page.` };

  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  if (!frames) return { error: "Could not read the tab's frames (webNavigation)." };

  const target = normalizeUrl(src);
  let match = frames.find((f) => f.url === src);
  if (!match) match = frames.find((f) => normalizeUrl(f.url) === target);
  if (!match) {
    // Fall back to origin+path match in case of query-string differences.
    try {
      const t = new URL(src);
      match = frames.find((f) => {
        try {
          const fu = new URL(f.url);
          return fu.origin === t.origin && fu.pathname === t.pathname;
        } catch {
          return false;
        }
      });
    } catch {}
  }
  if (!match) {
    return {
      error: `Found the iframe (src: ${src}) but couldn't match it to a loaded frame yet — it may still be loading. Try again in a moment.`,
    };
  }
  return { frameId: match.frameId };
}

async function executeScriptInTab(tabId, frameId, script) {
  let targetFrameId = frameId;

  if (script.iframeSelector) {
    const resolved = await resolveIframeFrameId(tabId, script.iframeSelector);
    if (resolved.error) throw new Error(resolved.error);
    targetFrameId = resolved.frameId;
  }

  const target = { tabId };
  if (typeof targetFrameId === 'number') target.frameIds = [targetFrameId];

  if (script.world === 'MAIN') {
    await chrome.scripting.executeScript({
      target,
      world: 'MAIN',
      func: mainWorldRunner,
      args: [script.code, true],
    });
  } else {
    // ISOLATED world: run through the content script's own message-based
    // eval so the script gets access to the extFetch() CORS-bypass helper.
    await chrome.tabs.sendMessage(
      tabId,
      { type: 'RUN_ISOLATED_CODE', code: script.code },
      targetFrameId != null ? { frameId: targetFrameId } : undefined
    );
  }

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const domain = tab ? domainFromUrl(tab.url) : null;
  if (domain) await addHistoryEntry(domain, script.id);
}

// ---------- fetch proxy (CORS bypass) ----------

async function proxyFetch(url, options = {}) {
  const resp = await fetch(url, options);
  const contentType = resp.headers.get('content-type') || '';
  let body;
  if (contentType.includes('application/json')) {
    body = { __json: true, value: await resp.json() };
  } else {
    body = { __json: false, value: await resp.text() };
  }
  const headers = {};
  resp.headers.forEach((v, k) => (headers[k] = v));
  return {
    ok: resp.ok,
    status: resp.status,
    statusText: resp.statusText,
    headers,
    body,
  };
}

// ---------- message handling ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        case 'GET_SCRIPTS': {
          sendResponse({ ok: true, scripts: await getScripts() });
          break;
        }
        case 'SAVE_SCRIPT': {
          const scripts = await getScripts();
          const s = msg.script;
          if (!s.id) s.id = 'scr_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
          s.updatedAt = Date.now();
          if (!s.createdAt) s.createdAt = s.updatedAt;
          scripts[s.id] = s;
          await saveScripts(scripts);
          sendResponse({ ok: true, script: s });
          break;
        }
        case 'DELETE_SCRIPT': {
          const scripts = await getScripts();
          delete scripts[msg.scriptId];
          await saveScripts(scripts);
          const history = await getHistory();
          for (const domain of Object.keys(history)) {
            history[domain] = history[domain].filter((e) => e.scriptId !== msg.scriptId);
          }
          await saveHistory(history);
          sendResponse({ ok: true });
          break;
        }
        case 'GET_HISTORY_FOR_DOMAIN': {
          const history = await getHistory();
          sendResponse({ ok: true, history: history[msg.domain] || [] });
          break;
        }
        case 'RUN_SCRIPT': {
          const scripts = await getScripts();
          const script = scripts[msg.scriptId];
          if (!script) throw new Error('Script not found');
          let tabId = msg.tabId;
          if (!tabId) {
            const tabFromSender = sender && sender.tab ? sender.tab.id : null;
            if (tabFromSender) {
              tabId = tabFromSender;
            } else {
              const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
              tabId = tab.id;
            }
          }
          if (msg._historyOnly) {
            // Content script already ran this (ISOLATED-world auto-run) — just log it.
            const tab = await chrome.tabs.get(tabId).catch(() => null);
            const domain = tab ? domainFromUrl(tab.url) : null;
            if (domain) await addHistoryEntry(domain, script.id);
          } else {
            await executeScriptInTab(tabId, msg.frameId, script);
          }
          sendResponse({ ok: true });
          break;
        }
        case 'RUN_CODE_ONCE': {
          let tabId = msg.tabId;
          if (!tabId) {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            tabId = tab.id;
          }
          await executeScriptInTab(tabId, undefined, {
            world: msg.world,
            code: msg.code,
            id: null,
            iframeSelector: msg.iframeSelector || null,
          });
          sendResponse({ ok: true });
          break;
        }
        case 'FETCH_PROXY': {
          const result = await proxyFetch(msg.url, msg.options);
          sendResponse({ ok: true, result });
          break;
        }
        case 'GET_ACTIVE_TAB_INFO': {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          sendResponse({ ok: true, tabId: tab.id, url: tab.url, domain: domainFromUrl(tab.url) });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown message type: ' + msg.type });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err.message || String(err) });
    }
  })();
  return true; // keep the message channel open for the async response
});

// ---------- keyboard commands (fixed, from manifest) ----------

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'run-pinned-script') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  const domain = domainFromUrl(tab.url);
  const scripts = await getScripts();
  const pinned = Object.values(scripts).find(
    (s) => s.pinned && (!s.pinnedDomain || s.pinnedDomain === domain)
  );
  if (pinned) {
    await executeScriptInTab(tab.id, undefined, pinned);
  }
});

// ---------- badge: show count of scripts available on current domain ----------

async function updateBadgeForTab(tabId, url) {
  const domain = domainFromUrl(url);
  if (!domain) {
    chrome.action.setBadgeText({ tabId, text: '' });
    return;
  }
  const scripts = await getScripts();
  const count = Object.values(scripts).filter(
    (s) => matchesDomain(s, domain)
  ).length;
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : '' });
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#7ac8ff' });
}

function matchesDomain(script, domain) {
  if (script.autoRunDomains && script.autoRunDomains.includes(domain)) return true;
  if (script.homeDomain === domain) return true;
  return false;
}

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'complete' && tab.url) updateBadgeForTab(tabId, tab.url);
});
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && tab.url) updateBadgeForTab(tabId, tab.url);
});
