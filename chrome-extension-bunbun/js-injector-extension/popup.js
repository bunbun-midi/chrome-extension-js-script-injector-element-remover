// popup.js
let currentDomain = null;
let currentTabId = null;
let allScripts = {};
let editingScriptId = null;
let editorAutoRunDomains = [];
let editorShortcut = null;
let recordingShortcut = false;
let recordingRemoverHotkey = false;

const $ = (id) => document.getElementById(id);

function send(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!resp || !resp.ok) return reject(new Error((resp && resp.error) || 'Unknown error'));
      resolve(resp);
    });
  });
}

async function init() {
  const info = await send({ type: 'GET_ACTIVE_TAB_INFO' });
  currentTabId = info.tabId;
  currentDomain = info.domain;
  $('currentDomain').textContent = currentDomain || 'no domain';

  await refreshScripts();
  renderAll();
  renderSite();

  setupTabs();
  setupEditorHandlers();
  setupQuickRun();
  setupRemover();

  $('newScriptForSite').onclick = () => openEditor(null, { presetDomain: currentDomain });
  $('newScriptGlobal').onclick = () => openEditor(null, {});
  $('searchAll').oninput = renderAll;
  $('openShortcutsPage').onclick = (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  };
}

async function refreshScripts() {
  const resp = await send({ type: 'GET_SCRIPTS' });
  allScripts = resp.scripts;
}

function setupTabs() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('main.view').forEach((v) => v.classList.remove('active'));
      btn.classList.add('active');
      $('view' + capitalize(btn.dataset.tab)).classList.add('active');
    };
  });
}
function capitalize(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

function domainMatches(pattern, host) {
  if (!pattern || !host) return false;
  if (pattern === host) return true;
  if (pattern.startsWith('*.')) {
    const base = pattern.slice(2);
    return host === base || host.endsWith('.' + base);
  }
  return false;
}

// ---------- rendering ----------

function scriptMeta(script) {
  const bits = [];
  bits.push(`<span class="badge">${script.world}</span>`);
  if (script.autoRunDomains && script.autoRunDomains.length) {
    bits.push(`<span class="badge auto">auto: ${script.autoRunDomains.join(', ')}</span>`);
  }
  if (script.shortcut) {
    bits.push(`<span class="badge shortcut">${shortcutLabel(script.shortcut)}</span>`);
  }
  if (script.pinned) bits.push(`<span class="badge pinned">pinned</span>`);
  if (script.iframeSelector) bits.push(`<span class="badge">iframe: ${escapeHtml(script.iframeSelector)}</span>`);
  return bits.join('');
}

function shortcutLabel(sc) {
  const parts = [];
  if (sc.ctrlKey) parts.push('Ctrl');
  if (sc.metaKey) parts.push('Cmd');
  if (sc.altKey) parts.push('Alt');
  if (sc.shiftKey) parts.push('Shift');
  parts.push(sc.key.length === 1 ? sc.key.toUpperCase() : sc.key);
  return parts.join('+');
}

function scriptCardHtml(script) {
  return `
    <div class="script-card" data-id="${script.id}">
      <div class="script-card-top">
        <div class="script-name">${escapeHtml(script.name || 'Untitled')}</div>
      </div>
      <div class="script-meta">${scriptMeta(script)}</div>
      <div class="card-actions">
        <button data-action="run">▶ Run</button>
        <button data-action="edit">Edit</button>
        <button data-action="delete">Delete</button>
      </div>
    </div>`;
}

function escapeHtml(s) {
  return (s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function attachCardHandlers(container) {
  container.querySelectorAll('.script-card').forEach((card) => {
    const id = card.dataset.id;
    card.querySelector('[data-action="run"]').onclick = async (e) => {
      e.stopPropagation();
      try {
        await send({ type: 'RUN_SCRIPT', scriptId: id, tabId: currentTabId });
        flashCard(card);
      } catch (err) {
        alert(err.message);
      }
    };
    card.querySelector('[data-action="edit"]').onclick = (e) => {
      e.stopPropagation();
      openEditor(id, {});
    };
    card.querySelector('[data-action="delete"]').onclick = async (e) => {
      e.stopPropagation();
      if (!confirm('Delete this script?')) return;
      await send({ type: 'DELETE_SCRIPT', scriptId: id });
      await refreshScripts();
      renderAll();
      renderSite();
    };
    card.onclick = () => openEditor(id, {});
  });
}

function flashCard(card) {
  card.style.borderColor = '#7ac8ff';
  setTimeout(() => (card.style.borderColor = ''), 400);
}

async function renderAll() {
  const q = ($('searchAll').value || '').toLowerCase();
  const list = Object.values(allScripts)
    .filter((s) => !q || (s.name || '').toLowerCase().includes(q) || s.code.toLowerCase().includes(q))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const el = $('allList');
  if (!list.length) {
    el.innerHTML = `<div class="empty-state">No scripts yet. Create one below.</div>`;
    return;
  }
  el.innerHTML = list.map(scriptCardHtml).join('');
  attachCardHandlers(el);
}

async function renderSite() {
  const el = $('siteList');
  if (!currentDomain) {
    el.innerHTML = `<div class="empty-state">This page has no domain (e.g. chrome:// page).</div>`;
    return;
  }
  let history = [];
  try {
    const resp = await send({ type: 'GET_HISTORY_FOR_DOMAIN', domain: currentDomain });
    history = resp.history;
  } catch {}

  const historyIds = new Set(history.map((h) => h.scriptId));
  const autoIds = new Set(
    Object.values(allScripts)
      .filter((s) => (s.autoRunDomains || []).some((d) => domainMatches(d, currentDomain)))
      .map((s) => s.id)
  );
  const relevantIds = new Set([...historyIds, ...autoIds]);
  const list = [...relevantIds].map((id) => allScripts[id]).filter(Boolean);

  if (!list.length) {
    el.innerHTML = `<div class="empty-state">No scripts run on this domain yet.</div>`;
    return;
  }
  el.innerHTML = list.map(scriptCardHtml).join('');
  attachCardHandlers(el);
}

// ---------- editor ----------

function openEditor(scriptId, opts) {
  editingScriptId = scriptId;
  const script = scriptId ? allScripts[scriptId] : null;

  $('editName').value = script ? script.name : '';
  $('editCode').value = script ? script.code : '';
  $('editWorld').value = script ? script.world : 'ISOLATED';
  $('editIframeSel').value = (script && script.iframeSelector) || '';
  $('editPinned').checked = !!(script && script.pinned);
  $('shortcutThisDomainOnly').checked = !!(script && script.shortcutDomain);
  $('shortcutDomain').value = (script && script.shortcutDomain) || '';

  editorAutoRunDomains = script ? [...(script.autoRunDomains || [])] : [];
  if (!script && opts.presetDomain) editorAutoRunDomains = [];
  renderAutoRunChips();

  editorShortcut = script ? script.shortcut || null : null;
  renderShortcutDisplay();

  $('deleteScriptBtn').style.display = script ? 'block' : 'none';

  if (opts.presetDomain && !script) {
    $('newAutoDomain').value = opts.presetDomain;
  }

  $('editorOverlay').classList.remove('hidden');
  $('editName').focus();
}

function closeEditor() {
  $('editorOverlay').classList.add('hidden');
  recordingShortcut = false;
  editingScriptId = null;
}

function renderAutoRunChips() {
  const el = $('autoRunDomains');
  if (!editorAutoRunDomains.length) {
    el.innerHTML = `<span class="empty-state" style="padding:2px 0;">None — script only runs manually</span>`;
    return;
  }
  el.innerHTML = editorAutoRunDomains
    .map((d, i) => `<span class="chip">${escapeHtml(d)} <button data-i="${i}">✕</button></span>`)
    .join('');
  el.querySelectorAll('button').forEach((btn) => {
    btn.onclick = () => {
      editorAutoRunDomains.splice(Number(btn.dataset.i), 1);
      renderAutoRunChips();
    };
  });
}

function renderShortcutDisplay() {
  const el = $('shortcutDisplay');
  el.textContent = editorShortcut ? shortcutLabel(editorShortcut) : 'No shortcut set';
  el.classList.toggle('recording', recordingShortcut);
  if (recordingShortcut) el.textContent = 'Press keys… (Esc to cancel)';
}

function setupEditorHandlers() {
  $('closeEditor').onclick = closeEditor;

  $('addAutoDomain').onclick = () => {
    const v = $('newAutoDomain').value.trim();
    if (v && !editorAutoRunDomains.includes(v)) {
      editorAutoRunDomains.push(v);
      $('newAutoDomain').value = '';
      renderAutoRunChips();
    }
  };
  $('addCurrentDomain').onclick = () => {
    if (currentDomain && !editorAutoRunDomains.includes(currentDomain)) {
      editorAutoRunDomains.push(currentDomain);
      renderAutoRunChips();
    }
  };

  $('recordShortcut').onclick = () => {
    recordingShortcut = true;
    renderShortcutDisplay();
  };
  $('clearShortcut').onclick = () => {
    editorShortcut = null;
    recordingShortcut = false;
    renderShortcutDisplay();
  };

  document.addEventListener('keydown', (e) => {
    if (!recordingShortcut) return;
    e.preventDefault();
    if (e.key === 'Escape') {
      recordingShortcut = false;
      renderShortcutDisplay();
      return;
    }
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return; // wait for a real key
    if (!(e.ctrlKey || e.metaKey || e.altKey)) return; // require a modifier
    editorShortcut = {
      key: e.key.length === 1 ? e.key.toLowerCase() : e.key,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
    };
    recordingShortcut = false;
    renderShortcutDisplay();
  });

  $('runNowBtn').onclick = async () => {
    // Always run exactly what's currently in the editor fields (even if
    // unsaved), rather than the last-saved version of an existing script.
    const code = $('editCode').value;
    const world = $('editWorld').value;
    const iframeSelector = $('editIframeSel').value.trim() || null;
    try {
      await send({ type: 'RUN_CODE_ONCE', code, world, iframeSelector, tabId: currentTabId });
    } catch (err) {
      alert(err.message);
    }
  };

  $('deleteScriptBtn').onclick = async () => {
    if (!editingScriptId) return;
    if (!confirm('Delete this script?')) return;
    await send({ type: 'DELETE_SCRIPT', scriptId: editingScriptId });
    await refreshScripts();
    renderAll();
    renderSite();
    closeEditor();
  };

  $('saveScriptBtn').onclick = async () => {
    const name = $('editName').value.trim() || 'Untitled script';
    const code = $('editCode').value;
    const world = $('editWorld').value;
    const pinned = $('editPinned').checked;
    const shortcutDomain = $('shortcutThisDomainOnly').checked ? $('shortcutDomain').value.trim() : '';

    const script = {
      id: editingScriptId,
      name,
      code,
      world,
      pinned,
      pinnedDomain: pinned && shortcutDomain ? shortcutDomain : null,
      iframeSelector: $('editIframeSel').value.trim() || null,
      autoRunDomains: editorAutoRunDomains,
      shortcut: editorShortcut,
      shortcutDomain: shortcutDomain || null,
      homeDomain: currentDomain,
    };
    const resp = await send({ type: 'SAVE_SCRIPT', script });
    await refreshScripts();
    renderAll();
    renderSite();
    editingScriptId = resp.script.id;
    $('deleteScriptBtn').style.display = 'block';
  };
}

function setupQuickRun() {
  $('quickRunBtn').onclick = async () => {
    const code = $('quickCode').value;
    const world = $('quickWorld').value;
    const iframeSelector = $('quickIframeSel').value.trim() || null;
    if (!code.trim()) return;
    try {
      await send({ type: 'RUN_CODE_ONCE', code, world, iframeSelector, tabId: currentTabId });
    } catch (err) {
      alert(err.message);
    }
  };
  $('quickSaveBtn').onclick = () => {
    const code = $('quickCode').value;
    const iframeSelector = $('quickIframeSel').value;
    closeEditor();
    openEditor(null, { presetDomain: currentDomain });
    $('editCode').value = code;
    $('editWorld').value = $('quickWorld').value;
    $('editIframeSel').value = iframeSelector;
  };
}

init();

// ---------------- Element Remover ----------------

function parseSelectorTextarea(text) {
  return text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function getRemoverConfigs() {
  const data = await chrome.storage.local.get('removerConfigs');
  return data.removerConfigs || {};
}
async function saveRemoverConfigs(configs) {
  await chrome.storage.local.set({ removerConfigs: configs });
}
async function getRemoverHotkey() {
  const data = await chrome.storage.local.get('removerHotkey');
  return data.removerHotkey || null;
}
async function saveRemoverHotkey(hotkey) {
  await chrome.storage.local.set({ removerHotkey: hotkey });
}

async function loadRemoverTab() {
  $('removerDomainLabel').textContent = currentDomain || 'this domain';
  const configs = await getRemoverConfigs();
  const mine = currentDomain ? configs[currentDomain] : null;
  $('removerSelectors').value = mine ? mine.selectors.join('\n') : '';

  const hotkey = await getRemoverHotkey();
  renderRemoverHotkeyDisplay(hotkey);

  renderOtherRemoverDomains(configs);
}

function renderRemoverHotkeyDisplay(hotkey) {
  const el = $('removerHotkeyDisplay');
  el.textContent = recordingRemoverHotkey
    ? 'Press keys… (Esc to cancel)'
    : hotkey
    ? shortcutLabel(hotkey)
    : 'No hotkey set';
  el.classList.toggle('recording', recordingRemoverHotkey);
}

function renderOtherRemoverDomains(configs) {
  const el = $('removerOtherDomains');
  const others = Object.keys(configs).filter((d) => d !== currentDomain);
  if (!others.length) {
    el.innerHTML = `<div class="empty-state">No other domains have a saved list yet.</div>`;
    return;
  }
  el.innerHTML = others
    .map(
      (d) => `
      <div class="script-card" data-domain="${escapeHtml(d)}">
        <div class="script-card-top"><div class="script-name">${escapeHtml(d)}</div></div>
        <div class="script-meta"><span class="badge">${configs[d].selectors.length} selector(s)</span></div>
        <div class="card-actions">
          <button data-action="load">Edit</button>
          <button data-action="delete">Delete</button>
        </div>
      </div>`
    )
    .join('');
  el.querySelectorAll('.script-card').forEach((card) => {
    const domain = card.dataset.domain;
    card.querySelector('[data-action="load"]').onclick = async () => {
      const configs = await getRemoverConfigs();
      $('removerDomainLabel').textContent = domain + ' (editing)';
      $('removerSelectors').value = (configs[domain].selectors || []).join('\n');
      $('removerSelectors').dataset.editingDomain = domain;
    };
    card.querySelector('[data-action="delete"]').onclick = async () => {
      if (!confirm(`Delete the element list for ${domain}?`)) return;
      const configs = await getRemoverConfigs();
      delete configs[domain];
      await saveRemoverConfigs(configs);
      await loadRemoverTab();
    };
  });
}

function setupRemover() {
  loadRemoverTab();

  $('removerSaveBtn').onclick = async () => {
    const domain = $('removerSelectors').dataset.editingDomain || currentDomain;
    if (!domain) return alert("This page doesn't have a domain to save a list against.");
    const selectors = parseSelectorTextarea($('removerSelectors').value);
    const configs = await getRemoverConfigs();
    if (!selectors.length) {
      delete configs[domain];
    } else {
      configs[domain] = { selectors, updatedAt: Date.now() };
    }
    await saveRemoverConfigs(configs);
    delete $('removerSelectors').dataset.editingDomain;
    await loadRemoverTab();
  };

  $('removerRunBtn').onclick = async () => {
    const selectors = parseSelectorTextarea($('removerSelectors').value);
    if (!selectors.length) return;
    try {
      const resp = await chrome.tabs.sendMessage(currentTabId, {
        type: 'RUN_ELEMENT_REMOVER',
        selectors,
      });
      const btn = $('removerRunBtn');
      const original = btn.textContent;
      btn.textContent = `✓ Removed ${resp && resp.removed != null ? resp.removed : 0}`;
      setTimeout(() => (btn.textContent = original), 1200);
    } catch (err) {
      alert("Couldn't run on this tab: " + err.message);
    }
  };

  $('removerDeleteBtn').onclick = async () => {
    const domain = $('removerSelectors').dataset.editingDomain || currentDomain;
    if (!domain) return;
    if (!confirm(`Delete the element list for ${domain}?`)) return;
    const configs = await getRemoverConfigs();
    delete configs[domain];
    await saveRemoverConfigs(configs);
    $('removerSelectors').value = '';
    delete $('removerSelectors').dataset.editingDomain;
    await loadRemoverTab();
  };

  $('removerRecordHotkey').onclick = () => {
    recordingRemoverHotkey = true;
    renderRemoverHotkeyDisplay(null);
  };
  $('removerClearHotkey').onclick = async () => {
    await saveRemoverHotkey(null);
    recordingRemoverHotkey = false;
    renderRemoverHotkeyDisplay(null);
  };

  document.addEventListener('keydown', async (e) => {
    if (!recordingRemoverHotkey) return;
    e.preventDefault();
    if (e.key === 'Escape') {
      recordingRemoverHotkey = false;
      renderRemoverHotkeyDisplay(await getRemoverHotkey());
      return;
    }
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
    if (!(e.ctrlKey || e.metaKey || e.altKey)) return;
    const hotkey = {
      key: e.key.length === 1 ? e.key.toLowerCase() : e.key,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
    };
    await saveRemoverHotkey(hotkey);
    recordingRemoverHotkey = false;
    renderRemoverHotkeyDisplay(hotkey);
  });
}
