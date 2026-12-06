(() => {
  'use strict';

  if (typeof navigator !== 'undefined' && navigator.serviceWorker && typeof navigator.serviceWorker.getRegistrations === 'function') {
    navigator.serviceWorker.getRegistrations().then((regs) => {
      regs.forEach((r) => {
        const update = typeof r.update === 'function' ? r.update() : Promise.reject();
        Promise.resolve(update).catch(() => r.unregister().catch(() => {}));
      });
    }).catch(() => {});
  }

  const THEME_MODE_KEY = 'fk115_theme_mode';
  const darkMediaQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  // Per-user web UI display preferences, stored in Komga client settings under
  // the existing webui.* namespace so they travel across devices.
  // `type: 'int'` entries are bounded counts; `type: 'bool'` entries are toggles
  // stored as "0"/"1"; `type: 'enum'` entries validate against `values`.
  const DISPLAY_PREFS = {
    shelfPageSize: { key: 'webui.shelf.pageSize', type: 'int', def: 36, min: 12, max: 120 },
    shelfInfiniteScroll: { key: 'webui.shelf.infiniteScroll', type: 'bool', def: false },
    homeContinueSize: { key: 'webui.home.continueSize', type: 'int', def: 8, min: 4, max: 24, allowZero: true },
    homeUpdatedSize: { key: 'webui.home.updatedSize', type: 'int', def: 18, min: 4, max: 36, allowZero: true },
    homeAddedSize: { key: 'webui.home.addedSize', type: 'int', def: 12, min: 4, max: 36, allowZero: true },
    seriesBooksView: { key: 'webui.series.booksView', type: 'enum', values: ['list', 'cover'], def: 'list' },
  };

  function normalizeDisplayPref(spec, raw) {
    if (spec.type === 'bool') {
      if (raw === true || raw === 1) return true;
      const text = String(raw == null ? '' : raw).trim().toLowerCase();
      return text === '1' || text === 'true' || text === 'on' || text === 'yes';
    }
    if (spec.type === 'enum') {
      const text = String(raw == null ? '' : raw).trim().toLowerCase();
      return Array.isArray(spec.values) && spec.values.includes(text) ? text : spec.def;
    }
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n)) return spec.def;
    if (spec.type === 'int' && spec.allowZero && n === 0) return 0;
    return Math.min(spec.max, Math.max(spec.min, n));
  }

  function serializeDisplayPref(spec, value) {
    if (spec.type === 'bool') return value ? '1' : '0';
    return String(value);
  }

  function defaultDisplayPrefs() {
    const out = {};
    for (const [name, spec] of Object.entries(DISPLAY_PREFS)) {
      out[name] = spec.def;
    }
    return out;
  }

  function displayPrefStorageKey(userId, name) {
    return `fk115_display.${userId}.${name}`;
  }

  function readLocalDisplayPrefs(userId) {
    const out = defaultDisplayPrefs();
    if (!userId) return out;
    for (const [name, spec] of Object.entries(DISPLAY_PREFS)) {
      try {
        const raw = localStorage.getItem(displayPrefStorageKey(userId, name));
        if (raw != null && raw !== '') out[name] = normalizeDisplayPref(spec, raw);
      } catch (_) {}
    }
    return out;
  }

  const state = {
    auth: {
      claimed: true,
      authenticated: false,
      userId: '',
      username: '',
      role: '',
      isAdmin: false,
      allowNsfw: false,
      showNsfw: false,
      allLibraries: false,
      authorizedLibrariesCount: 0,
      hasHiddenLibraries: false,
      version: '',
      codename: '',
      codenameQuote: '',
    },
    themeMode: localStorage.getItem(THEME_MODE_KEY) || 'auto',
    theme: 'dark',
    displayPrefs: defaultDisplayPrefs(),
    displayPrefsUserId: '',
    seriesBooksViewOverride: { seriesId: '', mode: '' },
    seriesBooks: null,
    bookCoverObserver: null,
    libraries: [],
    taxonomies: { loaded: false, genres: [], tags: [], publishers: [] },
    pollTimer: null,
    pollFn: null,
    coverVer: 0,
    coverVerUserId: '',
    authCheckedAt: 0,
    adminTab: 'overview',
    bgmProxyProbeHTML: '',
    updateStatus: null,
    selfUpdateTracker: null,
    extSourceNames: {},
    extMetaGuideOpen: false,
    extMetaRepoDraft: null,
    extMetaBatchSubmitting: false,
    extMetaBatchSubmitting: false,
    extMetaExportDraft: null,
    shelfObserver: null,
    shelfResizeCleanup: null,
    shelfAbort: null,
  };

  function isAdminUser() {
    return Boolean(state.auth && (state.auth.isAdmin === true || (state.auth.isAdmin === undefined && state.auth.role === 'admin')));
  }

  function resetDisplayPrefs() {
    state.displayPrefs = defaultDisplayPrefs();
    state.displayPrefsUserId = '';
    state.seriesBooksViewOverride = { seriesId: '', mode: '' };
  }

  // Tear down both the infinite-scroll observer and any in-flight shelf request.
  // Called on every route change so a stale page response can never render over
  // the new view (and can never trigger a global 401 redirect after navigation).
  function teardownShelfObserver() {
    state.shelfResizeCleanup?.();
    state.shelfResizeCleanup = null;
    if (state.shelfObserver) {
      try { state.shelfObserver.disconnect(); } catch (_) {}
      state.shelfObserver = null;
    }
    if (state.bookCoverObserver) {
      try { state.bookCoverObserver.disconnect(); } catch (_) {}
      state.bookCoverObserver = null;
    }
    if (state.shelfAbort) {
      try { state.shelfAbort.abort(); } catch (_) {}
      state.shelfAbort = null;
    }
    state.shelfRefreshAbort?.abort();
    state.shelfRefreshAbort = null;
    state.shelfView = null;
  }

  // AbortController errors are expected control flow (route/filter changed), not
  // user-facing failures, so callers must swallow them instead of rendering a
  // "load failed" banner over the view that replaced them.
  function isAbortError(err) {
    return Boolean(err && (err.name === 'AbortError' || err.code === 20));
  }

  function displayPref(name) {
    const spec = DISPLAY_PREFS[name];
    if (spec.type === 'bool') return Boolean(state.displayPrefs[name]);
    if (spec.type === 'enum') return normalizeDisplayPref(spec, state.displayPrefs[name]);
    const raw = state.displayPrefs[name];
    const n = Number.isFinite(raw) ? raw : spec.def;
    return normalizeDisplayPref(spec, n);
  }

  async function ensureDisplayPrefs() {
    const uid = (state.auth && state.auth.userId) || '';
    if (!uid) {
      resetDisplayPrefs();
      return;
    }
    if (state.displayPrefsUserId === uid) return;
    const local = readLocalDisplayPrefs(uid);
    const initial = { ...local };
    state.displayPrefs = local;
    state.displayPrefsUserId = uid;
    try {
      const res = await api('/api/v1/client-settings/user/list', {
        headers: { 'X-FK115-User-Id': uid },
      });
      if (((state.auth && state.auth.userId) || '') !== uid || state.displayPrefs !== local) return;
      const next = defaultDisplayPrefs();
      for (const [name, spec] of Object.entries(DISPLAY_PREFS)) {
        if (local[name] !== initial[name]) {
          next[name] = local[name];
          continue;
        }
        const item = res && res[spec.key];
        const storageKey = displayPrefStorageKey(uid, name);
        if (item && item.value != null && item.value !== '') {
          const value = normalizeDisplayPref(spec, item.value);
          next[name] = value;
          try { localStorage.setItem(storageKey, serializeDisplayPref(spec, value)); } catch (_) {}
        } else {
          try { localStorage.removeItem(storageKey); } catch (_) {}
        }
      }
      state.displayPrefs = next;
      const changed = (name) => next[name] !== local[name];
      if (changed('seriesBooksView')) state.seriesBooks?.refreshDisplayPrefs?.();
      const path = location.pathname;
      if ((path === '/' && ['homeContinueSize', 'homeUpdatedSize', 'homeAddedSize'].some(changed)) ||
          ((path === '/libraries' || path.startsWith('/libraries/')) && ['shelfPageSize', 'shelfInfiniteScroll'].some(changed))) {
        void route({ reuseAuth: true });
      }
      if (path === '/account' || path === '/account/') {
        document.querySelectorAll('[data-display-pref]').forEach((input) => {
          const name = input.getAttribute('data-display-pref');
          if (!changed(name)) return;
          if (DISPLAY_PREFS[name].type === 'bool') input.checked = next[name];
          else input.value = String(next[name]);
        });
      }
    } catch (_) {
      // A failed read must not block the shelf; per-user cached or default values stay in use.
    }
  }

  async function saveDisplayPref(name, raw) {
    const uid = (state.auth && state.auth.userId) || '';
    const spec = DISPLAY_PREFS[name];
    const value = normalizeDisplayPref(spec, raw);
    await api('/api/v1/client-settings/user', {
      method: 'PATCH',
      body: { [spec.key]: { value: serializeDisplayPref(spec, value) } },
    });
    if (((state.auth && state.auth.userId) || '') === uid) {
      state.displayPrefs[name] = value;
      if (uid) {
        try { localStorage.setItem(displayPrefStorageKey(uid, name), serializeDisplayPref(spec, value)); } catch (_) {}
      }
    }
    return value;
  }

  const DISPLAY_PREF_ENUM_LABELS = {
    seriesBooksView: { list: '列表模式', cover: '封面模式' },
  };

  function displayPrefSelectHTML(name, label, values, unit = '项') {
    const spec = DISPLAY_PREFS[name];
    const current = displayPref(name);
    const id = `disp-pref-${name}`;
    if (spec && spec.type === 'enum') {
      const labelsMap = DISPLAY_PREF_ENUM_LABELS[name] || {};
      const entries = Array.isArray(values) && values.length > 0 ? values : (spec.values || []);
      return `<div class="pref-field">
        <label for="${esc(id)}">${esc(label)}</label>
        <select id="${esc(id)}" data-display-pref="${esc(name)}">
          ${entries.map((entry) => {
            const val = (entry && typeof entry === 'object') ? entry.value : entry;
            const text = (entry && typeof entry === 'object') ? entry.label : (labelsMap[val] || String(val));
            return `<option value="${esc(val)}" ${val === current ? 'selected' : ''}>${esc(text)}</option>`;
          }).join('')}
        </select>
      </div>`;
    }
    const options = values.slice();
    if (!options.includes(current)) options.push(current);
    options.sort((a, b) => a - b);
    return `<div class="pref-field">
      <label for="${esc(id)}">${esc(label)}</label>
      <select id="${esc(id)}" data-display-pref="${esc(name)}">
        ${options.map((value) => {
          const text = (spec && spec.allowZero && value === 0) ? '关闭' : `${value} ${unit}`;
          return `<option value="${value}" ${value === current ? 'selected' : ''}>${esc(text)}</option>`;
        }).join('')}
      </select>
    </div>`;
  }

  function displayPrefSwitchHTML(name, label, hint) {
    const id = `disp-pref-${name}`;
    return `<label class="pref-toggle" for="${esc(id)}">
      <span class="pref-toggle-text">
        <strong>${esc(label)}</strong>
        <span>${esc(hint)}</span>
      </span>
      <span class="switch">
        <input type="checkbox" id="${esc(id)}" data-display-pref="${esc(name)}" ${displayPref(name) ? 'checked' : ''}>
        <span class="switch-track" aria-hidden="true"></span>
      </span>
    </label>`;
  }

  function bindDisplayPrefControls(root) {
    root.querySelectorAll('[data-display-pref]').forEach((control) => {
      control.onchange = async () => {
        const name = control.getAttribute('data-display-pref');
        const spec = DISPLAY_PREFS[name];
        const previous = displayPref(name);
        const raw = control.type === 'checkbox' ? (control.checked ? '1' : '0') : control.value;
        control.disabled = true;
        try {
          const saved = await saveDisplayPref(name, raw);
          if (spec.type === 'bool') {
            toast(saved ? '已开启无限滚动浏览' : '已切换为分页浏览');
          } else if (spec.type === 'enum') {
            const labelsMap = DISPLAY_PREF_ENUM_LABELS[name] || {};
            toast(`已保存显示偏好：${labelsMap[saved] || saved}`);
          } else if (spec.type === 'int' && spec.allowZero && saved === 0) {
            toast('已保存显示偏好：关闭');
          } else {
            toast(`已保存显示偏好：${saved} 项`);
          }
        } catch (err) {
          if (control.type === 'checkbox') control.checked = Boolean(previous);
          else control.value = String(previous);
          toast(err.message, 'error');
        } finally {
          control.disabled = false;
        }
      };
    });
  }

  function displayPrefCardHTML() {
    return `<div class="card">
      <h3>网页显示偏好（仅当前账号）</h3>
      <p class="card-hint" style="margin-top:0">
        这些偏好会保存到当前账号（Komga client settings 的 <code>webui.*</code> 命名空间），换设备登录同样生效；浏览器只保留一份本地缓存用于首屏加速。
      </p>
      <div class="pref-grid">
        ${displayPrefSelectHTML('shelfPageSize', '书架每页数量', [24, 36, 48, 60, 96])}
        ${displayPrefSelectHTML('homeContinueSize', '首页「继续阅读」', [0, 4, 8, 12, 18, 24])}
        ${displayPrefSelectHTML('homeUpdatedSize', '首页「最近更新」', [0, 8, 12, 18, 24, 36])}
        ${displayPrefSelectHTML('homeAddedSize', '首页「最新入库」', [0, 8, 12, 18, 24, 36])}
        ${displayPrefSelectHTML('seriesBooksView', '系列默认卷视图', [
          { value: 'list', label: '列表模式' },
          { value: 'cover', label: '封面模式' },
        ])}
      </div>
      ${displayPrefSwitchHTML('shelfInfiniteScroll', '书架无限滚动', '不显示分页按钮，滚动到列表底部时自动加载下一页；仅影响网页端的书架与浏览书库。')}
    </div>`;
  }

  async function copyTextSafeGlobal(txt) {
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(txt); return true; } catch (_) {}
    }
    const ta = document.createElement('textarea');
    ta.value = txt;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) {}
    document.body.removeChild(ta);
    return ok;
  }

  function resolveEffectiveTheme(mode) {
    if (mode === 'light' || mode === 'dark') return mode;
    return darkMediaQuery && darkMediaQuery.matches ? 'dark' : 'light';
  }

  function themeButtonLabel(mode) {
    if (mode === 'light') return '☀ 日间';
    if (mode === 'dark') return '☾ 夜间';
    return '◐ 自动';
  }

  function themeButtonTitle(mode) {
    if (mode === 'light') return '当前：固定日间模式（点击切换为夜间）';
    if (mode === 'dark') return '当前：固定夜间模式（点击切换为自动跟随系统）';
    return '当前：自动跟随系统日夜模式（点击切换为日间）';
  }

  function nextThemeMode(mode) {
    if (mode === 'auto') return 'light';
    if (mode === 'light') return 'dark';
    return 'auto';
  }

  function brandIconURL(theme) {
    return theme === 'dark' ? '/ui/mangaalpha-icon-dark.png' : '/ui/mangaalpha-icon.png';
  }

  function syncBrandIcons() {
    const src = brandIconURL(state.theme);
    const fav = document.getElementById('app-favicon') || document.querySelector('link[rel="icon"]');
    if (fav && fav.getAttribute('href') !== src) {
      fav.setAttribute('href', src);
    }
    document.querySelectorAll('img.brand-mark').forEach((img) => {
      if (img.getAttribute('src') !== src) img.setAttribute('src', src);
    });
  }

  function syncThemeButtons() {
    document.querySelectorAll('[data-theme-btn]').forEach((btn) => {
      btn.textContent = themeButtonLabel(state.themeMode);
      btn.title = themeButtonTitle(state.themeMode);
    });
  }

  function syncAndroidSystemBars() {
    try {
      if (window.FK115AndroidBridge && typeof window.FK115AndroidBridge.setSystemBarTheme === 'function') {
        const isLight = state.theme === 'light';
        window.FK115AndroidBridge.setSystemBarTheme(isLight ? '#f4f6fa' : '#0f1117', isLight);
      }
    } catch (_) {}
  }

  function setThemeMode(mode) {
    state.themeMode = (mode === 'light' || mode === 'dark') ? mode : 'auto';
    state.theme = resolveEffectiveTheme(state.themeMode);
    document.documentElement.setAttribute('data-theme', state.theme);
    localStorage.setItem(THEME_MODE_KEY, state.themeMode);
    syncThemeButtons();
    syncBrandIcons();
    syncAndroidSystemBars();
  }

  if (darkMediaQuery) {
    const onSysChange = () => {
      if (state.themeMode === 'auto') {
        state.theme = resolveEffectiveTheme('auto');
        document.documentElement.setAttribute('data-theme', state.theme);
        syncBrandIcons();
        syncAndroidSystemBars();
      }
    };
    if (typeof darkMediaQuery.addEventListener === 'function') {
      darkMediaQuery.addEventListener('change', onSysChange);
    } else if (typeof darkMediaQuery.addListener === 'function') {
      darkMediaQuery.addListener(onSysChange);
    }
  }
  window.addEventListener('storage', (ev) => {
    if (!ev.key || ev.key === THEME_MODE_KEY) {
      const m = localStorage.getItem(THEME_MODE_KEY) || 'auto';
      state.themeMode = (m === 'light' || m === 'dark') ? m : 'auto';
      state.theme = resolveEffectiveTheme(state.themeMode);
      document.documentElement.setAttribute('data-theme', state.theme);
      syncThemeButtons();
      syncBrandIcons();
      syncAndroidSystemBars();
    }
    if (!ev.key || ev.key.startsWith('fk115_reader_pending_progress_v1:')) {
      if (typeof syncPendingProgressBadgesInDom === 'function') syncPendingProgressBadgesInDom();
      if (typeof replayPendingProgressQueue === 'function') void replayPendingProgressQueue();
    }
  });
  window.addEventListener('online', () => {
    if (typeof replayPendingProgressQueue === 'function') void replayPendingProgressQueue();
  });
  setThemeMode(state.themeMode);

  // Sync visualViewport height into --vvh and track mobile keyboard focus to prevent
  // Android WebView (e.g. Mihon) vertical layout oscillations while typing.
  function isEditableInput(el) {
    if (!el || !el.tagName) return false;
    if (el.tagName === 'TEXTAREA') return !el.readOnly && !el.disabled;
    if (el.tagName === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      if (['button', 'checkbox', 'radio', 'submit', 'reset', 'file', 'hidden', 'range', 'color'].includes(t)) return false;
      return !el.readOnly && !el.disabled;
    }
    return !!el.isContentEditable;
  }

  function focusIfDesktop(el) {
    if (!el) return;
    if (window.matchMedia && window.matchMedia('(pointer: fine)').matches) {
      el.focus();
    }
  }

  (() => {
    let lastVVH = 0;
    let vvRaf = 0;
    const syncVVH = () => {
      vvRaf = 0;
      const h = Math.round((window.visualViewport ? window.visualViewport.height : window.innerHeight) || 0);
      if (h > 0 && Math.abs(h - lastVVH) >= 1) {
        lastVVH = h;
        document.documentElement.style.setProperty('--vvh', `${h}px`);
      }
    };
    const scheduleVVH = () => {
      if (!vvRaf) vvRaf = window.requestAnimationFrame(syncVVH);
    };
    syncVVH();
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', scheduleVVH, { passive: true });
    }
    window.addEventListener('resize', scheduleVVH, { passive: true });

    let blurTimer = null;
    document.addEventListener('focusin', (e) => {
      if (blurTimer) {
        clearTimeout(blurTimer);
        blurTimer = null;
      }
      if (isEditableInput(e.target)) {
        document.documentElement.classList.add('kb-typing');
        scheduleVVH();
      } else {
        document.documentElement.classList.remove('kb-typing');
      }
    });
    document.addEventListener('focusout', () => {
      if (blurTimer) clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        blurTimer = null;
        if (!isEditableInput(document.activeElement)) {
          document.documentElement.classList.remove('kb-typing');
        }
        scheduleVVH();
      }, 120);
    });
  })();

  function esc(val) {
    if (val === null || val === undefined) return '';
    return String(val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeRedirectTarget(raw) {
    const val = String(raw || '').trim();
    if (!val || !val.startsWith('/') || val.startsWith('//') || val.includes('\\') || /[\x00-\x1f\x7f]/.test(val)) {
      return '/';
    }
    if (val.startsWith('/login') || val.startsWith('/setup')) return '/';
    return val;
  }

  function fmtBytes(n) {
    const v = Number(n || 0);
    if (!v || v < 1024) return `${v || 0} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let size = v;
    for (const u of units) {
      size /= 1024;
      if (size < 1024 || u === 'TB') return `${size.toFixed(1)} ${u}`;
    }
    return `${v} B`;
  }

  function fmtMiB(n) {
    const mib = Number(n || 0) / (1024 * 1024);
    if (!mib) return '0.0 MiB';
    if (mib < 1) return `${mib.toFixed(2)} MiB`;
    return `${mib.toFixed(1)} MiB`;
  }

  function bytesToMiBInput(rawBytes, fallbackMiB) {
    if (rawBytes == null || (typeof rawBytes === 'string' && !rawBytes.trim())) return String(fallbackMiB);
    const n = Number(rawBytes);
    if (!Number.isFinite(n) || n < 0) return String(fallbackMiB);
    const mib = n / (1024 * 1024);
    const rounded = Math.round(mib * 100) / 100;
    return String(rounded);
  }

  function mibInputToBytes(rawVal) {
    const num = parseFloat(String(rawVal || '').trim());
    if (!Number.isFinite(num) || num < 0) return null;
    return String(Math.round(num * 1024 * 1024));
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('zh-CN', { hour12: false });
  }

  function fmtBgmCollectionType(t) {
    switch (Number(t)) {
      case 1: return '想读';
      case 2: return '读过';
      case 3: return '在读';
      case 4: return '搁置';
      case 5: return '抛弃';
      default: return '';
    }
  }

  function renderSeriesTrackerBadge(tr) {
    if (!tr || !tr.status || tr.status === 'idle') return '';
    if (tr.status === 'synced') {
      const parts = [];
      const typeLabel = fmtBgmCollectionType(tr.remoteType);
      if (typeLabel) parts.push(typeLabel);
      if (Number(tr.remoteVolStatus) > 0) parts.push(`第 ${Number(tr.remoteVolStatus)} 卷`);
      if (Number(tr.remoteEpStatus) > 0) parts.push(`第 ${Number(tr.remoteEpStatus)} 话`);
      if (tr.remotePrivate) parts.push('私密');
      const summary = parts.length ? parts.join(' · ') : '已同步';
      const tip = tr.lastSyncedAt ? `最近同步：${fmtTime(tr.lastSyncedAt)}` : '已单向同步至 Bangumi';
      return `<span class="badge badge-success" title="${esc(tip)}">BGM 追踪：${esc(summary)}</span>`;
    }
    if (tr.status === 'skipped') {
      return `<span class="badge" title="${esc(tr.lastError || '已按设置跳过')}">BGM 追踪：已跳过 (NSFW)</span>`;
    }
    if (tr.status === 'failed') {
      return `<span class="badge badge-danger" title="${esc(tr.lastError || '同步失败')}">BGM 追踪失败</span>`;
    }
    return '';
  }

  function providerLabel(p, webdavAccountName = '') {
    switch ((p || '115').toLowerCase()) {
      case 'local': return '本地 / SMB';
      case 'webdav': return webdavAccountName ? `WebDAV · ${webdavAccountName}` : 'WebDAV';
      case 'union': return '联合库';
      default: return '115 网盘';
    }
  }

  function libraryByID(libraryID) {
    if (!libraryID || !Array.isArray(state.libraries)) return null;
    return state.libraries.find((l) => l.id === libraryID) || null;
  }

  function librarySourceText(libraryID) {
    const lib = libraryByID(libraryID);
    if (!lib) return '';
    return `${lib.name} · ${providerLabel(lib.providerType, lib.webdavAccountName)}`;
  }

  async function ensureLibrariesLoaded() {
    if (Array.isArray(state.libraries) && state.libraries.length > 0) return state.libraries;
    try {
      state.libraries = (await api('/api/v1/libraries')) || [];
    } catch (_) {
      state.libraries = [];
    }
    return state.libraries;
  }

  const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  function formatScheduleSummary(sched) {
    if (!sched || !sched.enabled) return '';
    const when = sched.frequency === 'weekly'
      ? `每${WEEKDAY_NAMES[Number(sched.weekday) || 0]} ${sched.timeOfDay || '03:00'}`
      : `每日 ${sched.timeOfDay || '03:00'}`;
    const parts = [when];
    if (sched.autoBangumi) parts.push('Bangumi');
    if (sched.autoCoverLimit === -1) parts.push('补封面不限');
    else if (Number(sched.autoCoverLimit) > 0) parts.push(`补封面≤${sched.autoCoverLimit}`);
    return parts.join(' · ');
  }

  function pipelineStageLabel(stage) {
    switch (stage) {
      case 'queued': return '排队中';
      case 'scan': return '扫描目录';
      case 'union_refresh': return '合并联合库';
      case 'bangumi': return '元数据刮削';
      case 'cover': return '补齐封面';
      case 'done': return '已完成';
      default: return stage || '—';
    }
  }

  function toast(msg, kind = 'ok') {
    const root = document.getElementById('toast-root');
    if (!root) return;
    const el = document.createElement('div');
    el.className = `toast ${kind === 'error' ? 'toast-error' : 'toast-ok'}`;
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => { el.remove(); }, 3600);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    state.pollFn = null;
  }

  function schedulePoll(fn, ms = 2600) {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    state.pollFn = fn;
    if (document.hidden) return;
    state.pollTimer = setTimeout(() => {
      state.pollTimer = null;
      if (!document.hidden && state.pollFn === fn) {
        fn();
      }
    }, ms);
  }

  document.addEventListener('visibilitychange', () => {
    state.authCheckedAt = 0;
    const isVisible = typeof document.visibilityState === 'string'
      ? document.visibilityState === 'visible'
      : !document.hidden;
    if (!document.hidden && state.pollFn && !state.pollTimer) {
      state.pollFn();
    }
    if (isVisible && typeof handleVisibilityAuthCheck === 'function') {
      void handleVisibilityAuthCheck();
    }
    if (isVisible && typeof replayPendingProgressQueue === 'function') {
      void replayPendingProgressQueue();
    }
  });

  async function api(url, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    const headers = Object.assign({ 'X-FK115-UI': '1' }, opts.headers || {});
    if (
      state.auth && state.auth.authenticated && state.auth.userId &&
      url !== '/admin/api/auth/status' &&
      !url.startsWith('/admin/api/auth/login') &&
      !url.startsWith('/admin/api/auth/logout') &&
      !url.startsWith('/admin/api/auth/setup')
    ) {
      headers['X-FK115-User-Id'] ??= state.auth.userId;
    }
    const requestUserId = headers['X-FK115-User-Id'];
    const throwIfAborted = () => {
      if (opts.signal?.aborted || (opts.isCurrent && !opts.isCurrent()) ||
          (requestUserId && (!state.auth?.authenticated || state.auth.userId !== requestUserId))) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
    };
    const fetchOpts = {
      method,
      credentials: 'same-origin',
      headers,
    };
    if (typeof FormData !== 'undefined' && opts.body instanceof FormData) {
      fetchOpts.body = opts.body;
    } else if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      fetchOpts.body = JSON.stringify(opts.body);
    }
    if (opts.signal) fetchOpts.signal = opts.signal;
    const resp = await fetch(url, fetchOpts);
    // A stale shelf request may abort while the response is already in flight;
    // never let its body reach a route change or the caller's render path.
    throwIfAborted();
    if (resp.status === 409) {
      let errData = {};
      try { errData = await resp.clone().json(); } catch (_) {}
      throwIfAborted();
      if (errData && errData.error === 'USER_CONTEXT_MISMATCH') {
        throw recoverUserContext();
      }
    }
    if (resp.status === 401 && !opts.allow401 && !(opts.signal && opts.signal.aborted)) {
      let errData = {};
      try { errData = await resp.json(); } catch (_) {}
      // The signal can abort during body parsing; re-check before redirecting.
      throwIfAborted();
      throw recoverUnauthorized(errData);
    }
    if (resp.status === 401) state.authCheckedAt = 0;
    if (resp.status === 204) return null;
    const ct = resp.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await resp.json() : await resp.text();
    throwIfAborted();
    if (!resp.ok) {
      const msg = (data && typeof data === 'object' && (data.message || data.error)) || `请求失败 (${resp.status})`;
      const err = new Error(msg);
      err.status = resp.status;
      err.code = data && (data.code || data.error);
      throw err;
    }
    return data;
  }

  async function startOfflineDownload(url, body) {
    const userId = state.auth.userId;
    const isCurrent = () => state.auth.userId === userId;
    try {
      await api(url, { method: 'POST', body, isCurrent });
    } catch (err) {
      if (err.status !== 409 || err.code !== 'CELLULAR_CONFIRM_REQUIRED') throw err;
      const confirmed = await confirmModal(err.message, {
        title: '移动蜂窝网络', confirmText: '继续下载',
      });
      if (!confirmed || !isCurrent()) return false;
      await api(url, { method: 'POST', body: { ...body, allowCellular: true }, isCurrent });
    }
    return true;
  }

  function recoverUserContext() {
    state.authCheckedAt = 0;
    closeModal();
    if (typeof clearProtectedDom === 'function') {
      clearProtectedDom();
    } else {
      const app = typeof document !== 'undefined' ? document.getElementById('app') : null;
      if (app) {
        app.innerHTML = '';
        if (app.style) app.style.visibility = '';
        if (typeof app.removeAttribute === 'function') app.removeAttribute('inert');
      }
      if (typeof document !== 'undefined') document.title = 'MangaAlpha';
    }
    if (!state.authRecovering) {
      state.authRecovering = true;
      void Promise.resolve(route()).catch(() => {}).finally(() => { state.authRecovering = false; });
    }
    const err = new Error('登录账号已切换，页面已刷新，请重试');
    err.status = 409;
    err.code = 'USER_CONTEXT_MISMATCH';
    err.recovered = true;
    return err;
  }

  function recoverUnauthorized(data) {
    state.authCheckedAt = 0;
    closeModal();
    const isSetupRequired = data?.error === 'SETUP_REQUIRED' || data?.code === 'SETUP_REQUIRED';
    state.auth = {
      claimed: isSetupRequired ? false : Boolean(state.auth && state.auth.claimed),
      authenticated: false,
      recoveredUnauthorized: !isSetupRequired && Boolean(state.auth && state.auth.claimed),
      userId: '',
      username: '',
      role: '',
      isAdmin: false,
      allowNsfw: false,
      showNsfw: false,
      allLibraries: false,
      authorizedLibrariesCount: 0,
      hasHiddenLibraries: false,
      version: '',
      codename: '',
      codenameQuote: '',
    };
    if (typeof clearProtectedDom === 'function') {
      clearProtectedDom();
    } else {
      const app = typeof document !== 'undefined' ? document.getElementById('app') : null;
      if (app) {
        app.innerHTML = '';
        if (app.style) app.style.visibility = '';
        if (typeof app.removeAttribute === 'function') app.removeAttribute('inert');
      }
      if (typeof document !== 'undefined') document.title = 'MangaAlpha';
    }
    if (isSetupRequired) {
      navigate('/setup', true);
    } else if (location.pathname !== '/login') {
      const redir = encodeURIComponent(location.pathname + location.search);
      navigate(`/login?redirect=${redir}`, true);
    } else if (typeof route === 'function') {
      void route({ reuseAuth: false });
    }
    const err = new Error(data?.message || '请先登录');
    err.status = 401;
    err.code = data?.error || data?.code;
    err.recovered = true;
    return err;
  }

  let modalScroll = null;
  let activeConfirmCleanup = null;

  function hasAnyOverlayOpen() {
    const mr = document.getElementById('modal-root');
    const cr = document.getElementById('confirm-root');
    return Boolean((mr && mr.firstElementChild) || (cr && cr.firstElementChild));
  }

  function syncModalBodyLock() {
    if (hasAnyOverlayOpen()) {
      if (!modalScroll) modalScroll = { x: window.scrollX, y: window.scrollY };
      document.body.classList.add('modal-open');
      return;
    }
    document.body.classList.remove('modal-open');
    if (modalScroll) {
      const { x, y } = modalScroll;
      modalScroll = null;
      if (window.scrollX !== x || window.scrollY !== y) window.scrollTo(x, y);
    }
  }

  function closeModal() {
    const root = document.getElementById('modal-root');
    if (root) {
      if (root.contains(document.activeElement)) document.activeElement.blur();
      root.innerHTML = '';
    }
    syncModalBodyLock();
  }

  function openModal({ title, subheadHTML = '', bodyHTML, footHTML = '', maxWidth = '760px', onMount }) {
    const root = document.getElementById('modal-root');
    if (!modalScroll) modalScroll = { x: window.scrollX, y: window.scrollY };
    document.body.classList.add('modal-open');
    root.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-dialog" style="max-width:${esc(maxWidth)}">
          <div class="modal-head">
            <h3>${esc(title)}</h3>
            <button type="button" class="btn btn-sm" style="flex-shrink:0" id="modal-close-btn">关闭</button>
          </div>
          ${subheadHTML ? `<div class="modal-subhead" id="modal-subhead">${subheadHTML}</div>` : ''}
          <div class="modal-body" id="modal-body">${bodyHTML}</div>
          ${footHTML ? `<div class="modal-foot">${footHTML}</div>` : ''}
        </div>
      </div>`;
    document.getElementById('modal-close-btn').onclick = closeModal;
    document.getElementById('modal-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'modal-backdrop') closeModal();
    });
    if (onMount) onMount(document.getElementById('modal-body'));
  }

  function closeConfirmModal(accepted = false) {
    if (activeConfirmCleanup) {
      activeConfirmCleanup(Boolean(accepted));
    }
  }

  function confirmModal(message, opts = {}) {
    const {
      title = '请确认操作',
      confirmText = '确认',
      cancelText = '取消',
      danger = true,
    } = opts;
    if (activeConfirmCleanup) {
      activeConfirmCleanup(false);
    }
    let root = document.getElementById('confirm-root');
    if (!root) {
      root = document.createElement('div');
      root.id = 'confirm-root';
      document.body.appendChild(root);
    }
    const prevFocus = document.activeElement && typeof document.activeElement.focus === 'function'
      ? document.activeElement
      : null;
    const openedRouteSeq = routeSeq;
    const openedUserId = (state.auth && state.auth.userId) || '';

    return new Promise((resolve) => {
      let settled = false;
      const finish = (accepted) => {
        if (settled) return;
        settled = true;
        if (activeConfirmCleanup === finish) activeConfirmCleanup = null;
        document.removeEventListener('keydown', onKeyDown, true);
        if (root.contains(document.activeElement)) document.activeElement.blur();
        root.innerHTML = '';
        syncModalBodyLock();
        if (prevFocus && prevFocus.isConnected) {
          focusIfDesktop(prevFocus);
        }
        const currentUserId = (state.auth && state.auth.userId) || '';
        resolve(Boolean(accepted) && routeSeq === openedRouteSeq && currentUserId === openedUserId);
      };
      const onKeyDown = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
          return;
        }
        if (e.key === 'Tab') {
          const focusables = [
            document.getElementById('confirm-close-btn'),
            document.getElementById('confirm-cancel-btn'),
            document.getElementById('confirm-ok-btn'),
          ].filter((el) => el && !el.disabled);
          if (focusables.length === 0) return;
          const idx = focusables.indexOf(document.activeElement);
          e.preventDefault();
          e.stopPropagation();
          if (e.shiftKey) {
            focusables[idx <= 0 ? focusables.length - 1 : idx - 1].focus();
          } else {
            focusables[idx < 0 || idx >= focusables.length - 1 ? 0 : idx + 1].focus();
          }
        }
      };

      activeConfirmCleanup = finish;
      if (!modalScroll) modalScroll = { x: window.scrollX, y: window.scrollY };
      document.body.classList.add('modal-open');
      root.innerHTML = `
        <div class="modal-backdrop confirm-backdrop" id="confirm-backdrop" role="dialog" aria-modal="true" aria-labelledby="confirm-modal-title">
          <div class="modal-dialog" style="max-width:440px">
            <div class="modal-head">
              <h3 id="confirm-modal-title">${esc(title)}</h3>
              <button type="button" class="btn btn-sm" style="flex-shrink:0" id="confirm-close-btn">关闭</button>
            </div>
            <div class="modal-body">
              <p class="confirm-message">${esc(message)}</p>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" id="confirm-cancel-btn">${esc(cancelText)}</button>
              <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="confirm-ok-btn">${esc(confirmText)}</button>
            </div>
          </div>
        </div>`;
      document.addEventListener('keydown', onKeyDown, true);
      document.getElementById('confirm-close-btn').onclick = () => finish(false);
      document.getElementById('confirm-cancel-btn').onclick = () => finish(false);
      document.getElementById('confirm-ok-btn').onclick = () => finish(true);
      document.getElementById('confirm-backdrop').addEventListener('click', (e) => {
        if (e.target.id === 'confirm-backdrop') finish(false);
      });
      focusIfDesktop(document.getElementById('confirm-cancel-btn'));
    });
  }

  function xhrUploadFormData(url, formData, { onProgress } = {}) {
    return new Promise((resolve, reject) => {
      const XHR = typeof XMLHttpRequest === 'function'
        ? XMLHttpRequest
        : (typeof window !== 'undefined' && typeof window.XMLHttpRequest === 'function' ? window.XMLHttpRequest : null);
      if (!XHR) {
        reject(new Error('当前环境不支持文件上传'));
        return;
      }
      const xhr = new XHR();
      xhr.open('POST', url, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('X-FK115-UI', '1');
      const uid = currentUserId();
      if (uid) xhr.setRequestHeader('X-FK115-User-Id', uid);
      if (xhr.upload && typeof onProgress === 'function') {
        xhr.upload.onprogress = (ev) => {
          const loaded = Number((ev && ev.loaded) || 0);
          const total = Number((ev && ev.total) || 0);
          const computable = Boolean(ev && ev.lengthComputable && total > 0);
          const pct = computable ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
          onProgress({ loaded, total, computable, pct });
        };
      }
      xhr.onload = () => {
        const raw = xhr.responseText || '';
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch (_) {}
        if (xhr.status === 401) {
          reject(recoverUnauthorized(data));
          return;
        }
        if (currentUserId() !== uid || (xhr.status === 409 && data?.error === 'USER_CONTEXT_MISMATCH')) {
          reject(recoverUserContext());
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data);
          return;
        }
        const msg = (data && typeof data === 'object' && (data.message || data.error)) || `上传失败 (${xhr.status})`;
        const err = new Error(msg);
        err.status = xhr.status;
        err.code = data && data.error;
        reject(err);
      };
      xhr.onerror = () => reject(new Error('网络错误，上传中断'));
      xhr.onabort = () => reject(new Error('上传已取消'));
      xhr.send(formData);
    });
  }

  const CHUNKED_UPLOAD_THRESHOLD = 20 * 1024 * 1024;
  const DEFAULT_UPLOAD_CHUNK_BYTES = 20 * 1024 * 1024;
  const CHUNKED_UPLOAD_RETRY_DELAYS = [600, 1500];

  function isRetryableChunkUploadError(err) {
    if (!err || err.name === 'AbortError' || err.recovered) return false;
    if (err.isTimeout || err.transient) return true;
    const status = Number(err.status);
    if (status === 0 || status === 429) return true;
    return status >= 500 && status < 600;
  }

  function makeUploadAbortError() {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    return err;
  }

  function xhrUploadChunk(url, chunkBlob, { onProgress, isCurrent } = {}) {
    return new Promise((resolve, reject) => {
      if (typeof isCurrent === 'function' && !isCurrent()) {
        reject(makeUploadAbortError());
        return;
      }
      const XHR = typeof XMLHttpRequest === 'function'
        ? XMLHttpRequest
        : (typeof window !== 'undefined' && typeof window.XMLHttpRequest === 'function' ? window.XMLHttpRequest : null);
      if (!XHR) {
        reject(new Error('当前环境不支持文件上传'));
        return;
      }
      const xhr = new XHR();
      xhr.open('PUT', url, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('X-FK115-UI', '1');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      const uid = currentUserId();
      if (uid) xhr.setRequestHeader('X-FK115-User-Id', uid);
      if (xhr.upload && typeof onProgress === 'function') {
        xhr.upload.onprogress = (ev) => {
          if (typeof isCurrent === 'function' && !isCurrent()) {
            if (typeof xhr.abort === 'function') xhr.abort();
            return;
          }
          const loaded = Number((ev && ev.loaded) || 0);
          const total = Number((ev && ev.total) || (chunkBlob && chunkBlob.size) || 0);
          const computable = Boolean(ev && (ev.lengthComputable || total > 0));
          onProgress({ loaded, total, computable });
        };
      }
      xhr.onload = () => {
        const raw = xhr.responseText || '';
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch (_) {}
        if (xhr.status === 401) {
          reject(recoverUnauthorized(data));
          return;
        }
        if (currentUserId() !== uid || (xhr.status === 409 && data?.error === 'USER_CONTEXT_MISMATCH')) {
          reject(recoverUserContext());
          return;
        }
        if (typeof isCurrent === 'function' && !isCurrent()) {
          reject(makeUploadAbortError());
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data);
          return;
        }
        const msg = (data && typeof data === 'object' && (data.message || data.error)) || `分片上传失败 (${xhr.status})`;
        const err = new Error(msg);
        err.status = xhr.status;
        err.code = data && (data.code || data.error);
        if (xhr.status === 0) err.transient = true;
        reject(err);
      };
      xhr.onerror = () => {
        const err = new Error('网络错误，分片上传中断');
        err.status = 0;
        err.transient = true;
        reject(err);
      };
      xhr.ontimeout = () => {
        const err = new Error('分片上传超时');
        err.status = 0;
        err.isTimeout = true;
        err.transient = true;
        reject(err);
      };
      xhr.onabort = () => reject(makeUploadAbortError());
      xhr.send(chunkBlob);
    });
  }

  async function uploadFileInChunks({
    baseURL,
    file,
    initBody = {},
    completeBody = {},
    chunkBytes = DEFAULT_UPLOAD_CHUNK_BYTES,
    retryDelays = CHUNKED_UPLOAD_RETRY_DELAYS,
    onProgress,
    onCompleting,
    isCurrent,
  }) {
    const checkCurrent = () => {
      if (typeof isCurrent === 'function' && !isCurrent()) {
        throw makeUploadAbortError();
      }
    };
    checkCurrent();
    const totalBytes = Math.max(0, Number(file && file.size) || 0);
    const requestedChunkBytes = Math.max(1, Math.floor(Number(chunkBytes) || DEFAULT_UPLOAD_CHUNK_BYTES));
    const initPayload = Object.assign({
      filename: (file && file.name) || 'upload.bin',
      totalBytes,
      chunkBytes: requestedChunkBytes,
    }, initBody || {});
    const initRes = await api(`${baseURL}/init`, {
      method: 'POST',
      body: initPayload,
    });
    const uploadId = String((initRes && initRes.uploadId) || '').trim();
    if (!uploadId) {
      throw new Error('分片上传初始化失败：缺少 uploadId');
    }
    const encodedId = encodeURIComponent(uploadId);
    const cleanup = () => {
      try {
        const p = api(`${baseURL}/${encodedId}`, { method: 'DELETE', allow401: true });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) {}
    };

    try {
      checkCurrent();
      const effectiveChunkBytes = Number(initRes && initRes.chunkBytes) > 0
        ? Math.floor(Number(initRes.chunkBytes))
        : requestedChunkBytes;
      const totalParts = totalBytes > 0 ? Math.ceil(totalBytes / effectiveChunkBytes) : 1;
      const delays = Array.isArray(retryDelays) ? retryDelays : CHUNKED_UPLOAD_RETRY_DELAYS;

      for (let partIndex = 0; partIndex < totalParts; partIndex += 1) {
        checkCurrent();
        const offset = partIndex * effectiveChunkBytes;
        const end = Math.min(totalBytes, offset + effectiveChunkBytes);
        const partSize = end - offset;
        const slice = typeof file.slice === 'function' ? file.slice(offset, end) : file;
        const partURL = `${baseURL}/${encodedId}/parts/${partIndex}`;

        for (let attempt = 0; attempt <= delays.length; attempt += 1) {
          checkCurrent();
          try {
            await xhrUploadChunk(partURL, slice, {
              isCurrent,
              onProgress: ({ loaded: partLoaded }) => {
                if (typeof onProgress !== 'function') return;
                const clampedPart = Math.min(partSize, Math.max(0, Number(partLoaded) || 0));
                const loaded = Math.min(totalBytes, offset + clampedPart);
                const pct = totalBytes > 0 ? Math.min(100, Math.round((loaded / totalBytes) * 100)) : 100;
                onProgress({
                  loaded,
                  total: totalBytes,
                  computable: true,
                  pct,
                  partIndex,
                  totalParts,
                });
              },
            });
            break;
          } catch (err) {
            if (attempt >= delays.length || !isRetryableChunkUploadError(err)) {
              throw err;
            }
            const waitMs = Math.max(0, Number(delays[attempt]) || 0);
            await new Promise((resolve) => setTimeout(resolve, waitMs));
          }
        }

        if (typeof onProgress === 'function') {
          const pct = totalBytes > 0 ? Math.min(100, Math.round((end / totalBytes) * 100)) : 100;
          onProgress({
            loaded: end,
            total: totalBytes,
            computable: true,
            pct,
            partIndex,
            totalParts,
          });
        }
      }

      checkCurrent();
      if (typeof onCompleting === 'function') onCompleting();
      return await api(`${baseURL}/${encodedId}/complete`, {
        method: 'POST',
        body: completeBody || {},
        isCurrent,
      });
    } catch (err) {
      if (!err || !err.recovered) {
        cleanup();
      }
      throw err;
    }
  }

  // --- Action Menus ---

  let actionMenuId = 0;

  function renderActionMenu(label, itemsHTML, accessibleLabel = label.replace(/ ▾$/, ''), sizeClass = 'btn-sm') {
    const panelId = `action-menu-panel-${++actionMenuId}`;
    const triggerClass = sizeClass ? `btn ${sizeClass} action-menu-trigger` : 'btn action-menu-trigger';
    return `<div class="action-menu">
      <button type="button" class="${triggerClass}" aria-label="${esc(accessibleLabel)}" aria-expanded="false" aria-controls="${panelId}">${esc(label)}</button>
      <div class="action-menu-panel" id="${panelId}" hidden>${itemsHTML}</div>
    </div>`;
  }

  function actionMenuItem(label, attributes = '', danger = false) {
    return `<button type="button" class="action-menu-item${danger ? ' action-menu-item-danger' : ''}" ${attributes}>${esc(label)}</button>`;
  }

  let activeActionMenu = null;

  function closeActionMenu(restoreFocus = false) {
    if (!activeActionMenu) return;
    const { menu, trigger, panel } = activeActionMenu;
    activeActionMenu = null;
    panel.hidden = true;
    menu.appendChild(panel);
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
  }

  function positionActionMenu() {
    if (!activeActionMenu) return;
    const { menu, trigger, panel } = activeActionMenu;
    const rect = trigger.getBoundingClientRect();
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    if (!trigger.isConnected || rect.bottom <= 0 || rect.top >= height) {
      closeActionMenu();
      return;
    }

    const margin = 8;
    const gap = 6;
    const panelWidth = panel.offsetWidth;
    const rightEdge = menu.parentElement.getBoundingClientRect().right;
    const alignRight = width < 600 || rect.left + panelWidth > Math.min(rightEdge, width - margin);
    const left = Math.max(margin, Math.min(alignRight ? rect.right - panelWidth : rect.left, width - panelWidth - margin));
    panel.style.left = alignRight ? '' : `${left}px`;
    panel.style.right = alignRight ? `${width - left - panelWidth}px` : '';

    const below = height - rect.bottom - gap - margin;
    const above = rect.top - gap - margin;
    const openAbove = panel.scrollHeight > below && above > below;
    panel.style.maxHeight = `${Math.max(0, Math.min(320, openAbove ? above : below))}px`;
    panel.style.top = openAbove ? '' : `${rect.bottom + gap}px`;
    panel.style.bottom = openAbove ? `${height - rect.top + gap}px` : '';
  }

  function handleActionMenuClick(event) {
    const trigger = event.target.closest('.action-menu-trigger');
    if (trigger) {
      if (activeActionMenu?.trigger === trigger) {
        closeActionMenu();
        return;
      }
      closeActionMenu();
      const menu = trigger.closest('.action-menu');
      const panel = menu.querySelector('.action-menu-panel');
      activeActionMenu = { menu, trigger, panel };
      // Keep the panel above neighboring cards and outside their overflow clips.
      document.body.appendChild(panel);
      panel.hidden = false;
      panel.scrollTop = 0;
      trigger.setAttribute('aria-expanded', 'true');
      positionActionMenu();
      if (activeActionMenu) panel.querySelector('.action-menu-item:not(:disabled)')?.focus({ preventScroll: true });
      return;
    }
    if (!activeActionMenu) return;
    const { panel } = activeActionMenu;
    if (!panel.contains(event.target) || event.target.closest('.action-menu-item')) {
      closeActionMenu(panel.contains(document.activeElement));
    }
  }

  function handleActionMenuKeydown(event) {
    if (event.key !== 'Escape' || !activeActionMenu) return;
    event.preventDefault();
    closeActionMenu(true);
  }

  // --- Navigation ---

  document.addEventListener('click', handleActionMenuClick);
  document.addEventListener('keydown', handleActionMenuKeydown);
  document.addEventListener('focusin', ({ target }) => {
    if (activeActionMenu && target !== activeActionMenu.trigger && !activeActionMenu.panel.contains(target)) closeActionMenu();
  });
  window.addEventListener('resize', positionActionMenu);
  window.addEventListener('scroll', positionActionMenu, { capture: true, passive: true });

  function navigate(target, replace = false, seriesCard = null) {
    const fromShelf = /^\/libraries(?:\/|$)/.test(location.pathname);
    const scrollTop = fromShelf || /^\/(?:libraries|series|books?)(?:[/?]|$)/.test(target);
    if (fromShelf && !replace) recordShelfAnchor(seriesCard);
    stopPolling();
    closeConfirmModal(false);
    closeModal();
    if (replace) {
      history.replaceState(null, '', target);
    } else {
      const fromPath = location.pathname;
      history.pushState({ fromPath }, '', target);
      if ('scrollRestoration' in history) history.scrollRestoration = 'auto';
    }
    return route({ reuseAuth: true, scrollTop });
  }

  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-nav]');
    if (!a) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    const href = a.getAttribute('href');
    if (!href || href.startsWith('/reader/') || href.startsWith('http')) return;
    if (a.hasAttribute('data-nav-back')) {
      let targetPathname = href;
      try {
        targetPathname = new URL(href, location.origin || 'http://localhost').pathname;
      } catch (_) {
        targetPathname = href.split(/[?#]/)[0] || '/';
      }
      if (typeof history !== 'undefined' && history.state && history.state.fromPath === targetPathname &&
          history.length > 1 && typeof history.back === 'function') {
        e.preventDefault();
        history.back();
        return;
      }
    }
    e.preventDefault();
    navigate(href, false, a.closest('[data-series-id]'));
  });

  window.addEventListener('popstate', (event) => {
    stopPolling();
    closeConfirmModal(false);
    closeModal();
    route({ shelfAnchor: event.state?.shelfAnchor });
  });

  function renderShell(activeNav, innerHTML, searchVal = '') {
    const app = document.getElementById('app');
    if (typeof unmaskApp === 'function') unmaskApp();
    const admin = isAdminUser();
    const accountLink = '/account';
    app.innerHTML = `
      <header class="topbar">
        <div class="topbar-inner">
          <a href="/" data-nav class="brand">
            <img class="brand-mark" src="${brandIconURL(state.theme)}" alt="">
            <span>MangaAlpha</span>
          </a>
          <nav class="topnav">
            <a href="/" data-nav class="${activeNav === 'home' ? 'active' : ''}">书架</a>
            <a href="/libraries" data-nav class="${activeNav === 'libraries' ? 'active' : ''}">浏览书库</a>
            <a href="/collections" data-nav class="${activeNav === 'collections' ? 'active' : ''}">收藏夹</a>
            <a href="/readlists" data-nav class="${activeNav === 'readlists' ? 'active' : ''}">阅读列表</a>
            <a href="/history" data-nav class="${activeNav === 'history' ? 'active' : ''}">历史</a>
            ${admin
              ? `<a href="/admin" data-nav class="${activeNav === 'admin' ? 'active' : ''}">管理后台</a>`
              : `<a href="/account" data-nav class="${activeNav === 'account' ? 'active' : ''}">账号设置</a>`}
          </nav>
          <form class="topbar-search" id="global-search-form">
            <span class="search-icon">⌕</span>
            <input type="text" id="global-search-input" placeholder="搜索书名、原目录名、作者…" value="${esc(searchVal)}">
          </form>
          <div class="topbar-actions">
            <button type="button" class="btn btn-sm" id="theme-toggle-btn" data-theme-btn title="${esc(themeButtonTitle(state.themeMode))}">${esc(themeButtonLabel(state.themeMode))}</button>
            ${state.auth.username ? `<a href="${accountLink}" data-nav class="user-pill${activeNav === 'account' ? ' active' : ''}" title="个人账号设置、显示偏好与 API Key">${esc(state.auth.username)}</a>` : ''}
            ${isAndroidClient() && (activeNav === 'admin' || activeNav === 'account') ? androidSettingsLink() : ''}
            ${admin && activeNav === 'admin' && isAndroidLocalClient() ? '<a class="btn btn-sm" href="/__android/stop">停止服务</a>' : ''}
            <button type="button" class="btn btn-sm" id="logout-btn">退出</button>
          </div>
        </div>
      </header>
      <main class="page-shell" id="page-content">${innerHTML}</main>
    `;
    document.getElementById('theme-toggle-btn').onclick = () => {
      setThemeMode(nextThemeMode(state.themeMode));
    };
    document.getElementById('logout-btn').onclick = async () => {
      try { await api('/admin/api/auth/logout', { method: 'POST', allow401: true }); } catch (_) {}
      state.authCheckedAt = 0;
      bumpCoverVersion();
      state.auth = { claimed: true, authenticated: false, userId: '', username: '', role: '', isAdmin: false, allowNsfw: false, showNsfw: false, allLibraries: false, authorizedLibrariesCount: 0, hasHiddenLibraries: false, version: '', codename: '', codenameQuote: '' };
      state.libraries = [];
      state.taxonomies = { loaded: false, genres: [], tags: [], publishers: [] };
      state.updateStatus = null;
      resetDisplayPrefs();
      navigate('/login', true);
    };
    document.getElementById('global-search-form').onsubmit = (e) => {
      e.preventDefault();
      const q = document.getElementById('global-search-input').value.trim();
      navigate(q ? `/libraries?q=${encodeURIComponent(q)}` : '/libraries');
    };
  }

  const mergedWorks = () => localStorage.getItem('fk115_merge_bangumi') === '1';

  function seriesVersionURL(seriesID) {
    return `/series/${encodeURIComponent(seriesID)}?versions=1`;
  }

  function seriesCardHTML(s, libraryID = '') {
    const meta = s.metadata || {};
    const title = meta.title || s.name || '未命名';
    const origDiff = s.name && s.name !== title ? s.name : '';
    const isOneShot = Boolean(s.oneshot);
    const pendingOverlay = typeof pendingSeriesCardOverlay === 'function' ? pendingSeriesCardOverlay(s) : null;
    const unread = pendingOverlay ? pendingOverlay.unread : Number(s.booksUnreadCount || 0);
    const total = Number(s.booksCount || 0);
    const read = pendingOverlay ? pendingOverlay.read : Number(s.booksReadCount || 0);
    const hasPendingSync = Boolean(pendingOverlay && pendingOverlay.hasPending);
    const pct = total > 0 ? Math.min(100, Math.round((read / total) * 100)) : 0;
    const score = typeof s.bgmScore === 'number' && s.bgmScore > 0 ? s.bgmScore.toFixed(1) : '';
    const sourceText = !libraryID ? librarySourceText(s.libraryId) : '';
    const subText = isOneShot
      ? (origDiff ? `单篇 · ${origDiff}` : '单篇')
      : (origDiff || `共 ${total} 册`);
    const subTooltip = isOneShot
      ? subText
      : (origDiff && total > 0 ? `${origDiff} · 共 ${total} 册` : subText);
    const href = mergedWorks() && s.bgmSubjectId && !isOneShot
      ? seriesVersionURL(s.id)
      : `/series/${encodeURIComponent(s.id)}`;
    return `
      <a href="${href}" data-nav class="poster-card" data-series-id="${esc(s.id)}"${isOneShot ? ' data-oneshot="1"' : ''}>
        <div class="poster-thumb">
          <img loading="lazy" src="${coverThumbURL('series', s.id)}" alt="${esc(title)}">
          ${score ? `<span class="poster-badge-top-left" title="Bangumi 评分 ${esc(score)}">★ ${esc(score)}</span>` : ''}
          ${unread > 0 ? `<span class="poster-badge-top-right" title="${unread} 册未读">${unread}</span>` : ''}
          ${isOneShot ? `<span class="poster-badge-bottom-left" title="单篇 (One-shot)">单篇</span>` : ''}
          ${hasPendingSync ? `<span class="poster-badge-bottom-right" data-pending-sync-series="${esc(s.id)}">待同步</span>` : ''}
          ${read > 0 ? `<div class="poster-progress-bar" title="已读 ${read} / ${total} 册"><span style="width:${pct}%"></span></div>` : ''}
        </div>
        <div class="poster-body">
          <div class="poster-title" title="${esc(title)}">${esc(title)}</div>
          <div class="poster-sub" title="${esc(subTooltip)}">${esc(subText)}</div>
          ${sourceText ? `<div class="poster-source" title="${esc(sourceText)}">${esc(sourceText)}</div>` : ''}
        </div>
      </a>
    `;
  }

  // A quiet placeholder grid used while the shelf list is still loading, so the
  // first paint keeps the same rhythm as the real poster grid.
  function posterSkeletonHTML(count = 12) {
    const titleWidths = [84, 72, 90, 68];
    const metaWidths = [48, 56, 42, 54];
    const blocks = [];
    for (let i = 0; i < Math.max(1, count); i += 1) {
      const tw = titleWidths[i % titleWidths.length];
      const mw = metaWidths[i % metaWidths.length];
      blocks.push(`<div class="poster-card poster-card-skeleton" aria-hidden="true">
        <div class="poster-thumb"></div>
        <div class="poster-body">
          <div class="skeleton-line skeleton-line-title" style="width:${tw}%"></div>
          <div class="skeleton-line skeleton-line-meta" style="width:${mw}%"></div>
        </div>
      </div>`);
    }
    return blocks.join('');
  }

  function posterSkeletonGridHTML(count = 12) {
    return `<div class="poster-grid" aria-hidden="true">${posterSkeletonHTML(count)}</div>`;
  }

  // Human-readable summaries for the currently applied shelf filters.
  const FILTER_CHIP_DEFS = [
    { key: 'q', label: '关键词' },
    { key: 'read_status', label: '阅读', values: { UNREAD: '未读', IN_PROGRESS: '阅读中', READ: '已读完' } },
    { key: 'scrape_status', label: '匹配', values: { matched: '已匹配', manual: '手动指定', unmatched: '未匹配', none: '尚未刮削', pending: '尚未刮削' } },
    { key: 'oneshot', label: '形态', values: { true: '单本 One-Shot', false: '多卷系列' } },
    { key: 'status', label: '连载', values: { ONGOING: '连载中', ENDED: '已完结', HIATUS: '休刊', ABANDONED: '中止' } },
    { key: 'genre', label: '类型' },
    { key: 'tag', label: '标签' },
    { key: 'publisher', label: '出版社' },
    { key: 'author', label: '作者' },
  ];

  function filterChipsHTML(sp) {
    const chips = [];
    for (const def of FILTER_CHIP_DEFS) {
      const raw = (sp.get(def.key) || '').trim();
      if (!raw) continue;
      // Own-property lookup only: values such as `constructor`/`toString` must
      // render as the raw filter value, never as inherited function source.
      const text = def.values && Object.prototype.hasOwnProperty.call(def.values, raw)
        ? def.values[raw]
        : raw;
      chips.push(`<button type="button" class="chip chip-removable" data-filter-clear="${esc(def.key)}" title="移除该筛选条件">${esc(def.label)}<strong>${esc(text)}</strong><span class="chip-x" aria-hidden="true">×</span></button>`);
    }
    if (chips.length > 1) chips.push('<button type="button" class="chip chip-clear" id="f-clear-all">清除全部</button>');
    return chips.join('');
  }

  // --- Setup & Login Views ---

  function renderSetup() {
    document.title = '初始化管理员 · MangaAlpha';
    const app = document.getElementById('app');
    if (typeof unmaskApp === 'function') unmaskApp();
    app.innerHTML = `
      <div class="auth-screen">
        <form class="auth-card" id="setup-form">
          <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
            <div class="brand"><img class="brand-mark" src="${brandIconURL(state.theme)}" alt=""><span>MangaAlpha</span></div>
            <div style="display:flex;flex-wrap:wrap;gap:8px">
              <button type="button" class="btn btn-sm" id="setup-theme-btn" data-theme-btn title="${esc(themeButtonTitle(state.themeMode))}">${esc(themeButtonLabel(state.themeMode))}</button>
              ${isAndroidClient() ? androidSettingsLink() : ''}
            </div>
          </div>
          <h1>初始化管理员账号</h1>
          <p class="lead">欢迎使用 MangaAlpha。首次启用后请设置管理员用户名与登录密码，设置完成后书架、Komga 与 OPDS 接口均受鉴权保护。</p>
          <div class="field">
            <label for="setup-user">管理员用户名</label>
            <input id="setup-user" type="text" autocomplete="username" placeholder="请自定义用户名（2-64 个字符）" required>
          </div>
          <div class="field">
            <label for="setup-pass">登录密码</label>
            <input id="setup-pass" type="password" autocomplete="new-password" placeholder="至少 8 位字符" required>
          </div>
          <div class="field">
            <label for="setup-pass2">确认登录密码</label>
            <input id="setup-pass2" type="password" autocomplete="new-password" placeholder="再次输入登录密码" required>
          </div>
          <button type="submit" class="btn btn-primary btn-lg" style="width:100%;margin-top:6px" id="setup-submit">完成初始化并进入书架</button>
        </form>
      </div>`;
    document.getElementById('setup-theme-btn').onclick = () => setThemeMode(nextThemeMode(state.themeMode));
    focusIfDesktop(document.getElementById('setup-user'));
    document.getElementById('setup-form').onsubmit = async (e) => {
      e.preventDefault();
      const username = document.getElementById('setup-user').value.trim();
      const password = document.getElementById('setup-pass').value;
      const password2 = document.getElementById('setup-pass2').value;
      if (username.length < 2) { toast('用户名至少需要 2 个字符', 'error'); return; }
      if (password.length < 8) { toast('密码至少需要 8 位字符', 'error'); return; }
      if (password !== password2) { toast('两次输入的密码不一致', 'error'); return; }
      const btn = document.getElementById('setup-submit');
      btn.disabled = true;
      try {
        const timeoutMs = typeof resolveAuthTimeoutMs === 'function' ? resolveAuthTimeoutMs() : 8000;
        const callSetup = (signal) => api('/admin/api/auth/setup', {
          method: 'POST',
          body: { username, password },
          allow401: true,
          ...(signal ? { signal } : {}),
        });
        const res = typeof withRequestTimeout === 'function'
          ? await withRequestTimeout(callSetup, { timeoutMs, code: 'AUTH_SETUP_TIMEOUT', message: '初始化请求超时，请检查网络后重试' })
          : await callSetup();
        state.authCheckedAt = 0;
        state.auth = {
          claimed: true,
          authenticated: true,
          userId: res.userId || 'admin',
          username: res.username,
          role: res.role || 'admin',
          isAdmin: true,
          allowNsfw: true,
          showNsfw: false,
          allLibraries: true,
        };
        bumpCoverVersion();
        state.libraries = [];
        state.taxonomies = { loaded: false, genres: [], tags: [], publishers: [] };
        resetDisplayPrefs();
        toast('管理员账号设置成功');
        navigate('/', true);
      } catch (err) {
        toast(err.message, 'error');
        btn.disabled = false;
      }
    };
  }

  function renderLogin() {
    document.title = '登录 · MangaAlpha';
    const params = new URLSearchParams(location.search);
    const redirect = params.get('redirect') || '/';
    const app = document.getElementById('app');
    if (typeof unmaskApp === 'function') unmaskApp();
    app.innerHTML = `
      <div class="auth-screen">
        <form class="auth-card" id="login-form">
          <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
            <div class="brand"><img class="brand-mark" src="${brandIconURL(state.theme)}" alt=""><span>MangaAlpha</span></div>
            <div style="display:flex;flex-wrap:wrap;gap:8px">
              <button type="button" class="btn btn-sm" id="login-theme-btn" data-theme-btn title="${esc(themeButtonTitle(state.themeMode))}">${esc(themeButtonLabel(state.themeMode))}</button>
              ${isAndroidClient() ? androidSettingsLink() : ''}
            </div>
          </div>
          <h1>登录书架</h1>
          <p class="lead">请输入用户名与密码访问漫画书库与内置阅读器。</p>
          <div class="field">
            <label for="login-user">用户名</label>
            <input id="login-user" type="text" autocomplete="username" placeholder="请输入用户名" required>
          </div>
          <div class="field">
            <label for="login-pass">密码</label>
            <input id="login-pass" type="password" autocomplete="current-password" placeholder="登录密码" required>
          </div>
          <button type="submit" class="btn btn-primary btn-lg" style="width:100%;margin-top:6px" id="login-submit">登录</button>
        </form>
      </div>`;
    document.getElementById('login-theme-btn').onclick = () => setThemeMode(nextThemeMode(state.themeMode));
    focusIfDesktop(document.getElementById('login-user'));
    document.getElementById('login-form').onsubmit = async (e) => {
      e.preventDefault();
      const username = document.getElementById('login-user').value.trim();
      const password = document.getElementById('login-pass').value;
      const btn = document.getElementById('login-submit');
      btn.disabled = true;
      try {
        const timeoutMs = typeof resolveAuthTimeoutMs === 'function' ? resolveAuthTimeoutMs() : 8000;
        const callLogin = (signal) => api('/admin/api/auth/login', {
          method: 'POST',
          body: { username, password },
          allow401: true,
          ...(signal ? { signal } : {}),
        });
        const res = typeof withRequestTimeout === 'function'
          ? await withRequestTimeout(callLogin, { timeoutMs, code: 'AUTH_LOGIN_TIMEOUT', message: '登录请求超时，请检查网络后重试' })
          : await callLogin();
        state.authCheckedAt = 0;
        state.auth = {
          claimed: true,
          authenticated: true,
          userId: res.userId || '',
          username: res.username,
          role: res.role || 'user',
          isAdmin: Boolean(res.isAdmin),
          allowNsfw: Boolean(res.allowNsfw),
          showNsfw: Boolean(res.showNsfw),
          allLibraries: Boolean(res.allLibraries),
        };
        bumpCoverVersion();
        state.libraries = [];
        state.taxonomies = { loaded: false, genres: [], tags: [], publishers: [] };
        resetDisplayPrefs();
        navigate(safeRedirectTarget(redirect), true);
      } catch (err) {
        toast(err.message || '用户名或密码错误', 'error');
        btn.disabled = false;
      }
    };
  }

  // --- Home View (/) ---

  function renderHome() {
    document.title = '书架 · MangaAlpha';
    const seq = routeSeq;
    teardownHomeGridObserver();
    const continueSize = displayPref('homeContinueSize');
    const updatedSize = displayPref('homeUpdatedSize');
    const addedSize = displayPref('homeAddedSize');
    const allDisabled = continueSize === 0 && updatedSize === 0 && addedSize === 0;
    const skeletonCount = updatedSize > 0 ? homeSkeletonCount(updatedSize) : 0;
    renderShell('home', `<section id="home-libs"></section>
      <section id="home-continue" aria-live="polite"></section>
      <section id="home-updated" aria-live="polite">${updatedSize > 0 ? `
        <div class="section-block">
          <div class="section-head"><h2>最近更新</h2></div>
          ${posterSkeletonGridHTML(skeletonCount)}
        </div>` : ''}</section>
      <section id="home-added" aria-live="polite"></section>
      <section id="home-empty" aria-live="polite"></section>`);
    function load(slot, fetchData, render, afterRender) {
      fetchData().then((data) => {
        if (seq !== routeSeq) return;
        const target = document.getElementById(slot);
        if (target) {
          target.innerHTML = render(data);
          if (typeof afterRender === 'function') afterRender(target, data);
        }
      }).catch((err) => {
        if (seq !== routeSeq) return;
        const target = document.getElementById(slot);
        if (!target) return;
        target.innerHTML = `<div class="empty-box">${esc(err.message)} <button type="button" class="btn btn-sm">重试</button></div>`;
        target.querySelector('button').onclick = () => load(slot, fetchData, render, afterRender);
      });
    }
    const seriesURL = mergedWorks() ? '/admin/api/bookshelf/series?merge_bangumi=1&' : '/api/v1/series?';
    let initialLibsPromise = api('/api/v1/libraries');
    const libsReady = initialLibsPromise.then((libs) => {
      if (seq === routeSeq) state.libraries = libs || [];
      return libs || [];
    }).catch(() => state.libraries || []);
    load('home-libs', () => {
      const p = initialLibsPromise || api('/api/v1/libraries');
      initialLibsPromise = null;
      return p;
    }, (libs) => {
      state.libraries = libs || [];
      const emptyEl = document.getElementById('home-empty');
      let html = '';
      const allAuthorizedHidden = state.libraries.length === 0 && Boolean(
        state.auth && (state.auth.hasHiddenLibraries || Number(state.auth.authorizedLibrariesCount || 0) > 0),
      );
      if (state.libraries.length === 0) {
        if (emptyEl) emptyEl.innerHTML = '';
        if (allAuthorizedHidden) {
          html += `
            <div class="card" style="text-align:center;padding:38px 20px">
              <h2>当前已隐藏全部已授权书库</h2>
              <p style="color:var(--text-secondary);max-width:540px;margin:8px auto 18px">
                你在「账号设置」中已将全部已授权书库设为隐藏，因此书架、历史与外部客户端暂不展示任何书库。可前往账号设置恢复显示。
              </p>
              <a href="/account" data-nav class="btn btn-primary">前往账号设置恢复显示</a>
            </div>`;
        } else {
          html += isAdminUser() ? `
            <div class="card" style="text-align:center;padding:38px 20px">
              <h2>欢迎来到 MangaAlpha 书架</h2>
              <p style="color:var(--text-secondary);max-width:540px;margin:8px auto 18px">
                当前暂无可展示的书库（尚未创建书库，或所有书库均已设为隐藏）。支持挂载 <strong>115 网盘目录</strong>、<strong>本地 / SMB 挂载目录</strong> 与 <strong>WebDAV 远程目录（CloudDrive2 / OpenList / NAS）</strong>，并支持 Bangumi 中文元数据刮削与内置简体中文双页阅读器。
              </p>
              <a href="/admin?tab=libraries" data-nav class="btn btn-primary">前往管理后台管理书库</a>
            </div>` : `
            <div class="card" style="text-align:center;padding:38px 20px">
              <h2>欢迎来到 MangaAlpha 书架</h2>
              <p style="color:var(--text-secondary);max-width:540px;margin:8px auto 18px">
                当前账号暂无可访问的书库。请联系管理员在「用户管理」中为你分配书库访问权限。
              </p>
              <a href="/account" data-nav class="btn btn-primary">查看账号设置</a>
            </div>`;
        }
      } else if (emptyEl) {
        emptyEl.innerHTML = allDisabled ? `
          <div class="card" style="text-align:center;padding:38px 20px;max-width:560px;margin:18px auto 0">
            <h2>首页展示板块已全部关闭</h2>
            <p style="color:var(--text-secondary);max-width:460px;margin:8px auto 18px">
              「继续阅读」「最近更新」「最新入库」当前均已关闭，可在账号设置中随时重新开启。
            </p>
            <div style="display:flex;justify-content:center;flex-wrap:wrap;gap:10px">
              <a href="/libraries" data-nav class="btn btn-primary">浏览书库</a>
              <a href="/account" data-nav class="btn">账号设置</a>
            </div>
          </div>` : '';
      }

      return html;
    });
    if (continueSize > 0) {
      const continueFetchSize = homeContinueFetchSize(continueSize);
      load(
        'home-continue',
        () => api(`/admin/api/bookshelf/continue-reading?size=${continueFetchSize}&merge_bangumi=${mergedWorks() ? '1' : '0'}`),
        (res) => renderHomeContinueHTML(res, continueSize),
        (target) => syncHomeSlotGrid(target, seq),
      );
    }
    if (updatedSize > 0) {
      const updatedFetchSize = homePosterFetchSize(updatedSize);
      load('home-updated', () => Promise.all([api(seriesURL + 'sort=lastModifiedDate,desc&size=' + updatedFetchSize), libsReady]).then(([data]) => data), (res) => {
        const updatedList = res?.content || [];
        let html = '';
        if (updatedList.length > 0) {
          html += `
            <section class="section-block">
              <div class="section-head">
                <h2>最近更新</h2>
                <a href="/libraries?sort=lastModifiedDate,desc" data-nav class="more-link">更多 →</a>
              </div>
              <div class="poster-grid" data-home-grid="poster" data-home-target="${esc(String(updatedSize))}">${updatedList.map((x) => seriesCardHTML(x)).join('')}</div>
            </section>`;
        }

        return html;
      }, (target) => syncHomeSlotGrid(target, seq));
    }
    if (addedSize > 0) {
      const addedFetchSize = homePosterFetchSize(addedSize);
      load('home-added', () => Promise.all([api(seriesURL + 'sort=createdDate,desc&size=' + addedFetchSize), libsReady]).then(([data]) => data), (res) => {
        const addedList = res?.content || [];
        let html = '';
        if (addedList.length > 0) {
          html += `
            <section class="section-block">
              <div class="section-head">
                <h2>最新入库</h2>
                <a href="/libraries?sort=createdDate,desc" data-nav class="more-link">更多 →</a>
              </div>
              <div class="poster-grid" data-home-grid="poster" data-home-target="${esc(String(addedSize))}">${addedList.map((x) => seriesCardHTML(x)).join('')}</div>
            </section>`;
        }

        return html;
      }, (target) => syncHomeSlotGrid(target, seq));
    }
  }

  function renderHomeContinueHTML(res, targetSize = null) {
    const validGroups = (res?.content || []).filter((g) => {
      const rawBook = (g && g.primary) || g;
      return Boolean(rawBook && rawBook.id);
    });
    if (validGroups.length === 0) return '';
    const resolvedTarget = Number(targetSize) > 0
      ? Math.floor(Number(targetSize))
      : (typeof displayPref === 'function' ? Number(displayPref('homeContinueSize')) || validGroups.length : validGroups.length);
    const totalInProgress = Math.max(validGroups.length, Number(res?.totalElements || 0));
    return `
      <section class="section-block">
        <div class="section-head">
          <h2>继续阅读</h2>
        </div>
        <div class="continue-grid" data-home-grid="continue" data-home-target="${esc(String(resolvedTarget))}" data-home-total="${esc(String(totalInProgress))}">
          ${validGroups.map((g) => {
            const rawBook = (g && g.primary) || g;
            const b = typeof mergePendingBookProgress === 'function' ? mergePendingBookProgress(rawBook) : rawBook;
            const rp = b.readProgress;
            const completed = Boolean(rp && rp.completed);
            const pg = (rp && rp.page) || 1;
            const totalPg = (b.media && b.media.pagesCount) || 0;
            const readerURL = `/reader/series/${encodeURIComponent(b.seriesId)}/book/${encodeURIComponent(b.id)}?page=${completed ? 1 : pg}`;
            const seriesURL = `/series/${encodeURIComponent(b.seriesId)}${g && g.mergedByBangumi && g.bgmSubjectId ? '?versions=1' : ''}`;
            const seriesTitle = b.seriesTitle || b.name || '未命名';
            const bookTitle = (b.metadata && b.metadata.title) ? b.metadata.title : b.name;
            const otherInProgress = Number((g && g.otherInProgressCount) || 0);
            const statusBadge = completed
              ? '<span class="badge badge-success">已读完</span>'
              : (rp && rp.page > 0)
                ? `<span class="badge badge-accent">第 ${pg}${totalPg > 0 ? ` / ${totalPg}` : ''} 页</span>`
                : '<span class="badge">未读</span>';
            return `
              <div class="continue-card">
                <a href="${seriesURL}" data-nav>
                  <img loading="lazy" src="${coverThumbURL('series', b.seriesId)}" alt="">
                </a>
                <div class="continue-info">
                  <a href="${seriesURL}" data-nav class="continue-series" title="${esc(seriesTitle)}">${esc(seriesTitle)}</a>
                  <div class="continue-book" title="${esc(bookTitle)}">${esc(bookTitle)}</div>
                  <div class="continue-badges">
                    ${statusBadge}
                    ${b._pendingSync ? `<span class="badge badge-warn" data-pending-sync-book="${esc(b.id)}">待同步</span>` : ''}
                    ${otherInProgress > 0 ? `<span class="badge" title="同作品还有 ${otherInProgress} 卷正在阅读，点击系列名查看全部卷">另有 ${otherInProgress} 卷在读</span>` : ''}
                  </div>
                </div>
                <a href="${readerURL}" class="btn btn-primary btn-sm">${completed ? '重读' : '继续读'}</a>
              </div>`;
          }).join('')}
        </div>
      </section>`;
  }

  let homeGridObserver = null;
  let homeGridObserverSeq = -1;
  let homeGridResizeHandler = null;
  const homeGridObservedSlots = new Map();

  function homePosterFetchSize(targetSize) {
    const n = Math.max(0, Math.floor(Number(targetSize) || 0));
    if (n <= 0) return 0;
    return Math.min(48, n + 8);
  }

  function homeContinueFetchSize(targetSize) {
    const n = Math.max(0, Math.floor(Number(targetSize) || 0));
    if (n <= 0) return 0;
    return Math.min(32, n + 4);
  }

  function measureGridColumns(gridEl, kind = '') {
    const isContinue = kind === 'continue' || Boolean(
      gridEl && (
        (gridEl.classList && typeof gridEl.classList.contains === 'function' && gridEl.classList.contains('continue-grid')) ||
        String(gridEl.className || '').split(/\s+/).includes('continue-grid')
      ),
    );
    const getCS = typeof getComputedStyle === 'function'
      ? getComputedStyle
      : (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' ? window.getComputedStyle : null);
    if (gridEl && (gridEl.className || gridEl.nodeType === 1) && getCS) {
      try {
        const cs = getCS(gridEl);
        const gtc = String((cs && cs.gridTemplateColumns) || '').trim();
        if (gtc && gtc !== 'none' && !/repeat\(|minmax\(/i.test(gtc)) {
          const tracks = gtc.split(/\s+/).filter(Boolean);
          if (tracks.length > 0 && tracks.every((t) => /^\d+(?:\.\d+)?px$/i.test(t) && parseFloat(t) > 0)) {
            return tracks.length;
          }
        }
      } catch (_) {}
    }
    const winWidth = typeof window !== 'undefined' ? Number(window.innerWidth || 0) : 0;
    const elWidth = gridEl ? Number(gridEl.clientWidth || 0) : 0;
    const width = elWidth > 0 ? elWidth : winWidth;
    if (!(width > 0)) return 1;
    const narrow = (winWidth > 0 ? winWidth : width) <= 780;
    if (isContinue) {
      if (narrow) return 1;
      return Math.max(1, Math.floor((width + 14) / (290 + 14)));
    }
    const minCol = narrow ? 132 : 164;
    const gap = narrow ? 12 : 16;
    return Math.max(1, Math.floor((width + gap) / (minCol + gap)));
  }

  function alignedGridPageSize(targetSize, cols) {
    return Number.isFinite(cols) && cols > 1
      ? Math.max(cols, Math.round(targetSize / cols) * cols)
      : targetSize;
  }

  function pageGridColumns(grid, container = document.getElementById('page-content')) {
    if (grid?.clientWidth > 0) return measureGridColumns(grid, 'poster');
    if (!(container?.clientWidth > 0)) return 1;
    const narrow = (window.innerWidth || container.clientWidth) <= 780;
    return measureGridColumns({ clientWidth: Math.max(1, container.clientWidth - (narrow ? 24 : 36)) }, 'poster');
  }

  function calcHomePosterVisibleCount(available, targetSize, cols) {
    const avail = Math.max(0, Math.floor(Number(available) || 0));
    const n = Math.max(0, Math.floor(Number(targetSize) || 0));
    const c = Math.max(1, Math.floor(Number(cols) || 1));
    if (avail === 0 || n === 0) return 0;
    if (c <= 1) return Math.min(avail, n);
    if (avail <= c) return avail;
    const nearestRows = Math.max(1, Math.round(n / c));
    const ideal = nearestRows * c;
    if (avail >= ideal) return ideal;
    return Math.max(c, Math.floor(avail / c) * c);
  }

  function calcHomeContinueVisibleCount(available, totalElements, targetSize, cols) {
    const avail = Math.max(0, Math.floor(Number(available) || 0));
    const n = Math.max(0, Math.floor(Number(targetSize) || 0));
    const c = Math.max(1, Math.floor(Number(cols) || 1));
    if (avail === 0 || n === 0) return 0;
    const totalInProgress = Math.max(avail, Math.max(0, Math.floor(Number(totalElements) || 0)));
    if (totalInProgress <= n) return avail;
    if (c <= 1) return Math.min(avail, n);
    if (avail < c) return avail;
    const nearestRows = Math.max(1, Math.round(n / c));
    const ideal = nearestRows * c;
    if (avail >= ideal) return ideal;
    return Math.max(c, Math.floor(avail / c) * c);
  }

  function homeSkeletonCount(targetSize) {
    const n = Math.max(0, Math.floor(Number(targetSize) || 0));
    if (n <= 0) return 0;
    const host = typeof document !== 'undefined' && typeof document.getElementById === 'function'
      ? document.getElementById('page-content')
      : null;
    const winWidth = typeof window !== 'undefined' ? Number(window.innerWidth || 0) : 0;
    const hostWidth = host ? Number(host.clientWidth || 0) : 0;
    const shellWidth = hostWidth > 0 ? Math.min(1440, hostWidth) : Math.min(1440, winWidth);
    const narrow = (winWidth > 0 ? winWidth : shellWidth) <= 780;
    const padX = narrow ? 24 : 36;
    const netWidth = shellWidth > 0 ? Math.max(0, shellWidth - padX) : 0;
    const cols = measureGridColumns(netWidth > 0 ? { clientWidth: netWidth } : null, 'poster');
    if (cols <= 1) return Math.min(8, n);
    if (n < cols) return n;
    const target = Math.min(n, Math.max(cols, 8));
    const rows = Math.max(1, Math.round(target / cols));
    if (rows * cols > n) {
      return Math.max(cols, Math.floor(n / cols) * cols);
    }
    return rows * cols;
  }

  function alignHomeGridElement(gridEl) {
    if (!gridEl) return 0;
    const kind = (typeof gridEl.getAttribute === 'function' && gridEl.getAttribute('data-home-grid')) || '';
    const targetSize = Number((typeof gridEl.getAttribute === 'function' && gridEl.getAttribute('data-home-target')) || 0);
    if (!kind || !(targetSize > 0)) return 0;
    const rawCards = gridEl.children
      ? Array.from(gridEl.children)
      : (typeof gridEl.querySelectorAll === 'function'
        ? Array.from(gridEl.querySelectorAll(kind === 'continue' ? '.continue-card' : '.poster-card'))
        : []);
    if (rawCards.length === 0) return 0;
    const cols = measureGridColumns(gridEl, kind);
    let visibleCount;
    if (kind === 'continue') {
      const totalElements = Number((typeof gridEl.getAttribute === 'function' && gridEl.getAttribute('data-home-total')) || 0);
      visibleCount = calcHomeContinueVisibleCount(rawCards.length, totalElements, targetSize, cols);
    } else {
      visibleCount = calcHomePosterVisibleCount(rawCards.length, targetSize, cols);
    }
    for (let i = 0; i < rawCards.length; i += 1) {
      const shouldHide = i >= visibleCount;
      if (rawCards[i].hidden !== shouldHide) {
        rawCards[i].hidden = shouldHide;
      }
    }
    return visibleCount;
  }

  function isHomeGridRouteActive(expectedSeq) {
    if (expectedSeq !== routeSeq) return false;
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return false;
    const anchor = document.getElementById('home-updated');
    return Boolean(anchor && anchor.isConnected !== false);
  }

  function teardownHomeGridObserver() {
    if (homeGridObserver) {
      try { homeGridObserver.disconnect(); } catch (_) {}
      homeGridObserver = null;
    }
    homeGridObserverSeq = -1;
    homeGridObservedSlots.clear();
    if (homeGridResizeHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      try { window.removeEventListener('resize', homeGridResizeHandler); } catch (_) {}
      homeGridResizeHandler = null;
    }
  }

  function observeHomeGrid(gridEl, seq, slotKey = '') {
    if (!gridEl || !isHomeGridRouteActive(seq)) {
      if (seq !== routeSeq) teardownHomeGridObserver();
      return;
    }
    const RO = typeof ResizeObserver === 'function'
      ? ResizeObserver
      : (typeof window !== 'undefined' && typeof window.ResizeObserver === 'function' ? window.ResizeObserver : null);
    if (RO) {
      if (!homeGridObserver || homeGridObserverSeq !== seq) {
        teardownHomeGridObserver();
        homeGridObserverSeq = seq;
        homeGridObserver = new RO((entries) => {
          if (!isHomeGridRouteActive(seq)) {
            teardownHomeGridObserver();
            return;
          }
          const list = Array.isArray(entries) ? entries : [];
          for (let i = 0; i < list.length; i += 1) {
            const target = list[i] && list[i].target;
            if (target && target.isConnected !== false) {
              alignHomeGridElement(target);
            }
          }
        });
      }
      if (slotKey) {
        const prev = homeGridObservedSlots.get(slotKey);
        if (prev && prev !== gridEl && typeof homeGridObserver.unobserve === 'function') {
          try { homeGridObserver.unobserve(prev); } catch (_) {}
        }
        homeGridObservedSlots.set(slotKey, gridEl);
      }
      homeGridObserver.observe(gridEl);
      return;
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      if (homeGridObserverSeq !== seq) {
        teardownHomeGridObserver();
        homeGridObserverSeq = seq;
        homeGridResizeHandler = () => {
          if (!isHomeGridRouteActive(seq)) {
            teardownHomeGridObserver();
            return;
          }
          ['home-continue', 'home-updated', 'home-added'].forEach((id) => {
            const slot = document.getElementById(id);
            const g = slot && typeof slot.querySelector === 'function' ? slot.querySelector('[data-home-grid]') : null;
            if (g) alignHomeGridElement(g);
          });
        };
        window.addEventListener('resize', homeGridResizeHandler);
      }
    }
  }

  function syncHomeSlotGrid(slotEl, seq) {
    if (!slotEl || typeof slotEl.querySelector !== 'function') return;
    const slotKey = slotEl.id || '';
    const unobserveSlot = () => {
      if (!slotKey || !homeGridObservedSlots.has(slotKey)) return;
      const prev = homeGridObservedSlots.get(slotKey);
      if (prev && homeGridObserver && typeof homeGridObserver.unobserve === 'function') {
        try { homeGridObserver.unobserve(prev); } catch (_) {}
      }
      homeGridObservedSlots.delete(slotKey);
    };
    const gridEl = slotEl.querySelector('[data-home-grid]');
    if (!gridEl) {
      unobserveSlot();
      return;
    }
    const kind = (typeof gridEl.getAttribute === 'function' && gridEl.getAttribute('data-home-grid')) || '';
    const cards = gridEl.children
      ? Array.from(gridEl.children)
      : (typeof gridEl.querySelectorAll === 'function'
        ? Array.from(gridEl.querySelectorAll(kind === 'continue' ? '.continue-card' : '.poster-card'))
        : []);
    if (cards.length === 0) {
      unobserveSlot();
      return;
    }
    alignHomeGridElement(gridEl);
    observeHomeGrid(gridEl, seq, slotKey);
  }

  // --- Libraries Browse View ---

  async function renderLibraries(libraryID, { silent = false, scrollTop = false, shelfAnchor = null, resize = false, throwOnAccessError = false, throwOnError = false, signal = null } = {}) {
    const seq = routeSeq;
    const reqSeq = (state.shelfReqSeq = (state.shelfReqSeq || 0) + 1);
    const startPathname = location.pathname || '';
    let startSearch = location.search || '';
    const previousView = state.shelfView;
    let renderedView = null;
    const shelfUserId = (state.auth && state.auth.userId) || '';
    const isStillCurrent = () => seq === routeSeq
      && (renderedView ? state.shelfView === renderedView : reqSeq === state.shelfReqSeq)
      && ((state.auth && state.auth.userId) || '') === shelfUserId
      && (!silent || ((location.pathname || '') === startPathname && (location.search || '') === startSearch));
    const prevAdvOpen = silent ? Boolean(document.getElementById('filter-advanced-panel') && !document.getElementById('filter-advanced-panel').hidden) : false;
    const prevSelectSnapshots = silent ? new Map() : null;
    if (silent) {
      ['f-genre', 'f-tag', 'f-pub'].forEach((id) => {
        const el = document.getElementById(id);
        if (el && !el.disabled && el.innerHTML) {
          prevSelectSnapshots.set(id, { html: el.innerHTML, value: el.value });
        }
      });
      state.shelfRefreshAbort?.abort();
    } else {
      teardownShelfObserver();
    }
    const sp = new URLSearchParams(location.search);
    const q = sp.get('q') || '';
    const readStatus = sp.get('read_status') || '';
    const scrapeStatus = sp.get('scrape_status') || '';
    const oneshot = sp.get('oneshot') || '';
    const seriesStatus = sp.get('status') || '';
    const genre = sp.get('genre') || '';
    const tag = sp.get('tag') || '';
    const publisher = sp.get('publisher') || '';
    const author = sp.get('author') || '';
    const sort = sp.get('sort') || 'lastModifiedDate,desc';
    // Match the backend (`strings.Contains(strings.ToLower(strings.TrimSpace(sort)), "random")`)
    // so variants like `Random` or `random,desc` also use `ORDER BY RANDOM()`.
    // Such sorts reshuffle on every request, so appending pages would silently
    // drop works that were never sampled while the footer still claimed
    // "loaded everything". Random roaming stays on plain pagination.
    const isRandomSort = sort.trim().toLowerCase().includes('random');
    const infiniteEnabled = Boolean(displayPref('shelfInfiniteScroll'));
    const infinite = infiniteEnabled && !isRandomSort;
    const rawPage = Math.max(0, parseInt(sp.get('page') || '0', 10) || 0);
    let page = infinite ? 0 : rawPage;
    const targetSize = displayPref('shelfPageSize');

    const buildURL = (overrides = {}) => {
      const nextLib = overrides.libraryID !== undefined ? overrides.libraryID : libraryID;
      const base = nextLib ? `/libraries/${encodeURIComponent(nextLib)}` : '/libraries';
      const nextSp = new URLSearchParams(location.search);
      Object.entries(overrides).forEach(([k, v]) => {
        if (k === 'libraryID') return;
        if (v === '' || v === null || v === undefined) nextSp.delete(k);
        else nextSp.set(k, String(v));
      });
      if (overrides.page === undefined) nextSp.delete('page');
      const qs = nextSp.toString();
      return qs ? `${base}?${qs}` : base;
    };

    document.title = '浏览书库 · MangaAlpha';
    if (!silent) {
      // Cards already in the DOM were rendered for one specific account. A sibling
      // tab can switch users, so reuse them only for that same user and fall back
      // to the skeleton otherwise — never hand another account's titles over.
      const oldList = document.getElementById('library-cards');
      const staleList = document.getElementById('library-updating');
      const cardsOwner = oldList?.getAttribute('data-user-id') ?? staleList?.getAttribute('data-user-id') ?? null;
      // Fail closed on an empty userId: an old `data-user-id=""` grid is not a
      // safe preview for any account.
      const currentCards = Boolean(shelfUserId) && cardsOwner === shelfUserId
        ? (oldList?.innerHTML || staleList?.innerHTML || '')
        : '';
      renderShell('libraries', currentCards
        ? `<p id="library-list-status" class="list-status" role="status">正在更新列表…</p><div id="library-updating" class="poster-grid poster-grid-stale" data-user-id="${esc(shelfUserId)}" inert>${currentCards}</div>`
        : `<p id="library-list-status" class="visually-hidden" role="status">正在加载漫画列表…</p><div id="library-skeleton" class="poster-grid" aria-hidden="true">${posterSkeletonHTML(12)}</div>`, q);
    }

    const gridColumns = () => pageGridColumns(document.getElementById('library-cards')
      || document.getElementById('library-skeleton') || document.getElementById('library-updating'));
    const size = silent && !resize && previousView?.size
      ? previousView.size : alignedGridPageSize(targetSize, gridColumns());

    // Abort the request when the route or the filters change, so a slow page
    // cannot land on a newer view (or trip the global 401 redirect) after the
    // user has already navigated away.
    const shelfAbort = typeof AbortController === 'function' ? new AbortController() : null;
    let onOuterSignalAbort = null;
    if (shelfAbort && signal) {
      if (signal.aborted) {
        shelfAbort.abort();
      } else if (typeof signal.addEventListener === 'function') {
        onOuterSignalAbort = () => {
          try { shelfAbort.abort(); } catch (_) {}
        };
        signal.addEventListener('abort', onOuterSignalAbort, { once: true });
      }
    }
    if (silent) state.shelfRefreshAbort = shelfAbort;
    else state.shelfAbort = shelfAbort;
    // Always build the opts object (even without AbortController) so every shelf
    // read carries the current user id. auth.go rejects a stale X-FK115-User-Id
    // with 409 USER_CONTEXT_MISMATCH after a cross-tab account switch instead of
    // letting another account's titles land in this DOM.
    const apiOpts = {};
    if (shelfAbort) apiOpts.signal = shelfAbort.signal;
    else if (signal) apiOpts.signal = signal;
    if (shelfUserId) apiOpts.headers = { 'X-FK115-User-Id': shelfUserId };

    try {
      const apiParams = new URLSearchParams();
      apiParams.set('sort', sort);
      if (libraryID) apiParams.set('library_id', libraryID);
      if (q) apiParams.set('search', q);
      if (readStatus) apiParams.set('read_status', readStatus);
      if (scrapeStatus) apiParams.set('scrape_status', scrapeStatus);
      if (oneshot !== '') apiParams.set('oneshot', oneshot);
      if (seriesStatus) apiParams.set('status', seriesStatus);
      if (genre) apiParams.set('genre', genre);
      if (tag) apiParams.set('tag', tag);
      if (publisher) apiParams.set('publisher', publisher);
      if (author) apiParams.set('author', author);

      const seriesPath = mergedWorks() ? '/admin/api/bookshelf/series' : '/api/v1/series';
      if (mergedWorks()) apiParams.set('merge_bangumi', '1');
      const queryKey = `${infinite ? 'infinite' : 'paged'}:${apiParams.toString()}`;
      const matchingView = (view) => Boolean(shelfUserId && view?.userId === shelfUserId && view.key === queryKey);
      const anchor = matchingView(shelfAnchor) && (infinite || shelfAnchor.page === rawPage) ? shelfAnchor : null;
      const resizeView = !infinite && resize && matchingView(previousView) ? previousView : null;
      if (resizeView) {
        page = Math.floor(resizeView.anchorOffset / size);
      } else if (!infinite && anchor && anchor.size !== size) {
        page = Math.floor((rawPage * anchor.size + anchor.index) / size);
      }
      const replacePage = page !== rawPage || (infinite && sp.has('page'));
      const readPage = (pageIndex) => {
        const params = new URLSearchParams(apiParams);
        params.set('page', String(pageIndex));
        params.set('size', String(size));
        return api(`${seriesPath}?${params.toString()}`, apiOpts);
      };
      const filterSpecs = [
        ['f-genre', '/api/v1/genres', genre],
        ['f-tag', '/api/v1/tags', tag],
        ['f-pub', '/api/v1/publishers', publisher],
      ];
      const libsPromise = silent && Array.isArray(state.libraries) && state.libraries.length > 0
        ? Promise.resolve(state.libraries)
        : api('/api/v1/libraries', apiOpts);
      const [libs, res] = await Promise.all([libsPromise, readPage(page)]);
      if (!isStillCurrent()) return false;
      const items = [...((res && res.content) || [])];
      let totalElements = Number((res && res.totalElements) || 0);
      let totalPages = Number((res && res.totalPages) || 0);
      let loadedPages = 1;
      if (infinite) {
        // History replay is bounded. A silent refresh keeps the loaded range
        // and only replaces the grid after all of its pages have been fetched.
        const historyPages = anchor ? Math.min(5, Math.ceil(anchor.loadedPages * anchor.size / size)) : 1;
        const refreshView = silent && matchingView(previousView) ? previousView : null;
        const seen = new Set(items.map((item) => item.id));
        const wantedPages = () => refreshView ? Math.ceil(refreshView.loadedPages * refreshView.size / size) : historyPages;
        while (loadedPages < totalPages && loadedPages < wantedPages()) {
          let extra;
          try {
            extra = await readPage(loadedPages);
          } catch (err) {
            if (silent) throw err;
            break;
          }
          if (!isStillCurrent()) return false;
          totalElements = Number(extra?.totalElements ?? totalElements);
          totalPages = Number(extra?.totalPages ?? totalPages);
          if (!extra?.content?.length) {
            totalPages = Math.min(totalPages, loadedPages);
            break;
          }
          loadedPages += 1;
          for (const item of extra.content) {
            if (seen.has(item.id)) continue;
            seen.add(item.id);
            items.push(item);
          }
        }
      }

      const content = document.getElementById('page-content');
      if (!content) return false;
      if (replacePage && typeof history !== 'undefined' && typeof history.replaceState === 'function') {
        history.replaceState(history.state, '', buildURL({ page: page || null }));
        startSearch = location.search || '';
      }
      if (silent) {
        state.shelfObserver?.disconnect();
        state.shelfObserver = null;
        state.shelfAbort?.abort();
        state.shelfAbort = shelfAbort;
      }
      const samePageRefresh = silent && matchingView(previousView) && previousView.page === page && previousView.size === size;
      const anchorOffset = resizeView || samePageRefresh ? previousView.anchorOffset : page * size;
      renderedView = { userId: shelfUserId, key: queryKey, page, size, anchorOffset, loadedPages, pathname: startPathname, search: startSearch };
      state.shelfView = renderedView;
      state.libraries = libs || [];
      const activeLib = state.libraries.find((l) => l.id === libraryID);
      const allAuthorizedHidden = state.libraries.length === 0 && Boolean(
        state.auth && (state.auth.hasHiddenLibraries || Number(state.auth.authorizedLibrariesCount || 0) > 0),
      );
      const chipsHTML = filterChipsHTML(sp);
      const advActiveCount = [
        readStatus,
        scrapeStatus,
        oneshot,
        seriesStatus,
        genre,
        tag,
        publisher,
        author,
      ].filter((v) => String(v || '').trim() !== '').length;
      const outOfRangePage = !infinite && items.length === 0 && totalElements > 0 && page > 0;
      const showPager = !infinite && items.length > 0 && totalPages > 1;
      const libraryTitle = activeLib ? activeLib.name : '浏览书库';
      const modeLabel = infinite
        ? '无限滚动'
        : (isRandomSort && infiniteEnabled ? '随机漫游 · 分页浏览' : '分页浏览');
      const resizeAnchor = resize && infinite && matchingView(previousView) ? captureShelfAnchor(previousView) : null;
      const prevScrollX = silent ? window.scrollX : 0;
      const prevScrollY = silent ? window.scrollY : 0;
      content.innerHTML = `
        <div class="browse-head">
          <div class="browse-heading">
            <div class="browse-title-row">
              <h1 class="browse-title">${esc(libraryTitle)}</h1>
            </div>
            <p class="browse-sub">${chipsHTML ? (activeLib ? '当前书库筛选结果' : '全部书库筛选结果') : (activeLib ? '当前书库内的全部作品' : '全部已启用书库')} · 每页 ${size} 部 · ${modeLabel}</p>
          </div>
          <div class="lib-strip" role="navigation" aria-label="书库切换">
            <a href="${esc(buildURL({ libraryID: '' }))}" data-nav class="lib-pill ${!libraryID ? 'active' : ''}">全部书库</a>
            ${state.libraries.map((l) => `
              <a href="${esc(buildURL({ libraryID: l.id }))}" data-nav class="lib-pill ${libraryID === l.id ? 'active' : ''}">
                <span>${esc(l.name)}</span>
                <span class="badge">${esc(providerLabel(l.providerType, l.webdavAccountName))}</span>
              </a>
            `).join('')}
          </div>
        </div>

        <form class="filter-panel" id="filter-form" role="search">
          <div class="filter-search-row">
            <label class="filter-search-box">
              <span class="filter-search-icon" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
              </span>
              <input type="search" id="f-q" class="filter-search-input" aria-label="搜索书名、原文件夹名、别名或作者" placeholder="搜索书名、原文件夹名、别名或作者…" value="${esc(q)}" autocomplete="off">
            </label>
            <label class="filter-field filter-field-sort">
              <span class="visually-hidden">排序</span>
              <select id="f-sort" aria-label="排序方式">
                <option value="lastModifiedDate,desc" ${sort === 'lastModifiedDate,desc' ? 'selected' : ''}>最近更新</option>
                <option value="createdDate,desc" ${sort === 'createdDate,desc' ? 'selected' : ''}>最新入库</option>
                <option value="metadata.titleSort,asc" ${sort === 'metadata.titleSort,asc' ? 'selected' : ''}>标题 A-Z</option>
                <option value="bgmRank,asc" ${sort === 'bgmRank,asc' ? 'selected' : ''}>Bangumi 排名</option>
                <option value="bgmScore,desc" ${sort === 'bgmScore,desc' ? 'selected' : ''}>Bangumi 评分</option>
                <option value="random" ${isRandomSort ? 'selected' : ''}>随机漫游</option>
              </select>
            </label>
            <button type="button" class="btn filter-adv-toggle${advActiveCount > 0 ? ' filter-adv-active' : ''}" id="f-adv-toggle" aria-expanded="false" aria-controls="filter-advanced-panel">${advActiveCount > 0 ? `高级筛选 (${advActiveCount}) ▾` : '高级筛选 ▾'}</button>
            <div class="filter-actions">
              <button type="submit" class="btn btn-primary" id="f-apply">筛选</button>
              <button type="button" class="btn" id="f-reset">重置</button>
            </div>
            <label class="pref-toggle pref-toggle-inline filter-merge-toggle" for="f-merge-bgm" title="仅网页书架生效，第三方客户端仍独立展示，不改卷列表与阅读进度">
              <span class="pref-toggle-text">
                <strong class="filter-merge-label-full">合并相同 Bangumi ID</strong>
                <strong class="filter-merge-label-short" aria-hidden="true">合并同条目</strong>
              </span>
              <span class="switch">
                <input type="checkbox" id="f-merge-bgm" aria-label="合并相同 Bangumi ID" ${mergedWorks() ? 'checked' : ''}>
                <span class="switch-track" aria-hidden="true"></span>
              </span>
            </label>
          </div>
          <div class="filter-advanced" id="filter-advanced-panel" hidden>
            <div class="filter-grid">
              <label class="filter-field">
                <span class="filter-label">阅读</span>
                <select id="f-read">
                  <option value="">全部</option>
                  <option value="UNREAD" ${readStatus === 'UNREAD' ? 'selected' : ''}>未读</option>
                  <option value="IN_PROGRESS" ${readStatus === 'IN_PROGRESS' ? 'selected' : ''}>阅读中</option>
                  <option value="READ" ${readStatus === 'READ' ? 'selected' : ''}>已读完</option>
                </select>
              </label>
              <label class="filter-field">
                <span class="filter-label">匹配</span>
                <select id="f-scrape">
                  <option value="">全部</option>
                  <option value="matched" ${scrapeStatus === 'matched' ? 'selected' : ''}>已匹配</option>
                  <option value="manual" ${scrapeStatus === 'manual' ? 'selected' : ''}>手动指定</option>
                  <option value="unmatched" ${scrapeStatus === 'unmatched' ? 'selected' : ''}>未匹配</option>
                  <option value="none" ${(scrapeStatus === 'none' || scrapeStatus === 'pending') ? 'selected' : ''}>尚未刮削</option>
                </select>
              </label>
              <label class="filter-field">
                <span class="filter-label">形态</span>
                <select id="f-oneshot">
                  <option value="">全部</option>
                  <option value="false" ${oneshot === 'false' ? 'selected' : ''}>多卷系列</option>
                  <option value="true" ${oneshot === 'true' ? 'selected' : ''}>单本 One-Shot</option>
                </select>
              </label>
              <label class="filter-field">
                <span class="filter-label">连载</span>
                <select id="f-status">
                  <option value="">全部</option>
                  <option value="ONGOING" ${seriesStatus === 'ONGOING' ? 'selected' : ''}>连载中</option>
                  <option value="ENDED" ${seriesStatus === 'ENDED' ? 'selected' : ''}>已完结</option>
                  <option value="HIATUS" ${seriesStatus === 'HIATUS' ? 'selected' : ''}>休刊</option>
                  <option value="ABANDONED" ${seriesStatus === 'ABANDONED' ? 'selected' : ''}>中止</option>
                </select>
              </label>
              <label class="filter-field">
                <span class="filter-label">类型</span>
                <select id="f-genre" disabled>
                  <option value="">全部</option>
                  ${genre ? `<option value="${esc(genre)}" selected>${esc(genre)}</option>` : ''}
                </select>
              </label>
              <label class="filter-field">
                <span class="filter-label">标签</span>
                <select id="f-tag" disabled>
                  <option value="">全部</option>
                  ${tag ? `<option value="${esc(tag)}" selected>${esc(tag)}</option>` : ''}
                </select>
              </label>
              <label class="filter-field">
                <span class="filter-label">出版社</span>
                <select id="f-pub" disabled>
                  <option value="">全部</option>
                  ${publisher ? `<option value="${esc(publisher)}" selected>${esc(publisher)}</option>` : ''}
                </select>
              </label>
              <label class="filter-field">
                <span class="filter-label">作者</span>
                <input type="text" id="f-author" class="filter-author-input" placeholder="全部作者" value="${esc(author)}" autocomplete="off">
              </label>
            </div>
          </div>
          ${chipsHTML ? `<div class="filter-foot"><div class="filter-chips" id="f-active">${chipsHTML}</div></div>` : '<div class="filter-chips" id="f-active"></div>'}
        </form>

        <div class="shelf-toolbar">
          <span class="browse-count" id="shelf-count">共 <strong>${totalElements.toLocaleString()}</strong> 部作品</span>
          ${showPager ? shelfPagerHTML(page, totalPages, true) : ''}
        </div>
        ${items.length > 0
          ? `<div class="poster-grid" id="library-cards" data-user-id="${esc(shelfUserId)}">${items.map((item) => seriesCardHTML(item, libraryID)).join('')}</div>
             ${infinite
               ? '<div class="shelf-status" id="shelf-load-status" role="status" aria-live="polite"></div><div class="shelf-sentinel" id="shelf-sentinel" aria-hidden="true"></div>'
               : (showPager ? shelfPagerHTML(page, totalPages) : '')}`
          : (allAuthorizedHidden && !outOfRangePage
              ? `<div class="card" style="text-align:center;padding:38px 20px">
                  <h2>当前已隐藏全部已授权书库</h2>
                  <p style="color:var(--text-secondary);max-width:540px;margin:8px auto 18px">
                    你在「账号设置」中已将全部已授权书库设为隐藏，因此书架暂不展示任何作品。可前往账号设置恢复显示。
                  </p>
                  <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
                    <a href="/account" data-nav class="btn btn-primary">前往账号设置恢复显示</a>
                    ${chipsHTML ? '<button type="button" class="btn" id="empty-reset">清除筛选条件</button>' : ''}
                  </div>
                </div>`
              : `<div class="empty-box shelf-empty-box">
                  <p>${outOfRangePage
                    ? '当前页码超出范围，可返回第一页查看作品。'
                    : chipsHTML
                      ? '没有找到符合筛选条件的漫画作品，试试放宽筛选条件。'
                      : (activeLib ? `「${esc(activeLib.name)}」暂无可展示的漫画作品。` : '当前书架暂无可展示的漫画作品。')}</p>
                  ${outOfRangePage
                    ? '<button type="button" class="btn btn-sm btn-primary" id="empty-reset">返回第一页</button>'
                    : (chipsHTML ? '<button type="button" class="btn btn-sm" id="empty-reset">清除筛选条件</button>' : '')}
                </div>`)}
      `;

      const applyFilters = () => {
        navigate(buildURL({
          q: document.getElementById('f-q').value.trim(),
          sort: document.getElementById('f-sort').value,
          read_status: document.getElementById('f-read').value,
          scrape_status: document.getElementById('f-scrape').value,
          oneshot: document.getElementById('f-oneshot').value,
          status: document.getElementById('f-status').value,
          genre: document.getElementById('f-genre').value,
          tag: document.getElementById('f-tag').value,
          publisher: document.getElementById('f-pub').value,
          author: document.getElementById('f-author').value.trim(),
        }));
      };
      const filterForm = document.getElementById('filter-form');
      if (filterForm) filterForm.onsubmit = (e) => { e.preventDefault(); applyFilters(); };
      const advToggle = document.getElementById('f-adv-toggle');
      const advPanel = document.getElementById('filter-advanced-panel');
      if (advToggle && advPanel) {
        if (prevAdvOpen) {
          advPanel.hidden = false;
          advToggle.setAttribute('aria-expanded', 'true');
          advToggle.textContent = advActiveCount > 0 ? `高级筛选 (${advActiveCount}) ▴` : '高级筛选 ▴';
        }
        advToggle.onclick = () => {
          const nextOpen = Boolean(advPanel.hidden);
          advPanel.hidden = !nextOpen;
          advToggle.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
          advToggle.textContent = advActiveCount > 0
            ? `高级筛选 (${advActiveCount}) ${nextOpen ? '▴' : '▾'}`
            : `高级筛选 ${nextOpen ? '▴' : '▾'}`;
        };
      }
      if (prevSelectSnapshots) {
        prevSelectSnapshots.forEach((snap, id) => {
          const select = document.getElementById(id);
          if (!select) return;
          select.innerHTML = snap.html;
          select.value = snap.value;
          select.disabled = false;
        });
      }
      ['f-sort', 'f-read', 'f-scrape', 'f-oneshot', 'f-status', 'f-genre', 'f-tag', 'f-pub'].forEach((id) => {
        const select = document.getElementById(id);
        if (select) select.onchange = applyFilters;
      });
      const mergeToggle = document.getElementById('f-merge-bgm');
      if (mergeToggle) {
        mergeToggle.onchange = (e) => {
          localStorage.setItem('fk115_merge_bangumi', e.target.checked ? '1' : '0');
          navigate(buildURL({}), true);
        };
      }
      for (const [id, path, selected] of filterSpecs) {
        if (prevSelectSnapshots?.has(id)) continue;
        void (async () => {
          let values, failed;
          try {
            values = await api(path, apiOpts);
          } catch (_) {
            failed = true;
          }
          if (!isStillCurrent()) return;
          const select = document.getElementById(id);
          if (!select) return;
          const choices = (values || []).slice(0, id === 'f-genre' ? undefined : 150);
          if (selected && !choices.includes(selected)) choices.unshift(selected);
          select.innerHTML = `<option value="">${failed ? '加载失败' : '全部'}</option>` +
            choices.map((v) => `<option value="${esc(v)}" ${v === selected ? 'selected' : ''}>${esc(v)}</option>`).join('');
          select.disabled = Boolean(failed && !selected);
        })();
      }
      content.querySelectorAll('[data-filter-clear]').forEach((button) => {
        button.onclick = () => navigate(buildURL({ [button.getAttribute('data-filter-clear')]: '' }));
      });
      const clearAll = document.getElementById('f-clear-all');
      if (clearAll) {
        clearAll.onclick = () => navigate(libraryID ? `/libraries/${encodeURIComponent(libraryID)}` : '/libraries');
      }
      const resetBtn = document.getElementById('f-reset');
      if (resetBtn) {
        resetBtn.onclick = () => navigate(libraryID ? `/libraries/${encodeURIComponent(libraryID)}` : '/libraries');
      }
      const emptyReset = document.getElementById('empty-reset');
      if (emptyReset) {
        emptyReset.onclick = () => navigate(outOfRangePage ? buildURL({}) : (libraryID ? `/libraries/${encodeURIComponent(libraryID)}` : '/libraries'));
      }
      if (showPager) {
        for (const suffix of ['', '-top']) {
          document.getElementById(`pg-prev${suffix}`).onclick = () => navigate(buildURL({ page: page - 1 }));
          document.getElementById(`pg-next${suffix}`).onclick = () => navigate(buildURL({ page: page + 1 }));
          const form = document.getElementById(`pg-jump${suffix}`);
          const input = document.getElementById(`pg-input${suffix}`);
          input.oninput = () => input.setCustomValidity('');
          form.onsubmit = (event) => {
            event.preventDefault();
            const target = shelfJumpPage(input.value, totalPages);
            if (target === null) {
              input.setCustomValidity('请输入正整数页码。');
              input.reportValidity();
              return;
            }
            navigate(buildURL({ page: target }));
          };
        }
      }

      if (anchor) {
        restoreShelfAnchor({ ...anchor, index: infinite ? anchor.index : rawPage * anchor.size + anchor.index - page * size });
      } else if (resizeAnchor) {
        restoreShelfAnchor(resizeAnchor);
      } else if (scrollTop) {
        window.scrollTo({ top: 0, behavior: 'auto' });
      } else if (silent && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo(prevScrollX, prevScrollY);
      }

      // Infinite scroll mode: keep the address bar on the first page and append
      // subsequent pages as the sentinel below the grid becomes visible. The
      // route sequence guards against filters/navigation changing mid-request.
      if (infinite && items.length > 0) {
        const seenIDs = new Set(items.map((item) => item && item.id).filter(Boolean));
        let loadedCount = items.length;
        let currentTotal = totalElements;
        let nextPage = loadedPages;
        let loading = false;
        // Set while the error banner is showing so a stray intersection cannot
        // silently re-fire the failing request behind the "重试" button.
        let paused = false;
        let done = totalElements === 0 || nextPage >= totalPages;
        const useObserver = typeof IntersectionObserver === 'function';
        const status = document.getElementById('shelf-load-status');
        const countChip = document.getElementById('shelf-count');
        const grid = document.getElementById('library-cards');
        const sentinel = document.getElementById('shelf-sentinel');
        let observer = null;
        const restoredScrollY = window.scrollY;
        let waitingForScroll = Boolean(anchor);

        const updateCountChip = () => {
          if (countChip) {
            countChip.innerHTML = `共 <strong>${currentTotal.toLocaleString()}</strong> 部作品`;
          }
        };

        const sentinelNearViewport = () => {
          if (!sentinel || !sentinel.isConnected || typeof sentinel.getBoundingClientRect !== 'function') return false;
          const viewH = window.innerHeight || document.documentElement?.clientHeight || 0;
          return sentinel.getBoundingClientRect().top <= viewH + 800;
        };

        const stopObserver = () => {
          if (!observer) return;
          // Only clear the shared reference if it is still ours: a delayed
          // callback from an old route must not blank the new route's observer.
          if (state.shelfObserver === observer) state.shelfObserver = null;
          try { observer.disconnect(); } catch (_) {}
          observer = null;
        };

        const pauseObserver = () => {
          paused = true;
          if (observer && sentinel && typeof observer.unobserve === 'function') {
            try { observer.unobserve(sentinel); } catch (_) {}
          }
        };

        const resumeObserver = () => {
          paused = false;
          if (!observer || done) return;
          if (sentinel && typeof observer.observe === 'function') {
            try { observer.observe(sentinel); } catch (_) {}
          }
        };

        const showLoaded = () => {
          if (!status) return;
          const topBtn = nextPage > 1
            ? '<button type="button" class="btn btn-sm shelf-top-btn" id="shelf-back-top">↑ 回到顶部</button>'
            : '';
          if (done) {
            status.innerHTML = `<span class="shelf-status-pill">已加载全部 <strong>${loadedCount.toLocaleString()}</strong> 部作品</span>${topBtn}`;
          } else if (useObserver) {
            status.innerHTML = `<span class="shelf-status-pill">已加载 <strong>${loadedCount.toLocaleString()}</strong> / ${currentTotal.toLocaleString()} 部作品 · 继续下滑自动加载</span>${topBtn}`;
          } else {
            status.innerHTML = `<span class="shelf-status-pill">已加载 <strong>${loadedCount.toLocaleString()}</strong> / ${currentTotal.toLocaleString()} 部作品</span><button type="button" class="btn btn-sm" id="shelf-load-more">加载更多</button>${topBtn}`;
            const moreBtn = document.getElementById('shelf-load-more');
            if (moreBtn) moreBtn.onclick = loadMore;
          }
          const backTop = document.getElementById('shelf-back-top');
          if (backTop) {
            backTop.onclick = () => {
              const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
              window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
            };
          }
        };

        const loadMore = async () => {
          if (loading || done) return;
          loading = true;
          paused = false;
          let shouldContinue = false;
          if (status) {
            status.innerHTML = '<span class="shelf-status-pill shelf-status-loading"><span class="spinner spinner-sm" aria-hidden="true"></span> 正在加载更多…</span>';
          }
          try {
            const more = await readPage(nextPage);
            if (!isStillCurrent()) return;
            const moreItems = (more && more.content) || [];
            if (more && typeof more.totalElements === 'number' && Number.isFinite(more.totalElements)) {
              currentTotal = more.totalElements;
              updateCountChip();
            }
            const freshItems = moreItems.filter((item) => {
              if (!item || !item.id) return true;
              if (seenIDs.has(item.id)) return false;
              seenIDs.add(item.id);
              return true;
            });
            if (grid && freshItems.length > 0) {
              grid.insertAdjacentHTML('beforeend', freshItems.map((item) => seriesCardHTML(item, libraryID)).join(''));
              loadedCount += freshItems.length;
            }
            const morePages = more && typeof more.totalPages === 'number' ? more.totalPages : totalPages;
            nextPage += 1;
            if (moreItems.length > 0) renderedView.loadedPages = nextPage;
            done = moreItems.length === 0 || nextPage >= morePages;
            if (done) stopObserver();
            showLoaded();
            shouldContinue = !done && moreItems.length > 0 && useObserver;
          } catch (err) {
            if (!isStillCurrent() || (typeof isAbortError === 'function' && isAbortError(err))) return;
            if (status) {
              status.innerHTML = `<span class="shelf-status-error">加载失败：${esc(err.message)}</span><button type="button" class="btn btn-sm">重试</button>`;
              const retry = status.querySelector('button');
              if (retry) {
                retry.onclick = () => {
                  status.innerHTML = '';
                  resumeObserver();
                  loadMore();
                };
              }
            }
            pauseObserver();
          } finally {
            loading = false;
          }
          if (shouldContinue && isStillCurrent()) {
            const scheduleNext = typeof window.requestAnimationFrame === 'function'
              ? window.requestAnimationFrame.bind(window)
              : (cb) => setTimeout(cb, 0);
            scheduleNext(() => {
              if (isStillCurrent() && !loading && !done && !paused && sentinelNearViewport()) {
                loadMore();
              }
            });
          }
        };
        showLoaded();
        if (!done && sentinel && useObserver) {
          observer = new IntersectionObserver((entries) => {
            if (!isStillCurrent()) {
              stopObserver();
              return;
            }
            // The restored viewport can already intersect the sentinel. Wait
            // for scrolling before resuming normal automatic appends.
            if (paused || waitingForScroll) return;
            if (entries.some((entry) => entry.isIntersecting)) loadMore();
          }, { rootMargin: '800px 0px' });
          observer.observe(sentinel);
          state.shelfObserver = observer;
          if (anchor) {
            const resumeAppends = (event) => {
              if (window.scrollY === restoredScrollY && !(event?.deltaY > 0) && event?.type !== 'touchmove') return;
              waitingForScroll = false;
              window.removeEventListener('scroll', resumeAppends);
              window.removeEventListener('wheel', resumeAppends);
              window.removeEventListener('touchmove', resumeAppends);
              if (isStillCurrent() && !paused && sentinelNearViewport()) loadMore();
            };
            const scrollOptions = { passive: true, signal: shelfAbort?.signal };
            window.addEventListener('scroll', resumeAppends, scrollOptions);
            window.addEventListener('wheel', resumeAppends, scrollOptions);
            window.addEventListener('touchmove', resumeAppends, scrollOptions);
          }
        }
      }
      state.shelfResizeCleanup?.();
      if (typeof window.addEventListener === 'function') {
        let timer;
        const onResize = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (isStillCurrent() && alignedGridPageSize(targetSize, gridColumns()) !== size) {
              void renderLibraries(libraryID, { silent: true, resize: true });
            }
          }, 200);
        };
        window.addEventListener('resize', onResize);
        state.shelfResizeCleanup = () => {
          clearTimeout(timer);
          window.removeEventListener('resize', onResize);
        };
        if (alignedGridPageSize(targetSize, gridColumns()) !== size) onResize();
      }
      return true;
    } catch (err) {
      if (!isStillCurrent()) return false;
      if (throwOnError && signal && signal.aborted) throw err;
      if (typeof isAbortError === 'function' && isAbortError(err)) return false;
      if (throwOnError || (throwOnAccessError && typeof isAccessRevokedError === 'function' && isAccessRevokedError(err))) throw err;
      if (silent) return false;
      const skeleton = document.getElementById('library-skeleton');
      if (skeleton) skeleton.remove();
      const status = document.getElementById('library-list-status');
      if (status) {
        const isInitial = !document.getElementById('library-updating');
        status.className = isInitial ? 'empty-box shelf-empty-box' : 'list-status list-status-error';
        status.innerHTML = `<p>列表加载失败：${esc(err.message)}</p><button type="button" class="btn btn-sm btn-primary">重试</button>`;
        status.querySelector('button').onclick = () => renderLibraries(libraryID, { scrollTop, shelfAnchor });
      }
      if (scrollTop) window.scrollTo({ top: 0, behavior: 'auto' });
      return false;
    } finally {
      if (onOuterSignalAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onOuterSignalAbort);
      }
      if (silent && state.shelfRefreshAbort === shelfAbort) state.shelfRefreshAbort = null;
    }
  }

  function shelfPagerHTML(page, totalPages, top = false) {
    const suffix = top ? '-top' : '';
    const btn = top ? 'btn btn-sm' : 'btn';
    return `
      <nav class="${top ? 'shelf-pager-top' : 'pagination'}" aria-label="${top ? '顶部分页' : '底部分页'}">
        <button type="button" class="${btn}" id="pg-prev${suffix}" aria-label="上一页" ${page <= 0 ? 'disabled' : ''}>← <span class="shelf-pager-label">上一页</span></button>
        <form class="shelf-page-jump" id="pg-jump${suffix}">
          ${top ? '' : '<label class="pagination-info" for="pg-input">第</label>'}
          <input type="text" inputmode="numeric" id="pg-input${suffix}" aria-label="页码" value="${page + 1}">
          <span class="pagination-info">/ ${top ? '共 ' : ''}${totalPages} 页</span>
          <button type="submit" class="${btn}">跳转</button>
        </form>
        ${top ? `<span class="pagination-info shelf-pager-position" aria-label="第 ${page + 1} 页，共 ${totalPages} 页">${page + 1} / ${totalPages}</span>` : ''}
        <button type="button" class="${btn}" id="pg-next${suffix}" aria-label="下一页" ${page + 1 >= totalPages ? 'disabled' : ''}><span class="shelf-pager-label">下一页</span> →</button>
      </nav>`;
  }

  function shelfJumpPage(value, totalPages) {
    const digits = value.trim().replace(/^0+/, '');
    return /^\d+$/.test(digits) ? Math.min(Number(digits), totalPages) - 1 : null;
  }

  function shelfCards() {
    return Array.from(document.getElementById('library-cards')?.querySelectorAll('[data-series-id]') || []);
  }

  function captureShelfAnchor(view, seriesCard) {
    if (!view?.userId || view.userId !== state.auth?.userId || view.pathname !== location.pathname || view.search !== location.search) return null;
    const cards = shelfCards();
    const selected = cards.includes(seriesCard)
      ? seriesCard
      : cards.find((card) => card.getBoundingClientRect().bottom > 0) || cards[cards.length - 1];
    return {
      userId: view.userId, key: view.key, page: view.page, size: view.size, loadedPages: view.loadedPages,
      seriesId: selected?.getAttribute('data-series-id'), index: Math.max(0, cards.indexOf(selected)),
      offset: selected?.getBoundingClientRect().top || 0, scrollY: window.scrollY,
    };
  }

  function recordShelfAnchor(seriesCard) {
    const shelfAnchor = captureShelfAnchor(state.shelfView, seriesCard);
    if (!shelfAnchor) return;
    history.replaceState({ ...history.state, shelfAnchor }, '');
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  }

  function restoreShelfAnchor(anchor) {
    const cards = shelfCards();
    const selected = cards.find((card) => card.getAttribute('data-series-id') === anchor.seriesId)
      || cards[Math.min(anchor.index, cards.length - 1)];
    const top = selected ? window.scrollY + selected.getBoundingClientRect().top - anchor.offset : anchor.scrollY;
    window.scrollTo({ top: Math.max(0, top || 0), behavior: 'auto' });
  }

  // --- Series Detail View (/series/:id) ---

  async function openBatchAppendReadlistsModal(bookIds, userId, isCurrent) {
    if (bookIds.length > 500) {
      toast('每次最多加入 500 卷，请减少选择。', 'error');
      return;
    }
    const headers = { 'X-FK115-User-Id': userId };
    let readlists;
    try {
      const page = await api('/api/v1/readlists?unpaged=true', { headers });
      readlists = page?.content || [];
    } catch (err) {
      if (isCurrent()) toast(err.message, 'error');
      return;
    }
    if (!isCurrent()) return;

    openModal({
      title: `加入阅读列表 · ${bookIds.length} 卷`,
      maxWidth: '520px',
      bodyHTML: `
        ${readlists.length ? '<p>勾选要追加所选卷的阅读列表。</p>' : ''}
        ${readlists.length ? `<div class="org-picker-list">${readlists.map((rl) => `
          <label class="org-check-item">
            <input type="checkbox" data-batch-readlist="${esc(rl.id)}">
            <span class="org-check-name">${esc(rl.name)}</span>
            <span class="badge">${(rl.bookIds || []).length} 册</span>
          </label>`).join('')}</div>` : '<div class="empty-box">还没有阅读列表。</div>'}
        <section class="modal-form-section">
          <h4>或新建阅读列表并加入</h4>
          <div class="field"><label for="batch-rl-name">名称</label><input id="batch-rl-name" type="text"></div>
          <div class="field"><label for="batch-rl-summary">简介（可选）</label><textarea id="batch-rl-summary" rows="2"></textarea></div>
        </section>`,
      footHTML: '<button type="button" class="btn btn-primary" id="batch-rl-save" disabled>加入阅读列表</button>',
      onMount: (body) => {
        const boxes = Array.from(body.querySelectorAll('input[data-batch-readlist]'));
        const nameInput = document.getElementById('batch-rl-name');
        const summaryInput = document.getElementById('batch-rl-summary');
        const save = document.getElementById('batch-rl-save');
        let busy = false;
        let added = 0;
        let skipped = 0;
        const active = () => save.isConnected && isCurrent();
        const syncSave = () => {
          save.disabled = busy || !(nameInput.value.trim() || boxes.some((box) => box.checked));
        };
        boxes.forEach((box) => { box.onchange = syncSave; });
        nameInput.oninput = syncSave;
        save.onclick = async () => {
          if (save.disabled || !active()) return;
          const selected = boxes.filter((box) => box.checked);
          if (selected.length > 100) {
            toast('每次最多追加到 100 个阅读列表，请减少选择。', 'error');
            return;
          }
          const name = nameInput.value.trim();
          const summary = summaryInput.value.trim();
          const inputs = [...boxes, nameInput, summaryInput];
          busy = true;
          inputs.forEach((input) => { input.disabled = true; });
          syncSave();
          try {
            if (selected.length) {
              const readlistIds = selected.map((box) => box.getAttribute('data-batch-readlist'));
              const result = await api('/api/v1/readlists/batch-append', {
                method: 'POST', headers, body: { readlistIds, bookIds },
              });
              for (const list of result.updated || []) {
                added += list.addedCount;
                skipped += list.skippedCount;
              }
              selected.forEach((box) => { box.checked = false; });
            }
            if (!active()) return;
            if (name) {
              const created = await api('/api/v1/readlists', {
                method: 'POST', headers, body: { name, summary, ordered: true, bookIds },
              });
              added += created.bookIds.length;
            }
            if (!active()) return;
            toast(`已新增 ${added} 册，去重跳过 ${skipped} 册`);
            closeModal();
          } catch (err) {
            if (active()) toast(added || skipped ? `已新增 ${added} 册，去重跳过 ${skipped} 册。${err.message}` : err.message, 'error');
          } finally {
            busy = false;
            inputs.forEach((input) => { input.disabled = false; });
            syncSave();
          }
        };
      },
    });
  }

  const SERIES_BOOKS_BATCH_SIZE = 60;

  function currentUserId() {
    return state.auth?.authenticated ? state.auth.userId || '' : '';
  }

  function loadCoverVersion(bump = false) {
    const uid = currentUserId();
    if (!uid) return;
    const key = `fk115_cover_ver_${uid}`;
    const saved = Number(localStorage.getItem(key));
    const previous = Math.max(saved || 0, state.coverVerUserId === uid ? state.coverVer : 0);
    state.coverVer = bump || !previous ? Math.max(Date.now(), previous + 1) : previous;
    state.coverVerUserId = uid;
    localStorage.setItem(key, String(state.coverVer));
    localStorage.setItem('fk115_cover_user_id', uid);
    localStorage.setItem(`fk115_cover_nsfw_${uid}`, String(Boolean(state.auth.showNsfw)));
  }

  function bumpCoverVersion() {
    loadCoverVersion(true);
  }

  function coverThumbURL(type, id, version = state.coverVer) {
    const uid = currentUserId();
    const scope = uid ? `u=${encodeURIComponent(uid)}&` : '';
    return `/api/v1/${type}/${encodeURIComponent(id)}/thumbnail?${scope}v=${encodeURIComponent(version)}&defer=1`;
  }

  function isSeriesPath(seriesID) {
    return location.pathname === `/series/${encodeURIComponent(seriesID)}` || location.pathname === `/series/${seriesID}`;
  }

  function resolveSeriesBooksViewMode(seriesID) {
    const ov = (typeof state === 'object' && state && state.seriesBooksViewOverride) || null;
    if (ov && ov.seriesId === seriesID && (ov.mode === 'list' || ov.mode === 'cover')) {
      return ov.mode;
    }
    if (typeof displayPref === 'function') {
      return displayPref('seriesBooksView') === 'cover' ? 'cover' : 'list';
    }
    return 'list';
  }

  function setSeriesBooksViewOverride(seriesID, mode) {
    if (typeof state === 'object' && state) {
      state.seriesBooksViewOverride = {
        seriesId: String(seriesID || ''),
        mode: mode === 'cover' ? 'cover' : 'list',
      };
    }
  }

  function bookCoverSourceLabel(src) {
    switch (String(src || 'auto').toLowerCase()) {
      case 'custom': return '自定义';
      case 'ext': return '离线源';
      case 'bangumi': return 'BGM';
      case 'book': return '首页';
      default: return '自动';
    }
  }

  async function runBoundedConcurrency(items, limit, shouldContinue, worker) {
    const width = Math.min(limit, items.length);
    const results = [];
    let next = 0;
    const workers = Array.from({ length: width }, async () => {
      while (next < items.length && shouldContinue()) {
        const item = items[next++];
        results.push(await worker(item));
      }
    });
    await Promise.all(workers);
    return results;
  }

  function disconnectBookCoverObserver() {
    if (typeof state === 'object' && state && state.bookCoverObserver) {
      try { state.bookCoverObserver.disconnect(); } catch (_) {}
      state.bookCoverObserver = null;
    }
  }

  function bindSeriesBookCovers(root) {
    disconnectBookCoverObserver();
    if (!root) return;
    const imgs = Array.from(root.querySelectorAll('img[data-src]'));
    if (imgs.length === 0) return;
    const revealImg = (img) => {
      const src = img.getAttribute('data-src');
      if (!src) return;
      img.setAttribute('src', src);
      img.src = src;
      if (typeof img.removeAttribute === 'function') img.removeAttribute('data-src');
    };
    const IO = typeof IntersectionObserver === 'function'
      ? IntersectionObserver
      : (typeof window !== 'undefined' && typeof window.IntersectionObserver === 'function' ? window.IntersectionObserver : null);
    if (!IO) {
      imgs.forEach(revealImg);
      return;
    }
    const observer = new IO((entries) => {
      entries.forEach((entry) => {
        if (entry && (entry.isIntersecting || (typeof entry.intersectionRatio === 'number' && entry.intersectionRatio > 0))) {
          const target = entry.target;
          if (target) {
            revealImg(target);
            if (typeof observer.unobserve === 'function') {
              try { observer.unobserve(target); } catch (_) {}
            }
          }
        }
      });
    }, { rootMargin: '240px 0px' });
    imgs.forEach((img) => observer.observe(img));
    if (typeof state === 'object' && state) state.bookCoverObserver = observer;
  }

  function openBatchMaintModal({ operation, targetType, targetId, targetName, onStarted }) {
    const isCovers = operation === 'batch_book_covers';
    const title = isCovers ? `提取归档卷封面 · ${targetName}` : `批量读取 ComicInfo · ${targetName}`;
    const desc = isCovers
      ? '显式从漫画归档第 1 页提取并缓存单卷封面（默认跳过已有有效封面与自定义封面，自动跳过固实 RAR 与未解锁加密包）。离线数据库单卷封面请前往「元数据与刮削」按顺延链匹配。'
      : '显式按需流式读取漫画归档内的 ComicInfo.xml 并缓存卷元数据（自动跳过固实 RAR、加密包及手工锁定字段）。';
    const extraLabel = '顺带补全第 1 页卷封面';
    const forceLabel = isCovers
      ? '覆盖已缓存卷封面（保留自定义封面；默认跳过已有封面）'
      : '强制重读（重新解析已读过 ComicInfo 的卷）';
    openModal({
      title,
      maxWidth: '520px',
      bodyHTML: `
        <p style="margin:0 0 12px;font-size:13px;color:var(--text-secondary);line-height:1.6">${esc(desc)}</p>
        ${isCovers ? '' : `
        <div class="field">
          <label class="check-row">
            <input type="checkbox" id="bm-job-extra">
            <span>${esc(extraLabel)}</span>
          </label>
        </div>`}
        <div class="field" style="margin-bottom:0">
          <label class="check-row">
            <input type="checkbox" id="bm-job-force">
            <span>${esc(forceLabel)}</span>
          </label>
        </div>
      `,
      footHTML: `<button type="button" class="btn btn-primary" id="bm-job-start">${isCovers ? '开始提取' : '开始执行'}</button>`,
      onMount: () => {
        const startBtn = document.getElementById('bm-job-start');
        if (!startBtn) return;
        startBtn.onclick = async () => {
          if (startBtn.disabled) return;
          startBtn.disabled = true;
          const extraChecked = Boolean(document.getElementById('bm-job-extra')?.checked);
          const forceChecked = Boolean(document.getElementById('bm-job-force')?.checked);
          const payload = {
            operation,
            targetType,
            targetId,
            force: forceChecked,
          };
          if (isCovers) payload.fallbackPage1 = true;
          else payload.extractPage1 = extraChecked;
          try {
            await api('/admin/api/maintenance-jobs', { method: 'POST', body: payload });
            toast(isCovers ? '提取归档卷封面任务已加入队列' : '批量读取 ComicInfo 任务已加入队列');
            closeModal();
            if (onStarted) onStarted();
          } catch (err) {
            if (startBtn.isConnected) startBtn.disabled = false;
            toast(err.message, 'error');
          }
        };
      },
    });
  }

  function pickStartBook(books, target = null, readCount = 0) {
    const serverBook = target?.bookId ? {
      id: target.bookId, name: target.bookName, metadata: { title: target.bookTitle },
      readProgress: { page: target.page, completed: target.completed },
    } : null;
    if (!serverBook && !books?.length) return null;
    const bookLabel = (b) => b.metadata?.title || b.name;
    let inProg = serverBook && target.inProgress ? serverBook : null;
    if (!serverBook) {
      let latest = -Infinity;
      for (const book of books) {
        const progress = book.readProgress;
        if (!progress || progress.completed || !(progress.page > 0)) continue;
        const updated = Date.parse(progress.lastModified);
        const time = Number.isNaN(updated) ? -Infinity : updated;
        if (!inProg || time > latest) {
          inProg = book;
          latest = time;
        }
      }
    }
    if (inProg) {
      const mid = bookLabel(inProg);
      const page = inProg.readProgress.page;
      return {
        book: inProg,
        page,
        prefix: '继续阅读 ·\u00a0',
        middle: mid,
        suffix: `（第 ${page} 页）`,
        fullLabel: `继续阅读 · ${mid}（第 ${page} 页）`,
      };
    }
    const firstUnread = serverBook
      ? (target.allRead ? null : serverBook)
      : books.find((b) => !b.readProgress || !b.readProgress.completed);
    if (firstUnread) {
      const hasAnyRead = serverBook ? readCount > 0 : books.some((b) => b.readProgress?.completed);
      if (hasAnyRead) {
        const mid = bookLabel(firstUnread);
        return {
          book: firstUnread,
          page: 1,
          prefix: '继续读下一卷 ·\u00a0',
          middle: mid,
          suffix: '',
          fullLabel: `继续读下一卷 · ${mid}`,
        };
      }
      return {
        book: firstUnread,
        page: 1,
        prefix: '开始阅读',
        middle: '',
        suffix: '',
        fullLabel: '开始阅读',
      };
    }
    return {
      book: serverBook || books[0],
      page: 1,
      prefix: '从第一卷重读',
      middle: '',
      suffix: '',
      fullLabel: '从第一卷重读',
    };
  }

  function seriesBooksBatchSize(mode, grid) {
    if (mode !== 'cover') return SERIES_BOOKS_BATCH_SIZE;
    const cols = pageGridColumns(grid || document.getElementById('series-books-body')
      || document.getElementById('series-books-measure'));
    const alignedSize = alignedGridPageSize(SERIES_BOOKS_BATCH_SIZE, cols);
    // Keep cover batches within the existing fetch budget.
    return alignedSize > SERIES_BOOKS_BATCH_SIZE && alignedSize > cols ? alignedSize - cols : alignedSize;
  }

  async function renderSeriesDetail(seriesID, { boundNSFW = false, nsfwHiddenNotice = '', silent = false, throwOnAccessError = false, throwOnError = false, booksLimit, signal = null } = {}) {
    const seq = routeSeq;
    const reqSeq = (state.seriesDetailReqSeq = (state.seriesDetailReqSeq || 0) + 1);
    const uid = currentUserId();
    const prevScrollX = silent && typeof window !== 'undefined' && typeof window.scrollX === 'number' ? window.scrollX : 0;
    const prevScrollY = silent && typeof window !== 'undefined' && typeof window.scrollY === 'number' ? window.scrollY : 0;
    const maintOpen = silent ? Boolean(document.getElementById('series-maint-panel')?.open) : false;
    if (!silent) {
      renderShell('libraries', `
        <div class="boot-splash" style="min-height:45vh"><div class="spinner"></div><p>正在读取作品详情…</p></div>
        <div class="card series-books-measure" aria-hidden="true"><div class="poster-grid" id="series-books-measure"></div></div>`);
    }
    const isCurrent = () => reqSeq === state.seriesDetailReqSeq && seq === routeSeq && uid === currentUserId();
    const opts = signal ? { isCurrent, signal } : { isCurrent };
    if (typeof Image === 'function') new Image().src = coverThumbURL('series', seriesID);
    try {
      const batchSize = seriesBooksBatchSize(resolveSeriesBooksViewMode(seriesID));
      const visibleCount = booksLimit ?? (silent && state.seriesBooks?.seriesId === seriesID
        ? state.seriesBooks.seriesBooksBatchLimit : batchSize);
      const limit = Math.min(500, Math.max(batchSize, visibleCount));
      const detail = await api(`/admin/api/series/${encodeURIComponent(seriesID)}/detail?booksLimit=${limit}&booksOffset=0&includeMaint=0`, opts);
      while (isCurrent() && detail.hasMoreBooks && detail.books.length < visibleCount) {
        const offset = detail.books.length;
        const size = Math.min(500, visibleCount - offset);
        const slice = await api(`/admin/api/series/${encodeURIComponent(seriesID)}/detail?booksOnly=1&booksLimit=${size}&booksOffset=${offset}`, opts);
        if (!isCurrent()) return false;
        detail.books.push(...slice.books);
        Object.assign(detail.bookExtras, slice.bookExtras);
        detail.hasMoreBooks = Boolean(slice.books.length && slice.hasMoreBooks);
      }
      if (!isCurrent() || (silent && !isSeriesPath(seriesID))) return false;
      if (booksLimit !== undefined && state.seriesBooks?.seriesId === seriesID && state.seriesBooks.userId === uid) {
        state.seriesBooks.seriesBooksBatchLimit = Math.min(
          detail.books.length, Math.max(state.seriesBooks.seriesBooksBatchLimit, booksLimit),
        );
      }
      paintSeriesDetail(seriesID, detail, []);
      if (silent) {
        const panel = document.getElementById('series-maint-panel');
        if (maintOpen && panel) panel.open = true;
        if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
          window.scrollTo(prevScrollX, prevScrollY);
        }
      }
      return true;
    } catch (err) {
      if (reqSeq !== state.seriesDetailReqSeq || seq !== routeSeq || uid !== currentUserId()) return false;
      if ((boundNSFW || nsfwHiddenNotice) && !state.auth.showNsfw && (err.status === 404 || err.code === 'NOT_FOUND')) {
        toast(nsfwHiddenNotice || '已绑定 Bangumi。所属系列已标记为 NSFW，在当前显示设置下已隐藏。');
        navigate('/libraries');
        return false;
      }
      if (throwOnError || (throwOnAccessError && typeof isAccessRevokedError === 'function' && isAccessRevokedError(err))) throw err;
      if (!silent) {
        document.title = 'MangaAlpha';
        const content = document.getElementById('page-content');
        if (content) {
          content.innerHTML = `<section class="section"><div class="empty-box">无法加载该作品：${esc(err.message)} <a href="/" data-nav class="btn btn-sm">返回书架首页</a></div></section>`;
        } else {
          toast(err.message, 'error');
        }
      }
      return false;
    }
  }

  function paintSeriesDetail(seriesID, detail, maintJobs) {
    closeActionMenu();
    disconnectBookCoverObserver();
    const s = detail.series;
    const meta = s.metadata || {};
    const booksMeta = s.booksMetadata || {};
    const rawMeta = detail.rawMeta || {};
    const rawBooks = detail.books || [];
    const mergeBook = (book) => (typeof mergePendingBookProgress === 'function' ? mergePendingBookProgress(book) : book);
    const books = rawBooks.map(mergeBook);
    const extras = detail.bookExtras || {};
    let bookMaint = {};
    const booksTotal = detail.booksTotal ?? books.length;
    let hasMoreBooks = Boolean(detail.hasMoreBooks);
    let booksLoading = false;
    let readBooksCount = detail.readBooksCount ?? books.filter((book) => book.readProgress?.completed).length;
    let startTarget = detail.startTarget;
    if (typeof mergePendingSeriesDetailTarget === 'function') {
      const merged = mergePendingSeriesDetailTarget(seriesID, books, rawBooks, detail.startTarget, readBooksCount, booksTotal, hasMoreBooks);
      startTarget = merged.startTarget;
      readBooksCount = merged.readBooksCount;
    }
    const lib = detail.library || {};
    const title = meta.title || detail.originalName;
    document.title = `${title} · MangaAlpha`;

    const effectiveOneShot = Boolean(detail.effectiveOneShot ?? s.oneshot);
    const fileBackedOneShot = Boolean(detail.fileBackedOneShot ?? (effectiveOneShot && !detail.oneShotOverride));
    const oneShotOverride = Boolean(detail.oneShotOverride);
    const canToggleOneShot = Boolean(detail.canToggleOneShot);
    const isOneShotView = effectiveOneShot && books.length === 1;
    const oneShotBook = isOneShotView ? books[0] : null;
    const oneShotBookDetail = isOneShotView ? (detail.oneShotBookDetail || null) : null;
    const rawOneShotBookObj = isOneShotView ? ((oneShotBookDetail && oneShotBookDetail.book) || oneShotBook) : null;
    const oneShotBookObj = rawOneShotBookObj ? mergeBook(rawOneShotBookObj) : null;
    const oneShotBookMeta = (oneShotBookObj && oneShotBookObj.metadata) || {};
    const oneShotExtra = oneShotBook ? (extras[oneShotBook.id] || {}) : {};
    const oneShotRawBookMeta = isOneShotView
      ? ((oneShotBookDetail && (oneShotBookDetail.rawBookMeta ||= {})) || oneShotExtra)
      : {};
    const oneShotBookTitle = isOneShotView
      ? ((oneShotBookMeta.title || '').trim() || oneShotBookObj?.name || title)
      : '';
    const inferArchiveType = (name) => {
      const m = String(name || '').match(/\.([A-Za-z0-9]+)$/);
      return m ? m[1].toUpperCase() : '';
    };
    const resolveBookEPUBLayout = (bookObj, detailObj) => String((detailObj && detailObj.epubLayout) || (bookObj && bookObj.epubLayout) || '').trim();
    const resolveBookEPUBModeOverride = (bookObj, detailObj) => String((detailObj && detailObj.epubModeOverride) || (bookObj && bookObj.epubModeOverride) || '').trim();
    const resolveBookDownloadURL = (bookObj, detailObj) => String((detailObj && detailObj.fileDownloadUrl) || (bookObj && bookObj.fileDownloadUrl) || '').trim();
    const epubLayoutBadgeHTML = (layout) => {
      if (layout === 'reflow') return '<span class="badge badge-warn" data-epub-badge="reflow">EPUB · 文本</span>';
      if (layout === 'drm') return '<span class="badge badge-danger" data-epub-badge="drm">EPUB · DRM</span>';
      return '';
    };
    const epubNoticeHTML = (layout, idAttr = '') => {
      if (layout === 'reflow') {
        return `<div class="epub-notice"${idAttr ? ` id="${idAttr}"` : ''} role="status"><span>该文件为文字排版型 EPUB，不支持在线按页看图，可下载原文件或通过 Kobo 无线同步阅读。</span></div>`;
      }
      if (layout === 'drm') {
        return `<div class="epub-notice is-drm"${idAttr ? ` id="${idAttr}"` : ''} role="status"><span>该 EPUB 受 DRM 保护，暂不支持在线解析阅读，可下载原文件。</span></div>`;
      }
      return '';
    };

    const oneShotArchiveType = isOneShotView
      ? ((oneShotBookDetail && oneShotBookDetail.archiveType) || inferArchiveType(oneShotBookObj?.name))
      : '';
    const oneShotMediaType = isOneShotView ? (oneShotBookObj?.media?.mediaType || '') : '';
    const oneShotPagesCount = isOneShotView ? Number(oneShotBookObj?.media?.pagesCount || 0) : 0;
    const oneShotEpubLayout = isOneShotView ? resolveBookEPUBLayout(oneShotBookObj, oneShotBookDetail) : '';
    const oneShotEpubModeOverride = isOneShotView ? resolveBookEPUBModeOverride(oneShotBookObj, oneShotBookDetail) : '';
    const oneShotFileDownloadUrl = isOneShotView ? resolveBookDownloadURL(oneShotBookObj, oneShotBookDetail) : '';
    const oneShotIsNonComicEPUB = oneShotEpubLayout === 'reflow' || oneShotEpubLayout === 'drm';
    const oneShotCanToggleEPUBMode = Boolean(oneShotFileDownloadUrl && oneShotEpubLayout !== 'drm');
    const oneShotSize = isOneShotView
      ? (oneShotBookObj?.size || (oneShotBookObj?.sizeBytes ? fmtBytes(oneShotBookObj.sizeBytes) : detail.totalSize) || '')
      : '';
    const oneShotEncrypted = Boolean(oneShotBookDetail && oneShotBookDetail.encrypted);
    const oneShotUnlocked = Boolean(oneShotBookDetail && oneShotBookDetail.unlocked);
    const oneShotCiMeta = isOneShotView
      ? (typeof comicInfoStatusMeta === 'function'
        ? comicInfoStatusMeta(oneShotRawBookMeta.comicInfoStatus)
        : { label: oneShotRawBookMeta.comicInfoStatus ? `ComicInfo：${oneShotRawBookMeta.comicInfoStatus}` : 'ComicInfo：未读取', cls: '' })
      : null;
    const oneShotBookBgmID = isOneShotView
      ? Number((oneShotBookDetail && oneShotBookDetail.bgmVolume && oneShotBookDetail.bgmVolume.subjectId) || oneShotRawBookMeta.bgmSubjectId || 0)
      : 0;
    const oneShotBookExtSrcID = isOneShotView
      ? ((oneShotBookDetail && oneShotBookDetail.extSource && oneShotBookDetail.extSource.sourceId) || oneShotRawBookMeta.extSourceId || '')
      : '';
    const oneShotBookExtEntryID = isOneShotView
      ? ((oneShotBookDetail && oneShotBookDetail.extSource && oneShotBookDetail.extSource.entryId) || oneShotRawBookMeta.extEntryId || '')
      : '';
    const oneShotBookExtSrcName = isOneShotView
      ? ((oneShotBookDetail && oneShotBookDetail.extSource && oneShotBookDetail.extSource.sourceName) || (state.extSourceNames && state.extSourceNames[oneShotBookExtSrcID]) || oneShotBookExtSrcID)
      : '';
    const oneShotUnionSources = isOneShotView
      ? ((oneShotBookDetail && Array.isArray(oneShotBookDetail.unionSources) && oneShotBookDetail.unionSources.length > 0)
        ? oneShotBookDetail.unionSources
        : (Array.isArray(oneShotExtra.unionSources) ? oneShotExtra.unionSources : []))
      : [];
    const oneShotReleaseDate = isOneShotView ? (oneShotBookMeta.releaseDate || rawMeta.releaseDate || '') : '';
    const safeHttp = typeof bookSafeHttpURL === 'function'
      ? bookSafeHttpURL
      : ((raw) => (/^https?:\/\/\S+$/i.test(String(raw || '').trim()) ? String(raw || '').trim() : ''));
    const oneShotSafeLinks = isOneShotView
      ? (Array.isArray(oneShotBookMeta.links) ? oneShotBookMeta.links : [])
        .map((l) => ({ label: (l && l.label) || (l && l.url) || '链接', url: safeHttp(l && l.url) }))
        .filter((l) => l.url)
      : [];

    const coverSrc = rawMeta.coverSource || 'auto';
    const bgmID = rawMeta.bgmSubjectId || 0;
    const extSourceID = rawMeta.extSourceId || '';
    const extEntryID = rawMeta.extEntryId || '';
    const hasExtBind = Boolean(extSourceID && extEntryID);
    const extSourceName = detail.extSourceName || rawMeta.extSourceName || (state.extSourceNames && state.extSourceNames[extSourceID]) || extSourceID;
    const bgmScore = typeof rawMeta.bgmScore === 'number' && rawMeta.bgmScore > 0 ? rawMeta.bgmScore.toFixed(1) : '';
    const authors = (() => {
      const list = [];
      const seen = new Set();
      const pushAuthors = (arr) => {
        for (const a of (Array.isArray(arr) ? arr : [])) {
          if (!a || !a.name) continue;
          const role = a.role || 'writer';
          const key = `${String(a.name).trim().toLowerCase()}|${String(role).trim().toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          list.push(a);
        }
      };
      pushAuthors(rawMeta.authors);
      if (isOneShotView) pushAuthors(oneShotBookMeta.authors);
      return list;
    })();
    const genres = (meta.genres || []);
    const mergedTags = (() => {
      const seen = new Set();
      const out = [];
      for (const rawTag of (Array.isArray(meta.tags) ? meta.tags : [])) {
        const val = String(rawTag || '').trim();
        if (!val) continue;
        const key = val.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ value: val, fromBooks: false });
      }
      const bookAggTags = Array.isArray(booksMeta.tags) && booksMeta.tags.length > 0
        ? booksMeta.tags
        : (isOneShotView && Array.isArray(oneShotBookMeta.tags) ? oneShotBookMeta.tags : []);
      for (const rawTag of bookAggTags) {
        const val = String(rawTag || '').trim();
        if (!val) continue;
        const key = val.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ value: val, fromBooks: true });
      }
      return out;
    })();
    const altTitles = (meta.alternateTitles || []);

    const seriesSummaryText = String(meta.summary || '').trim();
    const fallbackBookSummary = String(booksMeta.summary || (isOneShotView ? oneShotBookMeta.summary : '') || '').trim();
    const fallbackSummaryNumber = String(booksMeta.summaryNumber || (isOneShotView ? oneShotBookMeta.number : '') || '').trim();
    const useBookSummaryFallback = !seriesSummaryText && Boolean(fallbackBookSummary);
    const fallbackSummarySourceLabel = fallbackSummaryNumber
      ? `简介来自第 ${fallbackSummaryNumber} 卷`
      : '简介来自单卷元数据';

    const content = document.getElementById('page-content');
    if (!content) return;
    const admin = Boolean(isAdminUser() || (state.auth && state.auth.isAdmin === undefined && state.auth.role === 'admin'));
    const initialViewMode = resolveSeriesBooksViewMode(seriesID);
    const userId = currentUserId();
    if (state.seriesBooks?.seriesId !== seriesID || state.seriesBooks.userId !== userId) {
      state.seriesBooks = {
        seriesId: seriesID,
        userId,
        seriesBooksBatchLimit: seriesBooksBatchSize(initialViewMode),
        userLoadedMore: false,
        batchSelectMode: false,
        batchBusy: false,
        selectedBookIds: new Set(),
        progressVersion: 0,
      };
    }
    const seriesBooks = state.seriesBooks;
    const { selectedBookIds } = seriesBooks;
    const seq = routeSeq;
    const onSameSeries = () => state.seriesBooks === seriesBooks &&
      isSeriesPath(seriesID) && currentUserId() === userId;
    const onCurrentSeries = () => seq === routeSeq && onSameSeries();
    let useSeriesProgressCounts = true;

    const renderSeriesActions = () => {
      const actionTarget = pickStartBook(books, startTarget, readBooksCount);
      const allRead = booksTotal > 0 && readBooksCount >= booksTotal;
      const hasAnyProgress = (useSeriesProgressCounts && (s.booksReadCount > 0 || s.booksInProgressCount > 0)) ||
        readBooksCount > 0 || startTarget?.inProgress ||
        books.some((book) => book.readProgress && (book.readProgress.completed || book.readProgress.page > 0));
      const resetAction = hasAnyProgress && !allRead ? actionMenuItem('重置未读', 'id="btn-reset-series-read"') : '';
      const retryTrackerAction = detail.tracker?.status === 'failed' ? actionMenuItem('重试 Bangumi 追番同步', 'id="btn-retry-bgm-tracker"') : '';
      if (isOneShotView && oneShotBookObj) {
        const osRp = oneShotBookObj.readProgress;
        const osInProg = Boolean(osRp && !osRp.completed && osRp.page > 0);
        const osCompleted = Boolean(osRp && osRp.completed);
        const osStartPg = osInProg ? osRp.page : 1;
        const osReadLabel = osInProg
          ? `继续阅读（第 ${osRp.page} 页）`
          : (osCompleted ? '重新阅读' : '开始阅读');
        const seriesBoundForBook = Boolean(oneShotBookDetail?.seriesBangumiBound || bgmID > 0);
        const showBookBgmItem = seriesBoundForBook || oneShotBookBgmID > 0;
        const osPrimaryActionHTML = oneShotIsNonComicEPUB
          ? (oneShotFileDownloadUrl
            ? `<a href="${esc(oneShotFileDownloadUrl)}" download class="btn btn-primary" id="btn-oneshot-download-epub">下载 EPUB</a>`
            : '')
          : `<a href="/reader/series/${encodeURIComponent(seriesID)}/book/${encodeURIComponent(oneShotBookObj.id)}?page=${osStartPg}" class="btn btn-primary btn-cta-read" data-oneshot-read-link title="${esc(osReadLabel)}"><span class="btn-part-fixed">▶\u00a0${esc(osReadLabel)}</span></a>${oneShotFileDownloadUrl ? `<a href="${esc(oneShotFileDownloadUrl)}" download class="btn" id="btn-oneshot-download-epub">下载 EPUB</a>` : ''}`;
        return `
          ${osPrimaryActionHTML}
          <button type="button" class="btn" id="btn-series-collections">+ 收藏夹</button>
          <button type="button" class="btn" id="btn-oneshot-readlist">+ 阅读列表</button>
          ${oneShotEncrypted ? `<button type="button" class="btn" id="btn-oneshot-unlock-archive">${oneShotUnlocked ? '重新解锁归档' : '解锁加密归档'}</button>` : ''}
          ${allRead
            ? '<button type="button" class="btn" id="btn-reset-series-read">标为未读</button>'
            : '<button type="button" class="btn" id="btn-mark-series-read">标为已读</button>'}
          ${admin ? renderActionMenu('管理 ▾', `
            <div class="action-menu-group-label">元数据</div>
            ${actionMenuItem('元数据匹配 / 绑定', 'id="btn-open-bgm"')}
            ${showBookBgmItem ? actionMenuItem(seriesBoundForBook ? '选择 Bangumi 单卷' : '管理单卷 Bangumi 匹配', 'id="btn-oneshot-bind-bangumi"') : ''}
            ${actionMenuItem('编辑元数据', 'id="btn-edit-meta"')}
            ${canToggleOneShot ? actionMenuItem(`标记为单篇 (One-shot) · ${oneShotOverride ? '已开启' : '未开启'}`, `id="series-oneshot-toggle" aria-pressed="${oneShotOverride}"`) : ''}
            ${retryTrackerAction}
            <div class="action-menu-divider"></div>
            <div class="action-menu-group-label">归档与封面</div>
            ${actionMenuItem('单卷封面管理', 'id="btn-oneshot-manage-cover"')}
            ${actionMenuItem('提取归档封面', 'id="btn-series-batch-covers"')}
            ${actionMenuItem('读取 ComicInfo.xml', 'id="btn-oneshot-refresh-comicinfo"')}
            ${actionMenuItem('重建归档页索引', 'id="btn-oneshot-rebuild-index"')}
            ${oneShotCanToggleEPUBMode ? actionMenuItem(
              oneShotEpubModeOverride === 'force_images' ? '恢复自动判定' : '按图片页提取',
              `id="btn-oneshot-epub-mode-toggle" data-epub-next-mode="${oneShotEpubModeOverride === 'force_images' ? 'auto' : 'force_images'}"`,
            ) : ''}
            ${resetAction ? `<div class="action-menu-divider"></div>${resetAction}` : ''}
          `, '管理', '') : resetAction || retryTrackerAction ? renderActionMenu('⋯', resetAction + retryTrackerAction, '作品操作', '') : ''}`;
      }
      const actionTargetBook = actionTarget ? (books.find((book) => book.id === actionTarget.book.id) || actionTarget.book) : null;
      const actionTargetLayout = actionTargetBook ? resolveBookEPUBLayout(actionTargetBook) : '';
      const actionTargetDownloadUrl = actionTargetBook ? resolveBookDownloadURL(actionTargetBook) : '';
      const actionTargetNonComicEPUB = actionTargetLayout === 'reflow' || actionTargetLayout === 'drm';
      const seriesPrimaryActionHTML = actionTarget
        ? (actionTargetNonComicEPUB && actionTargetDownloadUrl
          ? `<a href="${esc(actionTargetDownloadUrl)}" download class="btn btn-primary" id="btn-series-download-epub">下载 EPUB</a>`
          : `<a href="/reader/series/${encodeURIComponent(seriesID)}/book/${encodeURIComponent(actionTarget.book.id)}?page=${actionTarget.page}" class="btn btn-primary btn-cta-read" title="${esc(actionTarget.fullLabel)}"><span class="btn-part-fixed">▶\u00a0${esc(actionTarget.prefix)}</span>${actionTarget.middle ? `<span class="btn-part-ellipsis">${esc(actionTarget.middle)}</span>` : ''}${actionTarget.suffix ? `<span class="btn-part-fixed">${esc(actionTarget.suffix)}</span>` : ''}</a>`)
        : '';
      return `
        ${seriesPrimaryActionHTML}
        <button type="button" class="btn" id="btn-series-collections">+ 收藏夹</button>
        ${allRead
          ? '<button type="button" class="btn" id="btn-reset-series-read">标为未读</button>'
          : '<button type="button" class="btn" id="btn-mark-series-read">全部标为已读</button>'}
        ${admin ? renderActionMenu('管理 ▾', `
          <div class="action-menu-group-label">元数据</div>
          ${actionMenuItem('元数据匹配 / 绑定', 'id="btn-open-bgm"')}
          ${actionMenuItem('编辑元数据', 'id="btn-edit-meta"')}
          ${canToggleOneShot ? actionMenuItem(`标记为单篇 (One-shot) · ${oneShotOverride ? '已开启' : '未开启'}`, `id="series-oneshot-toggle" aria-pressed="${oneShotOverride}"`) : ''}
          ${retryTrackerAction}
          <div class="action-menu-divider"></div>
          <div class="action-menu-group-label">归档与封面</div>
          ${actionMenuItem('提取归档卷封面', `id="btn-series-batch-covers" ${books.length ? '' : 'disabled'}`)}
          ${actionMenuItem('批量读取 ComicInfo', `id="btn-series-batch-comicinfo" ${books.length ? '' : 'disabled'}`)}
          ${resetAction ? `<div class="action-menu-divider"></div>${resetAction}` : ''}
        `, '管理', '') : resetAction || retryTrackerAction ? renderActionMenu('⋯', resetAction + retryTrackerAction, '作品操作', '') : ''}`;
    };

    const oneShotReadBadgeHTML = (() => {
      if (!isOneShotView || !oneShotBookObj) return '';
      const rp = oneShotBookObj.readProgress;
      const pendingBadge = oneShotBookObj._pendingSync
        ? `<span class="badge badge-warn" data-pending-sync-book="${esc(oneShotBookObj.id)}">待同步</span>`
        : '';
      if (rp && rp.completed) return `<span class="badge badge-success" data-oneshot-read-badge>已读完</span>${pendingBadge}`;
      if (rp && rp.page > 0) return `<span class="badge badge-accent" data-oneshot-read-badge>阅读中 · 第 ${rp.page}${oneShotPagesCount > 0 ? ` / ${oneShotPagesCount}` : ''} 页</span>${pendingBadge}`;
      return `<span class="badge" data-oneshot-read-badge>未读</span>${pendingBadge}`;
    })();

    const oneShotFactsHTML = (() => {
      if (!isOneShotView || !oneShotBookObj) return '';
      const oneShotPagesFactVal = oneShotEpubLayout === 'reflow'
        ? '文本排版'
        : oneShotEpubLayout === 'drm'
          ? 'DRM 受保护'
          : (oneShotPagesCount > 0 ? `${oneShotPagesCount} 页` : '未建页数索引');
      const facts = [
        { label: '文件格式', val: `${esc(oneShotArchiveType || '—')}${oneShotMediaType ? ` <span style="color:var(--text-muted);font-weight:400">(${esc(oneShotMediaType)})</span>` : ''}` },
        { label: oneShotIsNonComicEPUB ? '排版类型' : '总页数', val: esc(oneShotPagesFactVal) },
        { label: '文件大小', val: esc(oneShotSize || '—') },
      ];
      if (oneShotBookMeta.number) facts.push({ label: '单卷编号', val: esc(oneShotBookMeta.number) });
      if (oneShotReleaseDate) facts.push({ label: '发行日期', val: esc(oneShotReleaseDate) });
      if (oneShotBookMeta.isbn) facts.push({ label: 'ISBN', val: esc(oneShotBookMeta.isbn) });
      if (oneShotRawBookMeta.numberSortExplicit && oneShotBookMeta.numberSort != null) {
        facts.push({ label: '排序值 (numberSort)', val: `${esc(String(oneShotBookMeta.numberSort))} <span class="badge badge-accent">自定义</span>` });
      }
      return `
        <div class="book-meta-facts" id="oneshot-book-facts">
          ${facts.map((f) => `
            <div class="book-meta-fact">
              <div class="book-meta-fact-label">${esc(f.label)}</div>
              <div class="book-meta-fact-val">${f.val}</div>
            </div>`).join('')}
        </div>`;
    })();

    const oneShotUnionHTML = isOneShotView && oneShotUnionSources.length > 0 ? `
      <div class="union-source-box" id="oneshot-union-sources">
        <div style="font-weight:600">联合库多副本来源（读取失败时按优先级自动回退）</div>
        ${oneShotUnionSources.map((src, idx) => {
          const isActiveLayer = Boolean(src.active);
          return `
            <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px">
              <span class="badge ${isActiveLayer ? 'badge-success' : ''}">${isActiveLayer ? `生效层 #${idx + 1}` : `备用层 #${idx + 1}`}</span>
              <strong>${esc(src.sourceLibraryName)}</strong>
              <span style="color:var(--text-muted)">${esc(providerLabel(src.providerType, src.webdavAccountName))} · ${fmtBytes(src.sourceSize)}</span>
            </div>`;
        }).join('')}
      </div>` : '';

    const hasAnyMatchBadge = bgmID > 0 || hasExtBind || (isOneShotView && (oneShotBookBgmID > 0 || Boolean(oneShotBookExtSrcID && oneShotBookExtEntryID)));

    const maintenanceStatsHTML = (stats) => `
      ${stats.inferred ? `<div><strong>页面流推断进度：</strong>最近 ${esc(stats.inferred.last)} · 最大 ${esc(stats.inferred.max)}</div>` : ''}
      <div><strong>归档索引统计：</strong>${esc(isOneShotView && oneShotBookDetail?.indexStatus ? `${oneShotBookDetail.indexStatus}${oneShotBookDetail.indexDuration ? ` (${oneShotBookDetail.indexDuration})` : ''}` : stats.indexSummary)}</div>
      <div><strong>系列封面统计：</strong>${esc(stats.coverSummary)}</div>
      <div><strong>真实 Range 下载统计：</strong>${esc(isOneShotView && oneShotBookDetail?.downloadSpeed ? `${oneShotBookDetail.downloadSpeed}${oneShotBookDetail.downloadBytes ? ` · ${oneShotBookDetail.downloadBytes}` : ''}` : stats.downloadStat)}</div>`;
    content.innerHTML = `
      <div style="margin-bottom:12px;font-size:13px;color:var(--text-muted);overflow-wrap:anywhere;word-break:break-word">
        <a href="/libraries/${encodeURIComponent(lib.id || '')}" data-nav style="color:var(--accent)">${esc(lib.name || '书库')}</a>
        <span> / </span>
        <span>${esc(title)}</span>
      </div>

      <section class="detail-hero"${isOneShotView ? ` data-oneshot-detail="1" data-oneshot-book-id="${esc(oneShotBook.id)}"` : ''}>
        <div class="detail-cover-col">
          <div class="detail-cover-frame">
            <img id="series-cover-img" src="${coverThumbURL('series', seriesID)}" alt="${esc(title)}">
          </div>
          ${admin ? `
            <div class="segmented" title="切换封面显示来源">
              <button type="button" data-cover-src="auto" class="${coverSrc === 'auto' ? 'active' : ''}">自动</button>
              <button type="button" data-cover-src="bangumi" class="${coverSrc === 'bangumi' ? 'active' : ''}">Bangumi</button>
              <button type="button" data-cover-src="book" class="${coverSrc === 'book' ? 'active' : ''}">${isOneShotView ? '单卷图' : '首卷图'}</button>
            </div>` : ''}
        </div>

        <div class="detail-main">
          <div class="detail-badges">
            <span class="badge">${esc(lib.name || '书库')}</span>
            <span class="badge">${esc(providerLabel(lib.providerType, lib.webdavAccountName))}</span>
            ${isOneShotView && oneShotArchiveType ? `<span class="badge badge-accent">${esc(oneShotArchiveType)}</span>` : ''}
            ${isOneShotView ? epubLayoutBadgeHTML(oneShotEpubLayout) : ''}
            ${isOneShotView && oneShotEpubModeOverride === 'force_images' ? '<span class="badge badge-accent" data-epub-mode-badge="force_images">强制按图片页提取</span>' : ''}
            <span class="badge">${effectiveOneShot ? `单篇 One-Shot · ${oneShotEpubLayout === 'reflow' ? '文本排版 · ' : oneShotEpubLayout === 'drm' ? 'DRM 受保护 · ' : (isOneShotView && oneShotPagesCount > 0 ? `${oneShotPagesCount} 页 · ` : '')}${esc(isOneShotView ? oneShotSize : detail.totalSize)}` : `共 ${books.length} 册 · ${esc(detail.totalSize)}`}</span>
            ${oneShotReadBadgeHTML}
            ${isOneShotView && oneShotEncrypted
              ? `<span class="badge ${oneShotUnlocked ? 'badge-success' : 'badge-warn'}" id="oneshot-encrypt-badge">${oneShotUnlocked ? '加密归档 · 已解锁' : '加密归档 · 未解锁'}</span>`
              : ''}
            ${fileBackedOneShot ? `<span class="badge badge-accent" title="来自全单篇书库或单篇子目录配置（只读）">文件型单篇</span>` : ''}
            ${!fileBackedOneShot && oneShotOverride ? `<span class="badge badge-accent">手工单篇</span>` : ''}
            <span class="badge badge-accent">${esc(meta.status || 'ONGOING')}</span>
            ${rawMeta.isNsfw ? `<span class="badge badge-danger">NSFW</span>` : ''}
            ${meta.publisher ? `<a href="/libraries?publisher=${encodeURIComponent(meta.publisher)}" data-nav class="badge">${esc(meta.publisher)}</a>` : ''}
            ${isOneShotView && oneShotCiMeta && oneShotRawBookMeta.comicInfoStatus
              ? `<span class="badge ${oneShotCiMeta.cls}">${esc(oneShotCiMeta.label)}</span>`
              : ''}
            ${isOneShotView && oneShotRawBookMeta.seriesGroup ? `<span class="badge" title="来自 ComicInfo SeriesGroup">分组：${esc(oneShotRawBookMeta.seriesGroup)}</span>` : ''}
            ${isOneShotView && oneShotRawBookMeta.storyArc ? `<span class="badge" title="来自 ComicInfo StoryArc">故事线：${esc(oneShotRawBookMeta.storyArc)}${oneShotRawBookMeta.storyArcNumber ? ` #${esc(oneShotRawBookMeta.storyArcNumber)}` : ''}</span>` : ''}
            ${bgmID > 0
              ? `<a href="https://bgm.tv/subject/${bgmID}" target="_blank" rel="noopener noreferrer" class="badge badge-bgm" title="若打开提示“数据库中没有查询您所指定的条目”，说明该条目在 Bangumi 网页端受登录保护，请先在浏览器登录 bgm.tv 账号后再访问">Bangumi #${bgmID}${bgmScore ? ` · ★ ${bgmScore}` : ''} ↗</a>`
              : ''}
            ${isOneShotView && oneShotBookBgmID > 0 && oneShotBookBgmID !== bgmID
              ? `<a href="https://bgm.tv/subject/${oneShotBookBgmID}" target="_blank" rel="noopener noreferrer" class="badge badge-bgm" title="单卷独立 Bangumi 条目 #${oneShotBookBgmID}">单卷 Bangumi #${oneShotBookBgmID} ↗</a>`
              : ''}
            ${hasExtBind
              ? `<span class="badge badge-accent" title="已绑定扩展数据源 ${esc(extSourceName)} · 条目 #${esc(extEntryID)}${rawMeta.matchOrigin ? ` · 来源：${esc(rawMeta.matchOrigin)}` : ''}">扩展源：${esc(extSourceName)} #${esc(extEntryID)}</span>`
              : ''}
            ${isOneShotView && oneShotBookExtSrcID && oneShotBookExtEntryID && (oneShotBookExtSrcID !== extSourceID || oneShotBookExtEntryID !== extEntryID)
              ? `<span class="badge badge-accent" title="单卷扩展数据源 ${esc(oneShotBookExtSrcName)} · 条目 #${esc(oneShotBookExtEntryID)}">单卷扩展源：${esc(oneShotBookExtSrcName)} #${esc(oneShotBookExtEntryID)}</span>`
              : ''}
            ${!hasAnyMatchBadge
              ? `<span class="badge">${rawMeta.scrapeStatus === 'unmatched' ? '元数据未命中' : '尚未匹配元数据'}</span>`
              : ''}
            ${bgmID > 0 ? renderSeriesTrackerBadge(detail.tracker) : ''}
          </div>

          <h1>${esc(title)}</h1>
          <div class="detail-orig">
            ${detail.originalName !== title ? `<div>原始目录名：<strong>${esc(detail.originalName)}</strong></div>` : ''}
            ${isOneShotView && oneShotBookObj?.name && oneShotBookObj.name !== title && oneShotBookObj.name !== detail.originalName
              ? `<div>原始文件名：<strong>${esc(oneShotBookObj.name)}</strong></div>`
              : ''}
            <div>所属书库：<strong>${esc(lib.name || '书库')}</strong>（${esc(providerLabel(lib.providerType, lib.webdavAccountName))}）</div>
            <div>相对路径：${esc(isOneShotView && oneShotBookDetail?.relativePath ? oneShotBookDetail.relativePath : detail.relativePath)}</div>
            ${!oneShotUnionHTML && Array.isArray(detail.unionSeriesSources) && detail.unionSeriesSources.length > 0
              ? `<div>联合库来源层（按优先级）：${detail.unionSeriesSources.map((src, i) => `<strong>#${i + 1} ${esc(src.sourceLibraryName)}</strong> (${esc(providerLabel(src.providerType, src.webdavAccountName))})`).join(' → ')}</div>`
              : ''}
            ${(bgmID > 0 || oneShotBookBgmID > 0) ? `<div style="margin-top:2px">提示：部分带受限标签的条目在未登录 <code>bgm.tv</code> 时网页会提示“没有查询您所指定的条目”，登录 Bangumi 账号后即可正常打开。</div>` : ''}
          </div>

          ${oneShotFactsHTML}
          ${oneShotUnionHTML}
          ${isOneShotView && oneShotEncrypted && !oneShotUnlocked ? `
            <div class="oneshot-encrypt-notice" id="oneshot-encrypt-notice" role="status">
              <span>该单篇归档已加密且尚未解锁，点击下方「解锁加密归档」输入解压密码后即可流式阅读并建立页索引。</span>
            </div>` : ''}
          ${isOneShotView ? epubNoticeHTML(oneShotEpubLayout, 'oneshot-epub-notice') : ''}

          <div id="series-versions"></div>
          <div class="detail-cta" id="series-actions">${renderSeriesActions()}</div>

          ${seriesSummaryText
            ? `<p class="detail-summary">${esc(meta.summary)}</p>`
            : useBookSummaryFallback
              ? `<div class="detail-summary-fallback" id="series-summary-fallback"><p class="detail-summary">${esc(fallbackBookSummary)}</p><div class="detail-summary-source">${esc(fallbackSummarySourceLabel)}</div></div>`
              : ''}

          <div id="series-collections-bar" class="chip-group" style="display:none"></div>
          ${isOneShotView ? '<div id="book-readlists-bar" class="chip-group" style="display:none"></div>' : ''}

          ${authors.length > 0 ? `
            <div class="chip-group">
              <span style="font-size:12px;color:var(--text-muted)">作者：</span>
              ${authors.map((a) => `<a href="/libraries?author=${encodeURIComponent(a.name)}" data-nav class="chip">${esc(a.name)}${a.role && a.role !== 'writer' ? ` (${esc(a.role)})` : ''}</a>`).join('')}
            </div>` : ''}

          ${genres.length > 0 ? `
            <div class="chip-group">
              <span style="font-size:12px;color:var(--text-muted)">分类：</span>
              ${genres.map((g) => `<a href="/libraries?genre=${encodeURIComponent(g)}" data-nav class="chip">${esc(g)}</a>`).join('')}
            </div>` : ''}

          ${mergedTags.length > 0 ? `
            <div class="chip-group" id="series-tags-group">
              <span style="font-size:12px;color:var(--text-muted)">标签：</span>
              ${mergedTags.map((t) => (t.fromBooks
                ? `<a href="/libraries?tag=${encodeURIComponent(t.value)}" data-nav class="chip chip-book-agg" title="聚合自分卷标签"># ${esc(t.value)}</a>`
                : `<a href="/libraries?tag=${encodeURIComponent(t.value)}" data-nav class="chip"># ${esc(t.value)}</a>`)).join('')}
            </div>` : ''}

          ${oneShotSafeLinks.length > 0 ? `
            <div class="chip-group">
              <span style="font-size:12px;color:var(--text-muted)">链接：</span>
              ${oneShotSafeLinks.map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer" class="chip">${esc(l.label)} ↗</a>`).join('')}
            </div>` : ''}

          ${altTitles.length > 0 ? `
            <div style="font-size:12px;color:var(--text-muted);margin-top:8px">
              别名：${altTitles.map((at) => esc(at.title)).join(' / ')}
            </div>` : ''}
        </div>
      </section>

      ${admin ? `
      <details class="card" id="series-maint-panel" ${maintJobs.some((j) => j.status === 'queued' || j.status === 'running') ? 'open' : ''}>
        <summary style="cursor:pointer;font-weight:600;user-select:none">归档索引、推断阅读进度与真实下载统计（Mihon / 维护面板）</summary>
        <div style="margin-top:14px;display:grid;gap:10px;font-size:13px">
          <div><strong>Mihon / Komga 同步进度：</strong>已读 ${s.booksReadCount} / ${s.booksCount} 本${s.booksInProgressCount > 0 ? `（阅读中 ${s.booksInProgressCount} 本）` : ''}</div>
          <div id="series-maint-stats" aria-live="polite">${detail.indexSummary !== undefined
            ? maintenanceStatsHTML(detail) : '展开后加载维护统计…'}</div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:6px">
            <button type="button" class="btn btn-sm" data-maint="series_index" data-force="false">${isOneShotView ? '生成归档索引' : '生成全部缺失索引'}</button>
            <button type="button" class="btn btn-sm" data-maint="series_index" data-force="true">${isOneShotView ? '强制重建归档索引' : '强制重建全部索引'}</button>
            <button type="button" class="btn btn-sm" data-maint="series_thumbnail" data-force="false">生成本地首卷封面</button>
            <button type="button" class="btn btn-sm" data-maint="series_thumbnail" data-force="true">强制重建本地封面</button>
          </div>
          <div id="series-maint-jobs">${renderMaintJobRows(maintJobs)}</div>
        </div>
      </details>` : ''}

      ${isOneShotView ? '' : `
      <section class="card" id="series-books-section">
        <div class="series-books-head">
          <div class="section-head" style="margin-bottom:0">
            <h2>卷列表（${booksTotal}）</h2>
          </div>
          <div class="series-books-toolbar">
            ${books.length > 0 ? `<button type="button" class="btn btn-sm${seriesBooks.batchSelectMode ? ' btn-primary' : ''}" id="btn-books-batch-toggle">${seriesBooks.batchSelectMode ? '退出批量选择' : '批量选择'}</button>` : ''}
            <div class="segmented series-view-segmented" role="group" aria-label="卷列表视图切换" title="仅当前页面临时切换，默认模式可在「账号设置」修改">
              <button type="button" data-books-view="list" class="${initialViewMode === 'list' ? 'active' : ''}">列表</button>
              <button type="button" data-books-view="cover" class="${initialViewMode === 'cover' ? 'active' : ''}">封面</button>
            </div>
          </div>
        </div>
        <div id="series-books-body"></div>
      </section>`}
    `;

    const booksBody = document.getElementById('series-books-body');
    const volumeActions = (book) => {
      const progress = book.readProgress;
      const resume = progress && !progress.completed && progress.page > 0;
      const id = esc(book.id);
      const epubLayout = resolveBookEPUBLayout(book);
      const fileDownloadUrl = resolveBookDownloadURL(book);
      const isNonComicEPUB = epubLayout === 'reflow' || epubLayout === 'drm';
      const primaryAction = isNonComicEPUB
        ? (fileDownloadUrl
          ? `<a href="${esc(fileDownloadUrl)}" download class="btn btn-primary btn-sm" data-book-download-epub="${id}">下载 EPUB</a>`
          : '')
        : `<a href="/reader/series/${encodeURIComponent(seriesID)}/book/${encodeURIComponent(book.id)}?page=${resume ? progress.page : 1}" class="btn btn-primary btn-sm">${resume ? '继续读' : '阅读'}</a>${fileDownloadUrl ? `<a href="${esc(fileDownloadUrl)}" download class="btn btn-sm" data-book-download-epub="${id}">下载 EPUB</a>` : ''}`;
      return `
        ${primaryAction}
        ${progress?.completed
          ? `<button type="button" class="btn btn-sm" data-book-unread="${id}">标未读</button>`
          : `<button type="button" class="btn btn-sm" data-book-read="${id}">标已读</button>`}`;
    };
    const syncBatchStatusUI = (visibleBooks) => {
      const countEl = document.getElementById('series-books-selected-count');
      if (countEl) countEl.textContent = String(selectedBookIds.size);
      const clearBtn = document.getElementById('btn-books-select-clear');
      if (clearBtn) clearBtn.disabled = seriesBooks.batchBusy || selectedBookIds.size === 0;
      const readBtn = document.getElementById('btn-books-batch-read');
      if (readBtn) readBtn.disabled = seriesBooks.batchBusy || selectedBookIds.size === 0;
      const unreadBtn = document.getElementById('btn-books-batch-unread');
      if (unreadBtn) unreadBtn.disabled = seriesBooks.batchBusy || selectedBookIds.size === 0;
      const appendBtn = document.getElementById('btn-books-batch-readlist');
      if (appendBtn) appendBtn.disabled = seriesBooks.batchBusy || selectedBookIds.size === 0;
      const selAllBtn = document.getElementById('btn-books-select-all');
      if (selAllBtn) selAllBtn.disabled = seriesBooks.batchBusy || visibleBooks.length === 0;
    };

    const renderSeriesBooksBody = (fillBatch = false) => {
      if (!booksBody) return;
      disconnectBookCoverObserver();
      const { seriesBooksBatchLimit, batchSelectMode, batchBusy } = seriesBooks;
      const visibleBooks = books.slice(0, seriesBooksBatchLimit);
      if (selectedBookIds.size > 0) {
        const visibleIds = new Set(visibleBooks.map((book) => book.id));
        for (const id of selectedBookIds) {
          if (!visibleIds.has(id)) selectedBookIds.delete(id);
        }
      }
      if (books.length === 0) {
        booksBody.innerHTML = `<div class="empty-box">该系列暂无漫画文件。</div>`;
        return;
      }
      const mode = resolveSeriesBooksViewMode(seriesID);
      const visibleCount = visibleBooks.length;
      const available = hasMoreBooks ? booksTotal : books.length;
      const remaining = Math.max(0, available - visibleCount);
      const batchSize = seriesBooksBatchSize(mode, booksBody.querySelector('.series-books-cover-grid') || booksBody);
      const nextStep = Math.min(batchSize, remaining);

      const batchBarHTML = batchSelectMode ? `
        <div class="series-books-batch-bar" id="series-books-batch-bar">
          <span>已选 <strong id="series-books-selected-count">${selectedBookIds.size}</strong> / ${visibleCount} 卷</span>
          <div class="series-books-batch-actions">
            <button type="button" class="btn btn-sm" id="btn-books-select-all" ${batchBusy || visibleCount === 0 ? 'disabled' : ''}>全选已展示</button>
            <button type="button" class="btn btn-sm" id="btn-books-select-clear" ${batchBusy || selectedBookIds.size === 0 ? 'disabled' : ''}>清空选择</button>
            <button type="button" class="btn btn-sm btn-primary" id="btn-books-batch-read" ${batchBusy || selectedBookIds.size === 0 ? 'disabled' : ''}>批量标为已读</button>
            <button type="button" class="btn btn-sm" id="btn-books-batch-unread" ${batchBusy || selectedBookIds.size === 0 ? 'disabled' : ''}>批量标为未读</button>
            <button type="button" class="btn btn-sm" id="btn-books-batch-readlist" ${batchBusy || selectedBookIds.size === 0 ? 'disabled' : ''}>加入阅读列表</button>
          </div>
        </div>` : '';

      const itemsHTML = mode === 'cover'
        ? `<div class="poster-grid series-books-cover-grid">
            ${visibleBooks.map((b) => {
              const ex = extras[b.id] || {};
              const rp = b.readProgress;
              const pgCount = (b.media && b.media.pagesCount) || 0;
              const epubLayout = resolveBookEPUBLayout(b);
              const epubModeOverride = resolveBookEPUBModeOverride(b);
              const bookTitle = (b.metadata && b.metadata.title) ? b.metadata.title : b.name;
              const volNum = (b.metadata && b.metadata.number) ? String(b.metadata.number) : (b.number != null ? String(b.number) : '');
              const isSelected = selectedBookIds.has(b.id);
              const pageSubText = epubLayout === 'reflow'
                ? ' · 文本排版'
                : epubLayout === 'drm'
                  ? ' · DRM 受保护'
                  : (pgCount > 0 ? ` · ${pgCount} 页` : '');
              const posterBadges = [
                epubLayoutBadgeHTML(epubLayout),
                epubModeOverride === 'force_images' ? '<span class="badge badge-accent" data-epub-mode-badge="force_images">强制按图片页提取</span>' : '',
                b._pendingSync ? `<span class="badge badge-warn" data-pending-sync-book="${esc(b.id)}">待同步</span>` : '',
              ].filter(Boolean).join('');
              let pct = 0;
              let statusBadge = '';
              if (rp && rp.completed) {
                pct = 100;
                statusBadge = `<span class="poster-badge-top-right is-read">已读</span>`;
              } else if (rp && rp.page > 0) {
                pct = pgCount > 0 ? Math.min(100, Math.round((rp.page / pgCount) * 100)) : 15;
                statusBadge = `<span class="poster-badge-top-right">${rp.page}${pgCount > 0 ? `/${pgCount}` : '页'}</span>`;
              }
              return `
                <div class="poster-card book-poster-card${isSelected ? ' is-selected' : ''}" data-book-card="${esc(b.id)}">
                  <div class="poster-thumb">
                    <a href="/book/${encodeURIComponent(b.id)}" data-nav class="book-poster-link">
                      <img class="book-cover-lazy" data-src="${coverThumbURL('books', b.id)}" loading="lazy" alt="${esc(bookTitle)}">
                    </a>
                    ${batchSelectMode ? `<label class="book-poster-select" title="选择此卷"><input type="checkbox" data-book-select="${esc(b.id)}" ${isSelected ? 'checked' : ''}></label>` : ''}
                    ${volNum ? `<span class="poster-badge-top-left book-vol-badge${batchSelectMode ? ' has-batch-check' : ''}">#${esc(volNum)}</span>` : ''}
                    ${statusBadge}
                    ${pct > 0 ? `<div class="poster-progress-bar"><span style="width:${pct}%"></span></div>` : ''}
                  </div>
                  <div class="poster-body">
                    <a href="/book/${encodeURIComponent(b.id)}" data-nav class="poster-title" title="${esc(bookTitle)}">${esc(bookTitle)}</a>
                    <div class="poster-sub" title="${esc(b.name)}">${esc(b.size)}${pageSubText}${ex.comicInfoStatus === 'parsed' ? ' · ComicInfo' : ''}</div>
                    ${posterBadges ? `<div class="book-poster-badges">${posterBadges}</div>` : ''}
                    <div class="book-poster-actions">${volumeActions(b)}</div>
                  </div>
                </div>`;
            }).join('')}
          </div>`
        : `<div class="volume-list">
            ${visibleBooks.map((b) => {
              const ex = extras[b.id] || {};
              const unionSrcs = Array.isArray(ex.unionSources) ? ex.unionSources : [];
              const activeSrc = unionSrcs[0] || null;
              const backupSrcs = unionSrcs.slice(1);
              const rp = b.readProgress;
              const pgCount = (b.media && b.media.pagesCount) || 0;
              const epubLayout = resolveBookEPUBLayout(b);
              const epubModeOverride = resolveBookEPUBModeOverride(b);
              const bookTitle = (b.metadata && b.metadata.title) ? b.metadata.title : b.name;
              const isSelected = selectedBookIds.has(b.id);
              const pageMetaText = epubLayout === 'reflow'
                ? '文本排版'
                : epubLayout === 'drm'
                  ? 'DRM 受保护'
                  : (pgCount > 0 ? `${pgCount} 页` : '未建页数索引');
              let stateBadge = `<span class="badge">未读</span>`;
              if (rp && rp.completed) stateBadge = `<span class="badge badge-success">已读</span>`;
              else if (rp && rp.page > 0) stateBadge = `<span class="badge badge-accent">第 ${rp.page}${pgCount > 0 ? ` / ${pgCount}` : ''} 页</span>`;
              return `
                <div class="volume-row${isSelected ? ' is-selected' : ''}" data-book-row="${esc(b.id)}">
                  ${batchSelectMode ? `<label class="book-row-check" title="选择此卷"><input type="checkbox" data-book-select="${esc(b.id)}" ${isSelected ? 'checked' : ''}></label>` : ''}
                  <div class="volume-info">
                    <div class="volume-title">
                      <a href="/book/${encodeURIComponent(b.id)}" data-nav>${esc(bookTitle)}</a>
                    </div>
                    <div class="volume-meta">
                      ${stateBadge}
                      ${epubLayoutBadgeHTML(epubLayout)}
                      ${epubModeOverride === 'force_images' ? '<span class="badge badge-accent" data-epub-mode-badge="force_images">强制按图片页提取</span>' : ''}
                      ${b._pendingSync ? `<span class="badge badge-warn" data-pending-sync-book="${esc(b.id)}">待同步</span>` : ''}
                      ${bookTitle !== b.name ? `<span title="原始文件名">${esc(b.name)}</span>` : ''}
                      ${ex.comicInfoStatus === 'parsed' ? `<span class="badge badge-success">ComicInfo</span>` : ''}
                      ${ex.hasCustomCover ? `<span class="badge badge-accent">自定义封面</span>` : ''}
                      ${ex.coverSource && ex.coverSource !== 'auto' ? `<span class="badge">封面：${esc(bookCoverSourceLabel(ex.coverSource))}</span>` : ''}
                      ${ex.numberSortExplicit ? `<span class="badge">自定义排序</span>` : ''}
                      ${activeSrc ? `<span class="badge" title="当前生效读取层">${esc(activeSrc.sourceLibraryName)} · ${esc(providerLabel(activeSrc.providerType, activeSrc.webdavAccountName))}</span>` : ''}
                      ${backupSrcs.length > 0 ? `<span class="badge" title="备用回退副本：${esc(backupSrcs.map((x) => `${x.sourceLibraryName} (${providerLabel(x.providerType, x.webdavAccountName)}, ${fmtBytes(x.sourceSize)})`).join(' / '))}">+${backupSrcs.length} 备用副本</span>` : ''}
                      <span>${esc(b.size)}</span>
                      <span>${pageMetaText}</span>
                      ${ex.indexStatus ? `<span>${esc(ex.indexStatus)}</span>` : ''}
                      ${ex.downloadStat ? `<span>${esc(ex.downloadStat)}</span>` : ''}
                      ${ex.inferredProgress ? `<span>${esc(ex.inferredProgress)}</span>` : ''}
                    </div>
                  </div>
                  <div class="volume-actions">${volumeActions(b)}</div>
                </div>`;
            }).join('')}
          </div>`;

      const moreBarHTML = remaining > 0 ? `
        <div class="series-books-more-bar" id="series-books-more-bar">
          <span>已显示 <strong>${visibleCount}</strong> / ${available} 卷</span>
          <button type="button" class="btn btn-sm btn-primary" id="btn-books-load-more" ${booksLoading ? 'disabled' : ''}>${booksLoading ? '加载中…' : `加载更多 ${nextStep} 卷`}</button>
          <button type="button" class="btn btn-sm" id="btn-books-show-all" ${booksLoading ? 'disabled' : ''}>显示全部</button>
        </div>` : (books.length > batchSize ? `
        <div class="series-books-more-bar" id="series-books-more-bar">
          <span>已显示全部 <strong>${books.length}</strong> 卷</span>
        </div>` : '');

      booksBody.innerHTML = batchBarHTML + itemsHTML + moreBarHTML;

      if (mode === 'cover') {
        bindSeriesBookCovers(booksBody);
      }

      const runBatchProgress = async (completed) => {
        const initiatorUserId = currentUserId();
        if (!initiatorUserId || !onCurrentSeries() || seriesBooks.batchBusy || selectedBookIds.size === 0) return;
        const ids = Array.from(selectedBookIds);
        if (typeof clearPendingProgressForBooks === 'function') {
          clearPendingProgressForBooks(initiatorUserId, ids);
        }
        let contextMismatch = false;
        const canDispatch = () => !contextMismatch && onCurrentSeries() && currentUserId() === initiatorUserId;
        const opts = {
          method: completed ? 'PATCH' : 'DELETE',
          body: completed ? { completed: true } : undefined,
          headers: { 'X-FK115-User-Id': initiatorUserId },
          isCurrent: canDispatch,
        };
        seriesBooks.batchBusy = true;
        syncBatchStatusUI(visibleBooks);
        const results = await runBoundedConcurrency(ids, 4, canDispatch, async (bid) => {
          try {
            await api(`/api/v1/books/${encodeURIComponent(bid)}/read-progress`, opts);
            return { bid, ok: true };
          } catch (err) {
            if (err.status === 409 && err.code === 'USER_CONTEXT_MISMATCH') contextMismatch = true;
            return { bid, ok: false };
          }
        });
        seriesBooks.batchBusy = false;
        if (contextMismatch || !onSameSeries()) return;
        const succeeded = new Set(results.filter((r) => r.ok).map((r) => r.bid));
        if (typeof clearPendingProgressForBooks === 'function' && succeeded.size > 0) {
          clearPendingProgressForBooks(initiatorUserId, Array.from(succeeded));
        }
        const okCount = succeeded.size;
        const failCount = results.length - okCount;
        if (okCount > 0) seriesBooks.progressVersion += 1;
        seriesBooks.applyBatchProgress(succeeded, completed);
        if (!onCurrentSeries()) return;
        if (failCount > 0) {
          toast(`批量处理完成：成功 ${okCount} 卷，失败 ${failCount} 卷`, 'error');
        } else {
          toast(completed ? `已将 ${okCount} 卷标为已读` : `已将 ${okCount} 卷重置为未读`);
        }
      };

      booksBody.querySelectorAll('input[data-book-select]').forEach((cb) => {
        cb.onchange = () => {
          const bid = cb.getAttribute('data-book-select');
          if (!bid) return;
          if (cb.checked) selectedBookIds.add(bid);
          else selectedBookIds.delete(bid);
          const wrap = booksBody.querySelector(`[data-book-card="${CSS.escape(bid)}"],[data-book-row="${CSS.escape(bid)}"]`);
          if (wrap && wrap.classList) wrap.classList.toggle('is-selected', cb.checked);
          syncBatchStatusUI(visibleBooks);
        };
      });

      const selAllBtn = document.getElementById('btn-books-select-all');
      if (selAllBtn) {
        selAllBtn.onclick = () => {
          visibleBooks.forEach((b) => selectedBookIds.add(b.id));
          renderSeriesBooksBody();
        };
      }
      const selClearBtn = document.getElementById('btn-books-select-clear');
      if (selClearBtn) {
        selClearBtn.onclick = () => {
          selectedBookIds.clear();
          renderSeriesBooksBody();
        };
      }
      const batchReadBtn = document.getElementById('btn-books-batch-read');
      if (batchReadBtn) batchReadBtn.onclick = () => runBatchProgress(true);
      const batchUnreadBtn = document.getElementById('btn-books-batch-unread');
      if (batchUnreadBtn) batchUnreadBtn.onclick = () => runBatchProgress(false);

      const batchReadlistBtn = document.getElementById('btn-books-batch-readlist');
      if (batchReadlistBtn) {
        batchReadlistBtn.onclick = async () => {
          if (!userId || !onCurrentSeries() || batchReadlistBtn.disabled) return;
          const bookIds = visibleBooks.filter((book) => selectedBookIds.has(book.id)).map((book) => book.id);
          if (!bookIds.length) return;
          seriesBooks.batchBusy = true;
          syncBatchStatusUI(visibleBooks);
          try {
            await openBatchAppendReadlistsModal(bookIds, userId, () => onCurrentSeries() && batchReadlistBtn.isConnected);
          } finally {
            seriesBooks.batchBusy = false;
            if (onCurrentSeries()) syncBatchStatusUI(books.slice(0, seriesBooks.seriesBooksBatchLimit));
          }
        };
      }

      const showBooks = async (wanted, userRequested = true) => {
        const isCurrent = () => onCurrentSeries() && booksBody.isConnected;
        if (!isCurrent() || booksLoading) return;
        if (userRequested) seriesBooks.userLoadedMore = true;
        const targetCount = () => userRequested ? wanted : seriesBooks.seriesBooksBatchLimit;
        if (hasMoreBooks && books.length < wanted) {
          booksLoading = true;
          loadMoreBtn.disabled = showAllBtn.disabled = true;
          loadMoreBtn.textContent = '加载中…';
          try {
            while (hasMoreBooks && books.length < targetCount() && isCurrent()) {
              const offset = books.length;
              const limit = Math.min(500, targetCount() - offset);
              const slice = await api(`/admin/api/series/${encodeURIComponent(seriesID)}/detail?booksOnly=1&booksLimit=${limit}&booksOffset=${offset}`, { isCurrent });
              if (!isCurrent()) return;
              if (!slice.books?.length) {
                hasMoreBooks = false;
                break;
              }
              books.push(...slice.books.map(mergeBook));
              Object.assign(extras, slice.bookExtras);
              for (const { id } of slice.books) {
                if (bookMaint[id]) Object.assign(extras[id] ??= {}, bookMaint[id]);
              }
              hasMoreBooks = Boolean(slice.hasMoreBooks);
            }
          } catch (err) {
            if (isCurrent()) toast(err.message, 'error');
          } finally {
            booksLoading = false;
          }
        }
        if (isCurrent()) {
          if (userRequested) seriesBooks.seriesBooksBatchLimit = Math.min(books.length, wanted);
          renderSeriesBooksBody();
        }
      };
      const loadMoreBtn = document.getElementById('btn-books-load-more');
      const showAllBtn = document.getElementById('btn-books-show-all');
      if (loadMoreBtn) loadMoreBtn.onclick = () => showBooks(visibleCount + nextStep);
      if (showAllBtn) showAllBtn.onclick = () => showBooks(available);
      if (fillBatch && hasMoreBooks && books.length < seriesBooksBatchLimit) {
        void showBooks(seriesBooksBatchLimit, false);
      }

      const setBookRead = async (bid, completed) => {
        if (!onCurrentSeries()) return;
        const activeUid = currentUserId();
        if (typeof clearPendingProgressForBook === 'function') {
          clearPendingProgressForBook(activeUid, bid);
        }
        try {
          await api(`/api/v1/books/${encodeURIComponent(bid)}/read-progress`, {
            method: completed ? 'PATCH' : 'DELETE',
            body: completed ? { completed: true } : undefined,
            isCurrent: onCurrentSeries,
          });
          if (typeof clearPendingProgressForBook === 'function') {
            clearPendingProgressForBook(activeUid, bid);
          }
          if (!onCurrentSeries()) return;
          await renderSeriesDetail(seriesID, {
            silent: true, booksLimit: Math.max(SERIES_BOOKS_BATCH_SIZE, books.length),
          });
        } catch (err) {
          if (onCurrentSeries()) toast(err.message, 'error');
        }
      };
      booksBody.querySelectorAll('button[data-book-read]').forEach((btn) => {
        btn.onclick = () => setBookRead(btn.getAttribute('data-book-read'), true);
      });
      booksBody.querySelectorAll('button[data-book-unread]').forEach((btn) => {
        btn.onclick = () => setBookRead(btn.getAttribute('data-book-unread'), false);
      });
    };

    seriesBooks.applyBatchProgress = (succeeded, completed) => {
      succeeded.forEach((bid) => selectedBookIds.delete(bid));
      if (succeeded.size > 0) {
        useSeriesProgressCounts = false;
        for (const book of books) {
          if (!succeeded.has(book.id)) continue;
          if (Boolean(book.readProgress?.completed) !== completed) readBooksCount += completed ? 1 : -1;
          const page = book.media?.pagesCount || book.readProgress?.page || 1;
          book.readProgress = completed ? { completed: true, page } : null;
        }
      }
      if (booksBody?.isConnected && onCurrentSeries()) {
        renderSeriesBooksBody();
        if (succeeded.size > 0) {
          const refreshActions = () => {
            closeActionMenu();
            document.getElementById('series-actions').innerHTML = renderSeriesActions();
            bindSeriesActions();
          };
          if (!hasMoreBooks) {
            startTarget = null;
            refreshActions();
          } else if (!startTarget || succeeded.has(startTarget.bookId) || (!completed && !startTarget.inProgress)) {
            startTarget = null;
            const version = seriesBooks.progressVersion;
            const isCurrent = () => onCurrentSeries() && booksBody.isConnected &&
              version === seriesBooks.progressVersion;
            void api(`/admin/api/series/${encodeURIComponent(seriesID)}/detail?booksLimit=1&includeMaint=0`, { isCurrent })
              .then((update) => {
                if (!isCurrent()) return;
                startTarget = update.startTarget;
                readBooksCount = update.readBooksCount ?? readBooksCount;
                refreshActions();
              }).catch(() => {});
          } else {
            refreshActions();
          }
        }
      }
    };
    seriesBooks.refreshDisplayPrefs = () => {
      if (!onCurrentSeries() || !booksBody?.isConnected) return;
      const mode = resolveSeriesBooksViewMode(seriesID);
      content.querySelectorAll('button[data-books-view]').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-books-view') === mode);
      });
      renderSeriesBooksBody();
    };
    renderSeriesBooksBody();

    const batchToggleBtn = document.getElementById('btn-books-batch-toggle');
    if (batchToggleBtn) {
      batchToggleBtn.onclick = () => {
        seriesBooks.batchSelectMode = !seriesBooks.batchSelectMode;
        if (!seriesBooks.batchSelectMode) selectedBookIds.clear();
        batchToggleBtn.textContent = seriesBooks.batchSelectMode ? '退出批量选择' : '批量选择';
        batchToggleBtn.classList.toggle('btn-primary', seriesBooks.batchSelectMode);
        renderSeriesBooksBody();
      };
    }

    content.querySelectorAll('button[data-books-view]').forEach((btn) => {
      btn.onclick = () => {
        const nextMode = btn.getAttribute('data-books-view') === 'cover' ? 'cover' : 'list';
        setSeriesBooksViewOverride(seriesID, nextMode);
        if (!seriesBooks.userLoadedMore) {
          const grid = booksBody?.querySelector('.series-books-cover-grid') || booksBody;
          seriesBooks.seriesBooksBatchLimit = seriesBooksBatchSize(nextMode, grid);
        }
        content.querySelectorAll('button[data-books-view]').forEach((other) => {
          if (other.classList) other.classList.toggle('active', other === btn);
        });
        renderSeriesBooksBody(!seriesBooks.userLoadedMore);
      };
    });

    content.querySelectorAll('button[data-cover-src]').forEach((btn) => {
      btn.onclick = async () => {
        const src = btn.getAttribute('data-cover-src');
        try {
          await api(`/api/v1/series/${encodeURIComponent(seriesID)}/metadata`, {
            method: 'PATCH',
            body: { coverSource: src },
          });
          if (!onCurrentSeries()) return;
          bumpCoverVersion();
          toast('封面来源已切换');
          renderSeriesDetail(seriesID);
        } catch (err) {
          if (!onCurrentSeries()) return;
          toast(err.message, 'error');
        }
      };
    });

    const startSeriesBatchMaint = (operation) => {
      openBatchMaintModal({
        operation,
        targetType: 'series',
        targetId: seriesID,
        targetName: title,
        onStarted: () => {
          if (!onCurrentSeries()) return;
          navigate(operation === 'batch_book_covers'
            ? '/admin?tab=jobs&section=covers' : '/admin?tab=jobs&section=maint');
        },
      });
    };

    function bindSeriesActions() {
      const oneshotToggle = document.getElementById('series-oneshot-toggle');
      if (oneshotToggle) {
        oneshotToggle.onclick = async () => {
          const nextVal = !oneShotOverride;
          oneshotToggle.disabled = true;
          try {
            await api(`/admin/api/series/${encodeURIComponent(seriesID)}/oneshot`, {
              method: 'PATCH',
              body: { oneShotOverride: nextVal },
            });
            if (!onCurrentSeries()) return;
            toast(nextVal ? '已标记为单篇 (One-shot)' : '已取消单篇标记');
            renderSeriesDetail(seriesID);
          } catch (err) {
            if (!onCurrentSeries()) return;
            if (oneshotToggle.isConnected) oneshotToggle.disabled = false;
            toast(err.message, 'error');
          }
        };
      }

      const batchCoversBtn = document.getElementById('btn-series-batch-covers');
      if (batchCoversBtn) batchCoversBtn.onclick = () => startSeriesBatchMaint('batch_book_covers');
      const batchComicInfoBtn = document.getElementById('btn-series-batch-comicinfo');
      if (batchComicInfoBtn) batchComicInfoBtn.onclick = () => startSeriesBatchMaint('batch_comicinfo');
      const btnOpenBgm = document.getElementById('btn-open-bgm');
      if (btnOpenBgm) btnOpenBgm.onclick = () => openBangumiMatchModal(seriesID, detail);
      const btnEditMeta = document.getElementById('btn-edit-meta');
      if (btnEditMeta) btnEditMeta.onclick = () => openMetadataEditModal(seriesID, detail);

      if (isOneShotView && oneShotBook) {
        const readlistBtn = document.getElementById('btn-oneshot-readlist');
        if (readlistBtn) {
          readlistBtn.onclick = () => {
            if (typeof openAddBookToReadListModal === 'function') {
              openAddBookToReadListModal(oneShotBook.id, oneShotBookTitle, () => {
                if (!onCurrentSeries()) return;
                if (typeof loadBookReadListsBar === 'function') loadBookReadListsBar(oneShotBook.id);
              });
            }
          };
        }
        const unlockBtn = document.getElementById('btn-oneshot-unlock-archive');
        if (unlockBtn) {
          unlockBtn.onclick = () => {
            if (typeof openBookUnlockModal === 'function') {
              openBookUnlockModal(oneShotBook.id, oneShotBookTitle, {
                unlocked: oneShotUnlocked,
                onUnlocked: () => {
                  if (onCurrentSeries()) renderSeriesDetail(seriesID);
                },
              });
            }
          };
        }
        const bindBookBgmBtn = document.getElementById('btn-oneshot-bind-bangumi');
        if (bindBookBgmBtn) {
          bindBookBgmBtn.onclick = () => {
            if (typeof openBookBangumiModal === 'function') {
              openBookBangumiModal(
                oneShotBook.id,
                Boolean(oneShotBookDetail?.seriesBangumiBound || bgmID > 0),
                oneShotBookBgmID,
                { onSaved: (boundNSFW) => (onCurrentSeries() ? renderSeriesDetail(seriesID, { boundNSFW }) : false) },
              );
            }
          };
        }
        const manageCoverBtn = document.getElementById('btn-oneshot-manage-cover');
        if (manageCoverBtn) {
          manageCoverBtn.onclick = () => {
            if (typeof openBookCoverModal === 'function') {
              openBookCoverModal(
                oneShotBook.id,
                oneShotBookTitle,
                oneShotRawBookMeta,
                document.getElementById('series-cover-img'),
                manageCoverBtn,
                {
                  coverSrcFor: (ver) => coverThumbURL('series', seriesID, ver),
                  onCustomSaved: async () => {
                    if (!onCurrentSeries()) return;
                    if ((rawMeta.coverSource || 'auto') === 'bangumi') {
                      await api(`/api/v1/series/${encodeURIComponent(seriesID)}/metadata`, {
                        method: 'PATCH',
                        body: { coverSource: 'auto' },
                      });
                      if (!onCurrentSeries()) return;
                      rawMeta.coverSource = 'auto';
                      content.querySelectorAll('button[data-cover-src]').forEach((b) => {
                        if (b.classList) b.classList.toggle('active', b.getAttribute('data-cover-src') === 'auto');
                      });
                    }
                  },
                },
              );
            }
          };
        }
        const refreshCiBtn = document.getElementById('btn-oneshot-refresh-comicinfo');
        if (refreshCiBtn) {
          refreshCiBtn.onclick = async () => {
            refreshCiBtn.disabled = true;
            refreshCiBtn.textContent = '读取中…';
            try {
              const res = await api(`/admin/api/books/${encodeURIComponent(oneShotBook.id)}/comicinfo/refresh`, {
                method: 'POST',
                body: { force: true },
              });
              if (!onCurrentSeries()) return;
              const status = res && res.status;
              const msgMap = {
                parsed: '已从归档解析 ComicInfo.xml',
                absent: '归档内未找到 ComicInfo.xml',
                skipped_solid: '固实 RAR 归档已跳过 ComicInfo 解析',
                skipped_encrypted: '加密归档已跳过 ComicInfo 解析',
                skipped_unsupported: '当前归档格式暂不支持 ComicInfo 解析',
              };
              toast(msgMap[status] || 'ComicInfo 刷新完成');
              renderSeriesDetail(seriesID);
            } catch (err) {
              if (!onCurrentSeries()) return;
              if (refreshCiBtn.isConnected) {
                refreshCiBtn.disabled = false;
                refreshCiBtn.textContent = '读取 ComicInfo.xml';
              }
              toast(err.message, 'error');
            }
          };
        }
        const rebuildIdxBtn = document.getElementById('btn-oneshot-rebuild-index');
        if (rebuildIdxBtn) {
          rebuildIdxBtn.onclick = async () => {
            rebuildIdxBtn.disabled = true;
            try {
              await api('/admin/api/maintenance-jobs', {
                method: 'POST',
                body: { operation: 'series_index', seriesId: seriesID, force: true },
              });
              if (!onCurrentSeries()) return;
              toast('归档索引重建任务已加入队列');
              navigate('/admin?tab=jobs&section=maint');
            } catch (err) {
              if (!onCurrentSeries()) return;
              if (rebuildIdxBtn.isConnected) rebuildIdxBtn.disabled = false;
              toast(err.message, 'error');
            }
          };
        }
        const epubModeBtn = document.getElementById('btn-oneshot-epub-mode-toggle');
        if (epubModeBtn) {
          epubModeBtn.onclick = async () => {
            const nextMode = epubModeBtn.getAttribute('data-epub-next-mode') === 'auto' ? 'auto' : 'force_images';
            const prevLabel = epubModeBtn.textContent;
            epubModeBtn.disabled = true;
            epubModeBtn.textContent = '处理中…';
            try {
              const res = await api(`/admin/api/books/${encodeURIComponent(oneShotBook.id)}/epub-mode`, {
                method: 'POST',
                headers: { 'X-FK115-User-Id': currentUserId() },
                body: { mode: nextMode },
              });
              if (!onCurrentSeries()) return;
              if (typeof bumpCoverVersion === 'function') bumpCoverVersion();
              toast(nextMode === 'force_images'
                ? (res && Number(res.pageCount || 0) > 0 ? `已切换为按图片页提取（共 ${res.pageCount} 页）` : '已切换为按图片页提取')
                : '已恢复自动判定');
              renderSeriesDetail(seriesID);
            } catch (err) {
              if (!onCurrentSeries()) return;
              if (epubModeBtn.isConnected) {
                epubModeBtn.disabled = false;
                epubModeBtn.textContent = prevLabel;
              }
              toast(err.message, 'error');
            }
          };
        }
      }

      const retryTrackerBtn = document.getElementById('btn-retry-bgm-tracker');
      if (retryTrackerBtn) {
        retryTrackerBtn.onclick = async () => {
          retryTrackerBtn.disabled = true;
          retryTrackerBtn.textContent = '同步中…';
          try {
            await api(`/admin/api/series/${encodeURIComponent(seriesID)}/bangumi/tracker/retry`, { method: 'POST' });
            if (!onCurrentSeries()) return;
            toast('已同步至 Bangumi');
          } catch (err) {
            if (!onCurrentSeries()) return;
            toast(err.message || 'Bangumi 同步失败', 'error');
          }
          if (!onCurrentSeries()) return;
          renderSeriesDetail(seriesID);
        };
      }

      document.getElementById('btn-series-collections').onclick = () => openAddSeriesToCollectionModal(seriesID, title, () => {
        if (onCurrentSeries()) loadSeriesCollectionsBar(seriesID);
      });
      const markSeriesReadBtn = document.getElementById('btn-mark-series-read');
      if (markSeriesReadBtn) {
        markSeriesReadBtn.onclick = async () => {
          const activeUid = currentUserId();
          const seriesBookIds = books.map((b) => b.id);
          if (typeof clearPendingProgressForSeries === 'function') {
            clearPendingProgressForSeries(activeUid, seriesID, seriesBookIds);
          }
          try {
            await api(`/api/v1/series/${encodeURIComponent(seriesID)}/read-progress`, { method: 'POST' });
            if (typeof clearPendingProgressForSeries === 'function') {
              clearPendingProgressForSeries(activeUid, seriesID, seriesBookIds);
            }
            if (!onCurrentSeries()) return;
            toast(isOneShotView ? '已标记为已读' : '已将整部作品标记为已读');
            renderSeriesDetail(seriesID);
          } catch (err) {
            if (!onCurrentSeries()) return;
            toast(err.message, 'error');
          }
        };
      }
      const resetSeriesReadBtn = document.getElementById('btn-reset-series-read');
      if (resetSeriesReadBtn) {
        resetSeriesReadBtn.onclick = async () => {
          if (!(await confirmModal(isOneShotView ? '确认清空该单篇的阅读进度？' : '确认清空整部作品的阅读进度？', { title: '清空阅读进度', confirmText: '确认清空' }))) return;
          if (!onCurrentSeries() || !resetSeriesReadBtn.isConnected) return;
          const activeUid = currentUserId();
          const seriesBookIds = books.map((b) => b.id);
          if (typeof clearPendingProgressForSeries === 'function') {
            clearPendingProgressForSeries(activeUid, seriesID, seriesBookIds);
          }
          try {
            await api(`/api/v1/series/${encodeURIComponent(seriesID)}/read-progress`, { method: 'DELETE' });
            if (typeof clearPendingProgressForSeries === 'function') {
              clearPendingProgressForSeries(activeUid, seriesID, seriesBookIds);
            }
            if (!onCurrentSeries()) return;
            toast('阅读进度已重置');
            renderSeriesDetail(seriesID);
          } catch (err) {
            if (!onCurrentSeries()) return;
            toast(err.message, 'error');
          }
        };
      }
    }
    bindSeriesActions();
    loadSeriesVersions(seriesID, bgmID);
    loadSeriesCollectionsBar(seriesID);
    if (isOneShotView && oneShotBook && typeof loadBookReadListsBar === 'function') {
      loadBookReadListsBar(oneShotBook.id);
    }

    content.querySelectorAll('button[data-maint]').forEach((btn) => {
      btn.onclick = async () => {
        const operation = btn.getAttribute('data-maint');
        const force = btn.getAttribute('data-force') === 'true';
        btn.disabled = true;
        try {
          await api('/admin/api/maintenance-jobs', {
            method: 'POST',
            body: { operation, seriesId: seriesID, force },
          });
          if (!onCurrentSeries() || !btn.isConnected) return;
          const isCover = operation === 'series_thumbnail';
          toast(isCover ? '首卷封面任务已加入队列' : '维护任务已加入队列');
          navigate(isCover ? '/admin?tab=jobs&section=covers' : '/admin?tab=jobs&section=maint');
        } catch (err) {
          if (!onCurrentSeries()) return;
          if (btn.isConnected) btn.disabled = false;
          toast(err.message, 'error');
        }
      };
    });

    const panel = document.getElementById('series-maint-panel');
    if (admin && panel) {
      const stats = document.getElementById('series-maint-stats');
      const jobsBox = document.getElementById('series-maint-jobs');
      const isCurrent = () => onCurrentSeries() && panel.isConnected;
      let statsLoaded = detail.indexSummary !== undefined;
      let statsLoading = false;
      const loadStats = async () => {
        if (!panel.open || !stats || statsLoaded || statsLoading || !isCurrent()) return;
        statsLoading = true;
        stats.textContent = '正在加载维护统计…';
        try {
          const result = await api(`/admin/api/series/${encodeURIComponent(seriesID)}/detail?maintOnly=1`, { isCurrent });
          if (!isCurrent()) return;
          stats.innerHTML = maintenanceStatsHTML(result);
          statsLoaded = true;
          bookMaint = result.bookMaint || {};
          for (const { id } of books) {
            if (bookMaint[id]) Object.assign(extras[id] ??= {}, bookMaint[id]);
          }
          if (booksBody?.isConnected && Object.keys(bookMaint).length > 0) {
            const { scrollX, scrollY } = window;
            renderSeriesBooksBody();
            window.scrollTo(scrollX, scrollY);
          }
        } catch (_) {
          if (isCurrent()) stats.textContent = '维护统计加载失败，请重新展开。';
        } finally {
          statsLoading = false;
        }
      };
      panel.ontoggle = loadStats;
      const showJobs = (jobs) => {
        if (!isCurrent() || !jobsBox) return;
        jobsBox.innerHTML = renderMaintJobRows(jobs);
        bindMaintCancelButtons(jobsBox, () => pollSeriesMaint(seriesID));
        if ((jobs || []).some((j) => j.status === 'queued' || j.status === 'running')) {
          panel.open = true;
          void loadStats();
          schedulePoll(() => pollSeriesMaint(seriesID), 2000);
        }
      };
      if (maintJobs.length > 0) showJobs(maintJobs);
      else void api(`/admin/api/maintenance-jobs?targetType=series&targetId=${encodeURIComponent(seriesID)}&limit=6`, { isCurrent })
        .then(showJobs).catch(() => {});
      void loadStats();
    }
  }

  function loadSeriesVersions(seriesID, bgmID) {
    if (!bgmID || Number(bgmID) <= 0) return;
    const qs = new URLSearchParams(location.search);
    const keepVersionsFlag = qs.get('versions') === '1';
    const seq = routeSeq;
    const box = document.getElementById('series-versions');
    const targetURL = (id) => {
      const params = new URLSearchParams();
      if (keepVersionsFlag) params.set('versions', '1');
      const q = params.toString();
      return `/series/${encodeURIComponent(id)}${q ? '?' + q : ''}`;
    };
    api(`/admin/api/bookshelf/versions/${encodeURIComponent(seriesID)}`)
      .then(({ versions, lastRead }) => {
        if (seq !== routeSeq || !box?.isConnected || (versions || []).length < 2) return;
        const currentVer = versions.find((v) => v.id === seriesID) || versions[0];
        let resume = '';
        if (lastRead && !lastRead.completed) {
          resume = `<a class="btn btn-primary btn-sm" data-stop-toggle href="/reader/series/${encodeURIComponent(lastRead.seriesId)}/book/${encodeURIComponent(lastRead.bookId)}?page=${Number(lastRead.page) || 1}">继续最近阅读</a>`;
        } else if (lastRead && lastRead.seriesId !== seriesID) {
          resume = `<a class="btn btn-sm" data-stop-toggle href="${targetURL(lastRead.seriesId)}" data-nav>回到最近读的版本</a>`;
        }
        box.innerHTML = `
          <details class="series-versions-panel">
            <summary class="series-versions-summary">
              <div class="series-versions-head">
                <span class="series-versions-title">
                  <span class="series-versions-caret">▶</span>
                  <span class="series-versions-label">多版本切换</span>
                  <span class="badge badge-accent series-versions-count">共 ${versions.length} 个版本</span>
                </span>
                ${resume ? `<span class="series-versions-resume">${resume}</span>` : ''}
              </div>
              <div class="series-versions-current">当前：${esc(currentVer.library)} · ${esc(providerLabel(currentVer.provider))}（${Number(currentVer.booksCount)} 册）</div>
            </summary>
            <div class="series-versions-list">
              ${versions.map((v) => {
                const isCur = v.id === seriesID;
                const isLast = lastRead && lastRead.seriesId === v.id;
                return `
                  <a class="series-version-item ${isCur ? 'is-current' : ''}" href="${targetURL(v.id)}" data-nav>
                    <span class="series-version-main">
                      <span class="series-version-name" title="${esc(v.name)}">${esc(v.name)}</span>
                      <span class="series-version-meta">${esc(v.library)} · ${esc(providerLabel(v.provider))} · ${Number(v.booksCount)} 册</span>
                    </span>
                    <span class="series-version-actions">
                      ${isLast ? `<span class="badge">最近阅读</span>` : ''}
                      ${isCur ? `<span class="badge badge-accent">当前</span>` : `<span class="btn btn-sm">切换</span>`}
                    </span>
                  </a>`;
              }).join('')}
            </div>
          </details>`;
        box.querySelectorAll('[data-stop-toggle]').forEach((el) => {
          el.addEventListener('click', (ev) => ev.stopPropagation());
        });
      }).catch(() => {});
  }

  async function pollSeriesMaint(seriesID) {
    const seq = routeSeq;
    const uid = currentUserId();
    const isCurrent = () => uid && seq === routeSeq && isSeriesPath(seriesID) && uid === currentUserId();
    if (!isCurrent()) return;
    const opts = { headers: { 'X-FK115-User-Id': uid }, isCurrent };
    try {
      const jobs = await api(`/admin/api/maintenance-jobs?targetType=series&targetId=${encodeURIComponent(seriesID)}&limit=6`, opts);
      if (!isCurrent()) return;
      const box = document.getElementById('series-maint-jobs');
      if (box) {
        box.innerHTML = renderMaintJobRows(jobs || []);
        bindMaintCancelButtons(box, () => pollSeriesMaint(seriesID));
      }
      if ((jobs || []).some((j) => j.status === 'queued' || j.status === 'running')) {
        schedulePoll(() => pollSeriesMaint(seriesID), 2000);
      } else {
        stopPolling();
        const panelOpen = document.getElementById('series-maint-panel')?.open;
        const progressVersion = state.seriesBooks?.progressVersion;
        const visibleCount = state.seriesBooks?.seriesBooksBatchLimit || SERIES_BOOKS_BATCH_SIZE;
        const limit = visibleCount > 500 ? 0 : visibleCount;
        const detail = await api(`/admin/api/series/${encodeURIComponent(seriesID)}/detail?booksLimit=${limit}&includeMaint=0`, opts);
        if (!isCurrent()) return;
        if (progressVersion !== state.seriesBooks?.progressVersion) {
          await pollSeriesMaint(seriesID);
          return;
        }
        bumpCoverVersion();
        paintSeriesDetail(seriesID, detail, jobs || []);
        const panel = document.getElementById('series-maint-panel');
        if (panelOpen && panel) panel.open = true;
      }
    } catch (_) { if (isCurrent()) stopPolling(); }
  }

  function renderMaintJobRows(jobs) {
    if (!jobs || jobs.length === 0) return '';
    const statusBadges = {
      queued: ['排队中', 'badge-accent'],
      running: ['运行中', 'badge-accent'],
      success: ['已完成', 'badge-success'],
      partial: ['部分成功', 'badge-warn'],
      failed: ['失败', 'badge-danger'],
      canceled: ['已取消', ''],
    };
    return `<div style="margin-top:8px;display:grid;gap:6px">${jobs.map((j) => {
      const [label, badge] = statusBadges[j.status] || [j.status, ''];
      return `
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 10px;padding:7px 10px;border-radius:6px;background:var(--bg-input);border:1px solid var(--border)">
        <div style="min-width:0;overflow-wrap:anywhere;word-break:break-word">
          <span class="badge ${badge}">${esc(label)}</span>
          <strong style="margin-left:6px">${esc(j.operation)}</strong>
          <span style="color:var(--text-secondary);margin-left:8px">${j.processedItems ?? 0}/${j.totalItems ?? 0} · 成功 ${j.succeededItems ?? j.generatedCount ?? 0} · 跳过 ${j.skippedItems ?? j.skippedCount ?? 0} · 失败 ${j.failedItems ?? j.failedCount ?? 0}</span>
          ${Array.isArray(j.errors) && j.errors.length ? `<ul style="color:var(--danger);margin:4px 0 0;padding-inline-start:20px">${j.errors.map((err) => `<li>${esc(err)}</li>`).join('')}</ul>` : ''}
        </div>
        ${(j.status === 'queued' || j.status === 'running') ? `<button type="button" class="btn btn-sm" data-cancel-maint="${esc(j.id)}">取消</button>` : ''}
      </div>`;
    }).join('')}</div>`;
  }

  function bindMaintCancelButtons(root, onDone) {
    root.querySelectorAll('button[data-cancel-maint]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          await api(`/admin/api/maintenance-jobs/${encodeURIComponent(btn.getAttribute('data-cancel-maint'))}/cancel`, { method: 'POST' });
          if (btn.isConnected && onDone) onDone();
        } catch (err) { toast(err.message, 'error'); }
      };
    });
  }

  // --- Bangumi Match Modal ---

  function bgmSignedDelta(value) {
    const n = Number(value || 0);
    return `${n > 0 ? '+' : ''}${n.toFixed(2)}`;
  }

  function bgmScoreBreakdownHTML(candidate) {
    const b = candidate && candidate.breakdown;
    if (!b) return '';
    const parts = [
      `标题 ${Number(b.titleScore || 0).toFixed(2)}${b.exactTitle ? '（完全一致）' : ''}`,
      `平台 ${bgmSignedDelta(b.platformDelta)}`,
      `系列 ${bgmSignedDelta(b.seriesBonus)}`,
      `版本 ${bgmSignedDelta(b.editionDelta)}`,
      `作者 ${bgmSignedDelta(b.authorDelta)}`,
    ];
    if (Number(b.scanlatorPenalty || 0) !== 0) parts.push(`扫图组 ${bgmSignedDelta(b.scanlatorPenalty)}`);
    if (Number(b.shortTitlePenalty || 0) !== 0) parts.push(`短标题 ${bgmSignedDelta(b.shortTitlePenalty)}`);
    parts.push(`人气 ${bgmSignedDelta(b.popularityBonus)}`);
    parts.push(`合计 ${Number(b.final || 0).toFixed(2)}`);
    return `<details style="margin-top:5px;font-size:12px;color:var(--text-muted)"><summary style="cursor:pointer">评分明细</summary><div style="margin-top:3px">${esc(parts.join(' · '))}</div></details>`;
  }

  function stripArchiveExt(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return '';
    if (/\.kepub\.epub$/i.test(text)) {
      const stem = text.slice(0, -11);
      return stem.trim() ? stem : text;
    }
    const m = text.match(/\.(cbz|cbr|cb7|cbt|zip|rar|7z|tar|pdf|epub|kepub|mobi|azw3)$/i);
    if (m) {
      const stem = text.slice(0, -m[0].length);
      return stem.trim() ? stem : text;
    }
    return text;
  }

  function openBangumiMatchModal(seriesID, detail) {
    const rawMeta = detail.rawMeta || {};
    const hasExtBind = Boolean(rawMeta.extSourceId && rawMeta.extEntryId);
    const initialSearchQuery = stripArchiveExt(detail.originalName);
    const defaultHint = '支持直接粘贴 Subject ID（如 24596）或 https://bgm.tv/subject/... 链接（部分受限条目需登录 bgm.tv 才能在网页端打开）。';
    const extDefaultHint = '支持输入作品关键词、外部条目 ID 或规范链接（将查询本地离线索引并自动应用关联标签词典）。';
    openModal({
      title: `元数据匹配 / 绑定 · ${detail.originalName}`,
      subheadHTML: `
        <div id="bgm-source-switcher-wrap" class="extmeta-source-switcher" style="display:none">
          <label for="bgm-source-select" style="font-size:12.5px;font-weight:600;color:var(--text-secondary);flex-shrink:0">数据源：</label>
          <select id="bgm-source-select">
            <option value="bangumi" selected>Bangumi（内置在线 + 离线索引）</option>
          </select>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px">
          <input type="text" id="bgm-search-q" value="${esc(initialSearchQuery)}" placeholder="输入漫画标题关键词、Bangumi 条目 ID 或 bgm.tv 链接" style="flex:1 1 200px;min-width:0;height:36px;padding:0 11px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg-input);color:var(--text)">
          <button type="button" class="btn btn-primary" id="bgm-search-btn">搜索候选</button>
          <button type="button" class="btn" id="bgm-auto-btn">自动清洗匹配</button>
          ${rawMeta.bgmSubjectId ? `<button type="button" class="btn" id="bgm-clear-btn">解除绑定 (#${rawMeta.bgmSubjectId})</button>` : ''}
          ${hasExtBind ? `<button type="button" class="btn" id="extmeta-clear-btn">解除扩展源绑定</button>` : ''}
        </div>
        <div id="bgm-parsed-hint" class="bgm-parsed-hint">${defaultHint}</div>
      `,
      bodyHTML: `
        <div id="bgm-candidates-box"><div class="boot-splash" style="min-height:140px"><div class="spinner"></div><p>正在搜索候选条目…</p></div></div>
      `,
      onMount: () => {
        const searchInput = document.getElementById('bgm-search-q');
        const box = document.getElementById('bgm-candidates-box');
        const hint = document.getElementById('bgm-parsed-hint');
        const sourceWrap = document.getElementById('bgm-source-switcher-wrap');
        const sourceSelect = document.getElementById('bgm-source-select');
        const openRouteSeq = routeSeq;
        let searchID = 0;
        let mutating = false;
        let activeSource = 'bangumi';
        const autoBtn = document.getElementById('bgm-auto-btn');
        const clearBtn = document.getElementById('bgm-clear-btn');
        const clearExtBtn = document.getElementById('extmeta-clear-btn');
        const searchBtn = document.getElementById('bgm-search-btn');

        const setMutating = (busy) => {
          mutating = busy;
          if (autoBtn) autoBtn.disabled = busy;
          if (clearBtn) clearBtn.disabled = busy;
          if (clearExtBtn) clearExtBtn.disabled = busy;
          if (sourceSelect) sourceSelect.disabled = busy;
          box.querySelectorAll('button[data-bind-bgm],button[data-bind-ext-entry]').forEach((b) => { b.disabled = busy; });
        };

        const populateExternalSources = (ov) => {
          const allSources = (ov && Array.isArray(ov.sources)) ? ov.sources : [];
          if (typeof state === 'object' && state) {
            const nameMap = Object.assign({}, state.extSourceNames || {});
            allSources.forEach((s) => { if (s && s.id && s.name) nameMap[s.id] = s.name; });
            state.extSourceNames = nameMap;
          }
          const readyOffline = allSources.filter((s) => s && s.kind === 'offline_sqlite' && s.ready);
          if (!sourceSelect || !sourceWrap || readyOffline.length === 0) return;
          const prevVal = sourceSelect.value || 'bangumi';
          sourceSelect.innerHTML = `<option value="bangumi">Bangumi（内置在线 + 离线索引）</option>` + readyOffline.map((s) => {
            const note = [s.schemaType || '', s.enabled === false ? '未启用' : ''].filter(Boolean).join(' · ');
            return `<option value="${esc(s.id)}">${esc(s.name)}${note ? ` (${esc(note)})` : ''}</option>`;
          }).join('');
          if (readyOffline.some((s) => s.id === prevVal)) sourceSelect.value = prevVal;
          else sourceSelect.value = 'bangumi';
          sourceWrap.style.display = '';
        };

        const renderBangumiCandidates = (cands, noteHTML = '') => {
          if (cands.length === 0) {
            box.innerHTML = noteHTML + `<div class="empty-box">未找到匹配的 Bangumi 书籍条目，请尝试缩短关键词或直接输入 Bangumi Subject ID。</div>`;
            return;
          }
          box.innerHTML = noteHTML + cands.map((c) => {
            const imgURL = `/admin/api/bangumi/subjects/${encodeURIComponent(c.id)}/cover${c.coverUrl ? `?u=${encodeURIComponent(c.coverUrl)}` : ''}`;
            const authorsTxt = (c.authors || []).map((a) => a.name).join(' / ');
            return `
                <div class="bgm-candidate">
                  <img loading="lazy" src="${esc(imgURL)}" alt="">
                  <div style="flex:1;min-width:0">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                      <strong style="font-size:15px">${esc(c.nameCn || c.name)}</strong>
                      <span class="badge badge-bgm">#${c.id} · ${esc(c.platformLabel || '漫画')}</span>
                      ${c.nsfw ? `<span class="badge badge-danger">NSFW</span>` : ''}
                      ${c.score ? `<span class="badge">★ ${Number(c.score).toFixed(1)}</span>` : ''}
                      ${c.confidence ? `<span class="badge badge-accent">匹配度 ${Math.round(c.confidence * 100)}%</span>` : ''}
                    </div>
                    ${c.nameCn && c.name && c.name !== c.nameCn ? `<div style="font-size:12px;color:var(--text-muted)">原名：${esc(c.name)}</div>` : ''}
                    <div style="font-size:12px;color:var(--text-secondary);margin-top:3px">
                      ${authorsTxt ? `作者：${esc(authorsTxt)} · ` : ''}
                      ${c.publisher ? `出版社：${esc(c.publisher)} · ` : ''}
                      ${c.releaseDate ? `发售：${esc(c.releaseDate)}` : ''}
                    </div>
                    ${c.summary ? `<div style="font-size:12px;color:var(--text-muted);margin-top:5px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">${esc(c.summary)}</div>` : ''}
                    ${bgmScoreBreakdownHTML(c)}
                  </div>
                  <div class="bgm-candidate-actions">
                    <button type="button" class="btn btn-primary btn-sm" data-bind-bgm="${c.id}">选用此条目</button>
                    <a href="https://bgm.tv/subject/${c.id}" target="_blank" rel="noopener noreferrer" class="btn btn-sm">查看 ↗</a>
                  </div>
                </div>`;
          }).join('');

          box.querySelectorAll('button[data-bind-bgm]').forEach((btn) => {
            btn.disabled = mutating;
            btn.onclick = async () => {
              if (mutating) return;
              const subjectId = Number(btn.getAttribute('data-bind-bgm'));
              setMutating(true);
              try {
                await api(`/admin/api/series/${encodeURIComponent(seriesID)}/bangumi/bind`, {
                  method: 'POST',
                  body: { subjectId },
                });
                bumpCoverVersion();
                state.taxonomies.loaded = false;
                toast(`已绑定 Bangumi #${subjectId}`);
                if (box.isConnected && openRouteSeq === routeSeq) {
                  closeModal();
                  renderSeriesDetail(seriesID);
                }
              } catch (err) {
                toast(err.message, 'error');
                if (box.isConnected) setMutating(false);
              }
            };
          });
        };

        const renderExternalCandidates = (sourceId, cands) => {
          if (!cands || cands.length === 0) {
            box.innerHTML = `<div class="empty-box">在该扩展数据源中未找到匹配条目，请尝试修改关键词或直接粘贴外部条目 ID / 规范链接。</div>`;
            return;
          }
          box.innerHTML = cands.map((c) => {
            const cSrcID = c.sourceId || sourceId;
            const cEntryID = String(c.entryId || '');
            const mainTitle = c.displayTitle || c.title || c.titleAlt || cEntryID;
            const originalTitles = Array.from(new Set([c.title, c.titleAlt])).filter((value) => value && value !== mainTitle);
            const imgURL = `/admin/api/metadata/sources/${encodeURIComponent(cSrcID)}/entries/${encodeURIComponent(cEntryID)}/cover`;
            const authorsList = Array.isArray(c.authors)
              ? c.authors.map((a) => (typeof a === 'string' ? a : (a && a.name) || '')).filter(Boolean)
              : [];
            const tagsList = Array.isArray(c.tags) ? c.tags.filter(Boolean) : [];
            const rawScore = Number(c.score || 0);
            const scoreBadge = rawScore > 0
              ? (rawScore <= 1 ? `匹配度 ${Math.round(rawScore * 100)}%` : `匹配度 ${rawScore.toFixed(2)}`)
              : '';
            return `
              <div class="bgm-candidate">
                <img loading="lazy" src="${esc(imgURL)}" alt="" onerror="this.style.visibility='hidden'">
                <div style="flex:1;min-width:0">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <strong style="font-size:15px;overflow-wrap:anywhere">${esc(mainTitle)}</strong>
                    <span class="badge badge-accent">#${esc(cEntryID)}</span>
                    ${c.category ? `<span class="badge">${esc(c.category)}</span>` : ''}
                    ${c.isNsfw ? `<span class="badge badge-danger">NSFW</span>` : ''}
                    ${Number(c.rating || 0) > 0 ? `<span class="badge">★ ${Number(c.rating).toFixed(1)}</span>` : ''}
                    ${scoreBadge ? `<span class="badge badge-success">${esc(scoreBadge)}</span>` : ''}
                    ${c.matchReason ? `<span class="badge">${esc(c.matchReason)}</span>` : ''}
                  </div>
                  ${originalTitles.map((value) => `<div style="font-size:12px;color:var(--text-muted);margin-top:2px;overflow-wrap:anywhere">原文：${esc(value)}</div>`).join('')}
                  ${authorsList.length > 0 ? `<div style="font-size:12px;color:var(--text-secondary);margin-top:3px">作者：${esc(authorsList.join(' / '))}</div>` : ''}
                  ${tagsList.length > 0 ? `
                    <div class="extmeta-cand-tags">
                      ${tagsList.slice(0, 14).map((t) => `<span class="extmeta-cand-tag" title="${esc(t)}">${esc(t)}</span>`).join('')}
                      ${tagsList.length > 14 ? `<span class="extmeta-cand-tag">+${tagsList.length - 14}</span>` : ''}
                    </div>` : ''}
                  ${c.summary ? `<div style="font-size:12px;color:var(--text-muted);margin-top:5px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">${esc(c.summary)}</div>` : ''}
                </div>
                <div class="bgm-candidate-actions">
                  <button type="button" class="btn btn-primary btn-sm" data-bind-ext-src="${esc(cSrcID)}" data-bind-ext-entry="${esc(cEntryID)}">绑定此条目</button>
                </div>
              </div>`;
          }).join('');

          box.querySelectorAll('button[data-bind-ext-entry]').forEach((btn) => {
            btn.disabled = mutating;
            btn.onclick = async () => {
              if (mutating) return;
              const srcID = btn.getAttribute('data-bind-ext-src') || sourceId;
              const entryID = btn.getAttribute('data-bind-ext-entry') || '';
              if (!srcID || !entryID) return;
              setMutating(true);
              try {
                await api(`/admin/api/series/${encodeURIComponent(seriesID)}/metadata/bind`, {
                  method: 'POST',
                  body: { sourceId: srcID, entryId: entryID },
                });
                bumpCoverVersion();
                state.taxonomies.loaded = false;
                toast(`已绑定扩展条目 #${entryID}`);
                if (box.isConnected && openRouteSeq === routeSeq) {
                  closeModal();
                  renderSeriesDetail(seriesID);
                }
              } catch (err) {
                toast(err.message, 'error');
                if (box.isConnected) setMutating(false);
              }
            };
          });
        };

        const doSearch = async (qVal) => {
          const id = ++searchID;
          const targetSource = activeSource;
          box.innerHTML = `<div class="boot-splash" style="min-height:140px"><div class="spinner"></div><p>${targetSource === 'bangumi' ? '正在搜索 Bangumi…' : '正在检索扩展数据源…'}</p></div>`;
          try {
            if (targetSource === 'bangumi') {
              const res = await api(`/admin/api/series/${encodeURIComponent(seriesID)}/bangumi/candidates?q=${encodeURIComponent(qVal)}`);
              if (id !== searchID || !box.isConnected) return;
              const parsed = res.parsed || {};
              hint.textContent = parsed.candidates && parsed.candidates.length > 0
                ? `清洗候选词：${parsed.candidates.join(' / ')}${parsed.authors && parsed.authors.length ? ` · 识别作者：${parsed.authors.join('、')}` : ''}${parsed.publisher ? ` · 版本/出版社：${parsed.publisher}` : ''}`
                : defaultHint;
              hint.title = hint.textContent;
              renderBangumiCandidates(res.candidates || []);
              return;
            }
            const res = await api(`/admin/api/series/${encodeURIComponent(seriesID)}/metadata/candidates?sourceId=${encodeURIComponent(targetSource)}&q=${encodeURIComponent(qVal)}`);
            if (id !== searchID || !box.isConnected) return;
            hint.textContent = extDefaultHint;
            hint.title = extDefaultHint;
            renderExternalCandidates(res.sourceId || targetSource, res.candidates || []);
          } catch (err) {
            if (id !== searchID || !box.isConnected) return;
            box.innerHTML = `<div class="empty-box" style="color:var(--danger)">${esc(err.message)}</div>`;
          }
        };

        if (sourceSelect) {
          sourceSelect.onchange = () => {
            activeSource = sourceSelect.value || 'bangumi';
            const isBgm = activeSource === 'bangumi';
            if (autoBtn) autoBtn.style.display = isBgm ? '' : 'none';
            searchInput.placeholder = isBgm
              ? '输入漫画标题关键词、Bangumi 条目 ID 或 bgm.tv 链接'
              : '输入作品关键词、外部条目 ID 或规范链接';
            hint.textContent = isBgm ? defaultHint : extDefaultHint;
            hint.title = hint.textContent;
            doSearch(isBgm ? '' : searchInput.value.trim());
          };
        }

        if (searchBtn) searchBtn.onclick = () => doSearch(searchInput.value.trim());
        searchInput.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          doSearch(searchInput.value.trim());
        });
        if (autoBtn) {
          autoBtn.onclick = async () => {
            if (mutating || activeSource !== 'bangumi') return;
            const id = ++searchID;
            setMutating(true);
            try {
              const res = await api(`/admin/api/series/${encodeURIComponent(seriesID)}/bangumi/auto`, { method: 'POST', body: {} });
              if (res.matched) {
                bumpCoverVersion();
                state.taxonomies.loaded = false;
                toast('自动匹配成功！');
                if (box.isConnected && openRouteSeq === routeSeq) {
                  closeModal();
                  renderSeriesDetail(seriesID);
                }
                return;
              }
              if (id !== searchID || !box.isConnected) return;
              const cands = res.candidates || [];
              const threshold = Number(res.threshold || 0.72);
              if (cands.length > 0) {
                const best = Math.round(Number(cands[0].confidence || 0) * 100);
                const note = `<div class="empty-box" style="margin-bottom:10px;color:var(--text-secondary)">自动匹配未通过：最高 ${best}% 低于阈值 ${Math.round(threshold * 100)}%。下面是评分最高的 ${cands.length} 个候选，展开“评分明细”可以看到每一项加减分。</div>`;
                renderBangumiCandidates(cands, note);
                toast('自动匹配置信度不足，已列出评分最高的候选', 'error');
              } else {
                box.innerHTML = `<div class="empty-box" style="color:var(--danger)">自动匹配没有找到任何候选：可能是标题清洗后为空，或 Bangumi 本地索引与在线搜索都没有命中。</div>`;
                toast('自动匹配没有找到候选', 'error');
              }
            } catch (err) {
              if (id === searchID) toast(err.message, 'error');
            } finally {
              if (box.isConnected) setMutating(false);
            }
          };
        }
        if (clearBtn) {
          clearBtn.onclick = async () => {
            if (mutating) return;
            const confirmed = await confirmModal('确认解除 Bangumi 绑定并恢复原始目录标题与首卷封面？', {
              title: '解除 Bangumi 绑定',
              confirmText: '确认解除',
            });
            if (!confirmed || mutating || !box.isConnected || openRouteSeq !== routeSeq) return;
            setMutating(true);
            try {
              await api(`/admin/api/series/${encodeURIComponent(seriesID)}/bangumi/bind`, { method: 'DELETE' });
              bumpCoverVersion();
              toast('已解除 Bangumi 绑定');
              if (box.isConnected && openRouteSeq === routeSeq) {
                closeModal();
                renderSeriesDetail(seriesID);
              }
            } catch (err) {
              toast(err.message, 'error');
              if (box.isConnected) setMutating(false);
            }
          };
        }
        if (clearExtBtn) {
          clearExtBtn.onclick = async () => {
            if (mutating) return;
            const confirmed = await confirmModal('确认解除当前作品的扩展数据源绑定？', {
              title: '解除扩展源绑定',
              confirmText: '确认解除',
            });
            if (!confirmed || mutating || !box.isConnected || openRouteSeq !== routeSeq) return;
            setMutating(true);
            try {
              await api(`/admin/api/series/${encodeURIComponent(seriesID)}/metadata/bind`, { method: 'DELETE' });
              bumpCoverVersion();
              state.taxonomies.loaded = false;
              toast('已解除扩展源绑定');
              if (box.isConnected && openRouteSeq === routeSeq) {
                closeModal();
                renderSeriesDetail(seriesID);
              }
            } catch (err) {
              toast(err.message, 'error');
              if (box.isConnected) setMutating(false);
            }
          };
        }

        if (detail && detail.metadataOverview) {
          populateExternalSources(detail.metadataOverview);
        } else if (detail && Array.isArray(detail.metadataSources)) {
          populateExternalSources({ sources: detail.metadataSources });
        } else {
          api('/admin/api/metadata/overview')
            .then((ov) => {
              if (!box.isConnected || openRouteSeq !== routeSeq) return;
              populateExternalSources(ov);
            })
            .catch(() => {});
        }

        doSearch('');
      },
    });
  }

  // --- Metadata Edit Modal ---

  function openMetadataEditModal(seriesID, detail) {
    const isOneShot = Boolean(detail && (detail.effectiveOneShot ?? detail.series?.oneshot))
      && Array.isArray(detail.books) && detail.books.length === 1;
    if (isOneShot) {
      return openOneShotMetadataEditModal(seriesID, detail);
    }
    const m = detail.rawMeta || {};
    const genresStr = (m.genres || []).join(', ');
    const tagsStr = (m.tags || []).join(', ');
    openModal({
      title: '编辑系列元数据（手动保存后自动锁定对应字段）',
      bodyHTML: `
        <div class="grid-2">
          <div class="field">
            <div class="field-label-row"><label for="em-title">显示标题</label><label class="check-row"><input type="checkbox" id="em-title-lock" ${m.titleLock ? 'checked' : ''}>锁定</label></div>
            <input type="text" id="em-title" value="${esc(m.title || detail.originalName)}">
          </div>
          <div class="field">
            <div class="field-label-row"><label for="em-sort">排序标题</label><label class="check-row"><input type="checkbox" id="em-sort-lock" ${m.titleSortLock ? 'checked' : ''}>锁定</label></div>
            <input type="text" id="em-sort" value="${esc(m.titleSort || m.title || detail.originalName)}">
          </div>
          <div class="field">
            <div class="field-label-row"><label for="em-status">连载状态</label><label class="check-row"><input type="checkbox" id="em-status-lock" ${m.statusLock ? 'checked' : ''}>锁定</label></div>
            <select id="em-status">
              <option value="ONGOING" ${m.status === 'ONGOING' ? 'selected' : ''}>ONGOING（连载中）</option>
              <option value="ENDED" ${m.status === 'ENDED' ? 'selected' : ''}>ENDED（已完结）</option>
              <option value="HIATUS" ${m.status === 'HIATUS' ? 'selected' : ''}>HIATUS（休刊）</option>
              <option value="ABANDONED" ${m.status === 'ABANDONED' ? 'selected' : ''}>ABANDONED（中止）</option>
            </select>
          </div>
          <div class="field">
            <div class="field-label-row"><label for="em-dir">阅读方向</label><label class="check-row"><input type="checkbox" id="em-dir-lock" ${m.readingDirectionLock ? 'checked' : ''}>锁定</label></div>
            <select id="em-dir">
              <option value="">未指定（沿用阅读器默认）</option>
              <option value="RIGHT_TO_LEFT" ${m.readingDirection === 'RIGHT_TO_LEFT' ? 'selected' : ''}>右翻日漫 (RIGHT_TO_LEFT)</option>
              <option value="LEFT_TO_RIGHT" ${m.readingDirection === 'LEFT_TO_RIGHT' ? 'selected' : ''}>左翻国漫/美漫 (LEFT_TO_RIGHT)</option>
              <option value="WEBTOON" ${m.readingDirection === 'WEBTOON' ? 'selected' : ''}>条漫 (WEBTOON)</option>
              <option value="VERTICAL" ${m.readingDirection === 'VERTICAL' ? 'selected' : ''}>纵向分页 (VERTICAL)</option>
            </select>
          </div>
          <div class="field">
            <div class="field-label-row"><label for="em-pub">出版社</label><label class="check-row"><input type="checkbox" id="em-pub-lock" ${m.publisherLock ? 'checked' : ''}>锁定</label></div>
            <input type="text" id="em-pub" value="${esc(m.publisher || '')}">
          </div>
          <div class="field">
            <div class="field-label-row"><label for="em-date">发售日期</label><label class="check-row"><input type="checkbox" id="em-date-lock" ${m.releaseDateLock ? 'checked' : ''}>锁定</label></div>
            <input type="text" id="em-date" placeholder="YYYY-MM-DD" value="${esc(m.releaseDate || '')}">
          </div>
          <div class="field">
            <div class="field-label-row"><label for="em-nsfw">NSFW 分级标记</label><label class="check-row"><input type="checkbox" id="em-nsfw-lock" ${m.nsfwLock ? 'checked' : ''}>锁定</label></div>
            <select id="em-nsfw">
              <option value="false" ${!m.isNsfw ? 'selected' : ''}>普通作品（非 NSFW）</option>
              <option value="true" ${m.isNsfw ? 'selected' : ''}>NSFW（受后台显示开关控制）</option>
            </select>
          </div>
        </div>
        <div class="field">
          <div class="field-label-row"><label for="em-genres">分类 Genres（英文逗号分隔）</label><label class="check-row"><input type="checkbox" id="em-genres-lock" ${m.genresLock ? 'checked' : ''}>锁定</label></div>
          <input type="text" id="em-genres" value="${esc(genresStr)}">
        </div>
        <div class="field">
          <div class="field-label-row"><label for="em-tags">标签 Tags（英文逗号分隔）</label><label class="check-row"><input type="checkbox" id="em-tags-lock" ${m.tagsLock ? 'checked' : ''}>锁定</label></div>
          <input type="text" id="em-tags" value="${esc(tagsStr)}">
        </div>
        <div class="field">
          <div class="field-label-row"><label for="em-sum">简介 Summary</label><label class="check-row"><input type="checkbox" id="em-sum-lock" ${m.summaryLock ? 'checked' : ''}>锁定</label></div>
          <textarea id="em-sum">${esc(m.summary || '')}</textarea>
        </div>
      `,
      footHTML: `
        <button type="button" class="btn" id="em-unlock-all">全部解除锁定</button>
        <button type="button" class="btn btn-primary" id="em-save">保存元数据</button>
      `,
      onMount: () => {
        document.getElementById('em-unlock-all').onclick = () => {
          ['em-title-lock', 'em-sort-lock', 'em-status-lock', 'em-dir-lock', 'em-pub-lock', 'em-date-lock', 'em-nsfw-lock', 'em-genres-lock', 'em-tags-lock', 'em-sum-lock']
            .forEach((id) => { document.getElementById(id).checked = false; });
        };
        document.getElementById('em-save').onclick = async () => {
          const splitCSV = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
          const patch = {
            title: document.getElementById('em-title').value.trim(),
            titleLock: document.getElementById('em-title-lock').checked,
            titleSort: document.getElementById('em-sort').value.trim(),
            titleSortLock: document.getElementById('em-sort-lock').checked,
            status: document.getElementById('em-status').value,
            statusLock: document.getElementById('em-status-lock').checked,
            readingDirectionLock: document.getElementById('em-dir-lock').checked,
            publisher: document.getElementById('em-pub').value.trim(),
            publisherLock: document.getElementById('em-pub-lock').checked,
            releaseDate: document.getElementById('em-date').value.trim(),
            releaseDateLock: document.getElementById('em-date-lock').checked,
            isNsfw: document.getElementById('em-nsfw').value === 'true',
            nsfwLock: document.getElementById('em-nsfw-lock').checked,
            genres: splitCSV(document.getElementById('em-genres').value),
            genresLock: document.getElementById('em-genres-lock').checked,
            tags: splitCSV(document.getElementById('em-tags').value),
            tagsLock: document.getElementById('em-tags-lock').checked,
            summary: document.getElementById('em-sum').value.trim(),
            summaryLock: document.getElementById('em-sum-lock').checked,
          };
          const readingDirection = document.getElementById('em-dir').value;
          if (readingDirection !== (m.readingDirection || '')) patch.readingDirection = readingDirection;
          try {
            await api(`/api/v1/series/${encodeURIComponent(seriesID)}/metadata`, {
              method: 'PATCH',
              body: patch,
            });
            state.taxonomies.loaded = false;
            closeModal();
            const visible = await renderSeriesDetail(seriesID, {
              nsfwHiddenNotice: patch.isNsfw === true
                ? '元数据已保存。该作品已标记为 NSFW，在当前显示设置下已隐藏。'
                : '',
            });
            if (visible !== false) toast('元数据已保存');
          } catch (err) { toast(err.message, 'error'); }
        };
      },
    });
  }

  function openOneShotMetadataEditModal(seriesID, detail) {
    const m = detail.rawMeta || {};
    const oneShotDetail = detail.oneShotBookDetail || {};
    const book = oneShotDetail.book || (detail.books && detail.books[0]) || {};
    const bm = book.metadata || {};
    const rawBook = oneShotDetail.rawBookMeta || (detail.bookExtras && detail.bookExtras[book.id]) || {};
    const fileName = book.name || '';
    const fileTitle = fileName.replace(/\.[^.]*$/, '');
    const displayBookTitle = (bm.title || '').trim();
    const fallbackBookTitle = displayBookTitle === fileName || displayBookTitle === fileTitle ? '' : displayBookTitle;
    const customBookTitle = rawBook.title == null ? fallbackBookTitle : String(rawBook.title).trim();

    const formatAuthors = (arr) => (Array.isArray(arr) ? arr : [])
      .map((a) => (a && a.name ? (a.role && a.role !== 'writer' ? `${a.name} | ${a.role}` : a.name) : ''))
      .filter(Boolean)
      .join('\n');
    const genresStr = (m.genres || []).join(', ');
    const tagsStr = (m.tags || []).join(', ');
    const seriesAuthorsText = formatAuthors(m.authors);
    const bookAuthorsText = formatAuthors(Array.isArray(rawBook.authors) ? rawBook.authors : []);
    const bookTagsText = (Array.isArray(rawBook.tags) ? rawBook.tags : (Array.isArray(bm.tags) ? bm.tags : [])).join('\n');
    const bookLinksText = (Array.isArray(rawBook.links) ? rawBook.links : (Array.isArray(bm.links) ? bm.links : []))
      .map((l) => (l && l.url ? (l.label ? `${l.label} | ${l.url}` : l.url) : ''))
      .filter(Boolean)
      .join('\n');
    const bookNumberInit = rawBook.number != null ? String(rawBook.number) : String(bm.number || '');
    const bookNumSortInit = rawBook.numberSort != null
      ? String(rawBook.numberSort)
      : (bm.numberSort != null ? String(bm.numberSort) : '');
    const bookReleaseDateInit = rawBook.releaseDate != null ? String(rawBook.releaseDate) : String(bm.releaseDate || '');
    const bookIsbnInit = rawBook.isbn != null ? String(rawBook.isbn) : String(bm.isbn || '');
    const bookSummaryInit = rawBook.summary != null ? String(rawBook.summary) : String(bm.summary || '');
    const bookLock = (key) => Boolean(rawBook[key] ?? bm[key]);

    openModal({
      title: '编辑单篇元数据（作品与单卷分组 · 同事务保存）',
      maxWidth: '720px',
      bodyHTML: `
        <section class="oneshot-meta-group" id="os-meta-group-series">
          <div class="oneshot-meta-group-head">
            <h4>作品（系列）元数据</h4>
            <button type="button" class="btn btn-sm" id="em-unlock-series">解除本组锁定</button>
          </div>
          <p class="oneshot-meta-group-hint">用于书架展示、分类筛选、NSFW 分级与系列级锁定；未修改字段不会覆盖已有锁定值。</p>
          <div class="grid-2">
            <div class="field">
              <div class="field-label-row"><label for="em-title">显示标题</label><label class="check-row"><input type="checkbox" id="em-title-lock" ${m.titleLock ? 'checked' : ''}>锁定</label></div>
              <input type="text" id="em-title" value="${esc(m.title || detail.originalName)}">
            </div>
            <div class="field">
              <div class="field-label-row"><label for="em-sort">排序标题</label><label class="check-row"><input type="checkbox" id="em-sort-lock" ${m.titleSortLock ? 'checked' : ''}>锁定</label></div>
              <input type="text" id="em-sort" value="${esc(m.titleSort || m.title || detail.originalName)}">
            </div>
            <div class="field">
              <div class="field-label-row"><label for="em-status">连载状态</label><label class="check-row"><input type="checkbox" id="em-status-lock" ${m.statusLock ? 'checked' : ''}>锁定</label></div>
              <select id="em-status">
                <option value="ONGOING" ${m.status === 'ONGOING' ? 'selected' : ''}>ONGOING（连载中）</option>
                <option value="ENDED" ${m.status === 'ENDED' ? 'selected' : ''}>ENDED（已完结）</option>
                <option value="HIATUS" ${m.status === 'HIATUS' ? 'selected' : ''}>HIATUS（休刊）</option>
                <option value="ABANDONED" ${m.status === 'ABANDONED' ? 'selected' : ''}>ABANDONED（中止）</option>
              </select>
            </div>
            <div class="field">
              <div class="field-label-row"><label for="em-dir">阅读方向</label><label class="check-row"><input type="checkbox" id="em-dir-lock" ${m.readingDirectionLock ? 'checked' : ''}>锁定</label></div>
              <select id="em-dir">
                <option value="">未指定（沿用阅读器默认）</option>
                <option value="RIGHT_TO_LEFT" ${m.readingDirection === 'RIGHT_TO_LEFT' ? 'selected' : ''}>右翻日漫 (RIGHT_TO_LEFT)</option>
                <option value="LEFT_TO_RIGHT" ${m.readingDirection === 'LEFT_TO_RIGHT' ? 'selected' : ''}>左翻国漫/美漫 (LEFT_TO_RIGHT)</option>
                <option value="WEBTOON" ${m.readingDirection === 'WEBTOON' ? 'selected' : ''}>条漫 (WEBTOON)</option>
                <option value="VERTICAL" ${m.readingDirection === 'VERTICAL' ? 'selected' : ''}>纵向分页 (VERTICAL)</option>
              </select>
            </div>
            <div class="field">
              <div class="field-label-row"><label for="em-pub">出版社</label><label class="check-row"><input type="checkbox" id="em-pub-lock" ${m.publisherLock ? 'checked' : ''}>锁定</label></div>
              <input type="text" id="em-pub" value="${esc(m.publisher || '')}">
            </div>
            <div class="field">
              <div class="field-label-row"><label for="em-date">发售日期</label><label class="check-row"><input type="checkbox" id="em-date-lock" ${m.releaseDateLock ? 'checked' : ''}>锁定</label></div>
              <input type="text" id="em-date" placeholder="YYYY-MM-DD" value="${esc(m.releaseDate || '')}">
            </div>
            <div class="field">
              <div class="field-label-row"><label for="em-nsfw">NSFW 分级标记</label><label class="check-row"><input type="checkbox" id="em-nsfw-lock" ${m.nsfwLock ? 'checked' : ''}>锁定</label></div>
              <select id="em-nsfw">
                <option value="false" ${!m.isNsfw ? 'selected' : ''}>普通作品（非 NSFW）</option>
                <option value="true" ${m.isNsfw ? 'selected' : ''}>NSFW（受后台显示开关控制）</option>
              </select>
            </div>
          </div>
          <div class="field">
            <div class="field-label-row"><label for="em-authors">作品作者（每行一位，格式：<code>姓名 | 角色</code>）</label><label class="check-row"><input type="checkbox" id="em-authors-lock" ${m.authorsLock ? 'checked' : ''}>锁定</label></div>
            <textarea id="em-authors" placeholder="例如：藤本树 | writer">${esc(seriesAuthorsText)}</textarea>
          </div>
          <div class="field">
            <div class="field-label-row"><label for="em-genres">分类 Genres（英文逗号分隔）</label><label class="check-row"><input type="checkbox" id="em-genres-lock" ${m.genresLock ? 'checked' : ''}>锁定</label></div>
            <input type="text" id="em-genres" value="${esc(genresStr)}">
          </div>
          <div class="field">
            <div class="field-label-row"><label for="em-tags">作品标签 Tags（英文逗号分隔）</label><label class="check-row"><input type="checkbox" id="em-tags-lock" ${m.tagsLock ? 'checked' : ''}>锁定</label></div>
            <input type="text" id="em-tags" value="${esc(tagsStr)}">
          </div>
          <div class="field" style="margin-bottom:0">
            <div class="field-label-row"><label for="em-sum">作品简介 Summary</label><label class="check-row"><input type="checkbox" id="em-sum-lock" ${m.summaryLock ? 'checked' : ''}>锁定</label></div>
            <textarea id="em-sum">${esc(m.summary || '')}</textarea>
          </div>
        </section>

        <section class="oneshot-meta-group" id="os-meta-group-book">
          <div class="oneshot-meta-group-head">
            <h4>单篇（文件 / 单卷）元数据</h4>
            <button type="button" class="btn btn-sm" id="em-unlock-book">解除本组锁定</button>
          </div>
          <p class="oneshot-meta-group-hint">作用于唯一单卷文件（${esc(fileName || book.id || '单卷')}），支持独立 9 字段锁定与清空，与上方作品字段同事务原子保存。</p>
          <div class="grid-2">
            <div class="field">
              <div class="field-label-row"><label for="bm-edit-title">单卷标题</label><label class="check-row"><input type="checkbox" id="bm-edit-title-lock" ${bookLock('titleLock') ? 'checked' : ''}>锁定</label></div>
              <input type="text" id="bm-edit-title" value="${esc(customBookTitle)}"${customBookTitle ? '' : ` placeholder="留空默认显示文件名：${esc(fileName)}"`}>
            </div>
            <div class="field">
              <div class="field-label-row"><label for="bm-edit-number">单卷编号 (number)</label><label class="check-row"><input type="checkbox" id="bm-edit-number-lock" ${bookLock('numberLock') ? 'checked' : ''}>锁定</label></div>
              <input type="text" id="bm-edit-number" value="${esc(bookNumberInit)}">
            </div>
            <div class="field">
              <div class="field-label-row"><label for="bm-edit-numberSort">排序值 (numberSort)</label><label class="check-row"><input type="checkbox" id="bm-edit-numberSort-lock" ${bookLock('numberSortLock') ? 'checked' : ''}>锁定</label></div>
              <input type="number" step="any" id="bm-edit-numberSort" value="${esc(bookNumSortInit)}">
              <label class="check-row" style="margin-top:4px"><input type="checkbox" id="bm-edit-clear-numberSort"><span>清除自定义排序（恢复按文件名排序${rawBook.numberSortExplicit ? ' · 当前已覆盖' : ''}）</span></label>
            </div>
            <div class="field">
              <div class="field-label-row"><label for="bm-edit-releaseDate">单卷发售日期</label><label class="check-row"><input type="checkbox" id="bm-edit-releaseDate-lock" ${bookLock('releaseDateLock') ? 'checked' : ''}>锁定</label></div>
              <input type="text" id="bm-edit-releaseDate" placeholder="YYYY-MM-DD" value="${esc(bookReleaseDateInit)}">
            </div>
            <div class="field">
              <div class="field-label-row"><label for="bm-edit-isbn">ISBN</label><label class="check-row"><input type="checkbox" id="bm-edit-isbn-lock" ${bookLock('isbnLock') ? 'checked' : ''}>锁定</label></div>
              <input type="text" id="bm-edit-isbn" value="${esc(bookIsbnInit)}">
            </div>
          </div>
          <div class="field">
            <div class="field-label-row"><label for="bm-edit-authors">单卷作者（每行一位，格式：<code>姓名 | 角色</code>）</label><label class="check-row"><input type="checkbox" id="bm-edit-authors-lock" ${bookLock('authorsLock') ? 'checked' : ''}>锁定</label></div>
            <textarea id="bm-edit-authors" placeholder="留空表示继承作品作者">${esc(bookAuthorsText)}</textarea>
          </div>
          <div class="field">
            <div class="field-label-row"><label for="bm-edit-tags">单卷标签 Tags（每行一个，保留标签内的逗号）</label><label class="check-row"><input type="checkbox" id="bm-edit-tags-lock" ${bookLock('tagsLock') ? 'checked' : ''}>锁定</label></div>
            <textarea id="bm-edit-tags" placeholder="每行一个标签，将自动聚合至作品详情与标签筛选">${esc(bookTagsText)}</textarea>
          </div>
          <div class="field">
            <div class="field-label-row"><label for="bm-edit-links">外部链接（每行一条，格式：<code>标签 | URL</code> 或直接填 URL）</label><label class="check-row"><input type="checkbox" id="bm-edit-links-lock" ${bookLock('linksLock') ? 'checked' : ''}>锁定</label></div>
            <textarea id="bm-edit-links" placeholder="例如：Bangumi | https://bgm.tv/subject/...">${esc(bookLinksText)}</textarea>
          </div>
          <div class="field" style="margin-bottom:0">
            <div class="field-label-row"><label for="bm-edit-summary">单卷简介 Summary</label><label class="check-row"><input type="checkbox" id="bm-edit-summary-lock" ${bookLock('summaryLock') ? 'checked' : ''}>锁定</label></div>
            <textarea id="bm-edit-summary" placeholder="作品简介留空时将自动回退展示此简介">${esc(bookSummaryInit)}</textarea>
          </div>
        </section>
      `,
      footHTML: `
        <button type="button" class="btn" id="em-unlock-all">全部解除锁定</button>
        <button type="button" class="btn btn-primary" id="em-save">保存元数据</button>
      `,
      onMount: () => {
        const lines = (value) => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        const splitCSV = (value) => value.split(',').map((x) => x.trim()).filter(Boolean);
        const parseAuthors = (value) => lines(value).map((line) => {
          const pipe = line.indexOf('|');
          return pipe < 0
            ? { name: line, role: 'writer' }
            : { name: line.slice(0, pipe).trim(), role: line.slice(pipe + 1).trim() || 'writer' };
        }).filter((author) => author.name);
        const parseLinks = (value) => lines(value).map((line) => {
          const pipe = line.indexOf('|');
          return pipe < 0
            ? { label: 'Link', url: line }
            : { label: line.slice(0, pipe).trim() || 'Link', url: line.slice(pipe + 1).trim() };
        }).filter((link) => link.url);

        const seriesFieldDefs = [
          { key: 'title', lockKey: 'titleLock', inputId: 'em-title', lockId: 'em-title-lock' },
          { key: 'titleSort', lockKey: 'titleSortLock', inputId: 'em-sort', lockId: 'em-sort-lock' },
          { key: 'status', lockKey: 'statusLock', inputId: 'em-status', lockId: 'em-status-lock' },
          { key: 'readingDirection', lockKey: 'readingDirectionLock', inputId: 'em-dir', lockId: 'em-dir-lock' },
          { key: 'publisher', lockKey: 'publisherLock', inputId: 'em-pub', lockId: 'em-pub-lock' },
          { key: 'releaseDate', lockKey: 'releaseDateLock', inputId: 'em-date', lockId: 'em-date-lock' },
          { key: 'isNsfw', lockKey: 'nsfwLock', inputId: 'em-nsfw', lockId: 'em-nsfw-lock', parse: (v) => v === 'true' },
          { key: 'authors', lockKey: 'authorsLock', inputId: 'em-authors', lockId: 'em-authors-lock', parse: parseAuthors },
          { key: 'genres', lockKey: 'genresLock', inputId: 'em-genres', lockId: 'em-genres-lock', parse: splitCSV },
          { key: 'tags', lockKey: 'tagsLock', inputId: 'em-tags', lockId: 'em-tags-lock', parse: splitCSV },
          { key: 'summary', lockKey: 'summaryLock', inputId: 'em-sum', lockId: 'em-sum-lock' },
        ].map((def) => {
          const input = document.getElementById(def.inputId);
          const lock = document.getElementById(def.lockId);
          return { ...def, input, lock, initialValue: input.value.trim(), initialLock: lock.checked };
        });

        const bookFields = ['title', 'number', 'numberSort', 'releaseDate', 'isbn', 'authors', 'tags', 'links', 'summary']
          .map((key) => {
            const input = document.getElementById('bm-edit-' + key);
            const lock = document.getElementById('bm-edit-' + key + '-lock');
            return { key, input, lock, initialValue: input.value.trim(), initialLock: lock.checked };
          });

        const numSortEl = bookFields.find(({ key }) => key === 'numberSort').input;
        const clearNumSortEl = document.getElementById('bm-edit-clear-numberSort');
        if (clearNumSortEl && numSortEl) {
          clearNumSortEl.onchange = () => {
            numSortEl.disabled = Boolean(clearNumSortEl.checked);
          };
        }
        const unlockSeriesBtn = document.getElementById('em-unlock-series');
        if (unlockSeriesBtn) {
          unlockSeriesBtn.onclick = () => {
            seriesFieldDefs.forEach(({ lock }) => { lock.checked = false; });
          };
        }
        const unlockBookBtn = document.getElementById('em-unlock-book');
        if (unlockBookBtn) {
          unlockBookBtn.onclick = () => {
            bookFields.forEach(({ lock }) => { lock.checked = false; });
          };
        }
        const unlockAllBtn = document.getElementById('em-unlock-all');
        if (unlockAllBtn) {
          unlockAllBtn.onclick = () => {
            seriesFieldDefs.forEach(({ lock }) => { lock.checked = false; });
            bookFields.forEach(({ lock }) => { lock.checked = false; });
          };
        }

        const saveBtn = document.getElementById('em-save');
        if (saveBtn) {
          saveBtn.onclick = async () => {
            if (saveBtn.disabled) return;
            const seriesPatch = {};
            for (const f of seriesFieldDefs) {
              if (f.lock.checked !== f.initialLock) seriesPatch[f.lockKey] = f.lock.checked;
              const val = f.input.value.trim();
              if (val !== f.initialValue) {
                seriesPatch[f.key] = f.parse ? f.parse(val) : val;
              }
            }

            const bookParsers = { authors: parseAuthors, tags: lines, links: parseLinks };
            const bookPatch = { bookId: book.id };
            for (const { key, input, lock, initialValue, initialLock } of bookFields) {
              if (lock.checked !== initialLock) bookPatch[key + 'Lock'] = lock.checked;
              const value = input.value.trim();
              if (key !== 'numberSort') {
                if (value !== initialValue) bookPatch[key] = bookParsers[key] ? bookParsers[key](value) : value;
                continue;
              }
              if (clearNumSortEl && clearNumSortEl.checked) {
                bookPatch.clearNumberSort = true;
              } else if (input.validity?.badInput || (value && !Number.isFinite(Number(value)))) {
                toast('排序值 (numberSort) 必须是有效数字', 'error');
                return;
              } else if (value && value !== initialValue && (!initialValue || Number(value) !== Number(initialValue))) {
                bookPatch.numberSort = Number(value);
              }
            }

            if (Object.keys(seriesPatch).length === 0 && Object.keys(bookPatch).length === 1) {
              closeModal();
              return;
            }

            saveBtn.disabled = true;
            try {
              await api(`/admin/api/series/${encodeURIComponent(seriesID)}/oneshot-metadata`, {
                method: 'PATCH',
                body: { ...seriesPatch, bookPatch },
              });
              if (!saveBtn.isConnected) return;
              state.taxonomies.loaded = false;
              closeModal();
              const visible = await renderSeriesDetail(seriesID, {
                nsfwHiddenNotice: seriesPatch.isNsfw === true
                  ? '元数据已保存。该作品已标记为 NSFW，在当前显示设置下已隐藏。'
                  : '',
              });
              if (visible !== false) toast('单篇元数据已保存');
            } catch (err) {
              if (saveBtn.isConnected) saveBtn.disabled = false;
              toast(err.message, 'error');
            }
          };
        }
      },
    });
  }

  function openBookUnlockModal(bookID, bookTitle, { unlocked = false, onUnlocked } = {}) {
    openModal({
      title: `解锁加密归档 · ${bookTitle}`,
      maxWidth: '460px',
      bodyHTML: `
        <p style="margin:0 0 12px;font-size:13px;color:var(--text-secondary);line-height:1.6">
          ${unlocked
            ? '当前归档已绑定有效解压密码。若压缩包密码已更换，可在此输入新密码重新验证并更新绑定。'
            : '输入压缩包解压密码后将立即流式校验并建立页数索引；成功后同目录加密归档也会自动复用密码。'}
        </p>
        <form id="unlock-archive-form">
          <div class="field" style="margin-bottom:0">
            <label for="unlock-archive-password">解压密码</label>
            <input type="password" id="unlock-archive-password" autocomplete="off" placeholder="请输入压缩包密码" required>
          </div>
        </form>
      `,
      footHTML: `
        <button type="button" class="btn" id="unlock-archive-cancel">取消</button>
        <button type="button" class="btn btn-primary" id="unlock-archive-submit">验证并解锁</button>
      `,
      onMount: () => {
        const form = document.getElementById('unlock-archive-form');
        const pwInput = document.getElementById('unlock-archive-password');
        const cancelBtn = document.getElementById('unlock-archive-cancel');
        const submitBtn = document.getElementById('unlock-archive-submit');
        if (typeof focusIfDesktop === 'function' && pwInput) focusIfDesktop(pwInput);
        if (cancelBtn) cancelBtn.onclick = () => closeModal();
        const doUnlock = async () => {
          if (!submitBtn || submitBtn.disabled) return;
          const password = pwInput ? pwInput.value : '';
          if (!password) {
            toast('请输入解压密码', 'error');
            return;
          }
          submitBtn.disabled = true;
          try {
            const res = await api(`/admin/api/books/${encodeURIComponent(bookID)}/unlock`, {
              method: 'POST',
              body: { password },
            });
            if (!submitBtn.isConnected) return;
            bumpCoverVersion();
            toast(res && Number(res.pageCount) > 0 ? `加密归档已解锁（共 ${res.pageCount} 页）` : '加密归档已解锁');
            closeModal();
            if (typeof onUnlocked === 'function') onUnlocked(res);
          } catch (err) {
            if (submitBtn.isConnected) submitBtn.disabled = false;
            toast(err.message || '解压密码错误或解锁失败', 'error');
          }
        };
        if (submitBtn) submitBtn.onclick = doUnlock;
        if (form) {
          form.onsubmit = (e) => {
            e.preventDefault();
            doUnlock();
          };
        }
      },
    });
  }

  // --- Book Detail View (/book/:id & /books/:id) ---

  function comicInfoStatusMeta(status) {
    switch (String(status || '').trim()) {
      case 'parsed': return { label: 'ComicInfo：已解析', cls: 'badge-success' };
      case 'absent': return { label: 'ComicInfo：归档无 XML', cls: '' };
      case 'skipped_solid': return { label: 'ComicInfo：固实 RAR 跳过', cls: 'badge-warn' };
      case 'skipped_encrypted': return { label: 'ComicInfo：加密归档跳过', cls: 'badge-warn' };
      case 'skipped_unsupported': return { label: 'ComicInfo：格式不支持跳过', cls: 'badge-warn' };
      default: return { label: 'ComicInfo：未读取', cls: '' };
    }
  }

  function bookSafeHttpURL(raw) {
    const val = String(raw || '').trim();
    return /^https?:\/\/\S+$/i.test(val) ? val : '';
  }

  function openBookCoverModal(bookID, bookTitle, rawBookMeta, coverImage, manageButton, opts = {}) {
    const coverURL = `/admin/api/books/${encodeURIComponent(bookID)}/cover`;
    const userId = currentUserId();
    const headers = { 'X-FK115-User-Id': userId };
    const sources = [
      ['auto', '自动', '按顺延链候选优先级自动选取，最后回退已缓存首页。'],
      ['ext', '优先离线库封面', '优先使用 Komga DB 等离线扩展源封面。'],
      ['bangumi', '优先 Bangumi 单卷封面', '优先使用绑定的 Bangumi 单行本封面。'],
      ['book', '仅用归档首页（已缓存）', '跳过元数据封面，使用已缓存的第 1 页缩略图。'],
    ];
    const sourceLabels = {
      custom: '自定义封面',
      ext: '离线库封面',
      bangumi: 'Bangumi 单卷封面',
      book: '归档首页（已缓存）',
      placeholder: '默认占位图',
    };
    let mode = 'file';
    openModal({
      title: `管理单卷封面 · ${bookTitle}`,
      maxWidth: '520px',
      bodyHTML: `
        <div class="book-cover-status" aria-live="polite">
          <strong>当前实际显示：</strong><span id="bkc-effective"></span>
          <div class="field-hint" id="bkc-custom-note" hidden>当前已设置自定义封面，自定义封面始终优先显示；清除后按下方自动策略生效。</div>
        </div>
        <section class="modal-form-section">
          <h4>自定义封面</h4>
          <div class="segmented extmeta-modal-tabs" role="tablist">
            <button type="button" data-bkc-tab="file" class="active">上传本地图片</button>
            <button type="button" data-bkc-tab="url">指定图片 URL</button>
          </div>
          <div id="bkc-pane-file">
            <div class="field">
              <label for="bkc-file">选择封面图片文件（JPG / PNG / WebP / GIF）</label>
              <input type="file" id="bkc-file" accept="image/*">
              <div class="extmeta-file-meta" id="bkc-file-meta">保存后立即使用新封面。</div>
            </div>
            <div class="extmeta-upload-progress" id="bkc-upload-progress-wrap" style="display:none">
              <div style="font-size:12px;color:var(--accent);margin-bottom:5px" id="bkc-upload-status">正在上传…</div>
              <div class="progress-track"><span id="bkc-upload-bar" style="width:0%"></span></div>
            </div>
          </div>
          <div id="bkc-pane-url" style="display:none">
            <div class="field" style="margin-bottom:0">
              <label for="bkc-url">远程封面图片 URL（仅支持 http / https）</label>
              <input type="url" id="bkc-url" value="${esc(rawBookMeta.customCoverUrl || '')}" placeholder="https://example.com/cover.jpg">
              <div class="field-hint">保存后，服务端将校验并抓取图片作为新封面。</div>
            </div>
          </div>
          <div class="book-cover-actions">
            <button type="button" class="btn btn-primary btn-sm" id="bkc-submit">保存封面</button>
            <button type="button" class="btn btn-sm" id="bkc-clear" hidden>清除自定义封面</button>
          </div>
        </section>
        <section class="modal-form-section">
          <h4 id="bkc-strategy-label">自动封面来源策略</h4>
          <div class="book-cover-strategies" role="group" aria-labelledby="bkc-strategy-label">
            ${sources.map(([id, label, hint]) => `
              <button type="button" class="btn" data-book-cover-src="${id}" aria-pressed="false">
                <strong>${label}</strong><span>${hint}</span>
              </button>`).join('')}
          </div>
        </section>
      `,
      onMount: (body) => {
        const paneFile = document.getElementById('bkc-pane-file');
        const paneUrl = document.getElementById('bkc-pane-url');
        const fileInput = document.getElementById('bkc-file');
        const fileMeta = document.getElementById('bkc-file-meta');
        const urlInput = document.getElementById('bkc-url');
        const progWrap = document.getElementById('bkc-upload-progress-wrap');
        const progBar = document.getElementById('bkc-upload-bar');
        const progStatus = document.getElementById('bkc-upload-status');
        const submitBtn = document.getElementById('bkc-submit');
        const clearBtn = document.getElementById('bkc-clear');
        const status = document.getElementById('bkc-effective');
        const customNote = document.getElementById('bkc-custom-note');
        const tabs = Array.from(body.querySelectorAll('button[data-bkc-tab]'));
        const strategies = Array.from(body.querySelectorAll('button[data-book-cover-src]'));
        const active = () => submitBtn.isConnected && currentUserId() === userId;
        const setBusy = (busy) => {
          [submitBtn, clearBtn, fileInput, urlInput, ...tabs, ...strategies].forEach((el) => { el.disabled = busy; });
        };
        const paint = () => {
          const { coverSource, effectiveCoverSource, effectiveCoverLabel, hasCustomCover } = rawBookMeta;
          const effective = effectiveCoverSource || (hasCustomCover ? 'custom' : '');
          status.textContent = effectiveCoverLabel || sourceLabels[effective] || '暂未提供';
          customNote.hidden = clearBtn.hidden = !hasCustomCover;
          const strategy = { external: 'ext', archive: 'book' }[coverSource] || coverSource;
          const selected = sources.some(([id]) => id === strategy) ? strategy : 'auto';
          strategies.forEach((btn) => {
            btn.setAttribute('aria-pressed', String(btn.getAttribute('data-book-cover-src') === selected));
          });
        };
        const updateCover = async (request, message, { customSaved = false } = {}) => {
          if (!active() || submitBtn.disabled) return;
          setBusy(true);
          if (manageButton) manageButton.disabled = true;
          try {
            const res = await request();
            if (currentUserId() !== userId) return;
            Object.assign(rawBookMeta, res);
            if (customSaved && typeof opts.onCustomSaved === 'function') {
              await opts.onCustomSaved(res);
              if (currentUserId() !== userId) return;
            }
            bumpCoverVersion();
            if (coverImage && coverImage.isConnected) {
              coverImage.src = typeof opts.coverSrcFor === 'function'
                ? opts.coverSrcFor(state.coverVer)
                : coverThumbURL('books', bookID);
            }
            if (!active()) return;
            if (Object.hasOwn(res, 'customCoverUrl')) urlInput.value = rawBookMeta.customCoverUrl || '';
            paint();
            toast(message);
          } catch (err) {
            if (active()) toast(err.message, 'error');
          } finally {
            progWrap.style.display = 'none';
            if (manageButton) manageButton.disabled = false;
            if (active()) setBusy(false);
          }
        };

        tabs.forEach((tabBtn) => {
          tabBtn.onclick = () => {
            mode = tabBtn.getAttribute('data-bkc-tab');
            tabs.forEach((other) => other.classList.toggle('active', other === tabBtn));
            paneFile.style.display = mode === 'file' ? '' : 'none';
            paneUrl.style.display = mode === 'url' ? '' : 'none';
          };
        });

        fileInput.onchange = () => {
          const file = fileInput.files?.[0];
          fileMeta.textContent = file
            ? `已选择：${file.name}（${fmtBytes(file.size || 0)}）`
            : '保存后立即使用新封面。';
        };
        submitBtn.onclick = async () => {
          if (!active() || submitBtn.disabled) return;
          if (mode === 'file') {
            const file = fileInput.files?.[0];
            if (!file) {
              toast('请先选择要上传的封面图片', 'error');
              return;
            }
            const fd = new FormData();
            fd.append('file', file);
            progWrap.style.display = '';
            progBar.style.width = '0%';
            progStatus.textContent = `准备上传 ${file.name}…`;
            return updateCover(() => xhrUploadFormData(coverURL, fd, {
              onProgress: ({ loaded, total, computable, pct }) => {
                progBar.style.width = `${computable ? pct : 35}%`;
                progStatus.textContent = computable
                  ? `正在上传：${pct}%（${fmtBytes(loaded)} / ${fmtBytes(total)}）`
                  : `正在上传：${fmtBytes(loaded)}…`;
              },
            }), '单卷自定义封面已上传', { customSaved: true });
          }
          const url = urlInput.value.trim();
          if (!bookSafeHttpURL(url)) {
            toast('请输入有效的 http / https 图片地址', 'error');
            return;
          }
          return updateCover(() => api(coverURL, { method: 'POST', headers, body: { url } }), '单卷自定义封面已保存', { customSaved: true });
        };
        clearBtn.onclick = async () => {
          if (!active() || clearBtn.disabled || clearBtn.hidden) return;
          const confirmed = await confirmModal('确认清除此卷的自定义封面并恢复自动策略？', {
            title: '清除自定义封面', confirmText: '确认清除',
          });
          if (!confirmed) return;
          return updateCover(() => api(coverURL, { method: 'DELETE', headers }), '已清除自定义封面');
        };
        strategies.forEach((btn) => {
          btn.onclick = () => {
            const coverSource = btn.getAttribute('data-book-cover-src');
            return updateCover(() => api(`${coverURL}-source`, { method: 'PATCH', headers, body: { coverSource } }),
              '单卷封面来源已切换');
          };
        });
        paint();
      },
    });
  }

  function openBookMetadataEditModal(bookID, detail) {
    const b = detail.book || {};
    const m = b.metadata || {};
    const raw = detail.rawBookMeta || {};
    const fileName = b.name || '';
    const fileTitle = fileName.replace(/\.[^.]*$/, '');
    const displayTitle = (m.title || '').trim();
    // Older detail responses use the filename without its extension as the display title.
    const fallbackTitle = displayTitle === fileName || displayTitle === fileTitle ? '' : displayTitle;
    const customTitle = raw.title == null ? fallbackTitle : String(raw.title).trim();
    const authorsText = (Array.isArray(m.authors) ? m.authors : [])
      .map((a) => (a && a.name ? (a.role && a.role !== 'writer' ? `${a.name} | ${a.role}` : a.name) : ''))
      .filter(Boolean)
      .join('\n');
    const tagsText = (Array.isArray(m.tags) ? m.tags : []).join('\n');
    const linksText = (Array.isArray(m.links) ? m.links : [])
      .map((l) => (l && l.url ? (l.label ? `${l.label} | ${l.url}` : l.url) : ''))
      .filter(Boolean)
      .join('\n');
    const numSortInit = m.numberSort != null ? String(m.numberSort) : '';

    openModal({
      title: '编辑单卷元数据（支持 9 字段逐项锁定）',
      bodyHTML: `
        <div class="grid-2">
          <div class="field">
            <div class="field-label-row"><label for="bm-edit-title">卷标题</label><label class="check-row"><input type="checkbox" id="bm-edit-title-lock" ${m.titleLock ? 'checked' : ''}>锁定</label></div>
            <input type="text" id="bm-edit-title" value="${esc(customTitle)}"${customTitle ? '' : ` placeholder="留空默认显示文件名：${esc(fileName)}"`}>
          </div>
          <div class="field">
            <div class="field-label-row"><label for="bm-edit-number">卷号 (number)</label><label class="check-row"><input type="checkbox" id="bm-edit-number-lock" ${m.numberLock ? 'checked' : ''}>锁定</label></div>
            <input type="text" id="bm-edit-number" value="${esc(m.number || '')}">
          </div>
          <div class="field">
            <div class="field-label-row"><label for="bm-edit-numberSort">排序值 (numberSort)</label><label class="check-row"><input type="checkbox" id="bm-edit-numberSort-lock" ${m.numberSortLock ? 'checked' : ''}>锁定</label></div>
            <input type="number" step="any" id="bm-edit-numberSort" value="${esc(numSortInit)}">
            <label class="check-row" style="margin-top:4px"><input type="checkbox" id="bm-edit-clear-numberSort"><span>清除自定义排序（恢复按文件名排序${raw.numberSortExplicit ? ' · 当前已覆盖' : ''}）</span></label>
          </div>
          <div class="field">
            <div class="field-label-row"><label for="bm-edit-releaseDate">发售日期</label><label class="check-row"><input type="checkbox" id="bm-edit-releaseDate-lock" ${m.releaseDateLock ? 'checked' : ''}>锁定</label></div>
            <input type="text" id="bm-edit-releaseDate" placeholder="YYYY-MM-DD" value="${esc(m.releaseDate || '')}">
          </div>
          <div class="field">
            <div class="field-label-row"><label for="bm-edit-isbn">ISBN</label><label class="check-row"><input type="checkbox" id="bm-edit-isbn-lock" ${m.isbnLock ? 'checked' : ''}>锁定</label></div>
            <input type="text" id="bm-edit-isbn" value="${esc(m.isbn || '')}">
          </div>
        </div>
        <div class="field">
          <div class="field-label-row"><label for="bm-edit-authors">作者（每行一位，格式：<code>姓名 | 角色</code>，角色留空默认 writer）</label><label class="check-row"><input type="checkbox" id="bm-edit-authors-lock" ${m.authorsLock ? 'checked' : ''}>锁定</label></div>
          <textarea id="bm-edit-authors" placeholder="例如：尾田荣一郎 | writer">${esc(authorsText)}</textarea>
        </div>
        <div class="field">
          <div class="field-label-row"><label for="bm-edit-tags">标签 Tags（每行一个，保留标签内的逗号）</label><label class="check-row"><input type="checkbox" id="bm-edit-tags-lock" ${m.tagsLock ? 'checked' : ''}>锁定</label></div>
          <textarea id="bm-edit-tags" placeholder="每行一个标签，例如 History, Modern">${esc(tagsText)}</textarea>
        </div>
        <div class="field">
          <div class="field-label-row"><label for="bm-edit-links">外部链接（每行一条，格式：<code>标签 | URL</code> 或直接填 URL）</label><label class="check-row"><input type="checkbox" id="bm-edit-links-lock" ${m.linksLock ? 'checked' : ''}>锁定</label></div>
          <textarea id="bm-edit-links" placeholder="例如：Bangumi | https://bgm.tv/subject/...">${esc(linksText)}</textarea>
        </div>
        <div class="field" style="margin-bottom:0">
          <div class="field-label-row"><label for="bm-edit-summary">单卷简介 Summary</label><label class="check-row"><input type="checkbox" id="bm-edit-summary-lock" ${m.summaryLock ? 'checked' : ''}>锁定</label></div>
          <textarea id="bm-edit-summary">${esc(m.summary || '')}</textarea>
        </div>
      `,
      footHTML: `
        <button type="button" class="btn" id="bm-edit-unlock-all">全部解除锁定</button>
        <button type="button" class="btn btn-primary" id="bm-edit-save">保存卷元数据</button>
      `,
      onMount: () => {
        const fields = ['title', 'number', 'numberSort', 'releaseDate', 'isbn', 'authors', 'tags', 'links', 'summary']
          .map((key) => {
            const input = document.getElementById('bm-edit-' + key);
            const lock = document.getElementById('bm-edit-' + key + '-lock');
            return { key, input, lock, initialValue: input.value.trim(), initialLock: lock.checked };
          });
        const numSortEl = fields.find(({ key }) => key === 'numberSort').input;
        const clearNumSortEl = document.getElementById('bm-edit-clear-numberSort');
        if (clearNumSortEl && numSortEl) {
          clearNumSortEl.onchange = () => {
            numSortEl.disabled = Boolean(clearNumSortEl.checked);
          };
        }
        const unlockBtn = document.getElementById('bm-edit-unlock-all');
        if (unlockBtn) {
          unlockBtn.onclick = () => {
            fields.forEach(({ lock }) => { lock.checked = false; });
          };
        }
        const saveBtn = document.getElementById('bm-edit-save');
        if (saveBtn) {
          saveBtn.onclick = async () => {
            if (saveBtn.disabled) return;
            const lines = (value) => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
            const parsers = {
              authors: (value) => lines(value).map((line) => {
                const pipe = line.indexOf('|');
                return pipe < 0
                  ? { name: line, role: 'writer' }
                  : { name: line.slice(0, pipe).trim(), role: line.slice(pipe + 1).trim() || 'writer' };
              }).filter((author) => author.name),
              tags: lines,
              links: (value) => lines(value).map((line) => {
                const pipe = line.indexOf('|');
                return pipe < 0
                  ? { label: 'Link', url: line }
                  : { label: line.slice(0, pipe).trim() || 'Link', url: line.slice(pipe + 1).trim() };
              }).filter((link) => link.url),
            };

            const patch = {};
            for (const { key, input, lock, initialValue, initialLock } of fields) {
              if (lock.checked !== initialLock) patch[key + 'Lock'] = lock.checked;
              const value = input.value.trim();
              if (key !== 'numberSort') {
                if (value !== initialValue) patch[key] = parsers[key] ? parsers[key](value) : value;
                continue;
              }
              if (clearNumSortEl.checked) {
                patch.clearNumberSort = true;
              } else if (input.validity?.badInput || (value && !Number.isFinite(Number(value)))) {
                toast('排序值 (numberSort) 必须是有效数字', 'error');
                return;
              } else if (value && value !== initialValue && (!initialValue || Number(value) !== Number(initialValue))) {
                patch.numberSort = Number(value);
              }
            }
            if (Object.keys(patch).length === 0) {
              closeModal();
              return;
            }

            saveBtn.disabled = true;
            try {
              await api(`/api/v1/books/${encodeURIComponent(bookID)}/metadata`, {
                method: 'PATCH',
                body: patch,
              });
              if (!saveBtn.isConnected) return;
              toast('单卷元数据已保存');
              closeModal();
              renderBookDetail(bookID);
            } catch (err) {
              if (saveBtn.isConnected) saveBtn.disabled = false;
              toast(err.message, 'error');
            }
          };
        }
      },
    });
  }

  function openBookBangumiModal(bookID, seriesBangumiBound, selectedID, opts = {}) {
    const seq = routeSeq;
    const uid = currentUserId();
    const base = `/admin/api/books/${encodeURIComponent(bookID)}/bangumi`;
    const isCurrent = () => uid && uid === currentUserId() && seq === routeSeq;
    const scoped = { headers: { 'X-FK115-User-Id': uid }, isCurrent };
    openModal({
      title: '选择 Bangumi 单卷',
      maxWidth: '620px',
      bodyHTML: `
        <div class="field" id="bkb-filter-field">
          <label for="bkb-filter">筛选关联书籍</label>
          <input id="bkb-filter" type="search" placeholder="标题、卷号或关系">
        </div>
        <button type="button" class="btn btn-sm" id="bkb-refresh">刷新在线关联</button>
        <p class="book-bangumi-status" id="bkb-status" role="status"></p>
        <div id="bkb-candidates"></div>`,
      footHTML: '<button type="button" class="book-bangumi-clear" id="bkb-clear" hidden>清除当前卷匹配</button>',
      onMount: () => {
        const filter = document.getElementById('bkb-filter');
        const filterField = document.getElementById('bkb-filter-field');
        const list = document.getElementById('bkb-candidates');
        const status = document.getElementById('bkb-status');
        const refresh = document.getElementById('bkb-refresh');
        const clear = document.getElementById('bkb-clear');
        let candidates = [];
        let busy = false;
        let useLive = false;
        let seriesBound = seriesBangumiBound;
        let currentID = Number(selectedID || 0);

        const active = () => isCurrent() && list.isConnected;
        const normalized = (value) => String(value || '').normalize('NFKC').toLowerCase().trim();
        const setBusy = (value) => {
          busy = value;
          refresh.disabled = value || !seriesBound;
          clear.disabled = value;
          list.querySelectorAll('button[data-bkb-subject]').forEach((button) => {
            button.disabled = value;
          });
        };
        const save = async (candidate) => {
          if (busy || !active() || (candidate && !seriesBound)) return;
          const subjectID = Number(candidate?.subjectId || 0);
          setBusy(true);
          const method = subjectID ? 'PUT' : 'DELETE';
          try {
            const result = await api(`${base}/binding${subjectID && useLive ? '?live=1' : ''}`, {
              ...scoped, method, ...(subjectID ? { body: { subjectId: subjectID } } : {}),
            });
            if (!isCurrent()) return;
            if (active()) closeModal();
            bumpCoverVersion();
            const boundNSFW = Boolean(subjectID && (result?.isNsfw ?? candidate?.isNsfw));
            const visible = typeof opts.onSaved === 'function'
              ? await opts.onSaved(boundNSFW)
              : await renderBookDetail(bookID, { boundNSFW });
            if (visible && isCurrent()) toast(subjectID ? '已更新单卷 Bangumi 匹配' : '已清除当前卷匹配');
          } catch (err) {
            if (active()) {
              status.textContent = err.message;
              toast(err.message, 'error');
            }
          } finally {
            if (active()) setBusy(false);
          }
        };
        const paint = () => {
          filterField.hidden = refresh.hidden = !seriesBound;
          clear.hidden = currentID <= 0;
          if (!seriesBound) {
            status.textContent = '所属系列未绑定 Bangumi，暂不支持重新选择关联书籍';
            list.innerHTML = '';
            return;
          }
          const query = normalized(filter.value).split(/\s+/).filter(Boolean);
          const visible = candidates.filter((item) => {
            const searchable = normalized([item.name, item.nameCn, item.relationLabel, item.relatedSeriesName].join(' '));
            return query.every((part) => searchable.includes(part));
          });
          const groups = [
            ['tankobon', '单行本'],
            ['related', '番外 / 前传 / 画集 / 其他关联书籍'],
            ['parent', '所属系列'],
          ];
          list.innerHTML = groups.map(([group, label]) => {
            const items = visible.filter((item) => item.group === group);
            if (!items.length) return '';
            return `<section class="book-bangumi-group">
              <h4>${esc(label)}</h4>
              ${items.map((item) => {
                const subjectID = Number(item.subjectId);
                const selected = item.selected || subjectID === currentID;
                const title = item.nameCn || item.name;
                const cover = bookSafeHttpURL(item.coverUrl);
                return `<button type="button" class="card book-bangumi-candidate" data-bkb-subject="${subjectID}"
                  aria-pressed="${Boolean(selected)}">
                  ${cover ? `<img src="${esc(cover)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
                  <span class="book-bangumi-candidate-info">
                    <strong>${esc(title)}</strong>
                    ${item.name && item.name !== title ? `<span>${esc(item.name)}</span>` : ''}
                    ${item.relatedSeriesName ? `<span>${esc(item.relatedSeriesName)}</span>` : ''}
                    <span class="book-bangumi-candidate-labels">
                      <span class="badge">${esc(item.relationLabel || '关联书籍')}</span>
                      ${item.isNsfw ? '<span class="badge badge-danger" title="绑定此条目会将所属系列标记为 NSFW">NSFW</span>' : ''}
                      ${item.date ? `<span>${esc(item.date)}</span>` : ''}
                      ${selected ? '<span class="badge badge-accent">当前匹配</span>' : ''}
                    </span>
                  </span>
                </button>`;
              }).join('')}
            </section>`;
          }).join('') || '<p class="book-bangumi-status">没有符合条件的关联书籍</p>';
          list.querySelectorAll('button[data-bkb-subject]').forEach((button) => {
            button.disabled = busy;
            const candidate = visible.find((item) => Number(item.subjectId) === Number(button.getAttribute('data-bkb-subject')));
            if (candidate) button.onclick = () => save(candidate);
          });
        };
        const load = async (live = false) => {
          if (busy || !active()) return;
          setBusy(true);
          status.textContent = live ? '正在刷新在线关联…' : '正在读取关联书籍…';
          try {
            const data = await api(`${base}/candidates${live ? '?live=1' : ''}`, scoped);
            if (!active()) return;
            seriesBound = data.seriesBound;
            currentID = Number(data.currentSubjectId || 0);
            candidates = data.candidates || [];
            useLive = live;
            status.textContent = data.liveUnavailable ? '在线关联暂不可用，当前显示离线结果' : '';
            paint();
          } catch (err) {
            if (active()) status.textContent = err.message;
          } finally {
            if (active()) setBusy(false);
          }
        };
        if (!seriesBound) paint();
        clear.hidden = currentID <= 0;
        clear.onclick = () => save();
        refresh.onclick = () => load(true);
        filter.oninput = paint;
        return load();
      },
    });
  }

  async function renderBookDetail(bookID, { boundNSFW = false, silent = false, signal = null, throwOnAccessError = false, throwOnError = false } = {}) {
    const seq = routeSeq;
    const reqSeq = (state.bookDetailReqSeq = (state.bookDetailReqSeq || 0) + 1);
    const uid = state.auth.userId || '';
    const pathname = location.pathname;
    const prevScrollX = silent && typeof window !== 'undefined' && typeof window.scrollX === 'number' ? window.scrollX : 0;
    const prevScrollY = silent && typeof window !== 'undefined' && typeof window.scrollY === 'number' ? window.scrollY : 0;
    if (!silent) {
      renderShell('libraries', `<div class="boot-splash" style="min-height:40vh"><div class="spinner"></div><p>正在读取单册详情…</p></div>`);
    }
    const isCurrent = () => reqSeq === state.bookDetailReqSeq && seq === routeSeq &&
      uid === currentUserId() && location.pathname === pathname;
    const opts = signal ? { isCurrent, signal } : { isCurrent };
    if (typeof Image === 'function') new Image().src = coverThumbURL('books', bookID);
    try {
      const detail = await api(`/admin/api/books/${encodeURIComponent(bookID)}/detail`, opts);
      if (!isCurrent()) return false;
      paintBookDetail(bookID, detail, []);
      if (isAdminUser()) {
        void api(`/admin/api/maintenance-jobs?targetType=book&targetId=${encodeURIComponent(bookID)}&limit=6`, opts)
          .then((jobs) => {
            const box = document.getElementById('book-maint-jobs');
            if (!isCurrent() || !box) return;
            box.innerHTML = renderMaintJobRows(jobs);
            bindMaintCancelButtons(box, () => pollBookMaint(bookID));
            if ((jobs || []).some((j) => j.status === 'queued' || j.status === 'running')) {
              schedulePoll(() => pollBookMaint(bookID), 1800);
            }
          }).catch(() => {});
      }
      if (silent && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo(prevScrollX, prevScrollY);
      }
      return true;
    } catch (err) {
      if (reqSeq !== state.bookDetailReqSeq || seq !== routeSeq || (state.auth.userId || '') !== uid) return false;
      if (boundNSFW && !state.auth.showNsfw && (err.status === 404 || err.code === 'NOT_FOUND')) {
        toast('已绑定 Bangumi。所属系列已标记为 NSFW，在当前显示设置下已隐藏。');
        navigate('/libraries');
        return false;
      }
      if (throwOnError || (throwOnAccessError && typeof isAccessRevokedError === 'function' && isAccessRevokedError(err))) throw err;
      if (!silent) {
        document.title = 'MangaAlpha';
        const content = document.getElementById('page-content');
        if (content) {
          content.innerHTML = `<section class="section"><div class="empty-box">无法加载该单册：${esc(err.message)} <a href="/" data-nav class="btn btn-sm">返回书架首页</a></div></section>`;
        } else {
          toast(err.message, 'error');
        }
      }
      return false;
    }
  }

  function paintBookDetail(bookID, detail, jobs) {
    closeActionMenu();
    const rawBook = detail.book || {};
    const b = typeof mergePendingBookProgress === 'function' ? mergePendingBookProgress(rawBook) : rawBook;
    const meta = b.metadata || {};
    const rawBookMeta = detail.rawBookMeta ||= {};
    const rp = b.readProgress;
    const pgCount = (b.media && b.media.pagesCount) || 0;
    const epubLayout = String(detail.epubLayout || b.epubLayout || '').trim();
    const epubModeOverride = String(detail.epubModeOverride || b.epubModeOverride || '').trim();
    const fileDownloadUrl = String(detail.fileDownloadUrl || b.fileDownloadUrl || '').trim();
    const isNonComicEPUB = epubLayout === 'reflow' || epubLayout === 'drm';
    const canToggleEPUBMode = Boolean(fileDownloadUrl && epubLayout !== 'drm');
    const inProgress = rp && !rp.completed && rp.page > 0;
    const startPg = inProgress ? rp.page : 1;
    const resetAction = inProgress ? actionMenuItem('重置未读', 'id="bk-mark-unread"') : '';
    const admin = Boolean(isAdminUser() || (state.auth && state.auth.isAdmin === undefined && state.auth.role === 'admin'));
    const bookTitle = (meta.title || '').trim() || b.name || '单册详情';
    const epubBadgeHTML = epubLayout === 'reflow'
      ? '<span class="badge badge-warn" data-epub-badge="reflow">EPUB · 文本</span>'
      : epubLayout === 'drm'
        ? '<span class="badge badge-danger" data-epub-badge="drm">EPUB · DRM</span>'
        : '';
    const epubNoticeHTML = epubLayout === 'reflow'
      ? '<div class="epub-notice" id="book-epub-notice" role="status"><span>该文件为文字排版型 EPUB，不支持在线按页看图，可下载原文件或通过 Kobo 无线同步阅读。</span></div>'
      : epubLayout === 'drm'
        ? '<div class="epub-notice is-drm" id="book-epub-notice" role="status"><span>该 EPUB 受 DRM 保护，暂不支持在线解析阅读，可下载原文件。</span></div>'
        : '';
    const bookPrimaryActionHTML = isNonComicEPUB
      ? (fileDownloadUrl ? `<a href="${esc(fileDownloadUrl)}" download class="btn btn-primary" id="bk-download-epub">下载 EPUB</a>` : '')
      : `<a href="/reader/series/${encodeURIComponent(detail.seriesId)}/book/${encodeURIComponent(bookID)}?page=${startPg}" class="btn btn-primary">
              ▶ ${inProgress ? `继续阅读（第 ${rp.page} 页）` : '立即在线阅读'}
            </a>${fileDownloadUrl ? `<a href="${esc(fileDownloadUrl)}" download class="btn" id="bk-download-epub">下载 EPUB</a>` : ''}`;
    const displayIndexStatus = detail.indexStatus || (epubLayout === 'reflow' ? '文本排版' : epubLayout === 'drm' ? 'DRM 受保护' : '—');
    const ciMeta = comicInfoStatusMeta(rawBookMeta.comicInfoStatus);
    const authors = Array.isArray(meta.authors) ? meta.authors : [];
    const tags = Array.isArray(meta.tags) ? meta.tags : [];
    const safeLinks = (Array.isArray(meta.links) ? meta.links : [])
      .map((l) => ({ label: (l && l.label) || (l && l.url) || '链接', url: bookSafeHttpURL(l && l.url) }))
      .filter((l) => l.url);
    document.title = `${bookTitle} · MangaAlpha`;

    const content = document.getElementById('page-content');
    if (!content) return;

    content.innerHTML = `
      <div style="margin-bottom:12px;font-size:13px;color:var(--text-muted);overflow-wrap:anywhere;word-break:break-word">
        <a href="/series/${encodeURIComponent(detail.seriesId)}" data-nav data-nav-back style="color:var(--accent)">← ${b.oneshot ? '返回作品' : '返回系列'}：${esc(detail.seriesTitle || detail.originalSeries)}</a>
      </div>

      <section class="detail-hero">
        <div class="detail-cover-col">
          <div class="detail-cover-frame">
            <img id="book-cover-img" src="${coverThumbURL('books', bookID)}" alt="${esc(bookTitle)}">
          </div>
          ${admin ? '<button type="button" class="btn btn-sm" id="bk-manage-cover">管理封面</button>' : ''}
        </div>

        <div class="detail-main">
          <div class="detail-badges">
            <span class="badge">${esc(detail.libraryName)}</span>
            <span class="badge">${esc(providerLabel(detail.providerType, detail.webdavAccountName))}</span>
            <span class="badge badge-accent">${esc(detail.archiveType)}</span>
            ${epubBadgeHTML}
            ${epubModeOverride === 'force_images' ? '<span class="badge badge-accent" data-epub-mode-badge="force_images">强制按图片页提取</span>' : ''}
            ${rp && rp.completed
              ? `<span class="badge badge-success">已读完</span>`
              : rp && rp.page > 0
                ? `<span class="badge badge-accent">阅读中 · 第 ${rp.page}${pgCount > 0 ? ` / ${pgCount}` : ''} 页</span>`
                : `<span class="badge">未读</span>`}
            ${b._pendingSync ? `<span class="badge badge-warn" data-pending-sync-book="${esc(bookID)}">待同步</span>` : ''}
            ${detail.encrypted
              ? `<span class="badge ${detail.unlocked ? 'badge-success' : 'badge-warn'}">${detail.unlocked ? '加密归档 · 已解锁' : '加密归档 · 未解锁'}</span>`
              : ''}
            <span class="badge ${ciMeta.cls}">${esc(ciMeta.label)}</span>
            ${rawBookMeta.seriesGroup ? `<span class="badge" title="来自 ComicInfo SeriesGroup">分组：${esc(rawBookMeta.seriesGroup)}</span>` : ''}
            ${rawBookMeta.storyArc ? `<span class="badge" title="来自 ComicInfo StoryArc">故事线：${esc(rawBookMeta.storyArc)}${rawBookMeta.storyArcNumber ? ` #${esc(rawBookMeta.storyArcNumber)}` : ''}</span>` : ''}
            ${Number(rawBookMeta.bgmSubjectId || 0) > 0 ? `<a href="https://bgm.tv/subject/${Number(rawBookMeta.bgmSubjectId)}" target="_blank" rel="noopener noreferrer" class="badge badge-bgm" title="若打开提示“数据库中没有查询您所指定的条目”，说明该条目在 Bangumi 网页端受登录保护，请先在浏览器登录 bgm.tv 账号后再访问">Bangumi #${Number(rawBookMeta.bgmSubjectId)} ↗</a>` : ''}
            ${rawBookMeta.extSourceId && rawBookMeta.extEntryId ? `<span class="badge badge-accent">扩展源 #${esc(rawBookMeta.extEntryId)}</span>` : ''}
          </div>

          <h1>${esc(bookTitle)}</h1>
          <div class="detail-orig">
            ${b.name && b.name !== bookTitle ? `<div>原始文件名：<strong>${esc(b.name)}</strong></div>` : ''}
            <div>${b.oneshot ? '所属作品' : '所属系列'}：<a href="/series/${encodeURIComponent(detail.seriesId)}" data-nav style="color:var(--accent)">${esc(detail.seriesTitle || detail.originalSeries || '')}</a></div>
            <div>所属书库：<strong>${esc(detail.libraryName)}</strong>（${esc(providerLabel(detail.providerType, detail.webdavAccountName))}）</div>
            <div>相对路径：${esc(detail.relativePath)}</div>
          </div>

          <div class="book-meta-facts">
            <div class="book-meta-fact">
              <div class="book-meta-fact-label">卷号</div>
              <div class="book-meta-fact-val">${esc(meta.number || '—')}</div>
            </div>
            <div class="book-meta-fact">
              <div class="book-meta-fact-label">排序值 (numberSort)</div>
              <div class="book-meta-fact-val">${meta.numberSort != null ? esc(String(meta.numberSort)) : '—'}${rawBookMeta.numberSortExplicit ? ' <span class="badge badge-accent">自定义</span>' : ''}</div>
            </div>
            <div class="book-meta-fact">
              <div class="book-meta-fact-label">发售日</div>
              <div class="book-meta-fact-val">${esc(meta.releaseDate || '—')}</div>
            </div>
            <div class="book-meta-fact">
              <div class="book-meta-fact-label">ISBN</div>
              <div class="book-meta-fact-val">${esc(meta.isbn || '—')}</div>
            </div>
          </div>

          ${Array.isArray(detail.unionSources) && detail.unionSources.length > 0 ? `
            <div class="union-source-box">
              <div style="font-weight:600">联合库多副本来源（读取失败时按优先级自动回退）</div>
              ${detail.unionSources.map((src, idx) => {
                const isActiveLayer = src.active !== undefined ? Boolean(src.active) : idx === 0;
                return `
                <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px">
                  <span class="badge ${isActiveLayer ? 'badge-success' : ''}">${isActiveLayer ? `生效层 #${idx + 1}` : `备用层 #${idx + 1}`}</span>
                  <strong>${esc(src.sourceLibraryName)}</strong>
                  <span style="color:var(--text-muted)">${esc(providerLabel(src.providerType, src.webdavAccountName))} · ${fmtBytes(src.sourceSize)}</span>
                </div>`;
              }).join('')}
            </div>` : ''}

          ${epubNoticeHTML}
          <div class="detail-cta" style="margin-top:16px">
            ${bookPrimaryActionHTML}
            ${detail.previousBookId ? `<a href="/book/${encodeURIComponent(detail.previousBookId)}" data-nav class="btn">← 上一卷</a>` : ''}
            ${detail.nextBookId ? `<a href="/book/${encodeURIComponent(detail.nextBookId)}" data-nav class="btn">下一卷 →</a>` : ''}
            <button type="button" class="btn" id="bk-add-readlist">+ 阅读列表</button>
            ${detail.encrypted ? `<button type="button" class="btn" id="bk-unlock-archive">${detail.unlocked ? '重新解锁归档' : '解锁加密归档'}</button>` : ''}
            ${rp?.completed
              ? '<button type="button" class="btn" id="bk-mark-unread">标为未读</button>'
              : '<button type="button" class="btn" id="bk-mark-read">标为已读</button>'}
            ${admin ? renderActionMenu('管理 ▾', `
              <div class="action-menu-group-label">元数据</div>
              ${actionMenuItem('编辑卷元数据', 'id="bk-edit-meta"')}
              ${detail.seriesBangumiBound || Number(rawBookMeta.bgmSubjectId || 0) > 0
                ? actionMenuItem(detail.seriesBangumiBound ? '选择 Bangumi 单卷' : '管理单卷 Bangumi 匹配', 'id="bk-bind-bangumi"')
                : ''}
              ${actionMenuItem('读取 ComicInfo.xml', 'id="bk-refresh-comicinfo"')}
              <div class="action-menu-divider"></div>
              <div class="action-menu-group-label">归档索引</div>
              ${actionMenuItem('生成归档索引', 'id="bk-idx-build"')}
              ${actionMenuItem('强制重建归档索引', 'id="bk-idx-force"')}
              ${canToggleEPUBMode ? actionMenuItem(
                epubModeOverride === 'force_images' ? '恢复自动判定' : '按图片页提取',
                `id="bk-epub-mode-toggle" data-epub-next-mode="${epubModeOverride === 'force_images' ? 'auto' : 'force_images'}"`,
              ) : ''}
              ${resetAction ? `<div class="action-menu-divider"></div>${resetAction}` : ''}
            `, '管理', '') : resetAction ? renderActionMenu('⋯', resetAction, '阅读状态操作', '') : ''}
          </div>
          <div id="book-readlists-bar" class="chip-group" style="display:none;margin-top:12px"></div>

          ${meta.summary ? `<p class="detail-summary">${esc(meta.summary)}</p>` : ''}

          ${authors.length > 0 ? `
            <div class="chip-group">
              <span style="font-size:12px;color:var(--text-muted)">作者：</span>
              ${authors.map((a) => `<a href="/libraries?author=${encodeURIComponent(a.name)}" data-nav class="chip">${esc(a.name)}${a.role && a.role !== 'writer' ? ` (${esc(a.role)})` : ''}</a>`).join('')}
            </div>` : ''}

          ${tags.length > 0 ? `
            <div class="chip-group">
              <span style="font-size:12px;color:var(--text-muted)">标签：</span>
              ${tags.map((t) => `<a href="/libraries?tag=${encodeURIComponent(t)}" data-nav class="chip"># ${esc(t)}</a>`).join('')}
            </div>` : ''}

          ${safeLinks.length > 0 ? `
            <div class="chip-group">
              <span style="font-size:12px;color:var(--text-muted)">链接：</span>
              ${safeLinks.map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer" class="chip">${esc(l.label)} ↗</a>`).join('')}
            </div>` : ''}

          <div class="stat-grid" style="margin-top:18px">
            <div class="stat-box"><div class="k">文件大小</div><div class="v" style="font-size:17px">${esc(b.size)}</div></div>
            <div class="stat-box"><div class="k">${isNonComicEPUB ? '排版 / 索引状态' : '页数 / 索引状态'}</div><div class="v" style="font-size:15px">${esc(displayIndexStatus)}${detail.indexDuration ? ` (${esc(detail.indexDuration)})` : ''}</div></div>
            <div class="stat-box"><div class="k">真实下载速度</div><div class="v" style="font-size:15px">${esc(detail.downloadSpeed)}${detail.downloadBytes ? ` · ${esc(detail.downloadBytes)}` : ''}</div></div>
            ${detail.inferred ? `<div class="stat-box"><div class="k">推断加载进度</div><div class="v" style="font-size:14px">最近 ${esc(detail.inferred.last)}<br>最大 ${esc(detail.inferred.max)}</div></div>` : ''}
          </div>

          ${admin ? `<div id="book-maint-jobs">${renderMaintJobRows(jobs)}</div>` : ''}
        </div>
      </section>
    `;

    document.getElementById('bk-add-readlist').onclick = () => {
      openAddBookToReadListModal(bookID, bookTitle, () => loadBookReadListsBar(bookID));
    };
    loadBookReadListsBar(bookID);
    const unlockBookBtn = document.getElementById('bk-unlock-archive');
    if (unlockBookBtn) {
      unlockBookBtn.onclick = () => {
        if (typeof openBookUnlockModal === 'function') {
          openBookUnlockModal(bookID, bookTitle, {
            unlocked: Boolean(detail.unlocked),
            onUnlocked: () => renderBookDetail(bookID),
          });
        }
      };
    }
    const markBookReadBtn = document.getElementById('bk-mark-read');
    if (markBookReadBtn) markBookReadBtn.onclick = async () => {
      const activeUid = currentUserId();
      if (typeof clearPendingProgressForBook === 'function') {
        clearPendingProgressForBook(activeUid, bookID);
      }
      try {
        await api(`/api/v1/books/${encodeURIComponent(bookID)}/read-progress`, { method: 'PATCH', body: { completed: true } });
        if (typeof clearPendingProgressForBook === 'function') {
          clearPendingProgressForBook(activeUid, bookID);
        }
        renderBookDetail(bookID);
      } catch (err) { toast(err.message, 'error'); }
    };
    const markBookUnreadBtn = document.getElementById('bk-mark-unread');
    if (markBookUnreadBtn) markBookUnreadBtn.onclick = async () => {
      const activeUid = currentUserId();
      if (typeof clearPendingProgressForBook === 'function') {
        clearPendingProgressForBook(activeUid, bookID);
      }
      try {
        await api(`/api/v1/books/${encodeURIComponent(bookID)}/read-progress`, { method: 'DELETE' });
        if (typeof clearPendingProgressForBook === 'function') {
          clearPendingProgressForBook(activeUid, bookID);
        }
        renderBookDetail(bookID);
      } catch (err) { toast(err.message, 'error'); }
    };
    if (admin) {
      const coverImg = document.getElementById('book-cover-img');
      const manageCover = document.getElementById('bk-manage-cover');
      manageCover.onclick = () => {
        if (!manageCover.disabled) openBookCoverModal(bookID, bookTitle, rawBookMeta, coverImg, manageCover);
      };
      const editBookMetaBtn = document.getElementById('bk-edit-meta');
      if (editBookMetaBtn) {
        editBookMetaBtn.onclick = () => openBookMetadataEditModal(bookID, detail);
      }
      const bindBangumiBtn = document.getElementById('bk-bind-bangumi');
      if (bindBangumiBtn) {
        bindBangumiBtn.onclick = () => openBookBangumiModal(bookID, detail.seriesBangumiBound, rawBookMeta.bgmSubjectId);
      }
      const refreshCiBtn = document.getElementById('bk-refresh-comicinfo');
      if (refreshCiBtn) {
        refreshCiBtn.onclick = async () => {
          refreshCiBtn.disabled = true;
          refreshCiBtn.textContent = '读取中…';
          try {
            const res = await api(`/admin/api/books/${encodeURIComponent(bookID)}/comicinfo/refresh`, {
              method: 'POST',
              body: { force: true },
            });
            const status = res && res.status;
            const msgMap = {
              parsed: '已从归档解析 ComicInfo.xml',
              absent: '归档内未找到 ComicInfo.xml',
              skipped_solid: '固实 RAR 归档已跳过 ComicInfo 解析',
              skipped_encrypted: '加密归档已跳过 ComicInfo 解析',
              skipped_unsupported: '当前归档格式暂不支持 ComicInfo 解析',
            };
            toast(msgMap[status] || 'ComicInfo 刷新完成');
            renderBookDetail(bookID);
          } catch (err) {
            if (refreshCiBtn.isConnected) {
              refreshCiBtn.disabled = false;
              refreshCiBtn.textContent = '读取 ComicInfo.xml';
            }
            toast(err.message, 'error');
          }
        };
      }
      const startBookIdx = async (force) => {
        const seq = routeSeq;
        const uid = currentUserId();
        try {
          await api('/admin/api/maintenance-jobs', { method: 'POST', body: { operation: 'book_index', bookId: bookID, force } });
          if (seq !== routeSeq || uid !== currentUserId()) return;
          toast('归档索引任务已提交');
          navigate('/admin?tab=jobs&section=maint');
        } catch (err) { toast(err.message, 'error'); }
      };
      const btnBuild = document.getElementById('bk-idx-build');
      const btnForce = document.getElementById('bk-idx-force');
      if (btnBuild) btnBuild.onclick = () => startBookIdx(false);
      if (btnForce) btnForce.onclick = () => startBookIdx(true);
      const epubModeBtn = document.getElementById('bk-epub-mode-toggle');
      if (epubModeBtn) {
        epubModeBtn.onclick = async () => {
          const seq = routeSeq;
          const uid = currentUserId();
          const nextMode = epubModeBtn.getAttribute('data-epub-next-mode') === 'auto' ? 'auto' : 'force_images';
          const prevLabel = epubModeBtn.textContent;
          epubModeBtn.disabled = true;
          epubModeBtn.textContent = '处理中…';
          try {
            const res = await api(`/admin/api/books/${encodeURIComponent(bookID)}/epub-mode`, {
              method: 'POST',
              headers: { 'X-FK115-User-Id': uid },
              body: { mode: nextMode },
            });
            if (seq !== routeSeq || uid !== currentUserId()) return;
            if (typeof bumpCoverVersion === 'function') bumpCoverVersion();
            toast(nextMode === 'force_images'
              ? (res && Number(res.pageCount || 0) > 0 ? `已切换为按图片页提取（共 ${res.pageCount} 页）` : '已切换为按图片页提取')
              : '已恢复自动判定');
            renderBookDetail(bookID);
          } catch (err) {
            if (epubModeBtn.isConnected) {
              epubModeBtn.disabled = false;
              epubModeBtn.textContent = prevLabel;
            }
            toast(err.message, 'error');
          }
        };
      }
      bindMaintCancelButtons(content, () => pollBookMaint(bookID));
      if (jobs.some((j) => j.status === 'queued' || j.status === 'running')) {
        schedulePoll(() => pollBookMaint(bookID), 1800);
      }
    }
  }

  async function pollBookMaint(bookID) {
    const pathname = location.pathname;
    const routeBookID = pathname.match(/^\/books?\/([^/]+)$/)?.[1];
    if (routeBookID !== encodeURIComponent(bookID) && routeBookID !== bookID) return;
    const seq = routeSeq;
    const uid = currentUserId();
    const isCurrent = () => uid && seq === routeSeq && pathname === location.pathname && uid === currentUserId();
    if (!isCurrent()) return;
    const opts = { headers: { 'X-FK115-User-Id': uid }, isCurrent };
    try {
      const jobs = await api(`/admin/api/maintenance-jobs?targetType=book&targetId=${encodeURIComponent(bookID)}&limit=6`, opts);
      if (!isCurrent()) return;
      const box = document.getElementById('book-maint-jobs');
      if (box) {
        box.innerHTML = renderMaintJobRows(jobs || []);
        bindMaintCancelButtons(box, () => pollBookMaint(bookID));
      }
      if ((jobs || []).some((j) => j.status === 'queued' || j.status === 'running')) {
        schedulePoll(() => pollBookMaint(bookID), 1800);
      } else {
        stopPolling();
        const detail = await api(`/admin/api/books/${encodeURIComponent(bookID)}/detail`, opts);
        if (!isCurrent()) return;
        bumpCoverVersion();
        paintBookDetail(bookID, detail, jobs || []);
      }
    } catch (_) { if (isCurrent()) stopPolling(); }
  }

  // --- Admin Console (/admin) ---

  async function renderAdmin() {
    if (!isAdminUser()) {
      navigate('/account', true);
      return;
    }
    const sp = new URLSearchParams(location.search);
    const requestedTab = sp.get('tab') || state.adminTab || 'overview';
    if (requestedTab === 'security') {
      const pk = (sp.get('presetKey') || '').trim();
      navigate(pk ? `/account?presetKey=${encodeURIComponent(pk)}` : '/account', true);
      return;
    }
    const tab = requestedTab === 'metadata' ? 'bangumi' : requestedTab;
    state.adminTab = tab;
    document.title = '管理后台 · MangaAlpha';

    const tabs = [
      ['overview', '概览与连接'],
      ['sources', '存储源'],
      ['libraries', '书库管理'],
      ['bangumi', '元数据刮削'],
      ['jobs', '后台任务'],
      ['settings', '缓存与设置'],
      ['users', '用户管理'],
    ];

    renderShell('admin', `
      <div id="admin-update-banner"></div>
      <div class="admin-tabs">
        ${tabs.map(([id, label]) => `<button type="button" data-admin-tab="${id}" class="${tab === id ? 'active' : ''}">${esc(label)}</button>`).join('')}
      </div>
      <div id="admin-tab-body"><div class="boot-splash" style="min-height:35vh"><div class="spinner"></div></div></div>
    `);

    refreshAdminUpdateBanner();

    document.querySelectorAll('button[data-admin-tab]').forEach((btn) => {
      if (btn.classList.contains('active') && btn.scrollIntoView) {
        requestAnimationFrame(() => {
          try { btn.scrollIntoView({ inline: 'center', block: 'nearest' }); } catch (_) {}
        });
      }
      btn.onclick = () => {
        const next = btn.getAttribute('data-admin-tab');
        state.adminTab = next;
        navigate(`/admin?tab=${encodeURIComponent(next)}`, true);
      };
    });

    const body = document.getElementById('admin-tab-body');
    if (!body) return;

    switch (tab) {
      case 'sources': await renderAdminSources(body); break;
      case 'libraries': await renderAdminLibraries(body); break;
      case 'bangumi': await renderAdminBangumi(body); break;
      case 'jobs': await renderAdminJobs(body); break;
      case 'settings': await renderAdminSettings(body); break;
      case 'users': await renderAdminUsers(body); break;
      default: await renderAdminOverview(body); break;
    }
  }

  function paintAdminUpdateBanner(st) {
    const slot = document.getElementById('admin-update-banner');
    if (!slot) return;
    if (!st) {
      slot.innerHTML = '';
      return;
    }
    const isAndroid = navigator.userAgent.includes('FK115Android/');
    const busy = typeof isSelfUpdateBusyState === 'function' && isSelfUpdateBusyState(st.selfUpdateState);
    if (busy) {
      slot.innerHTML = `
        <div class="update-banner">
          <div class="update-banner-main">
            <span class="badge badge-accent">升级进行中</span>
            <span>${esc(st.selfUpdateMessage || `正在升级至 ${st.selfUpdateTargetVersion || st.latestVersion || '新版本'}…`)}</span>
          </div>
          <div class="update-banner-actions">
            <button type="button" class="btn btn-sm btn-primary" id="upd-banner-detail">查看升级进度</button>
          </div>
        </div>
      `;
      const detailBtn = document.getElementById('upd-banner-detail');
      if (detailBtn) {
        detailBtn.onclick = () => {
          state.adminTab = 'settings';
          navigate('/admin?tab=settings', true);
        };
      }
      return;
    }
    if (!st.hasUpdate || st.dismissed || !st.latestVersion) {
      slot.innerHTML = '';
      return;
    }
    const canSelfUpdate = !isAndroid && Boolean(st.selfUpdateSupported);
    slot.innerHTML = `
      <div class="update-banner">
        <div class="update-banner-main">
          <span class="badge badge-accent">新版本</span>
          <span>发现 MangaAlpha <strong>${esc(st.latestVersion)}</strong>（当前 ${esc(st.currentVersion || '-')}）</span>
          ${st.inDocker && st.dockerCommand ? `<code>${esc(st.dockerCommand)}</code>` : ''}
        </div>
        <div class="update-banner-actions">
          ${isAndroid
            ? `<a class="btn btn-sm btn-primary" href="/__android/settings">手机端下载并安装</a>`
            : (canSelfUpdate
              ? `<button type="button" class="btn btn-sm btn-primary" id="upd-banner-apply">一键下载并升级</button>
                 <button type="button" class="btn btn-sm" id="upd-banner-detail">查看详情</button>`
              : `<button type="button" class="btn btn-sm btn-primary" id="upd-banner-detail">查看更新与下载</button>`)}
          <button type="button" class="btn btn-sm" id="upd-banner-dismiss">忽略此版本</button>
        </div>
      </div>
    `;
    const applyBtn = document.getElementById('upd-banner-apply');
    if (applyBtn && typeof openSelfUpdateConfirmModal === 'function') {
      applyBtn.onclick = () => {
        openSelfUpdateConfirmModal(st, () => {
          const tabBody = document.getElementById('admin-tab-body');
          if (state.adminTab === 'settings' && tabBody) {
            renderAdminSettings(tabBody);
          } else {
            state.adminTab = 'settings';
            navigate('/admin?tab=settings', true);
          }
        });
      };
    }
    const detailBtn = document.getElementById('upd-banner-detail');
    if (detailBtn) {
      detailBtn.onclick = () => {
        state.adminTab = 'settings';
        navigate('/admin?tab=settings', true);
      };
    }
    const dismissBtn = document.getElementById('upd-banner-dismiss');
    if (dismissBtn) {
      dismissBtn.onclick = async () => {
        try {
          state.updateStatus = await api('/admin/api/update/config', {
            method: 'PUT',
            body: { dismissVersion: st.latestVersion },
          });
          paintAdminUpdateBanner(state.updateStatus);
          toast(`已忽略 ${st.latestVersion} 的更新提示`);
        } catch (err) { toast(err.message, 'error'); }
      };
    }
  }

  async function refreshAdminUpdateBanner() {
    try {
      const st = await api('/admin/api/update/status');
      state.updateStatus = st;
      paintAdminUpdateBanner(st);
    } catch (_) {}
  }

  async function renderAdminOverview(body) {
    const st = await api('/admin/api/status');
    const perf = st.performance || {};
    const addrs = st.mihonAddresses || [];
    body.innerHTML = `
      <div class="stat-grid">
        <div class="stat-box"><div class="k">有效书库数</div><div class="v">${st.libraries}${st.hiddenLibraries > 0 ? `<span class="stat-note">已隐藏 ${st.hiddenLibraries}</span>` : ''}</div></div>
        <div class="stat-box"><div class="k">漫画系列总数</div><div class="v">${Number(st.series || 0).toLocaleString()}${(!st.showNsfw && st.nsfwSeries > 0) ? `<span class="stat-note">已隐藏 NSFW ${Number(st.nsfwSeries).toLocaleString()} 部</span>` : ''}</div></div>
        <div class="stat-box"><div class="k">漫画文件总数</div><div class="v">${Number(st.books || 0).toLocaleString()}</div></div>
        <div class="stat-box"><div class="k">漫画总容量</div><div class="v">${fmtBytes(st.comicBytes)}</div></div>
        <div class="stat-box"><div class="k">元数据已匹配</div><div class="v">${Number(st.bgmMatched || 0).toLocaleString()}</div></div>
        <div class="stat-box"><div class="k">115 / WebDAV 状态</div><div class="v" style="font-size:15px">${st.configured115 ? '115 已连接' : '115 未配'} · WebDAV ${st.webdavAccounts || 0} 个</div></div>
      </div>

      <div class="grid-2">
        <div class="card">
          <h3>客户端接入地址</h3>
          <p style="color:var(--text-secondary);font-size:13px">使用账号密码登录。支持 API Key 的客户端也可使用在 <a href="/account" data-nav style="color:var(--accent)">「账号设置」</a> 中生成的个人密钥。</p>
          <div style="display:grid;gap:8px;margin-top:10px">
            <div style="font-size:12.5px;color:var(--text-secondary)">
              <a href="https://github.com/xJogger/MangaAlpha/releases/latest" target="_blank" rel="noopener noreferrer" style="color:var(--accent)"><strong>MangaAlpha 官方 Android 客户端 ↗</strong></a>（Android 首选）
              ${isAndroidClient() ? '<span class="badge badge-success">当前正在使用</span>' : ''}
              <div>首次启动时，墨水屏选「电纸书模式（连接远程服务器）」，手机或平板选「阅读器模式（连接远程服务器）」，填入下方地址并登录。要在 Android 设备上管理本机目录、115 或 WebDAV 书库，请选「服务器 + 阅读器模式（本机内嵌服务）」。</div>
              <div>第三方 Komga 客户端共用此地址，包括 <a href="https://github.com/Mister-album/Koharia" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">Koharia ↗</a> 和装有 Komga 扩展的 <a href="https://mihon.app/" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">Mihon ↗</a>。</div>
            </div>
            ${(addrs.length ? addrs : [st.adminUrl || location.origin]).map((u) => `<div class="code-box">${esc(u)}</div>`).join('')}
            <div style="font-size:12.5px;color:var(--text-secondary);margin-top:4px">
              <strong><a href="https://koreader.rocks/" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">KOReader ↗</a> 墨水屏</strong>（封闭式墨水屏阅读器支持安装 KOReader 的设备，推荐搭配 <a href="https://github.com/hugo1120/opdsforcomic.koplugin/releases" target="_blank" rel="noopener noreferrer" style="color:var(--accent)"><code>opdsforcomic.koplugin</code> ↗</a> 插件 · 点击直读 / 章节导航 / 零提前建索引 / 双向同步进度）
            </div>
            ${(addrs.length ? addrs : [st.adminUrl || location.origin]).map((u) => `<div class="code-box">${esc(u.replace(/\/+$/, ''))}/api/opds/v1.2</div>`).join('')}
            <div style="font-size:12.5px;color:var(--text-secondary);margin-top:4px">
              <strong>标准 Komga OPDS v1.2</strong>（兼容其他标准 OPDS 阅读客户端）
            </div>
            ${(addrs.length ? addrs : [st.adminUrl || location.origin]).map((u) => `<div class="code-box">${esc(u.replace(/\/+$/, ''))}/opds/v1.2/catalog</div>`).join('')}
          </div>
          <div style="margin-top:12px;font-size:12.5px;color:var(--text-muted)">
            版本：<code>${esc(st.version)}</code> · 数据目录：<code>${esc(st.dataDir)}</code>
          </div>
        </div>

        <div class="overview-side-col">
          <div class="card">
            <h3>全局索引与流式读取统计</h3>
            <div style="display:grid;gap:8px;font-size:13px;color:var(--text-secondary)">
              <div>已建立归档索引单册：<strong>${Number(perf.indexCount ?? perf.indexedBooksCount ?? 0).toLocaleString()}</strong></div>
              <div>累计真实 Range 读取流量：<strong>${fmtBytes(perf.downloadBytes || 0)}</strong>（${Number(perf.downloadSamples || 0).toLocaleString()} 次请求）</div>
            </div>
          </div>

          <div class="card">
            <h3>问题反馈与需求建议</h3>
            <p style="font-size:12.5px;color:var(--text-secondary);margin:0 0 12px;line-height:1.6">
              遇到异常或有新想法，欢迎按分类提交 GitHub Issue。反馈 Bug 建议附带<strong>脱敏诊断日志</strong>（自动剔除 Token、密码与私人路径），切勿粘贴真实凭据。
            </p>
            <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
              <a class="btn btn-sm btn-primary" href="https://github.com/xJogger/MangaAlpha/issues/new?template=bug_report.yml" target="_blank" rel="noopener noreferrer">反馈 Bug（附导出脱敏日志指引）↗</a>
              <a class="btn btn-sm" href="https://github.com/xJogger/MangaAlpha/issues/new?template=feature_request.yml" target="_blank" rel="noopener noreferrer">提交功能需求 ↗</a>
              <a class="btn btn-sm" href="/admin?tab=settings#diagnostics" data-nav>前往「诊断日志」导出 →</a>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  let sourcesRenderSeq = 0;

  async function renderAdminSources(body) {
    if (!body || !body.isConnected) return;
    const reqSeq = ++sourcesRenderSeq;
    const renderRouteSeq = routeSeq;
    const [acc115, webdavs] = await Promise.all([
      api('/admin/api/account'),
      api('/admin/api/webdav-accounts'),
    ]);
    if (reqSeq !== sourcesRenderSeq || renderRouteSeq !== routeSeq || !body.isConnected) return;
    body.innerHTML = `
      <div class="grid-2">
        <div class="card">
          <h3>115 开放平台令牌</h3>
          <p style="font-size:12.5px;color:var(--text-muted)">状态：RefreshToken ${acc115.hasRefreshToken ? '✅ 已保存' : '❌ 未配置'} · AccessToken ${acc115.hasAccessToken ? '✅ 已保存' : '未缓存'} · 更新于 ${fmtTime(acc115.updatedAt)}</p>
          <details class="field-hint"${acc115.hasRefreshToken ? '' : ' open'}>
            <summary>如何获取 115 Token？</summary>
            <ol>
              <li>打开 <a href="https://api.oplist.org/" target="_blank" rel="noopener noreferrer">OpenList 授权工具 ↗</a>，选择 115 网盘的 OAuth2 授权登录。</li>
              <li>勾选「使用 OpenList 提供的参数」，点击获取 Token，再在弹出的窗口登录 115 并确认授权。</li>
              <li>将 <strong>Refresh Token</strong> 和 <strong>Access Token</strong>（可选）粘贴到下方同名字段，点击「保存并验证」。请勿分享或公开截图中的 Token。</li>
            </ol>
          </details>
          <div class="field">
            <label>Refresh Token（留空则保留现有）</label>
            <input type="password" id="s115-refresh" placeholder="输入新的 115 Refresh Token">
          </div>
          <div class="field">
            <label>Access Token（可选，留空自动刷新）</label>
            <input type="password" id="s115-access" placeholder="可选 Access Token">
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn btn-primary" id="s115-save">保存并验证</button>
            <button type="button" class="btn" id="s115-test">测试当前连接</button>
            <button type="button" class="btn" id="s115-force-refresh">强制刷新令牌</button>
          </div>
        </div>

        <div class="card">
          <h3>本地磁盘与 SMB 挂载目录说明</h3>
          <p style="color:var(--text-secondary);font-size:13px">
            本地目录存储源无需预配账号，支持服务器本地磁盘、Linux 挂载的 SMB/CIFS 共享（如 <code>/share/manga</code>、<code>/mnt/smb</code>）以及 Windows 映射网络驱动器（如 <code>Z:\</code> 或 <code>\\nas\manga</code>）。
          </p>
          <ul style="color:var(--text-muted);font-size:12.5px;padding-left:18px;line-height:1.7">
            <li>通过内核 <code>io.ReaderAt</code> 原生按偏移量随机读取，自动跳过分块磁盘缓存，零双份空间浪费，并针对 SMB 目录遍历去除了多余元数据往返。</li>
            <li>内置<strong>空挂载点防误删保护</strong>：当已有漫画数据的本地/SMB 根目录因断连变为空目录时，自动中止扫描并保留全部历史系列、元数据与阅读进度。</li>
            <li>Docker 部署时可将宿主机目录或 SMB 挂载点通过 <code>-v /share/manga:/manga:ro</code> 只读映射进容器。</li>
          </ul>
        </div>
      </div>

      <div class="card">
        <div class="section-head">
          <h3>WebDAV 账号列表（支持 OpenList / CloudDrive2 / 群晖 / Nextcloud 等）</h3>
          <button type="button" class="btn btn-primary btn-sm" id="wd-add-btn">+ 新增 WebDAV 账号</button>
        </div>
        ${(webdavs || []).length === 0
          ? `<div class="empty-box">暂未添加 WebDAV 账号。</div>`
          : `<div class="table-wrap"><table class="data-table">
              <thead><tr><th>名称</th><th>服务器地址</th><th>用户名</th><th>限速 (req/s)</th><th>TLS</th><th>操作</th></tr></thead>
              <tbody>
                ${webdavs.map((w) => `
                  <tr>
                    <td><strong>${esc(w.name)}</strong></td>
                    <td class="cell-wrap"><code>${esc(w.baseUrl)}</code></td>
                    <td>${esc(w.username || '—')}</td>
                    <td>${w.ratePerSecond || 8}</td>
                    <td>${w.insecureTls ? '<span class="badge badge-warn">跳过证书校验</span>' : '标准验证'}</td>
                    <td><div class="table-actions">
                      <button type="button" class="btn btn-sm" data-wd-test="${esc(w.id)}">测试</button>
                      <button type="button" class="btn btn-sm" data-wd-edit='${esc(JSON.stringify(w))}'>编辑</button>
                      <button type="button" class="btn btn-sm" data-wd-del="${esc(w.id)}">删除</button>
                    </div></td>
                  </tr>`).join('')}
              </tbody>
            </table></div>`}
      </div>
    `;

    document.getElementById('s115-save').onclick = async () => {
      try {
        await api('/admin/api/account', {
          method: 'PUT',
          body: {
            refreshToken: document.getElementById('s115-refresh').value.trim(),
            accessToken: document.getElementById('s115-access').value.trim(),
          },
        });
        toast('115 账号保存并验证成功');
        renderAdminSources(body);
      } catch (err) { toast(err.message, 'error'); }
    };
    document.getElementById('s115-test').onclick = async () => {
      try { await api('/admin/api/account/test', { method: 'POST' }); toast('115 连接正常'); }
      catch (err) { toast(err.message, 'error'); }
    };
    document.getElementById('s115-force-refresh').onclick = async () => {
      try { await api('/admin/api/account/refresh', { method: 'POST' }); toast('115 令牌刷新成功'); renderAdminSources(body); }
      catch (err) { toast(err.message, 'error'); }
    };

    document.getElementById('wd-add-btn').onclick = () => openWebDAVModal(null, () => renderAdminSources(body));
    body.querySelectorAll('button[data-wd-test]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          await api('/admin/api/webdav-accounts/test', { method: 'POST', body: { id: btn.getAttribute('data-wd-test') } });
          toast('WebDAV 连接测试通过');
        } catch (err) { toast(err.message, 'error'); }
      };
    });
    body.querySelectorAll('button[data-wd-edit]').forEach((btn) => {
      btn.onclick = () => openWebDAVModal(JSON.parse(btn.getAttribute('data-wd-edit')), () => renderAdminSources(body));
    });
    body.querySelectorAll('button[data-wd-del]').forEach((btn) => {
      btn.onclick = async () => {
        if (btn.disabled) return;
        const confirmed = await confirmModal('确认删除该 WebDAV 账号？（若仍有书库使用该账号将拒绝删除）', {
          title: '删除 WebDAV 账号',
          confirmText: '确认删除',
        });
        if (!confirmed || !btn.isConnected || btn.disabled) return;
        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = '删除中…';
        try {
          await api(`/admin/api/webdav-accounts/${encodeURIComponent(btn.getAttribute('data-wd-del'))}`, { method: 'DELETE' });
          toast('已删除 WebDAV 账号');
        } catch (err) {
          btn.disabled = false;
          btn.textContent = origText;
          toast(err.message, 'error');
          return;
        }
        if (!body.isConnected) return;
        try {
          await renderAdminSources(body);
        } catch (err) {
          toast(`账号已删除，但刷新列表失败：${err.message}`, 'error');
        }
      };
    });
  }

  function openWebDAVModal(existing, onSaved) {
    const isEdit = Boolean(existing && existing.id);
    openModal({
      title: isEdit ? `编辑 WebDAV 账号 · ${existing.name}` : '新增 WebDAV 账号',
      maxWidth: '540px',
      bodyHTML: `
        <div class="field">
          <label>账号备注名称</label>
          <input type="text" id="wd-name" placeholder="例如：CloudDrive2 / OpenList / 群晖 NAS" value="${esc(existing ? existing.name : '')}">
        </div>
        <div class="field">
          <label>WebDAV 根地址 (Base URL)</label>
          <input type="url" id="wd-url" placeholder="http://127.0.0.1:19798/dav 或 https://nas.example.com:5006/dav" value="${esc(existing ? existing.baseUrl : '')}">
          <div class="field-hint">CloudDrive2 桌面/NAS 默认 <code>http://&lt;IP&gt;:19798/dav</code>；若 CloudDrive2 App 与 MangaAlpha 在同一台手机上，可用 <code>http://127.0.0.1:29798/dav</code>。OpenList 默认通常为 <code>http://&lt;IP&gt;:5244/dav</code>。</div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label>用户名</label>
            <input type="text" id="wd-user" value="${esc(existing ? existing.username : '')}">
          </div>
          <div class="field">
            <label>密码${isEdit ? '（留空保持不变）' : ''}</label>
            <input type="password" id="wd-pass" placeholder="${isEdit ? '留空不修改' : '登录密码'}">
          </div>
        </div>
        <div class="field">
          <label>请求限速（每秒最大请求数，同时限制目录扫描与 Range 读取，默认 8）</label>
          <input type="number" step="0.5" min="0.5" max="100" id="wd-rate" value="${existing && existing.ratePerSecond ? existing.ratePerSecond : 8}">
          <div class="field-hint">若后端通过 CloudDrive2 / OpenList 挂载 115 等网盘，建议设为 <code>2 ~ 4</code> 以避免触发上游风控。</div>
        </div>
        <div class="field">
          <label class="check-row">
            <input type="checkbox" id="wd-insecure" ${existing && existing.insecureTls ? 'checked' : ''}>
            <span>允许局域网自签名 HTTPS 证书（跳过 TLS 校验）</span>
          </label>
        </div>
      `,
      footHTML: `
        <button type="button" class="btn" id="wd-modal-test">测试连接</button>
        <button type="button" class="btn btn-primary" id="wd-modal-save">保存</button>
      `,
      onMount: () => {
        const readConnection = () => ({
          baseUrl: document.getElementById('wd-url').value.trim(),
          username: document.getElementById('wd-user').value.trim(),
          password: document.getElementById('wd-pass').value,
          ratePerSecond: parseFloat(document.getElementById('wd-rate').value) || 8,
          insecureTls: document.getElementById('wd-insecure').checked,
        });
        document.getElementById('wd-modal-test').onclick = async () => {
          try {
            const payload = readConnection();
            if (isEdit) payload.id = existing.id;
            await api('/admin/api/webdav-accounts/test', { method: 'POST', body: payload });
            toast('WebDAV 连接验证成功！');
          } catch (err) { toast(err.message, 'error'); }
        };
        document.getElementById('wd-modal-save').onclick = async () => {
          const payload = { ...readConnection(), name: document.getElementById('wd-name').value.trim() };
          try {
            if (isEdit) {
              await api(`/admin/api/webdav-accounts/${encodeURIComponent(existing.id)}`, { method: 'PUT', body: payload });
            } else {
              await api('/admin/api/webdav-accounts', { method: 'POST', body: payload });
            }
            toast('WebDAV 账号已保存');
            closeModal();
            if (onSaved) onSaved();
          } catch (err) { toast(err.message, 'error'); }
        };
      },
    });
  }

  // --- Admin Libraries Tab ---

  async function renderAdminLibraries(body) {
    const [libs, webdavs, schedRes, extOverview] = await Promise.all([
      api('/admin/api/libraries'),
      api('/admin/api/webdav-accounts'),
      api('/admin/api/schedules').catch(() => ({ timezone: '', schedules: {} })),
      api('/admin/api/metadata/overview').catch((err) => err && err.status === 404
        ? api('/admin/api/ext-meta/overview').catch(() => ({}))
        : ({})),
    ]);
    const allLibs = libs || [];
    const schedulesMap = (schedRes && schedRes.schedules) || {};
    const serverTZ = (schedRes && schedRes.timezone) || '';
    const hiddenLibCount = allLibs.filter((l) => !l.enabled && !l.unionParentId).length;
    const subLibCount = allLibs.filter((l) => Boolean(l.unionParentId)).length;
    const enabledLibs = allLibs.filter((l) => l.enabled);
    const eligibleForNewUnion = allLibs.filter((l) => l.providerType !== 'union' && !l.unionParentId);

    const libByID = new Map(allLibs.map((l) => [l.id, l]));
    const unionIDs = new Set(allLibs.filter((l) => l.providerType === 'union').map((l) => l.id));
    const subsByUnion = new Map();
    allLibs.forEach((l) => {
      if (!l.unionParentId || !unionIDs.has(l.unionParentId)) return;
      if (!subsByUnion.has(l.unionParentId)) subsByUnion.set(l.unionParentId, []);
      subsByUnion.get(l.unionParentId).push(l);
    });
    subsByUnion.forEach((list, parentID) => {
      const parent = libByID.get(parentID);
      const orderMap = new Map((parent && parent.unionLayers || []).map((ly, idx) => [ly.memberLibraryId, idx]));
      list.sort((a, b) => {
        const pa = orderMap.has(a.id) ? orderMap.get(a.id) : Number(a.unionPriority || 0);
        const pb = orderMap.has(b.id) ? orderMap.get(b.id) : Number(b.unionPriority || 0);
        return pa - pb || a.name.localeCompare(b.name);
      });
    });
    const topLibs = allLibs.filter((l) => !l.unionParentId || !unionIDs.has(l.unionParentId));

    const extSources = Array.isArray(extOverview?.sources) ? extOverview.sources : [];
    const libraryChains = extOverview?.libraryChains || {};
    const chainCandidates = extOverview?.chainCandidates || [
      { id: 'bangumi', name: '内置 Bangumi 源', kind: 'bangumi_archive', ready: Boolean(extOverview?.archive?.ready), enabled: true },
      ...extSources.filter((source) => source.kind === 'offline_sqlite'),
    ];
    const hasOnlineCapable = extOverview?.hasOnlineCapable
      ?? extSources.some((source) => source.enabled && source.onlineEnabled);
    const sourcesByID = new Map([...extSources, ...chainCandidates].map((source) => [source.id, source]));
    const chainNeedsRematchForLib = (lib) => Boolean(lib.metadataChainNeedsRematch);
    const rematchLibsCount = topLibs.filter((lib) => !lib.unionParentId && chainNeedsRematchForLib(lib)).length;
    const scrapeModes = [
      ['incremental', '增量匹配'],
      ['retry_unmatched', '重试未命中'],
      ['force', '全量重匹配'],
    ];
    const onlineScrapeHTML = (attrs) => hasOnlineCapable
      ? `<label class="check-row"><input type="checkbox" ${attrs}><span>允许低速在线补全</span></label>` : '';
    const chainBadgesHTML = (lib) => {
      const chain = extNormalizeChain(libraryChains[lib.id]);
      if (!chain.length) return '<span class="badge badge-bgm">顺延链：默认（内置 Bangumi）</span>';
      return chain.map((id, index) => {
        const source = sourcesByID.get(id);
        return `<span class="badge ${source?.enabled === false ? '' : 'badge-accent'}">#${index + 1} ${esc(source?.name || id)}</span>
          ${source?.enabled === false ? '<span class="badge badge-warn">已停用</span>' : ''}`;
      }).join('<span class="extmeta-chain-arrow">→</span>');
    };

    const selectedLibIds = new Set(Array.from(body.querySelectorAll('input[data-lib-select]'))
      .filter((box) => box.checked && libByID.get(box.getAttribute('data-lib-select'))?.enabled)
      .map((box) => box.getAttribute('data-lib-select')));
    const batchOnlineChecked = Boolean(body.querySelector('#lib-batch-scrape-online')?.checked);
    const oneshotRule = (lib) => ({
      oneShot: Boolean(lib.oneShot),
      oneshotsDirectory: (lib.oneshotsDirectory || '').replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ''),
    });
    const sameOneshotRule = (a, b) => {
      if (a.oneShot !== b.oneShot) return false;
      if (a.oneShot) return true;
      const literal = b.oneshotsDirectory.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`^${literal}$`, 'iu').test(a.oneshotsDirectory);
    };
    const sameOneshotFields = (a, b) => a.oneShot === b.oneShot && a.oneshotsDirectory === b.oneshotsDirectory;
    const oneshotBadges = (lib, showStandard = false) => {
      const { oneShot, oneshotsDirectory } = oneshotRule(lib);
      return `${oneShot ? '<span class="badge badge-accent">全库单篇</span>' : ''}
        ${oneshotsDirectory ? `<span class="badge badge-accent">单篇目录：${esc(oneshotsDirectory)}</span>` : ''}
        ${showStandard && !oneShot && !oneshotsDirectory ? '<span class="badge">标准连载</span>' : ''}`;
    };
    const oneshotFields = (prefix, lib) => {
      const disabled = lib.unionParentId ? 'disabled' : '';
      return `
        <div class="field"><label class="check-row">
          <input type="checkbox" id="${prefix}-oneshot" ${lib.oneShot ? 'checked' : ''} ${disabled}>
          <span>One-Shots 单本漫画库模式</span>
        </label></div>
        <div class="field">
          <div class="field-label-row">
            <label for="${prefix}-oneshots-dir">单篇目录名 (oneshotsDirectory，可选)</label>
            <button type="button" class="btn btn-sm" id="${prefix}-oneshots-fill" ${disabled}>填入 _oneshots</button>
          </div>
          <input type="text" id="${prefix}-oneshots-dir" value="${esc(lib.oneshotsDirectory || '')}" placeholder="留空表示不启用；例如：_oneshots" ${disabled}>
          <div class="field-hint" id="${prefix}-oneshots-dir-hint"></div>
        </div>`;
    };
    const bindOneshotFields = (prefix, lib, save, defaultLabel) => {
      const checkbox = document.getElementById(`${prefix}-oneshot`);
      const directory = document.getElementById(`${prefix}-oneshots-dir`);
      const hint = document.getElementById(`${prefix}-oneshots-dir-hint`);
      const original = oneshotRule(lib);
      const getRule = () => oneshotRule({ oneShot: checkbox.checked, oneshotsDirectory: directory.value });
      const sync = () => {
        if (!save.disabled) save.textContent = sameOneshotFields(original, getRule()) ? defaultLabel : '保存并重新分组…';
        const ruleHint = checkbox.checked
          ? '全库所有压缩包已作为单篇处理，单篇目录名可留空。'
          : '该子目录下的漫画文件将独立识别为单篇。';
        hint.textContent = lib.unionParentId
          ? '由所属联合库统一管理，请在联合库编辑中修改'
          : `${ruleHint}修改后将自动在本地重新分组（无需重扫存储源）。`;
      };
      document.getElementById(`${prefix}-oneshots-fill`).onclick = () => {
        if (directory.disabled) return;
        directory.value = '_oneshots';
        sync();
      };
      checkbox.onchange = directory.oninput = sync;
      sync();
      return getRule;
    };
    const reportLibraryUpdate = (res, label, defaultMessage) => {
      if (res?.regroupNeedsRescan) {
        toast(`${label}已更新，历史数据需要手动扫描一次以完成重新分组`);
      } else if (res?.regrouped) {
        const moved = Number(res.regroupMovedBooks || 0);
        toast(`${label}已更新并在本地完成重新分组${moved > 0 ? `（移动 ${moved} 册）` : ''}，无需重扫存储源`);
      } else {
        toast(defaultMessage);
      }
    };

    const renderLibCardHTML = (l, nested = false, layerRank = 0) => {
      const isUnion = l.providerType === 'union';
      const isSub = Boolean(l.unionParentId);
      const batchSubmitting = Boolean(state.extMetaBatchSubmitting);
      const sched = schedulesMap[l.id];
      const schedText = formatScheduleSummary(sched);
      const subChildren = isUnion ? (subsByUnion.get(l.id) || []) : [];
      const cardClass = nested ? 'lib-card lib-sub-card' : `lib-card${!l.enabled ? ' lib-card-hidden' : ''}`;
      const id = esc(l.id);
      const name = esc(l.name);
      const editLabel = isUnion ? '编辑层级' : '编辑';
      const editAttrs = isUnion ? `data-lib-edit-union="${id}"` : `data-lib-edit='${esc(JSON.stringify(l))}'`;
      const scheduleButton = `<button type="button" class="btn btn-sm" data-lib-schedule="${id}">定时任务</button>`;
      const editButton = `<button type="button" class="btn btn-sm" ${editAttrs}>${editLabel}</button>`;
      const hideAttrs = `data-lib-toggle-hide="${id}" data-lib-name="${name}"`;
      const deleteAttrs = `data-lib-del="${id}"`;
      return `
      <div class="${cardClass}" style="${!l.enabled && nested ? 'opacity:0.72;' : ''}">
        <div class="lib-card-row">
          <div class="lib-card-info">
            <div class="lib-card-title-row">
              <label class="lib-select-label"><input type="checkbox" data-lib-select="${id}" aria-label="选择书库 ${name}" ${l.enabled ? '' : 'disabled'}></label>
              ${nested ? `<span class="badge badge-accent">#${layerRank + 1}</span>` : ''}
              <strong style="font-size:${nested ? '14.5px' : '15.5px'};overflow-wrap:anywhere">${esc(l.name)}</strong>
              <span class="badge ${isUnion ? 'badge-accent' : ''}">${esc(providerLabel(l.providerType, l.webdavAccountName))}</span>
              ${oneshotBadges(l)}
              ${isSub && !nested ? `<span class="badge">子库 · 归属：${esc(l.unionParentName)} (#${Number(l.unionPriority || 0) + 1})</span>` : ''}
              ${!l.enabled ? `<span class="badge badge-warn">已隐藏</span>` : ''}
              ${schedText ? `<span class="badge badge-success" title="服务器本机时区：${esc(serverTZ || 'Local')}">⏰ ${esc(schedText)}</span>` : ''}
            </div>
            <div style="font-size:12px;color:var(--text-muted);margin-top:6px;overflow-wrap:anywhere;word-break:break-word">
              ${isUnion
                ? `叠加层级：${(l.unionLayers || []).map((ly, idx) => `#${idx + 1} ${esc(ly.memberLibraryName)} (${esc(providerLabel(ly.providerType, ly.webdavAccountName))})`).join(' → ') || '无'}`
                : `定位标识：<code>${esc(l.providerType === '115' ? `CID:${l.rootCid}` : l.rootPath || l.rootCid)}</code>`}
              · ${Number(l.seriesCount || 0).toLocaleString()} 系列 · ${Number(l.bookCount ?? l.booksCount ?? 0).toLocaleString()} 册 · ${fmtBytes(l.comicBytes)}
            </div>
            <div style="font-size:12px;color:var(--text-muted);margin-top:2px">
              ${isSub ? `<span>联合子库：不对前台书架与 Komga 单独暴露，扫库完成后自动刷新所属联合库 · </span>` : ''}
              ${!l.enabled ? `<span>已隐藏：保留全部数据与缓存，不参与前台书架、客户端与定时任务 · </span>` : ''}
              ${isUnion ? '最近合并' : '最近扫描'}：${esc(l.lastScanStatus || '从未')} ${l.lastScanCompletedAt ? `(${fmtTime(l.lastScanCompletedAt)})` : ''}
              ${l.lastScanError ? `<span style="color:var(--danger)"> · ${esc(l.lastScanError)}</span>` : ''}
            </div>
            ${!isSub ? `<div class="extmeta-chain-badges">
              ${chainBadgesHTML(l)}
              ${chainNeedsRematchForLib(l) ? '<span class="badge badge-warn">顺延链已变更 · 需全量重匹配</span>' : ''}
            </div>` : ''}
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px">
            ${!isSub ? `
              ${l.enabled ? `<details class="lib-more-menu">
                <summary class="btn btn-sm">刮削 ▾</summary>
                <div class="lib-more-panel">
                  ${scrapeModes.map(([mode, label]) => `<button type="button" class="btn btn-sm" data-lib-scrape="${id}" data-scrape-mode="${mode}" ${batchSubmitting ? 'disabled' : ''}>${label}</button>`).join('')}
                  ${onlineScrapeHTML('data-lib-scrape-online')}
                </div>
              </details>` : '<button type="button" class="btn btn-sm" disabled title="书库已隐藏，取消隐藏后可刮削">刮削 ▾</button>'}
              <button type="button" class="btn btn-sm" data-lib-chain-edit="${id}">顺延链</button>
            ` : ''}
            ${isSub ? `
              <button type="button" class="btn btn-sm" data-lib-scan="${id}" ${l.enabled ? '' : 'disabled'}>独立扫描</button>
              ${scheduleButton}
              ${editButton}
              <button type="button" class="btn btn-sm" disabled title="请先从所属联合库中移出后再删除">删除</button>
            ` : l.enabled ? `
              ${!isUnion ? `<button type="button" class="btn btn-sm" data-lib-scan="${id}">扫描</button>` : ''}
              ${scheduleButton}
              ${renderActionMenu('更多 ▾', `
                <div class="action-menu-group-label">批处理</div>
                ${actionMenuItem('提取首卷作为系列封面…', `data-lib-cover="${id}" data-provider="${esc(l.providerType)}"`)}
                ${actionMenuItem('提取归档卷封面', `data-lib-batch-covers="${id}" data-lib-name="${name}"`)}
                ${actionMenuItem('批量读取 ComicInfo', `data-lib-batch-comicinfo="${id}" data-lib-name="${name}"`)}
                <div class="action-menu-divider"></div>
                <div class="action-menu-group-label">书库管理</div>
                ${actionMenuItem(editLabel, editAttrs)}
                ${actionMenuItem('隐藏', `${hideAttrs} data-lib-next-enabled="false"`)}
                <div class="action-menu-divider"></div>
                ${actionMenuItem('删除', deleteAttrs, true)}
              `)}
            ` : `
              <button type="button" class="btn btn-sm" ${hideAttrs} data-lib-next-enabled="true">取消隐藏</button>
              ${editButton}
              <button type="button" class="btn btn-sm" ${deleteAttrs}>删除</button>
            `}
          </div>
        </div>
        ${isUnion && subChildren.length > 0 ? `
          <div class="lib-union-toggle-bar">
            <button type="button" class="lib-union-toggle-btn" data-union-toggle="${esc(l.id)}" data-sub-count="${subChildren.length}" aria-expanded="false">
              ▸ 展开物理子库（${subChildren.length}）
            </button>
            <span class="badge" data-union-selected="${id}" hidden></span>
          </div>` : ''}
      </div>`;
    };

    if (activeActionMenu && body.contains(activeActionMenu.trigger)) closeActionMenu();
    body.innerHTML = `
      <div class="card">
        <div class="section-head">
          <h3>已配置书库（${topLibs.length}${subLibCount > 0 ? ` · 含 ${subLibCount} 个联合子库` : ''}${hiddenLibCount > 0 ? ` · 已隐藏 ${hiddenLibCount}` : ''}）</h3>
        </div>
        ${rematchLibsCount ? `<div class="extmeta-warn-banner" role="status">
          <div class="extmeta-warn-banner-body"><strong>有 ${rematchLibsCount} 个书库的顺延链已变更</strong>，请通过书库卡片「刮削 ▾ → 全量重匹配」或多选后点击「全量重匹配」使新顺延链生效。</div>
        </div>` : ''}
        ${topLibs.length ? `
          <div class="lib-batch-bar" role="group" aria-label="批量操作已选书库">
            <div class="lib-batch-row">
              <div class="series-books-batch-actions">
                <span id="lib-batch-count" role="status">已选 0 个</span>
                <button type="button" class="btn btn-sm" id="lib-batch-select-all">全选</button>
                <button type="button" class="btn btn-sm" id="lib-batch-clear" disabled>清空选择</button>
                <button type="button" class="btn btn-sm" id="lib-batch-scan" aria-describedby="lib-batch-hint" disabled>批量扫描 (0)</button>
                ${scrapeModes.map(([mode, label]) => `<button type="button" class="btn btn-sm" data-lib-batch-scrape="${mode}" disabled>${label}</button>`).join('')}
                ${onlineScrapeHTML(`id="lib-batch-scrape-online" ${batchOnlineChecked ? 'checked' : ''}`)}
                <button type="button" class="btn btn-sm btn-primary lib-create-trigger" id="lib-create-open-btn">+ 新增书库</button>
              </div>
            </div>
            <div class="field-hint" id="lib-batch-hint">勾选书库后可批量扫描或刮削元数据。</div>
          </div>` : ''}
        ${topLibs.length === 0
          ? `<div class="empty-box lib-empty-box">
              <p style="margin:0 0 12px">暂无书库。点击下方按钮添加你的第一个本地 / SMB、115 网盘、WebDAV 或联合书库。</p>
              <button type="button" class="btn btn-primary" id="lib-create-open-btn">+ 新增书库</button>
            </div>`
          : `<div style="display:grid;gap:12px">
              ${topLibs.map((l) => {
                const isUnion = l.providerType === 'union';
                const subChildren = isUnion ? (subsByUnion.get(l.id) || []) : [];
                if (!isUnion || subChildren.length === 0) {
                  return renderLibCardHTML(l, false, 0);
                }
                return `
                <div class="lib-union-group">
                  ${renderLibCardHTML(l, false, 0)}
                  <div class="lib-sub-tree" data-union-children="${esc(l.id)}" hidden>
                    ${subChildren.map((sub, idx) => renderLibCardHTML(sub, true, idx)).join('')}
                  </div>
                </div>`;
              }).join('')}
            </div>`}
      </div>
    `;

    // Interactive union layer picker (shared by create modal & edit union modal)
    const renderUnionPicker = (containerEl, candidates, selectedIDs, onChange) => {
      if (!containerEl) return;
      const byID = new Map(candidates.map((c) => [c.id, c]));
      const ordered = [
        ...selectedIDs.filter((id) => byID.has(id)).map((id) => ({ lib: byID.get(id), checked: true })),
        ...candidates.filter((c) => !selectedIDs.includes(c.id)).map((c) => ({ lib: c, checked: false })),
      ];
      const activeIdx = (id) => selectedIDs.indexOf(id);
      containerEl.innerHTML = ordered.map(({ lib, checked }) => {
        const idx = activeIdx(lib.id);
        return `
          <div class="union-layer-item">
            <label class="check-row" style="margin:0;flex:1;min-width:0">
              <input type="checkbox" data-upick-id="${esc(lib.id)}" ${checked ? 'checked' : ''}>
              <span>${checked ? `<strong>#${idx + 1}</strong> ` : ''}${esc(lib.name)}</span>
              <span class="badge">${esc(providerLabel(lib.providerType, lib.webdavAccountName))}</span>
              ${oneshotBadges(lib, true)}
            </label>
            ${checked ? `
              <div style="display:flex;gap:4px">
                <button type="button" class="btn btn-sm" data-upick-move="${esc(lib.id)}" data-dir="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
                <button type="button" class="btn btn-sm" data-upick-move="${esc(lib.id)}" data-dir="1" ${idx === selectedIDs.length - 1 ? 'disabled' : ''}>↓</button>
              </div>` : ''}
          </div>`;
      }).join('');
      containerEl.querySelectorAll('input[data-upick-id]').forEach((cb) => {
        cb.onchange = () => {
          const id = cb.getAttribute('data-upick-id');
          let next = selectedIDs.slice();
          if (cb.checked) {
            if (!next.includes(id)) next.push(id);
          } else {
            next = next.filter((x) => x !== id);
          }
          onChange(next);
        };
      });
      containerEl.querySelectorAll('button[data-upick-move]').forEach((btn) => {
        btn.onclick = () => {
          const id = btn.getAttribute('data-upick-move');
          const dir = Number(btn.getAttribute('data-dir'));
          const idx = selectedIDs.indexOf(id);
          const swap = idx + dir;
          if (idx < 0 || swap < 0 || swap >= selectedIDs.length) return;
          const next = selectedIDs.slice();
          [next[idx], next[swap]] = [next[swap], next[idx]];
          onChange(next);
        };
      });
    };

    const openCreateLibraryModal = () => {
      let newUnionSelected = [];
      openModal({
        title: '新增书库',
        maxWidth: '640px',
        bodyHTML: `
          <div class="grid-2">
            <div class="field">
              <label for="nl-provider">存储源类型</label>
              <select id="nl-provider">
                <option value="115">115 网盘目录</option>
                <option value="local">服务器本地 / SMB 挂载目录</option>
                <option value="webdav">WebDAV 远程目录（CloudDrive2 / OpenList / NAS）</option>
                <option value="union">联合库（多物理库按优先级分层叠加）</option>
              </select>
            </div>
            <div class="field">
              <label for="nl-name">书库显示名称</label>
              <input type="text" id="nl-name" placeholder="例如：日漫连载 / 本地珍藏 / 漫画联合库">
            </div>
          </div>

          <div id="nl-115-box">
            <div class="field">
              <div class="field-label-row">
                <label for="nl-cid">115 目录 CID</label>
                <button type="button" class="btn btn-sm" id="nl-browse-115">浏览 115 文件夹</button>
              </div>
              <input type="text" id="nl-cid" placeholder="输入 115 文件夹 CID 或点击上方浏览选择">
            </div>
          </div>

          <div id="nl-local-box" style="display:none">
            <div class="field">
              <div class="field-label-row">
                <label for="nl-local-path">服务器本地或 SMB 挂载绝对路径</label>
                <button type="button" class="btn btn-sm" id="nl-browse-local">浏览目录</button>
              </div>
              <input type="text" id="nl-local-path" placeholder="例如：/share/manga、/mnt/smb/comics 或 Z:\\Manga">
            </div>
          </div>

          <div id="nl-webdav-box" style="display:none">
            <div class="grid-2">
              <div class="field">
                <label for="nl-wd-account">选择 WebDAV 账号</label>
                <select id="nl-wd-account">
                  ${(webdavs || []).map((w) => `<option value="${esc(w.id)}">${esc(w.name)} (${esc(w.baseUrl)})</option>`).join('') || '<option value="">请先在「存储源」中添加 WebDAV 账号</option>'}
                </select>
              </div>
              <div class="field">
                <div class="field-label-row">
                  <label for="nl-wd-path">WebDAV 子目录路径</label>
                  <button type="button" class="btn btn-sm" id="nl-browse-wd">浏览远程目录</button>
                </div>
                <input type="text" id="nl-wd-path" value="/" placeholder="/comics">
              </div>
            </div>
          </div>

          <div id="nl-union-box" style="display:none;margin-bottom:12px">
            <div class="field" style="margin-bottom:6px">
              <label>选择要纳入的物理书库并调整层优先级（#1 优先级最高，同名文件上层覆盖下层，读取失败自动回退下层）</label>
              <p style="margin:4px 0 8px;font-size:12px;color:var(--text-secondary)">
                物理库纳入联合库后自动成为子库（对前台书架与 Komga 隐藏，保留后台独立扫描）。所选物理子库的 One-Shots 模式与单篇目录名必须一致。
              </p>
              ${eligibleForNewUnion.length === 0
                ? `<div class="empty-box" style="padding:12px">暂无可纳入联合库的空闲物理书库，请先添加物理书库。</div>`
                : `<div id="nl-union-picker" class="union-layer-list"></div>
                   <p id="nl-union-rule-warning" class="union-rule-warning" role="alert" hidden></p>`}
            </div>
          </div>

          <div id="nl-browser-drawer" style="display:none;margin-bottom:14px"></div>

          <div id="nl-oneshots-dir-wrap" class="field" style="margin-bottom:12px">
            <div class="field-label-row">
              <label for="nl-oneshots-dir">单篇目录名 (oneshotsDirectory，可选)</label>
              <button type="button" class="btn btn-sm" id="nl-oneshots-fill">填入 _oneshots</button>
            </div>
            <input type="text" id="nl-oneshots-dir" placeholder="留空表示不启用；例如：_oneshots">
            <div class="field-hint" id="nl-oneshots-dir-hint">普通连载库中位于该子目录下的漫画文件将自动独立识别为单篇 (One-shot)。</div>
          </div>

          <label class="check-row" id="nl-oneshot-wrap">
            <input type="checkbox" id="nl-oneshot">
            <span>单本漫画库（One-Shots 模式：每个压缩包独立成为一部作品）</span>
          </label>
        `,
        footHTML: `<button type="button" class="btn btn-primary" id="nl-create-btn">创建书库</button>`,
        onMount: () => {
          const checkNewUnionRules = () => {
            const warning = document.getElementById('nl-union-rule-warning');
            const rules = newUnionSelected.map((id) => oneshotRule(libByID.get(id)));
            const mismatch = rules.some((rule) => !sameOneshotRule(rule, rules[0]));
            if (warning) {
              warning.textContent = mismatch ? '所选物理子库的 One-Shots 模式与单篇目录名必须一致，请调整成员选择。' : '';
              warning.hidden = !mismatch;
            }
            return !mismatch;
          };

          const refreshNewUnionPicker = () => {
            renderUnionPicker(document.getElementById('nl-union-picker'), eligibleForNewUnion, newUnionSelected, (next) => {
              newUnionSelected = next;
              refreshNewUnionPicker();
            });
            checkNewUnionRules();
          };
          refreshNewUnionPicker();

          const provSel = document.getElementById('nl-provider');
          provSel.onchange = () => {
            const v = provSel.value;
            document.getElementById('nl-115-box').style.display = v === '115' ? '' : 'none';
            document.getElementById('nl-local-box').style.display = v === 'local' ? '' : 'none';
            document.getElementById('nl-webdav-box').style.display = v === 'webdav' ? '' : 'none';
            document.getElementById('nl-union-box').style.display = v === 'union' ? '' : 'none';
            document.getElementById('nl-oneshot-wrap').style.display = v === 'union' ? 'none' : '';
            const oneshotsDirWrap = document.getElementById('nl-oneshots-dir-wrap');
            if (oneshotsDirWrap) oneshotsDirWrap.style.display = v === 'union' ? 'none' : '';
            const drawer = document.getElementById('nl-browser-drawer');
            if (drawer) {
              drawer._browseSeq = (Number(drawer._browseSeq) || 0) + 1;
              drawer.style.display = 'none';
              drawer.innerHTML = '';
            }
          };

          const nlOneshotsFill = document.getElementById('nl-oneshots-fill');
          const nlOneshotsInput = document.getElementById('nl-oneshots-dir');
          const nlOneshotsHint = document.getElementById('nl-oneshots-dir-hint');
          const nlOneshotCb = document.getElementById('nl-oneshot');
          if (nlOneshotsFill && nlOneshotsInput) {
            nlOneshotsFill.onclick = () => {
              nlOneshotsInput.value = '_oneshots';
            };
          }
          if (nlOneshotCb && nlOneshotsHint) {
            nlOneshotCb.onchange = () => {
              nlOneshotsHint.textContent = nlOneshotCb.checked
                ? '已勾选全库单篇（One-Shots）模式：全库所有压缩包已作为单篇处理，此处可留空。'
                : '普通连载库中位于该子目录下的漫画文件将自动独立识别为单篇 (One-shot)。';
            };
          }

          document.getElementById('nl-browse-115').onclick = () => browse115Drawer('0', [{ cid: '0', name: '115 根目录' }]);
          const localPath = document.getElementById('nl-local-path');
          const browseLocal = document.getElementById('nl-browse-local');
          if (navigator.userAgent.includes('FK115Android/')) {
            localPath.readOnly = true;
            localPath.placeholder = '使用 Android 系统选择器授予目录读取权限';
            const picker = document.createElement('a');
            picker.className = browseLocal.className;
            picker.style.cssText = browseLocal.style.cssText;
            picker.href = '/__android/pick-folder';
            picker.textContent = '选择手机目录';
            browseLocal.replaceWith(picker);
          } else {
            browseLocal.onclick = () => browseLocalDrawer(localPath.value.trim() || '/');
          }
          document.getElementById('nl-browse-wd').onclick = () => {
            const acc = document.getElementById('nl-wd-account').value;
            if (!acc) { toast('请先选择 WebDAV 账号', 'error'); return; }
            browseWebDAVDrawer(acc, document.getElementById('nl-wd-path').value.trim() || '/');
          };

          const createBtn = document.getElementById('nl-create-btn');
          createBtn.onclick = async (ev) => {
            const btn = (ev && ev.currentTarget) || createBtn;
            if (btn.disabled) return;
            const providerType = provSel.value;
            const name = document.getElementById('nl-name').value.trim();
            const oneShot = document.getElementById('nl-oneshot').checked;
            if (!name) { toast('请输入书库名称', 'error'); return; }
            const payload = { name, providerType, oneShot, enabled: true };
            if (providerType !== 'union') {
              payload.oneshotsDirectory = (document.getElementById('nl-oneshots-dir')?.value || '').trim();
            }
            if (providerType === '115') payload.rootCid = document.getElementById('nl-cid').value.trim();
            else if (providerType === 'local') payload.rootPath = document.getElementById('nl-local-path').value.trim();
            else if (providerType === 'webdav') {
              payload.webdavAccountId = document.getElementById('nl-wd-account').value;
              payload.rootPath = document.getElementById('nl-wd-path').value.trim() || '/';
            } else if (providerType === 'union') {
              if (newUnionSelected.length === 0) { toast('请至少选择一个物理书库加入联合库', 'error'); return; }
              if (!checkNewUnionRules()) return;
              Object.assign(payload, oneshotRule(libByID.get(newUnionSelected[0])));
              payload.memberLibraryIds = newUnionSelected;
            }
            const origText = btn.textContent;
            btn.disabled = true;
            btn.textContent = providerType === 'union' ? '创建并合并中…' : '创建中…';
            try {
              const res = await api('/admin/api/libraries', { method: 'POST', body: payload });
              state.libraries = [];
              if (providerType === 'union' && res && res.stats) {
                toast(`联合库已创建并完成合并（${res.stats.seriesCount} 部 / ${res.stats.booksCount} 册）`);
              } else {
                toast('书库已创建');
              }
              closeModal();
              renderAdminLibraries(body);
            } catch (err) {
              btn.disabled = false;
              btn.textContent = origText;
              toast(err.message, 'error');
            }
          };
        },
      });
    };

    const openCreateBtn = document.getElementById('lib-create-open-btn');
    if (openCreateBtn) openCreateBtn.onclick = openCreateLibraryModal;

    body.querySelectorAll('button[data-union-toggle]').forEach((btn) => {
      btn.onclick = () => {
        const unionID = btn.getAttribute('data-union-toggle');
        const subCount = btn.getAttribute('data-sub-count') || '0';
        const tree = body.querySelector(`[data-union-children="${CSS.escape(unionID)}"]`);
        if (!tree) return;
        const expanded = tree.hasAttribute('hidden');
        if (expanded) {
          tree.removeAttribute('hidden');
        } else {
          tree.setAttribute('hidden', '');
        }
        btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        btn.textContent = expanded ? `▾ 收起物理子库（${subCount}）` : `▸ 展开物理子库（${subCount}）`;
      };
    });

    body.querySelectorAll('button[data-lib-schedule]').forEach((btn) => {
      btn.onclick = () => {
        const libID = btn.getAttribute('data-lib-schedule');
        const lib = allLibs.find((x) => x.id === libID);
        if (!lib) return;
        const existing = schedulesMap[libID] || {
          libraryId: libID,
          enabled: false,
          frequency: 'daily',
          weekday: 0,
          timeOfDay: '03:00',
          scanMemberLibraryIds: [],
          autoBangumi: true,
          autoCoverLimit: 0,
        };
        const isUnion = lib.providerType === 'union';
        const isSub = Boolean(lib.unionParentId);
        const allowUnlimitedCover = lib.providerType === 'local' || isUnion;
        openModal({
          title: `定时任务 · ${lib.name}`,
          maxWidth: '520px',
          bodyHTML: `
            <p style="margin:0 0 12px;font-size:12.5px;color:var(--text-muted)">
              按服务器本机时区（${esc(serverTZ || 'Local')}）触发。${isSub ? '该库为联合库子库：定时扫库成功后自动刷新所属联合库。' : '若未准备可用的离线元数据索引库，将自动跳过元数据刮削与补封面；任一扫库失败则中止后续步骤。'}
            </p>
            <div class="field">
              <label class="check-row"><input type="checkbox" id="sch-enabled" ${existing.enabled ? 'checked' : ''}><span>启用定时任务</span></label>
            </div>
            <div class="grid-2">
              <div class="field">
                <label>执行频率</label>
                <select id="sch-freq">
                  <option value="daily" ${existing.frequency !== 'weekly' ? 'selected' : ''}>每日固定时间</option>
                  <option value="weekly" ${existing.frequency === 'weekly' ? 'selected' : ''}>每周固定时间</option>
                </select>
              </div>
              <div class="field">
                <label>触发时间（24 小时制）</label>
                <input type="time" id="sch-time" value="${esc(existing.timeOfDay || '03:00')}" required>
              </div>
            </div>
            <div class="field" id="sch-weekday-wrap" style="${existing.frequency === 'weekly' ? '' : 'display:none'}">
              <label>每周触发星期</label>
              <select id="sch-weekday">
                ${WEEKDAY_NAMES.map((name, idx) => `<option value="${idx}" ${Number(existing.weekday) === idx ? 'selected' : ''}>${name}</option>`).join('')}
              </select>
            </div>
            ${isUnion ? `
              <div class="field">
                <label>定时触发前需要扫描的子库（可只勾选最上层本地/SMB 库）</label>
                <div class="union-layer-list">
                  ${(lib.unionLayers || []).map((ly, idx) => `
                    <label class="union-layer-item" style="cursor:pointer;justify-content:flex-start">
                      <input type="checkbox" class="sch-member-cb" value="${esc(ly.memberLibraryId)}" ${(existing.scanMemberLibraryIds || []).includes(ly.memberLibraryId) ? 'checked' : ''}>
                      <span><strong>#${idx + 1}</strong> ${esc(ly.memberLibraryName)}</span>
                      <span class="badge">${esc(providerLabel(ly.providerType, ly.webdavAccountName))}</span>
                    </label>`).join('')}
                </div>
              </div>` : ''}
            ${!isSub ? `
              <div class="field">
                <label class="check-row"><input type="checkbox" id="sch-bgm" ${existing.autoBangumi !== false ? 'checked' : ''}><span>扫库成功后自动执行元数据刮削（增量匹配新作品）</span></label>
              </div>
              <div class="field">
                <label>未匹配元数据且缺封面作品的自动补封面上限（默认 0 = 不自动补封面）</label>
                <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
                  <input type="number" id="sch-cover-limit" min="0" max="10000" value="${existing.autoCoverLimit < 0 ? 0 : Number(existing.autoCoverLimit || 0)}" style="max-width:140px" ${existing.autoCoverLimit === -1 ? 'disabled' : ''}>
                  ${allowUnlimitedCover ? `<label class="check-row" style="margin:0"><input type="checkbox" id="sch-cover-unlimited" ${existing.autoCoverLimit === -1 ? 'checked' : ''}><span>不限数量</span></label>` : ''}
                </div>
              </div>` : ''}
          `,
          footHTML: `
            ${!isSub ? '<button type="button" class="btn" id="sch-run">手动运行</button>' : ''}
            <button type="button" class="btn btn-primary" id="sch-save">保存定时配置</button>`,
          onMount: (modalBody) => {
            const freqSel = document.getElementById('sch-freq');
            const wdWrap = document.getElementById('sch-weekday-wrap');
            const enabled = document.getElementById('sch-enabled');
            const weekday = document.getElementById('sch-weekday');
            const time = document.getElementById('sch-time');
            freqSel.onchange = () => { wdWrap.style.display = freqSel.value === 'weekly' ? '' : 'none'; };
            const unlim = document.getElementById('sch-cover-unlimited');
            const limInput = document.getElementById('sch-cover-limit');
            const autoBangumi = document.getElementById('sch-bgm');
            const members = Array.from(modalBody.querySelectorAll('.sch-member-cb'));
            const saveBtn = document.getElementById('sch-save');
            const runBtn = document.getElementById('sch-run');
            const uid = state.auth?.userId;
            const isCurrent = () => saveBtn.isConnected && state.auth?.userId === uid;
            const headers = uid ? { 'X-FK115-User-Id': uid } : undefined;
            if (unlim) unlim.onchange = () => { limInput.disabled = unlim.checked; };
            const readSchedule = () => ({
              enabled: enabled.checked,
              frequency: freqSel.value,
              weekday: Number(weekday.value || 0),
              timeOfDay: time.value,
              scanMemberLibraryIds: members.filter((el) => el.checked).map((el) => el.value),
              autoBangumi: Boolean(autoBangumi?.checked),
              autoCoverLimit: unlim?.checked ? -1 : Number(limInput?.value || 0),
            });
            let savedSchedule = JSON.stringify(readSchedule());
            const submitSchedule = async (run) => {
              if (saveBtn.disabled || !isCurrent()) return;
              if (!time.reportValidity() || (limInput && !limInput.reportValidity())) return;
              const schedule = readSchedule();
              const snapshot = JSON.stringify(schedule);
              saveBtn.disabled = true;
              if (runBtn) runBtn.disabled = true;
              try {
                if (!run || snapshot !== savedSchedule) {
                  const saved = await api(`/admin/api/libraries/${encodeURIComponent(libID)}/schedule`, {
                    method: 'PUT', body: schedule, headers,
                  });
                  if (!isCurrent()) return;
                  schedulesMap[libID] = saved;
                  savedSchedule = snapshot;
                  toast('定时任务配置已保存');
                }
                if (run) {
                  await api('/admin/api/pipelines', { method: 'POST', body: { libraryId: libID }, headers });
                  if (!isCurrent()) return;
                  toast('任务已启动');
                  closeModal();
                  navigate('/admin?tab=jobs&section=pipelines');
                } else {
                  closeModal();
                  renderAdminLibraries(body);
                }
              } catch (err) {
                if (isCurrent()) toast(err.message, 'error');
              } finally {
                saveBtn.disabled = false;
                if (runBtn) runBtn.disabled = false;
              }
            };
            saveBtn.onclick = () => submitSchedule(false);
            if (runBtn) runBtn.onclick = () => submitSchedule(true);
          },
        });
      };
    });

    body.querySelectorAll('button[data-lib-edit-union]').forEach((btn) => {
      btn.onclick = () => {
        const libID = btn.getAttribute('data-lib-edit-union');
        const lib = allLibs.find((x) => x.id === libID);
        if (!lib) return;
        const candidates = allLibs.filter((x) => x.providerType !== 'union' && (!x.unionParentId || x.unionParentId === libID));
        let selected = (lib.unionLayers || []).map((ly) => ly.memberLibraryId);
        const originalRule = oneshotRule(lib);
        const rules = selected.map((id) => oneshotRule(libByID.get(id)));
        const mixedRules = rules.some((rule) => !sameOneshotRule(rule, rules[0]));
        openModal({
          title: `编辑联合库 · ${lib.name}`,
          maxWidth: '520px',
          bodyHTML: `
            <div class="field"><label>联合库名称</label><input type="text" id="eu-name" value="${esc(lib.name)}"></div>
            <div class="field"><label class="check-row"><input type="checkbox" id="eu-hidden" ${!lib.enabled ? 'checked' : ''}><span>隐藏此联合库</span></label></div>
            ${oneshotFields('eu', lib)}
            ${mixedRules ? '<div class="field"><label class="check-row"><input type="checkbox" id="eu-unify-rule">将以上 One-shot 规则应用到全部成员</label></div>' : ''}
            <div class="field">
              <label>成员物理库与层优先级（#1 最高；移出后原物理库自动恢复独立显示）</label>
              <div id="eu-picker" class="union-layer-list"></div>
            </div>
          `,
          footHTML: `<button type="button" class="btn btn-primary" id="eu-save">保存并重新合并</button>`,
          onMount: () => {
            const paint = () => renderUnionPicker(document.getElementById('eu-picker'), candidates, selected, (next) => {
              selected = next;
              paint();
            });
            paint();
            const saveBtn = document.getElementById('eu-save');
            const defaultLabel = '保存并重新合并';
            const getRule = bindOneshotFields('eu', lib, saveBtn, defaultLabel);
            saveBtn.onclick = async () => {
              if (saveBtn.disabled) return;
              if (selected.length === 0) { toast('联合库至少需要保留一个物理子库', 'error'); return; }
              const origText = saveBtn.textContent;
              saveBtn.disabled = true;
              saveBtn.textContent = origText === defaultLabel ? '保存并合并中…' : '正在重新分组…';
              try {
                const rule = getRule();
                const applyRule = !sameOneshotFields(originalRule, rule) || document.getElementById('eu-unify-rule')?.checked;
                const res = await api(`/admin/api/libraries/${encodeURIComponent(libID)}`, {
                  method: 'PUT',
                  body: {
                    name: document.getElementById('eu-name').value.trim(),
                    enabled: !document.getElementById('eu-hidden').checked,
                    memberLibraryIds: selected,
                    ...(applyRule ? rule : {}),
                  },
                });
                state.libraries = [];
                reportLibraryUpdate(res, '联合库', '联合库已更新并完成重新合并');
                closeModal();
                renderAdminLibraries(body);
              } catch (err) {
                saveBtn.disabled = false;
                saveBtn.textContent = origText;
                toast(err.message, 'error');
              }
            };
          },
        });
      };
    });

    body.querySelectorAll('button[data-lib-toggle-hide]').forEach((btn) => {
      btn.onclick = async () => {
        const libID = btn.getAttribute('data-lib-toggle-hide');
        const libName = btn.getAttribute('data-lib-name') || '';
        const nextEnabled = btn.getAttribute('data-lib-next-enabled') === 'true';
        btn.disabled = true;
        try {
          await api(`/admin/api/libraries/${encodeURIComponent(libID)}`, {
            method: 'PUT',
            body: { enabled: nextEnabled },
          });
          state.libraries = [];
          toast(nextEnabled
            ? `已恢复显示书库「${libName}」`
            : `已隐藏书库「${libName}」（数据完整保留，相关运行中任务已自动中止）`);
          renderAdminLibraries(body);
        } catch (err) {
          btn.disabled = false;
          toast(err.message, 'error');
        }
      };
    });

    const scannable = (lib) => lib.providerType !== 'union';
    body.querySelectorAll('button[data-lib-scan]').forEach((btn) => {
      btn.onclick = async () => {
        const lib = libByID.get(btn.getAttribute('data-lib-scan'));
        const userId = state.auth?.userId;
        if (!lib?.enabled || !scannable(lib) || btn.disabled || !userId) return;
        const headers = { 'X-FK115-User-Id': userId };
        const active = () => btn.isConnected && state.auth?.userId === userId;
        btn.disabled = true;
        try {
          await api('/admin/api/scans', { method: 'POST', headers, body: { libraryId: lib.id } });
          if (!active()) return;
          toast('扫描任务已启动');
          navigate('/admin?tab=jobs&section=scans');
        } catch (err) {
          if (active()) toast(err.message, 'error');
        } finally {
          btn.disabled = false;
        }
      };
    });
    const refreshUnion = (id, headers) => api(`/admin/api/libraries/${encodeURIComponent(id)}/union-refresh`, { method: 'POST', headers });
    const batchScan = document.getElementById('lib-batch-scan');
    const batchScrapeButtons = Array.from(body.querySelectorAll('button[data-lib-batch-scrape]'));
    const libraryScrapeButtons = Array.from(body.querySelectorAll('button[data-lib-scrape]'));
    const batchOnline = document.getElementById('lib-batch-scrape-online');
    const batchSelectAll = document.getElementById('lib-batch-select-all');
    const batchClear = document.getElementById('lib-batch-clear');
    const batchCount = document.getElementById('lib-batch-count');
    const batchHint = document.getElementById('lib-batch-hint');
    const libraryBoxes = Array.from(body.querySelectorAll('input[data-lib-select]'));
    const memberBadges = Array.from(body.querySelectorAll('[data-union-selected]'));
    let scanning = false;
    const selectedLibraries = () => Array.from(selectedLibIds, (id) => libByID.get(id)).filter((lib) => lib.enabled);
    const selectedTopLevelIDs = () => selectedLibraries().filter((lib) => !lib.unionParentId).map((lib) => lib.id);
    const syncLibBatch = () => {
      if (!batchScan) return;
      const selected = selectedLibraries();
      const scrapeCount = selectedTopLevelIDs().length;
      batchCount.textContent = `已选 ${selected.length} 个`;
      batchScan.textContent = `批量扫描 (${selected.length})`;
      const busy = scanning || Boolean(state.extMetaBatchSubmitting);
      batchScan.disabled = busy || selected.length === 0;
      batchScrapeButtons.forEach((btn) => { btn.disabled = busy || scrapeCount === 0; });
      libraryScrapeButtons.forEach((btn) => { btn.disabled = busy; });
      if (batchOnline) batchOnline.disabled = busy || scrapeCount === 0;
      batchSelectAll.disabled = busy || selected.length === enabledLibs.length;
      batchClear.disabled = busy || selected.length === 0;
      libraryBoxes.forEach((box) => {
        const id = box.getAttribute('data-lib-select');
        box.checked = selectedLibIds.has(id);
        box.disabled = busy || !libByID.get(id).enabled;
      });
      if (!selected.length) batchHint.textContent = '勾选书库后可批量扫描或刮削元数据。';
      else if (!scrapeCount) batchHint.textContent = '请选择联合库或独立物理库以刮削。';
      else batchHint.textContent = selected.some((lib) => lib.unionParentId)
        ? '刮削仅提交已选的顶层书库，物理子库可单独扫描。'
        : '';

      memberBadges.forEach((badge) => {
        const children = subsByUnion.get(badge.getAttribute('data-union-selected'));
        const count = children.filter((lib) => selectedLibIds.has(lib.id)).length;
        badge.hidden = count === 0;
        badge.textContent = count ? `已选 ${count} 个子库` : '';
      });
    };
    libraryBoxes.forEach((box) => {
      box.onchange = () => {
        if (box.disabled) return;
        const id = box.getAttribute('data-lib-select');
        if (box.checked) selectedLibIds.add(id);
        else selectedLibIds.delete(id);
        syncLibBatch();
      };
    });
    if (batchSelectAll) batchSelectAll.onclick = () => {
      if (batchSelectAll.disabled) return;
      enabledLibs.forEach((lib) => selectedLibIds.add(lib.id));
      syncLibBatch();
    };
    if (batchClear) batchClear.onclick = () => {
      if (batchClear.disabled) return;
      selectedLibIds.clear();
      syncLibBatch();
    };
    if (batchScan) batchScan.onclick = async () => {
      const userId = state.auth?.userId;
      if (batchScan.disabled || !userId) return;
      const libraries = selectedLibraries();
      const headers = { 'X-FK115-User-Id': userId };
      const active = () => batchScan.isConnected && state.auth?.userId === userId;
      scanning = true;
      syncLibBatch();
      try {
        const physicalIDs = libraries.filter(scannable).map((lib) => lib.id);
        const batch = physicalIDs.length
          ? await api('/admin/api/scans', { method: 'POST', headers, body: { libraryIds: physicalIDs } })
          : {};
        const { started = 0, alreadyQueued = 0 } = batch;
        let failed = batch.failed ?? 0;
        let refreshed = 0;
        for (const lib of libraries.filter((item) => !scannable(item))) {
          if (!active()) return;
          try {
            await refreshUnion(lib.id, headers);
            refreshed += 1;
          } catch (_) {
            failed += 1;
          }
        }
        if (!active()) return;
        if (started || alreadyQueued) {
          const unions = refreshed ? `，已刷新 ${refreshed} 个联合库合并视图` : '';
          toast(`已提交 ${started} 个书库扫描，已在队列或运行 ${alreadyQueued} 个${unions}，失败 ${failed} 个`, failed ? 'error' : 'ok');
          navigate('/admin?tab=jobs&section=scans');
        } else if (refreshed) {
          toast(`已刷新 ${refreshed} 个联合库合并视图${failed ? `，失败 ${failed} 个` : ''}`, failed ? 'error' : 'ok');
          await renderAdminLibraries(body);
        } else {
          toast(`批量扫描失败 ${failed} 个`, 'error');
        }
      } catch (err) {
        if (active() && err.code !== 'USER_CONTEXT_MISMATCH') toast(err.message, 'error');
      } finally {
        scanning = false;
        syncLibBatch();
      }
    };

    const triggerLibScrape = async (btn, libraryIds, mode, allowOnline, libraryId) => {
      const userId = state.auth?.userId;
      if (!userId || !libraryIds.length || btn.disabled || state.extMetaBatchSubmitting) return;
      const active = () => body.isConnected && state.auth?.userId === userId;
      state.extMetaBatchSubmitting = true;
      syncLibBatch();
      try {
        if (mode === 'force' && !(await confirmModal(
          `按当前顺延链重新匹配所选 ${libraryIds.length} 个书库的全部作品？手动绑定与锁定字段将保留。`,
          { title: '全量重匹配', confirmText: '开始全量重匹配' },
        ))) return;
        if (!active()) return;
        await api('/admin/api/metadata/scrape', {
          method: 'POST',
          headers: { 'X-FK115-User-Id': userId },
          body: { libraryIds, ...(libraryId ? { libraryId } : {}), mode, allowOnline },
        });
        if (active()) {
          toast(`已启动 ${libraryIds.length} 个书库的元数据刮削`);
          navigate('/admin?tab=jobs&section=scrapes');
        }
      } catch (err) {
        if (active()) toast(err.message, 'error');
      } finally {
        state.extMetaBatchSubmitting = false;
        body.syncLibraryBatch?.();
      }
    };
    batchScrapeButtons.forEach((btn) => {
      btn.onclick = () => triggerLibScrape(btn, selectedTopLevelIDs(), btn.getAttribute('data-lib-batch-scrape'), Boolean(batchOnline?.checked));
    });
    libraryScrapeButtons.forEach((btn) => {
      const id = btn.getAttribute('data-lib-scrape');
      btn.onclick = () => triggerLibScrape(btn, [id], btn.getAttribute('data-scrape-mode'),
        Boolean(hasOnlineCapable && btn.closest('details')?.querySelector('[data-lib-scrape-online]')?.checked), id);
    });
    body.querySelectorAll('button[data-lib-chain-edit]').forEach((btn) => {
      const id = btn.getAttribute('data-lib-chain-edit');
      btn.onclick = () => openLibraryChainModal(libByID.get(id), chainCandidates, libraryChains[id], () => renderAdminLibraries(body));
    });
    body.syncLibraryBatch = syncLibBatch;
    syncLibBatch();
    body.querySelectorAll('button[data-lib-cover]').forEach((btn) => {
      btn.onclick = () => {
        const local = btn.dataset.provider === 'local';
        openModal({
          title: '提取首卷作为系列封面',
          maxWidth: '520px',
          bodyHTML: `<p style="margin:0 0 12px;font-size:13px;color:var(--text-secondary);line-height:1.6">显式读取系列首卷归档第 1 页生成系列缩略图，默认跳过已有数据库封面或缓存的系列；不改变元数据绑定或封面显示偏好。</p>
            <label class="check-row"><input id="cover-unbound" type="checkbox" checked><span>仅提取未匹配元数据且缺有效封面的系列（跳过已有数据库封面或缓存）</span></label>
            <label class="check-row"><input id="cover-all" type="checkbox" ${local ? 'checked' : ''}><span>全库处理</span></label>
            <div class="field"><label for="cover-limit">最多处理最近更新的系列数</label>
              <input id="cover-limit" type="number" min="1" max="10000" value="${local ? 50 : 5}" ${local ? 'disabled' : ''}></div>`,
          footHTML: '<button type="button" class="btn btn-primary" id="cover-start">开始提取</button>',
          onMount: () => {
            const all = document.getElementById('cover-all');
            const limit = document.getElementById('cover-limit');
            const start = document.getElementById('cover-start');
            all.onchange = () => { limit.disabled = all.checked; };
            all.onchange();
            start.onclick = async () => {
              if (start.disabled) return;
              if (!all.checked && (!limit.value || !limit.checkValidity())) {
                limit.reportValidity();
                return;
              }
              if (all.checked) {
                const confirmed = await confirmModal('确认处理全库？远程库可能产生网络流量，任务可在后台取消。', {
                  title: '确认全库提取首卷封面',
                  confirmText: '开始全库提取',
                });
                if (!confirmed || !start.isConnected || start.disabled) return;
              }
              start.disabled = true;
              try {
                await api('/admin/api/cover-jobs', { method: 'POST', body: {
                  libraryId: btn.dataset.libCover,
                  missingUnbound: document.getElementById('cover-unbound').checked,
                  all: all.checked,
                  limit: all.checked ? 0 : Number(limit.value),
                } });
                toast('首卷封面提取任务已启动');
                navigate('/admin?tab=jobs&section=covers');
              } catch (err) { start.disabled = false; toast(err.message, 'error'); }
            };
          },
        });
      };
    });
    body.querySelectorAll('button[data-lib-batch-covers]').forEach((btn) => {
      btn.onclick = () => openBatchMaintModal({
        operation: 'batch_book_covers',
        targetType: 'library',
        targetId: btn.getAttribute('data-lib-batch-covers'),
        targetName: btn.getAttribute('data-lib-name') || '书库',
        onStarted: () => navigate('/admin?tab=jobs&section=covers'),
      });
    });
    body.querySelectorAll('button[data-lib-batch-comicinfo]').forEach((btn) => {
      btn.onclick = () => openBatchMaintModal({
        operation: 'batch_comicinfo',
        targetType: 'library',
        targetId: btn.getAttribute('data-lib-batch-comicinfo'),
        targetName: btn.getAttribute('data-lib-name') || '书库',
        onStarted: () => navigate('/admin?tab=jobs&section=maint'),
      });
    });
    body.querySelectorAll('button[data-lib-edit]').forEach((btn) => {
      btn.onclick = () => {
        const l = JSON.parse(btn.getAttribute('data-lib-edit'));
        openModal({
          title: `编辑书库 · ${l.name}`,
          maxWidth: '480px',
          bodyHTML: `
            <div class="field"><label>书库名称</label><input type="text" id="el-name" value="${esc(l.name)}"></div>
            <div class="field"><label class="check-row"><input type="checkbox" id="el-hidden" ${!l.enabled ? 'checked' : ''}><span>隐藏此书库（保留全部数据，不参与展示、客户端、扫描与刮削等其余操作）</span></label></div>
            ${oneshotFields('el', l)}
          `,
          footHTML: `<button type="button" class="btn btn-primary" id="el-save">保存</button>`,
          onMount: () => {
            const save = document.getElementById('el-save');
            const getRule = bindOneshotFields('el', l, save, '保存');
            save.onclick = async () => {
              if (save.disabled) return;
              const origText = save.textContent;
              save.disabled = true;
              save.textContent = origText === '保存' ? '保存中…' : '正在重新分组…';
              try {
                const res = await api(`/admin/api/libraries/${encodeURIComponent(l.id)}`, {
                  method: 'PUT',
                  body: {
                    name: document.getElementById('el-name').value.trim(),
                    enabled: !document.getElementById('el-hidden').checked,
                    ...(!l.unionParentId ? getRule() : {}),
                  },
                });
                state.libraries = [];
                reportLibraryUpdate(res, '书库', '书库配置已更新');
                closeModal();
                renderAdminLibraries(body);
              } catch (err) {
                save.disabled = false;
                save.textContent = origText;
                toast(err.message, 'error');
              }
            };
          },
        });
      };
    });
    body.querySelectorAll('button[data-lib-del]').forEach((btn) => {
      btn.onclick = async () => {
        if (btn.disabled) return;
        const confirmed = await confirmModal('确认删除该书库及其索引记录？（不会删除网盘或磁盘上的原始文件；若删除联合库，其物理子库会自动恢复独立显示）', {
          title: '删除书库',
          confirmText: '确认删除',
        });
        if (!confirmed || !btn.isConnected || btn.disabled) return;
        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = '删除中…';
        try {
          await api(`/admin/api/libraries/${encodeURIComponent(btn.getAttribute('data-lib-del'))}`, { method: 'DELETE' });
          state.libraries = [];
          toast('书库已删除');
          renderAdminLibraries(body);
        } catch (err) {
          btn.disabled = false;
          btn.textContent = origText;
          toast(err.message, 'error');
        }
      };
    });
  }

  async function browse115Drawer(cid, stack) {
    const drawer = document.getElementById('nl-browser-drawer');
    if (!drawer) return;
    const reqSeq = (drawer._browseSeq = (Number(drawer._browseSeq) || 0) + 1);
    const targetCID = String(cid || '').trim() || '0';
    const trail = Array.isArray(stack) && stack.length > 0
      ? stack.map((item) => (typeof item === 'string' ? { cid: item || '0', name: item === '0' ? '115 根目录' : item } : item))
      : [{ cid: targetCID, name: targetCID === '0' ? '115 根目录' : targetCID }];
    drawer.style.display = '';
    drawer.innerHTML = `<div class="folder-browser">正在读取 115 目录…</div>`;
    try {
      const res = await api(`/admin/api/115/folders?cid=${encodeURIComponent(targetCID)}`);
      if (reqSeq !== drawer._browseSeq || drawer.isConnected === false) return;
      const currentCID = String((res && res.cid) || targetCID).trim() || '0';
      const currentNode = trail[trail.length - 1] || { cid: currentCID, name: currentCID === '0' ? '115 根目录' : currentCID };
      const breadcrumb = trail.map((n) => n.name || n.cid).join(' / ');
      const folders = (res && Array.isArray(res.folders)) ? res.folders : [];
      drawer.innerHTML = `
        <div class="folder-browser">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px 8px;padding:4px 8px;border-bottom:1px solid var(--border)">
            <span style="font-size:12px;color:var(--text-muted);word-break:break-all;min-width:0">${esc(breadcrumb)} <code style="font-size:11.5px">(CID: ${esc(currentCID)})</code></span>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              ${trail.length > 1 ? `<button type="button" class="btn btn-sm" id="b115-up">返回上级</button>` : ''}
              <button type="button" class="btn btn-sm btn-primary" id="b115-pick-cur">选用当前目录</button>
            </div>
          </div>
          ${folders.map((f) => {
            const fid = String((f && (f.id || f.fileId)) || '').trim();
            if (!fid) return '';
            return `
              <div class="folder-item">
                <span data-b115-open="${esc(fid)}" data-b115-name="${esc(f.name)}" style="flex:1;cursor:pointer">📁 ${esc(f.name)} <small style="color:var(--text-muted)">(${esc(fid)})</small></span>
                <button type="button" class="btn btn-sm" data-b115-pick="${esc(fid)}" data-b115-name="${esc(f.name)}">选用</button>
              </div>`;
          }).join('') || `<div style="padding:12px;color:var(--text-muted)">此目录下没有子文件夹</div>`}
        </div>`;
      const up = document.getElementById('b115-up');
      if (up) {
        up.onclick = () => {
          const prevTrail = trail.slice(0, -1);
          const prev = prevTrail[prevTrail.length - 1] || { cid: '0', name: '115 根目录' };
          return browse115Drawer(prev.cid, prevTrail);
        };
      }
      const pickCur = document.getElementById('b115-pick-cur');
      if (pickCur) {
        pickCur.onclick = () => {
          document.getElementById('nl-cid').value = currentCID;
          const nameInput = document.getElementById('nl-name');
          if (nameInput && !nameInput.value.trim() && currentCID !== '0' && currentNode.name) {
            nameInput.value = currentNode.name;
          }
          drawer.style.display = 'none';
        };
      }
      drawer.querySelectorAll('[data-b115-open]').forEach((el) => {
        el.onclick = () => {
          const next = String(el.getAttribute('data-b115-open') || '').trim();
          if (!next) return;
          const nextName = el.getAttribute('data-b115-name') || next;
          return browse115Drawer(next, trail.concat({ cid: next, name: nextName }));
        };
      });
      drawer.querySelectorAll('[data-b115-pick]').forEach((btn) => {
        btn.onclick = () => {
          const picked = String(btn.getAttribute('data-b115-pick') || '').trim();
          if (!picked) return;
          document.getElementById('nl-cid').value = picked;
          const nameInput = document.getElementById('nl-name');
          if (nameInput && !nameInput.value.trim()) nameInput.value = btn.getAttribute('data-b115-name') || '';
          drawer.style.display = 'none';
        };
      });
    } catch (err) {
      if (reqSeq !== drawer._browseSeq || drawer.isConnected === false) return;
      drawer.innerHTML = `<div class="folder-browser" style="padding:10px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <span style="color:var(--danger)">${esc(err.message)}</span>
        ${trail.length > 1 ? `<button type="button" class="btn btn-sm" id="b115-err-up">返回上级</button>` : ''}
      </div>`;
      const errUp = document.getElementById('b115-err-up');
      if (errUp) {
        errUp.onclick = () => {
          const prevTrail = trail.slice(0, -1);
          const prev = prevTrail[prevTrail.length - 1] || { cid: '0', name: '115 根目录' };
          return browse115Drawer(prev.cid, prevTrail);
        };
      }
    }
  }

  async function browseLocalDrawer(dirPath) {
    const drawer = document.getElementById('nl-browser-drawer');
    if (!drawer) return;
    const reqSeq = (drawer._browseSeq = (Number(drawer._browseSeq) || 0) + 1);
    drawer.style.display = '';
    drawer.innerHTML = `<div class="folder-browser">正在读取本地目录…</div>`;
    try {
      const res = await api(`/admin/api/local/folders?path=${encodeURIComponent(dirPath)}`);
      if (reqSeq !== drawer._browseSeq || drawer.isConnected === false) return;
      const folders = res.folders || [];
      drawer.innerHTML = `
        <div class="folder-browser">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;padding:4px 8px;border-bottom:1px solid var(--border);gap:6px 8px">
            <code style="font-size:12px;word-break:break-all;min-width:0">${esc(res.current)}</code>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              ${res.parent && res.parent !== res.current ? `<button type="button" class="btn btn-sm" id="bloc-up">上级目录</button>` : ''}
              <button type="button" class="btn btn-sm btn-primary" id="bloc-pick-cur">选用当前目录</button>
            </div>
          </div>
          ${folders.map((f) => `
            <div class="folder-item">
              <span data-bloc-open="${esc(f.path)}" style="flex:1">📁 ${esc(f.name)}</span>
              <button type="button" class="btn btn-sm" data-bloc-pick="${esc(f.path)}" data-bloc-name="${esc(f.name)}">选用</button>
            </div>`).join('') || `<div style="padding:12px;color:var(--text-muted)">无子目录</div>`}
        </div>`;
      const up = document.getElementById('bloc-up');
      if (up) up.onclick = () => browseLocalDrawer(res.parent);
      document.getElementById('bloc-pick-cur').onclick = () => {
        document.getElementById('nl-local-path').value = res.current;
        drawer.style.display = 'none';
      };
      drawer.querySelectorAll('[data-bloc-open]').forEach((el) => {
        el.onclick = () => browseLocalDrawer(el.getAttribute('data-bloc-open'));
      });
      drawer.querySelectorAll('[data-bloc-pick]').forEach((btn) => {
        btn.onclick = () => {
          document.getElementById('nl-local-path').value = btn.getAttribute('data-bloc-pick');
          const nameInput = document.getElementById('nl-name');
          if (!nameInput.value.trim()) nameInput.value = btn.getAttribute('data-bloc-name');
          drawer.style.display = 'none';
        };
      });
    } catch (err) {
      if (reqSeq !== drawer._browseSeq || drawer.isConnected === false) return;
      drawer.innerHTML = `<div class="folder-browser" style="color:var(--danger);padding:10px">${esc(err.message)}</div>`;
    }
  }

  async function browseWebDAVDrawer(accountID, remotePath) {
    const drawer = document.getElementById('nl-browser-drawer');
    if (!drawer) return;
    const reqSeq = (drawer._browseSeq = (Number(drawer._browseSeq) || 0) + 1);
    drawer.style.display = '';
    drawer.innerHTML = `<div class="folder-browser">正在通过 PROPFIND 读取远程目录…</div>`;
    try {
      const res = await api(`/admin/api/webdav-accounts/${encodeURIComponent(accountID)}/folders?path=${encodeURIComponent(remotePath)}`);
      if (reqSeq !== drawer._browseSeq || drawer.isConnected === false) return;
      // The WebDAV API returns paths relative to the DAV base, under relPath.
      // Never turn a missing child path into a selection of the root.
      const folders = (res.folders || []).filter((folder) =>
        typeof folder?.relPath === 'string' && folder.relPath.startsWith('/') && folder.relPath !== '/');
      drawer.innerHTML = `
        <div class="folder-browser">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;padding:4px 8px;border-bottom:1px solid var(--border);gap:6px 8px">
            <code style="font-size:12px;word-break:break-all;min-width:0">${esc(res.current)}</code>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              ${res.parent && res.parent !== res.current ? `<button type="button" class="btn btn-sm" id="bwd-up">上级目录</button>` : ''}
              <button type="button" class="btn btn-sm btn-primary" id="bwd-pick-cur">选用当前路径</button>
            </div>
          </div>
          ${folders.map((f) => `
            <div class="folder-item">
              <span data-bwd-open="${esc(f.relPath)}" style="flex:1">📁 ${esc(f.name)}</span>
              <button type="button" class="btn btn-sm" data-bwd-pick="${esc(f.relPath)}" data-bwd-name="${esc(f.name)}">选用</button>
            </div>`).join('') || `<div style="padding:12px;color:var(--text-muted)">无子目录</div>`}
        </div>`;
      const up = document.getElementById('bwd-up');
      if (up) up.onclick = () => browseWebDAVDrawer(accountID, res.parent);
      document.getElementById('bwd-pick-cur').onclick = () => {
        document.getElementById('nl-wd-path').value = res.current;
        drawer.style.display = 'none';
      };
      drawer.querySelectorAll('[data-bwd-open]').forEach((el) => {
        el.onclick = () => browseWebDAVDrawer(accountID, el.getAttribute('data-bwd-open'));
      });
      drawer.querySelectorAll('[data-bwd-pick]').forEach((btn) => {
        btn.onclick = () => {
          document.getElementById('nl-wd-path').value = btn.getAttribute('data-bwd-pick');
          const nameInput = document.getElementById('nl-name');
          if (!nameInput.value.trim()) nameInput.value = btn.getAttribute('data-bwd-name');
          drawer.style.display = 'none';
        };
      });
    } catch (err) {
      if (reqSeq !== drawer._browseSeq || drawer.isConnected === false) return;
      drawer.innerHTML = `<div class="folder-browser" style="color:var(--danger);padding:10px">${esc(err.message)}</div>`;
    }
  }

  // --- Admin Bangumi Scraper Center ---

  const DEFAULT_RECOMMENDED_META_REPO_URL = 'https://raw.githubusercontent.com/BlackMuseCode/mangaalpha-metadata-repo/main/repo.json';

  function extSafeHttpURL(raw) {
    const val = String(raw || '').trim();
    if (!/^https?:\/\/\S+$/i.test(val)) return '';
    return val;
  }

  function extSourceKindMeta(kind) {
    switch (kind) {
      case 'offline_sqlite': return { label: '离线图库', cls: 'badge-accent' };
      case 'tag_dictionary': return { label: '标签词典', cls: 'badge-success' };
      case 'mapping_pack': return { label: '映射包', cls: 'badge-warn' };
      case 'bangumi_archive': return { label: 'Bangumi 源', cls: 'badge-bgm' };
      default: return { label: kind || '扩展源', cls: '' };
    }
  }

  const EXT_LOCAL_WAL_HINT = '若挂载 Komga database.sqlite，请先停止 Komga 或执行 WAL Checkpoint，勿遗漏 -wal';

  function extSchemaFormatMeta(src) {
    const raw = String((src && (src.schemaFormat || src.schemaType)) || '').trim();
    const key = raw.toLowerCase();
    switch (key) {
      case 'komga_sqlite_v1':
        return { label: 'Komga DB', cls: 'badge-accent', raw };
      case 'mangaalpha_meta_v2':
        return { label: '开放规范 v2', cls: 'badge-accent', raw };
      case 'mangaalpha_meta_v1':
        return { label: '开放规范 v1', cls: '', raw };
      case 'gallery_v1':
        return { label: '图库 v1', cls: '', raw };
      case 'tag_translation_text_v1':
        return { label: '词典 v1', cls: '', raw };
      case 'mangaalpha_mapping_v1':
        return { label: '映射 v1', cls: '', raw };
      default:
        return { label: raw, cls: '', raw };
    }
  }

  function extWalWarningHTML(src) {
    if (!src || !src.walWarning) return '';
    const bytesText = Number(src.walWarningBytes || 0) > 0 ? `（${fmtBytes(src.walWarningBytes)}）` : '';
    const msg = src.walWarningMessage || '检测到同目录存在未 Checkpoint 的 -wal 日志，可能缺少最新增量数据；请先停止 Komga 或执行 Checkpoint 后再同步';
    return `<div class="extmeta-wal-warning" role="alert"><strong>⚠ 未 Checkpoint 的 -wal 日志告警${bytesText}：</strong><span>${esc(msg)}</span></div>`;
  }

  function extUploadPaneHTML(prefix) {
    return `
      <div class="extmeta-upload-notice">
        <strong>大文件与反向代理提示：</strong>超过 20 MiB 的文件将自动按 20 MiB 分片流式上传（兼容 Cloudflare 及常见反向代理 <code>client_max_body_size</code> 限制，单分片支持失败自动重试）；若服务端与离线库位于同一主机，也可切换至「本机路径 / 远程 URL」直接挂载 (<code>localPath</code>)。
      </div>
      <div class="field" style="margin-bottom:0">
        <label for="${esc(prefix)}-upload-file">选择离线包或数据库文件（支持 <code>.sqlite</code> / <code>.sqlite3</code> / <code>.db</code> / <code>.zip</code> / <code>.gz</code> / <code>.zst</code>）</label>
        <input type="file" id="${esc(prefix)}-upload-file" accept=".sqlite,.sqlite3,.db,.zip,.gz,.gzip,.zst,.zstd">
        <div class="extmeta-file-meta" id="${esc(prefix)}-upload-file-meta">支持流式直传与自动格式探测（<code>komga_sqlite_v1</code> / 开放规范 v1 &amp; v2 / <code>gallery_v1</code>）。</div>
      </div>
      <div class="extmeta-upload-progress" id="${esc(prefix)}-upload-progress-wrap" style="display:none">
        <div style="font-size:12px;color:var(--accent);margin-bottom:5px" id="${esc(prefix)}-upload-status">正在准备上传…</div>
        <div class="progress-track"><span id="${esc(prefix)}-upload-bar" style="width:0%"></span></div>
      </div>
    `;
  }

  function buildExtUploadCompletePayload(orderedFields) {
    const payload = {};
    (orderedFields || []).forEach(([k, v]) => {
      if (v == null) return;
      if (k === 'enabled' || k === 'importCovers') {
        if (typeof v === 'boolean') {
          payload[k] = v;
        } else {
          const lower = String(v).trim().toLowerCase();
          if (lower === 'true') payload[k] = true;
          else if (lower === 'false') payload[k] = false;
        }
        return;
      }
      if (typeof v === 'boolean') {
        payload[k] = v;
        return;
      }
      const str = String(v);
      if (k === 'tagDictSourceId' || str !== '') {
        payload[k] = str;
      }
    });
    return payload;
  }

  function bindExtUploadPane({ prefix, uploadBtnId, getOrderedFields, onSuccess }) {
    const fileInput = document.getElementById(`${prefix}-upload-file`);
    const fileMeta = document.getElementById(`${prefix}-upload-file-meta`);
    const progWrap = document.getElementById(`${prefix}-upload-progress-wrap`);
    const progBar = document.getElementById(`${prefix}-upload-bar`);
    const progStatus = document.getElementById(`${prefix}-upload-status`);
    const uploadBtn = document.getElementById(uploadBtnId);

    if (fileInput && fileMeta) {
      fileInput.onchange = () => {
        const file = fileInput.files && fileInput.files[0];
        fileMeta.textContent = file
          ? `已选择：${file.name}（${fmtBytes(file.size || 0)}）`
          : '支持流式直传与自动格式探测（komga_sqlite_v1 / 开放规范 v1 & v2 / gallery_v1）。';
      };
    }

    if (uploadBtn) {
      uploadBtn.onclick = async () => {
        if (uploadBtn.disabled) return;
        const file = fileInput && fileInput.files && fileInput.files[0];
        if (!file) {
          toast('请先选择要上传的 SQLite 或离线压缩包文件', 'error');
          return;
        }
        const orderedFields = typeof getOrderedFields === 'function' ? getOrderedFields(file) : [];
        const useChunked = Number(file.size || 0) > CHUNKED_UPLOAD_THRESHOLD;

        uploadBtn.disabled = true;
        if (progWrap) progWrap.style.display = '';
        if (progBar) progBar.style.width = '0%';
        if (progStatus) progStatus.textContent = `准备上传 ${file.name}…`;

        try {
          let res;
          if (useChunked) {
            res = await uploadFileInChunks({
              baseURL: '/admin/api/metadata/sources/upload',
              file,
              completeBody: buildExtUploadCompletePayload(orderedFields),
              isCurrent: () => Boolean(uploadBtn && uploadBtn.isConnected),
              onProgress: ({ loaded, total, pct, partIndex, totalParts }) => {
                if (!uploadBtn.isConnected) return;
                if (progBar) progBar.style.width = `${pct}%`;
                if (progStatus) {
                  const partSuffix = totalParts > 1 ? ` · 分片 ${partIndex + 1}/${totalParts}` : '';
                  progStatus.textContent = `正在分片上传：${pct}%（${fmtBytes(loaded)} / ${fmtBytes(total)}${partSuffix}）`;
                }
              },
              onCompleting: () => {
                if (!uploadBtn.isConnected) return;
                if (progBar) progBar.style.width = '100%';
                if (progStatus) progStatus.textContent = '已上传 100%，服务端正在合并校验并建立索引…';
              },
            });
          } else {
            const fd = new FormData();
            orderedFields.forEach(([k, v]) => {
              if (v != null && (k === 'tagDictSourceId' || String(v) !== '')) {
                fd.append(k, String(v));
              }
            });
            // Append file part last so the backend can stream directly without temp spill.
            fd.append('file', file);
            res = await xhrUploadFormData('/admin/api/metadata/sources/upload', fd, {
              onProgress: ({ loaded, total, computable, pct }) => {
                if (progBar) progBar.style.width = `${computable ? pct : 35}%`;
                if (progStatus) {
                  if (computable && loaded >= total) {
                    progStatus.textContent = `已上传 100%（${fmtBytes(total)}），服务端正在探测格式并建立索引…`;
                  } else if (computable) {
                    progStatus.textContent = `正在上传：${pct}%（${fmtBytes(loaded)} / ${fmtBytes(total)}）`;
                  } else {
                    progStatus.textContent = `正在上传：${fmtBytes(loaded)}…`;
                  }
                }
              },
            });
          }
          if (!uploadBtn.isConnected) return;
          const sf = extSchemaFormatMeta(res);
          toast(`离线数据源已上传并导入${sf.label ? ` (${sf.label})` : ''}`);
          closeModal();
          if (onSuccess) onSuccess(res);
        } catch (err) {
          if (err && err.name === 'AbortError') return;
          if (uploadBtn.isConnected) uploadBtn.disabled = false;
          if (progStatus) progStatus.textContent = `上传失败：${err.message}`;
          toast(err.message, 'error');
        }
      };
    }
  }

  function extTagDisplayModeLabel(mode) {
    switch ((mode || 'zh').toLowerCase()) {
      case 'bilingual': return '中英双语';
      case 'raw': return '原始标签';
      default: return '仅中文';
    }
  }

  const EXT_GALLERY_TITLE_MODES = {
    zh_clean: ['中文精简优先', '中文精简优先（保护本地中文）'],
    jpn_raw: ['优先日文/副标题原文', '优先日文/副标题原文 (title_jpn)'],
    en_raw: ['优先英文/主标题原文', '优先英文/主标题原文 (title)'],
  };

  function extGalleryTitleField(prefix, value) {
    return `<div class="field" id="${prefix}-title-mode-field">
      <label for="${prefix}-title-mode">标题展示策略</label>
      <select id="${prefix}-title-mode">
        ${Object.entries(EXT_GALLERY_TITLE_MODES).map(([mode, [, label]]) =>
          `<option value="${mode}" ${(value || 'zh_clean') === mode ? 'selected' : ''}>${esc(label)}</option>`).join('')}
      </select>
    </div>`;
  }

  function extGalleryDictionaryStatus(dict, syncing) {
    if (syncing) return '词典更新中';
    if (dict?.ready) {
      return `${dict.enabled ? '词典已就绪' : '词典已停用'} · 上次更新 ${fmtTime(dict.lastUpdatedAt)}`;
    }
    return dict?.lastError ? '词典未就绪（可重试下载或本地上传）' : '词典待下载（也可本地上传）';
  }

  function extAutoUpdateLabel(mode) {
    switch ((mode || 'manual').toLowerCase()) {
      case 'weekly': return '每周自动';
      case 'monthly': return '每月自动';
      default: return '手动更新';
    }
  }

  function extNormalizeChain(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    raw.forEach((item) => {
      const id = typeof item === 'string' ? item.trim() : String((item && item.sourceId) || '').trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    });
    return out;
  }

  function extDeriveRepoPRURL(recommendedRepoUrl) {
    const raw = String(recommendedRepoUrl || '').trim();
    const m = raw.match(/^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\//i);
    if (m) return `https://github.com/${m[1]}/${m[2]}`;
    return 'https://github.com/BlackMuseCode/mangaalpha-metadata-repo';
  }

  function extTriggerBlobDownload(filename, content) {
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return false;
    }
    const blob = content instanceof Blob ? content : new Blob([String(content || '')], { type: 'application/x-ndjson;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 1500);
    return true;
  }

  function extOnlineApiDetailsHTML({ detailsId, inputId, value = '', open = false, includeToggle = false, enabled = false, marginBottom = '0' }) {
    return `
        <details id="${esc(detailsId)}" style="border:1px solid var(--border);border-radius:8px;padding:10px 12px;background:var(--bg-input);margin-bottom:${esc(marginBottom)}"${open ? ' open' : ''}>
          <summary style="cursor:pointer;font-size:12.5px;font-weight:600;color:var(--text-secondary)">高级选项（可选：自定义在线 API）</summary>
          <div class="field-hint" style="margin-top:8px;margin-bottom:10px">高级可选：仅用于接入自建或第三方兼容 GET ?q= 协议的查询服务；日常离线图库刮削与封面加载无需填写。</div>
          <div class="field" style="${includeToggle ? '' : 'margin-bottom:0'}">
            <label for="${esc(inputId)}">在线 API 补全地址（可选${includeToggle ? '，受防封限速与熔断器保护' : ''}）</label>
            <input type="url" id="${esc(inputId)}" value="${esc(value)}" placeholder="https://api.example.invalid/...">
          </div>
          ${includeToggle ? `
          <div class="field" style="margin-bottom:0">
            <label class="check-row">
              <input type="checkbox" id="ems-online-enabled" ${enabled ? 'checked' : ''}>
              <span>允许在显式开启在线补全时使用该源的在线 API</span>
            </label>
          </div>` : ''}
        </details>`;
  }

  function openExtMetaSourceModal(src, tagDictSources, onSaved) {
    const dicts = (tagDictSources || []).slice();
    if (src.tagDictSourceId && !dicts.some((d) => d.id === src.tagDictSourceId)) {
      dicts.push({ id: src.tagDictSourceId, name: src.tagDictSourceId });
    }
    const kindInfo = extSourceKindMeta(src.kind);
    const schemaInfo = extSchemaFormatMeta(src);
    const isOfflineSQLite = src.kind === 'offline_sqlite';
    const isGallery = schemaInfo.raw === 'gallery_v1' && Boolean(src.titleMode);
    const dict = dicts.find((item) => item.id === src.tagDictSourceId);
    const isRepoSource = Boolean(src.repoId);
    const hasOnlineConfig = Boolean((src.onlineApiUrl && String(src.onlineApiUrl).trim()) || src.onlineEnabled);
    openModal({
      title: `配置数据源 · ${src.name}`,
      maxWidth: '580px',
      bodyHTML: `
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px">
          <span class="badge ${kindInfo.cls}">${esc(kindInfo.label)}</span>
          ${schemaInfo.label ? `<span class="badge ${schemaInfo.cls}" title="${esc(schemaInfo.raw)}">${esc(schemaInfo.label)}</span>` : ''}
          <span class="badge">${src.ready ? '已就绪' : '尚未就绪'}</span>
        </div>
        ${extWalWarningHTML(src)}
        ${isOfflineSQLite ? `
        <div class="segmented extmeta-modal-tabs" role="tablist">
          <button type="button" data-ems-tab="path" class="active">本机路径 / 远程 URL</button>
          <button type="button" data-ems-tab="upload">Web 流式上传更新</button>
        </div>` : ''}
        <div class="field">
          <label class="check-row">
            <input type="checkbox" id="ems-enabled" ${src.enabled ? 'checked' : ''}>
            <span>启用此数据源</span>
          </label>
        </div>
        <div id="ems-pane-path">
          <div class="field">
            <label for="ems-download-url">离线包下载地址 (Download URL)</label>
            <input type="url" id="ems-download-url" value="${esc(src.downloadUrl || '')}" placeholder="https://... (.sqlite / .zst / .gz / .zip / .ndjson.gz)">
          </div>
          <div class="field">
            <label for="ems-local-path">服务器本地文件路径（可选，留空由同步下载管理）</label>
            <input type="text" id="ems-local-path" value="${esc(src.localPath || '')}" placeholder="/data/metadata/custom.sqlite">
            <div class="field-hint extmeta-local-wal-hint">${EXT_LOCAL_WAL_HINT}</div>
          </div>
        </div>
        ${isOfflineSQLite ? `
        <div id="ems-pane-upload" style="display:none;margin-bottom:14px">
          ${isRepoSource ? '<p class="field-hint">此源由仓库订阅管理。覆盖上传保留名称、说明、下载地址、启用状态、关联标签词典、标签展示模式及自动更新频率。可在「本机路径 / 远程 URL」标签保存可编辑的设置。</p>' : ''}
          ${extUploadPaneHTML('ems')}
        </div>` : ''}
        <div class="grid-2">
          ${isGallery ? extGalleryTitleField('ems', src.titleMode) : `<div class="field">
            <label for="ems-tag-dict">关联标签词典</label>
            <select id="ems-tag-dict">
              <option value="">不使用翻译词典</option>
              ${dicts.map((d) => `<option value="${esc(d.id)}" ${src.tagDictSourceId === d.id ? 'selected' : ''}>${esc(d.name)}${d.ready === false ? ' (未就绪)' : ''}</option>`).join('')}
            </select>
          </div>`}
          <div class="field">
            <label for="ems-tag-mode">标签翻译模式</label>
            <select id="ems-tag-mode">
              <option value="zh" ${(src.tagDisplayMode || 'zh') === 'zh' ? 'selected' : ''}>中文标签（默认）</option>
              <option value="bilingual" ${src.tagDisplayMode === 'bilingual' ? 'selected' : ''}>中英双语标签</option>
              <option value="raw" ${src.tagDisplayMode === 'raw' ? 'selected' : ''}>英文原始标签（不翻译）</option>
            </select>
          </div>
        </div>
        ${isGallery ? `
        <div class="field">
          <label for="ems-dict-file">附属中文标签词典</label>
          <div class="field-hint" id="ems-dict-status" data-gallery-source="${esc(src.id)}" aria-live="polite">${esc(extGalleryDictionaryStatus(dict))}</div>
          <input id="ems-dict-file" type="file" accept=".json,.json.gz">
          <div class="inline-action-bar">
            <button type="button" class="btn btn-sm" id="ems-dict-sync">单独更新词典（1.3 MB）</button>
            <button type="button" class="btn btn-sm" id="ems-dict-upload">上传本地词典文件</button>
          </div>
        </div>
        <div class="field">
          <button type="button" class="btn btn-sm" id="ems-refresh-titles" ${src.ready ? '' : 'disabled'}>按当前策略刷新已匹配标题</button>
        </div>` : ''}
        <div class="field">
          <label for="ems-auto-update">自动检查更新频率</label>
          <select id="ems-auto-update">
            <option value="manual" ${(src.autoUpdate || 'manual') === 'manual' ? 'selected' : ''}>手动更新 (manual)</option>
            <option value="weekly" ${src.autoUpdate === 'weekly' ? 'selected' : ''}>每周自动更新 (weekly)</option>
            <option value="monthly" ${src.autoUpdate === 'monthly' ? 'selected' : ''}>每月自动更新 (monthly)</option>
          </select>
        </div>
        ${isOfflineSQLite ? `
        <div class="field" id="ems-import-covers-wrap">
          <label class="check-row">
            <input type="checkbox" id="ems-import-covers" ${src.importCovers || src.importCoversAuto ? 'checked' : ''}>
            <span>匹配时同时导入内嵌封面到本地</span>
          </label>
          <div class="field-hint">开启后将命中作品的内嵌封面复制到本地缓存，后续删除或替换源库不影响已导入封面。</div>
          ${src.importCoversAuto ? '<div class="field-hint">自动探测时，Komga 数据库默认导入封面。</div>' : ''}
        </div>` : ''}
        <div id="ems-online-wrap">
          ${extOnlineApiDetailsHTML({
            detailsId: 'ems-online-details',
            inputId: 'ems-online-url',
            value: src.onlineApiUrl || '',
            open: hasOnlineConfig,
            includeToggle: true,
            enabled: Boolean(src.onlineEnabled),
          })}
        </div>
      `,
      footHTML: `
        <button type="button" class="btn btn-primary" id="ems-save-btn">保存配置</button>
        ${isOfflineSQLite ? `<button type="button" class="btn btn-primary" id="ems-upload-btn" style="display:none">开始流式上传更新</button>` : ''}
      `,
      onMount: () => {
        const importCovers = document.getElementById('ems-import-covers');
        let importCoversAuto = Boolean(src.importCoversAuto);
        if (importCovers) {
          importCovers.indeterminate = importCoversAuto;
          importCovers.onchange = () => { importCoversAuto = false; };
        }
        if (isGallery) {
          const base = `/admin/api/metadata/sources/${encodeURIComponent(src.id)}`;
          const dictStatus = document.getElementById('ems-dict-status');
          const run = (id, action) => {
            const btn = document.getElementById(id);
            btn.onclick = async () => {
              btn.disabled = true;
              try {
                await action();
              } catch (err) {
                toast(err.message, 'error');
              } finally {
                if (btn.isConnected) btn.disabled = false;
              }
            };
          };
          run('ems-dict-sync', async () => {
            if (await startOfflineDownload(`${base}/tag-dict/sync`, { force: false })) {
              dictStatus.textContent = '词典更新中';
              toast('已开始更新标签词典');
              if (onSaved) onSaved();
            }
          });
          run('ems-dict-upload', async () => {
            const file = document.getElementById('ems-dict-file').files[0];
            if (!file) {
              toast('请选择 .json 或 .json.gz 词典文件', 'error');
              return;
            }
            const form = new FormData();
            form.append('file', file);
            const upload = await api(`${base}/tag-dict/upload`, { method: 'POST', body: form });
            dictStatus.textContent = extGalleryDictionaryStatus(upload);
            toast('词典已上传并生效');
            if (onSaved) onSaved();
          });
          run('ems-refresh-titles', async () => {
            const result = await api(`${base}/refresh-titles`, { method: 'POST' });
            toast(`已更新 ${Number(result.updated || 0).toLocaleString()} 个系列的标题字段`);
            if (onSaved) onSaved();
          });
        }
        if (isOfflineSQLite) {
          const panePath = document.getElementById('ems-pane-path');
          const paneUpload = document.getElementById('ems-pane-upload');
          const onlineWrap = document.getElementById('ems-online-wrap');
          const saveBtn = document.getElementById('ems-save-btn');
          const uploadBtn = document.getElementById('ems-upload-btn');
          const configInputs = ['enabled', 'tag-dict', 'tag-mode', 'auto-update']
            .map((suffix) => document.getElementById('ems-' + suffix));
          document.querySelectorAll('button[data-ems-tab]').forEach((tabBtn) => {
            tabBtn.onclick = () => {
              const isUpload = tabBtn.getAttribute('data-ems-tab') === 'upload';
              document.querySelectorAll('button[data-ems-tab]').forEach((other) => {
                if (other.classList) other.classList.toggle('active', other === tabBtn);
              });
              if (panePath) panePath.style.display = isUpload ? 'none' : '';
              if (onlineWrap) onlineWrap.style.display = isUpload ? 'none' : '';
              if (paneUpload) paneUpload.style.display = isUpload ? '' : 'none';
              if (saveBtn) saveBtn.style.display = isUpload ? 'none' : '';
              if (uploadBtn) uploadBtn.style.display = isUpload ? '' : 'none';
              if (isRepoSource) configInputs.forEach((input) => { if (input) input.disabled = isUpload; });
            };
          });
          bindExtUploadPane({
            prefix: 'ems',
            uploadBtnId: 'ems-upload-btn',
            getOrderedFields: () => [
              ['sourceId', src.id],
              ['kind', 'offline_sqlite'],
              ['enabled', document.getElementById('ems-enabled')?.checked ? 'true' : 'false'],
              ['tagDictSourceId', document.getElementById('ems-tag-dict')?.value],
              ['titleMode', document.getElementById('ems-title-mode')?.value],
              ['tagDisplayMode', document.getElementById('ems-tag-mode')?.value || 'zh'],
              ['autoUpdate', document.getElementById('ems-auto-update')?.value || 'manual'],
              ['importCovers', importCoversAuto ? null : String(importCovers.checked)],
            ],
            onSuccess: () => { if (onSaved) onSaved(); },
          });
        }
        document.getElementById('ems-save-btn').onclick = async () => {
          const btn = document.getElementById('ems-save-btn');
          btn.disabled = true;
          try {
            await api(`/admin/api/metadata/sources/${encodeURIComponent(src.id)}`, {
              method: 'PUT',
              body: {
                enabled: Boolean(document.getElementById('ems-enabled').checked),
                tagDictSourceId: document.getElementById('ems-tag-dict')?.value,
                titleMode: document.getElementById('ems-title-mode')?.value,
                tagDisplayMode: document.getElementById('ems-tag-mode').value,
                autoUpdate: document.getElementById('ems-auto-update').value,
                localPath: document.getElementById('ems-local-path').value.trim(),
                downloadUrl: document.getElementById('ems-download-url').value.trim(),
                onlineApiUrl: document.getElementById('ems-online-url').value.trim(),
                onlineEnabled: Boolean(document.getElementById('ems-online-enabled').checked),
                ...(!importCoversAuto && { importCovers: Boolean(importCovers?.checked) }),
              },
            });
            toast('数据源配置已更新');
            closeModal();
            if (onSaved) onSaved();
          } catch (err) {
            btn.disabled = false;
            toast(err.message, 'error');
          }
        };
      },
    });
  }

  function openExtMetaAddSourceModal(tagDictSources, onSaved) {
    const dicts = (tagDictSources || []).slice();
    openModal({
      title: '手动添加自定义数据源',
      maxWidth: '580px',
      bodyHTML: `
        <div class="segmented extmeta-modal-tabs" role="tablist">
          <button type="button" data-emas-tab="path" class="active">本机路径 / 远程 URL</button>
          <button type="button" data-emas-tab="upload">Web 流式上传</button>
        </div>
        <div class="grid-2">
          <div class="field">
            <label for="emas-name">数据源名称</label>
            <input type="text" id="emas-name" placeholder="例如：本地社区离线图库">
          </div>
          <div class="field" id="emas-kind-field">
            <label for="emas-kind">数据源类型 (kind)</label>
            <select id="emas-kind">
              <option value="offline_sqlite">离线图库 (offline_sqlite)</option>
              <option value="tag_dictionary">标签词典 (tag_dictionary)</option>
              <option value="mapping_pack">映射包 (mapping_pack)</option>
              <option value="bangumi_archive">Bangumi 源 (bangumi_archive)</option>
            </select>
          </div>
        </div>
        <div class="grid-2">
          <div class="field" id="emas-schema-field">
            <label for="emas-schema" id="emas-schema-label">数据结构规范 (schemaType)</label>
            <select id="emas-schema">
              <option value="">自动探测（推荐）</option>
              <option value="komga_sqlite_v1">komga_sqlite_v1（Komga database.sqlite）</option>
              <option value="mangaalpha_meta_v2">mangaalpha_meta_v2（开放规范 v2）</option>
              <option value="mangaalpha_meta_v1">mangaalpha_meta_v1（单表标准）</option>
              <option value="gallery_v1">gallery_v1（四表图库兼容）</option>
              <option value="tag_translation_text_v1">tag_translation_text_v1（标签词典）</option>
              <option value="mangaalpha_mapping_v1">mangaalpha_mapping_v1（NDJSON 映射包）</option>
            </select>
          </div>
          <div class="field">
            <label for="emas-auto-update">自动更新频率</label>
            <select id="emas-auto-update">
              <option value="manual" selected>手动更新 (manual)</option>
              <option value="weekly">每周自动更新 (weekly)</option>
              <option value="monthly">每月自动更新 (monthly)</option>
            </select>
          </div>
        </div>
        <div id="emas-pane-path">
          <div class="field">
            <label for="emas-download-url">离线包下载链接（可选）</label>
            <input type="url" id="emas-download-url" placeholder="https://... (.sqlite / .zst / .gz / .zip / .ndjson.gz)">
          </div>
          <div class="field">
            <label for="emas-local-path">服务器本地文件路径（可选）</label>
            <input type="text" id="emas-local-path" placeholder="/data/metadata/my-meta.sqlite">
            <div class="field-hint extmeta-local-wal-hint">${EXT_LOCAL_WAL_HINT}</div>
          </div>
          ${extOnlineApiDetailsHTML({
            detailsId: 'emas-online-details',
            inputId: 'emas-online-url',
            marginBottom: '14px',
          })}
        </div>
        <div id="emas-pane-upload" style="display:none;margin-bottom:14px">
          ${extUploadPaneHTML('emas')}
        </div>
        <div class="grid-2">
          ${extGalleryTitleField('emas')}
          <div class="field" id="emas-tag-dict-field">
            <label for="emas-tag-dict">关联标签词典</label>
            <select id="emas-tag-dict">
              <option value="">不使用翻译词典</option>
              ${dicts.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label for="emas-tag-mode">标签翻译模式</label>
            <select id="emas-tag-mode">
              <option value="zh" selected>中文标签（默认）</option>
              <option value="bilingual">中英双语标签</option>
              <option value="raw">英文原始标签（不翻译）</option>
            </select>
          </div>
        </div>
        <div class="field-hint" id="emas-gallery-dict-hint">图库自动关联中文标签词典。导入后可在源配置中更新或上传词典。</div>
        <div class="field" id="emas-import-covers-wrap">
          <label class="check-row">
            <input type="checkbox" id="emas-import-covers">
            <span>匹配时同时导入内嵌封面到本地</span>
          </label>
          <div class="field-hint">自动探测时，Komga 数据库默认导入封面。已导入的封面会保留在本地缓存。</div>
        </div>
        <div class="field" style="margin-bottom:0">
          <label class="check-row">
            <input type="checkbox" id="emas-enabled" checked>
            <span>创建后立即启用</span>
          </label>
        </div>
      `,
      footHTML: `
        <button type="button" class="btn btn-primary" id="emas-create-btn">添加数据源</button>
        <button type="button" class="btn btn-primary" id="emas-upload-btn" style="display:none">开始流式上传并导入</button>
      `,
      onMount: () => {
        const panePath = document.getElementById('emas-pane-path');
        const paneUpload = document.getElementById('emas-pane-upload');
        const createBtn = document.getElementById('emas-create-btn');
        const uploadBtn = document.getElementById('emas-upload-btn');
        const kindSel = document.getElementById('emas-kind');
        const schemaSel = document.getElementById('emas-schema');
        const schemaLabel = document.getElementById('emas-schema-label');
        const nameInput = document.getElementById('emas-name');
        const importCoversWrap = document.getElementById('emas-import-covers-wrap');
        const importCovers = document.getElementById('emas-import-covers');
        let activeTab = 'path';
        let prevKind = kindSel ? kindSel.value : 'offline_sqlite';
        let coversManuallySet = false;
        const syncImportCovers = () => {
          const isOfflineSQLite = kindSel.value === 'offline_sqlite';
          const maybeGallery = isOfflineSQLite && (activeTab === 'upload' || !schemaSel.value || schemaSel.value === 'gallery_v1');
          document.getElementById('emas-title-mode-field').hidden = !maybeGallery;
          document.getElementById('emas-tag-dict-field').hidden = maybeGallery;
          document.getElementById('emas-gallery-dict-hint').hidden = !maybeGallery;
          importCoversWrap.style.display = isOfflineSQLite ? '' : 'none';
          if (!coversManuallySet) {
            importCovers.indeterminate = isOfflineSQLite && (schemaSel.value === '' || schemaSel.value === 'auto');
            importCovers.checked = importCovers.indeterminate || (isOfflineSQLite && schemaSel.value === 'komga_sqlite_v1');
          }
        };
        importCovers.onchange = () => { coversManuallySet = true; };
        kindSel.onchange = syncImportCovers;
        schemaSel.onchange = syncImportCovers;
        syncImportCovers();

        document.querySelectorAll('button[data-emas-tab]').forEach((tabBtn) => {
          tabBtn.onclick = () => {
            const nextTab = tabBtn.getAttribute('data-emas-tab') === 'upload' ? 'upload' : 'path';
            const prevTab = activeTab;
            activeTab = nextTab;
            const isUpload = nextTab === 'upload';
            document.querySelectorAll('button[data-emas-tab]').forEach((other) => {
              if (other.classList) other.classList.toggle('active', other === tabBtn);
            });
            if (panePath) panePath.style.display = isUpload ? 'none' : '';
            if (paneUpload) paneUpload.style.display = isUpload ? '' : 'none';
            if (createBtn) createBtn.style.display = isUpload ? 'none' : '';
            if (uploadBtn) uploadBtn.style.display = isUpload ? '' : 'none';
            if (kindSel) {
              if (isUpload) {
                if (prevTab !== 'upload') {
                  prevKind = kindSel.value || 'offline_sqlite';
                }
                kindSel.value = 'offline_sqlite';
                kindSel.disabled = true;
              } else {
                kindSel.disabled = false;
                if (prevTab === 'upload') {
                  kindSel.value = prevKind;
                }
              }
            }
            schemaLabel.textContent = isUpload ? '参考格式（用于封面导入默认值）' : '数据结构规范 (schemaType)';
            if (nameInput) {
              nameInput.placeholder = isUpload ? '可选，留空则自动使用上传文件名' : '例如：本地社区离线图库';
            }
            syncImportCovers();
          };
        });

        bindExtUploadPane({
          prefix: 'emas',
          uploadBtnId: 'emas-upload-btn',
          getOrderedFields: () => [
            ['name', (document.getElementById('emas-name')?.value || '').trim()],
            ['kind', 'offline_sqlite'],
            ['enabled', document.getElementById('emas-enabled')?.checked ? 'true' : 'false'],
            ['titleMode', document.getElementById('emas-title-mode').value],
            ['tagDisplayMode', document.getElementById('emas-tag-mode')?.value || 'zh'],
            ['autoUpdate', document.getElementById('emas-auto-update')?.value || 'manual'],
            ['importCovers', coversManuallySet ? String(importCovers.checked) : null],
          ],
          onSuccess: () => { if (onSaved) onSaved(); },
        });

        document.getElementById('emas-create-btn').onclick = async () => {
          const name = document.getElementById('emas-name').value.trim();
          if (!name) {
            toast('请输入数据源名称', 'error');
            return;
          }
          const btn = document.getElementById('emas-create-btn');
          btn.disabled = true;
          const kind = document.getElementById('emas-kind').value;
          try {
            await api('/admin/api/metadata/sources', {
              method: 'POST',
              body: {
                name,
                kind,
                schemaType: document.getElementById('emas-schema').value,
                downloadUrl: document.getElementById('emas-download-url').value.trim(),
                localPath: document.getElementById('emas-local-path').value.trim(),
                onlineApiUrl: document.getElementById('emas-online-url').value.trim(),
                tagDictSourceId: document.getElementById('emas-tag-dict-field').hidden ? undefined : document.getElementById('emas-tag-dict').value,
                titleMode: document.getElementById('emas-title-mode-field').hidden ? undefined : document.getElementById('emas-title-mode').value,
                tagDisplayMode: document.getElementById('emas-tag-mode').value,
                autoUpdate: document.getElementById('emas-auto-update').value,
                enabled: Boolean(document.getElementById('emas-enabled').checked),
                ...(kind === 'offline_sqlite' && coversManuallySet ? { importCovers: importCovers.checked } : {}),
              },
            });
            toast('自定义数据源已添加');
            closeModal();
            if (onSaved) onSaved();
          } catch (err) {
            btn.disabled = false;
            toast(err.message, 'error');
          }
        };
      },
    });
  }

  function openLibraryChainModal(lib, chainCandidates, currentChainIDs, onSaved) {
    const candidateMap = new Map((chainCandidates || []).map((s) => [s.id, s]));
    let selected = extNormalizeChain(currentChainIDs);
    const itemsList = (chainCandidates || []).slice();
    selected.forEach((id) => {
      if (!candidateMap.has(id)) {
        const placeholder = { id, name: id === 'bangumi' ? '内置 Bangumi 源' : id, kind: id === 'bangumi' ? 'bangumi_archive' : 'offline_sqlite', ready: true, enabled: true };
        candidateMap.set(id, placeholder);
        itemsList.push(placeholder);
      }
    });

    openModal({
      title: `调整书库多源顺延链 · ${lib.name}`,
      maxWidth: '580px',
      bodyHTML: `
        <p style="margin:0 0 10px;font-size:12.5px;color:var(--text-secondary);line-height:1.6">
          勾选参与该书库刮削的离线元数据/Bangumi 源，并通过上下按钮调整优先级（<strong>#1 → #2 → ...</strong>）。
          <br>离线源全部未命中时自动由已启用的社区映射包兜底；若全部取消勾选则恢复默认使用内置 Bangumi 源。
        </p>
        ${itemsList.length === 0
          ? `<div class="empty-box">暂无可用的离线源或 Bangumi 源，请先在上方市场订阅或手动添加。</div>`
          : `<div id="mchain-picker" class="union-layer-list"></div>`}
      `,
      footHTML: `<button type="button" class="btn btn-primary" id="mchain-save">保存顺延链</button>`,
      onMount: () => {
        const picker = document.getElementById('mchain-picker');
        const paint = () => {
          if (!picker) return;
          const ordered = [
            ...selected.filter((id) => candidateMap.has(id)).map((id) => ({ src: candidateMap.get(id), checked: true })),
            ...itemsList.filter((s) => !selected.includes(s.id)).map((s) => ({ src: s, checked: false })),
          ];
          picker.innerHTML = ordered.map(({ src, checked }) => {
            const idx = selected.indexOf(src.id);
            const km = extSourceKindMeta(src.kind);
            return `
              <div class="union-layer-item">
                <label class="check-row" style="margin:0;flex:1;min-width:0;flex-wrap:wrap">
                  <input type="checkbox" data-mchain-id="${esc(src.id)}" ${checked ? 'checked' : ''}>
                  <span style="min-width:0;overflow-wrap:anywhere">${checked ? `<strong>#${idx + 1}</strong> ` : ''}${esc(src.name)}</span>
                  <span class="badge ${km.cls}">${esc(km.label)}</span>
                  ${src.ready === false ? `<span class="badge badge-warn">未就绪</span>` : ''}
                  ${src.enabled === false ? `<span class="badge badge-warn">已停用（不生效）</span>` : ''}
                </label>
                ${checked ? `
                  <div style="display:flex;gap:4px">
                    <button type="button" class="btn btn-sm" data-mchain-move="${esc(src.id)}" data-dir="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
                    <button type="button" class="btn btn-sm" data-mchain-move="${esc(src.id)}" data-dir="1" ${idx === selected.length - 1 ? 'disabled' : ''}>↓</button>
                  </div>` : ''}
              </div>`;
          }).join('');

          picker.querySelectorAll('input[data-mchain-id]').forEach((cb) => {
            cb.onchange = () => {
              const id = cb.getAttribute('data-mchain-id');
              if (cb.checked) {
                if (!selected.includes(id)) selected.push(id);
              } else {
                selected = selected.filter((x) => x !== id);
              }
              paint();
            };
          });
          picker.querySelectorAll('button[data-mchain-move]').forEach((btn) => {
            btn.onclick = () => {
              const id = btn.getAttribute('data-mchain-move');
              const dir = Number(btn.getAttribute('data-dir'));
              const idx = selected.indexOf(id);
              const swap = idx + dir;
              if (idx < 0 || swap < 0 || swap >= selected.length) return;
              [selected[idx], selected[swap]] = [selected[swap], selected[idx]];
              paint();
            };
          });
        };
        paint();

        document.getElementById('mchain-save').onclick = async () => {
          const btn = document.getElementById('mchain-save');
          btn.disabled = true;
          try {
            const res = await api(`/admin/api/libraries/${encodeURIComponent(lib.id)}/metadata-sources`, {
              method: 'PUT',
              body: { sourceIds: selected.slice() },
            });
            const needsRematch = Boolean(res && res.chainState && res.chainState.needsRematch);
            toast(needsRematch
              ? '顺延链已保存，请通过「刮削 ▾ → 全量重匹配」应用新优先级'
              : '顺延链已保存');
            closeModal();
            if (onSaved) onSaved();
          } catch (err) {
            btn.disabled = false;
            toast(err.message, 'error');
          }
        };
      },
    });
  }

  function openMappingExportPreviewModal(exportPayload, previewRes, repoPRUrl) {
    const res = previewRes || {};
    const count = Number(res.count || 0);
    const excludedNsfw = Number(res.excludedNsfw || 0);
    const skippedPrivacy = Number(res.skippedPrivacy || 0);
    const ndjsonText = typeof res.ndjson === 'string' ? res.ndjson : '';
    let sampleRows = Array.isArray(res.sample) ? res.sample.slice(0, 30) : [];
    if (sampleRows.length === 0 && ndjsonText) {
      sampleRows = ndjsonText.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 30);
    }
    const parsedSample = sampleRows.map((item) => {
      if (item && typeof item === 'object') return item;
      try { return JSON.parse(String(item)); } catch (_) { return { key: String(item) }; }
    });
    const rawPreviewLines = ndjsonText
      ? ndjsonText.split('\n').filter((l) => l.trim()).slice(0, 30).join('\n')
      : parsedSample.map((r) => JSON.stringify(r)).join('\n');

    openModal({
      title: '脱敏映射包导出预览（mangaalpha_mapping_v1）',
      maxWidth: '820px',
      bodyHTML: `
        <div class="extmeta-export-preview-meta">
          <span class="badge badge-success">可导出脱敏条数：${count.toLocaleString()}</span>
          <span class="badge">已排除 NSFW：${excludedNsfw.toLocaleString()}</span>
          <span class="badge ${skippedPrivacy > 0 ? 'badge-warn' : ''}">隐私规则拦截：${skippedPrivacy.toLocaleString()}</span>
        </div>
        <p style="margin:0 0 12px;font-size:12.5px;color:var(--text-secondary);line-height:1.6">
          导出引擎已自动剔除本地磁盘路径、私有 IP、凭据与 URL；请抽检下方前 ${parsedSample.length} 条样本，确认不包含私人目录名或敏感信息后再下载提交 PR。
        </p>
        ${parsedSample.length === 0
          ? `<div class="empty-box">暂无符合筛选条件的可导出脱敏映射记录。</div>`
          : `
            <div class="table-wrap" style="margin-bottom:12px">
              <table class="data-table">
                <thead><tr><th>主键 (key)</th><th>原始键 (rawKey)</th><th>作者</th><th>目标源</th><th>目标 ID</th><th>来源</th><th>分级</th></tr></thead>
                <tbody>
                  ${parsedSample.map((r) => `
                    <tr>
                      <td class="cell-wrap">${esc(r.key || '')}</td>
                      <td class="cell-wrap">${esc(r.rawKey || '—')}</td>
                      <td>${esc(r.author || '—')}</td>
                      <td><span class="badge">${esc(r.targetSource || '')}</span></td>
                      <td><code>${esc(r.targetId || '')}</code></td>
                      <td><span class="badge">${esc(r.origin || '—')}</span></td>
                      <td>${r.isNsfw ? `<span class="badge badge-danger">NSFW</span>` : `<span class="badge">常规</span>`}</td>
                    </tr>`).join('')}
                </tbody>
              </table>
            </div>
            <details>
              <summary style="cursor:pointer;font-size:12.5px;color:var(--text-secondary);margin-bottom:6px">查看原始 NDJSON 文本（前 30 行）</summary>
              <pre class="extmeta-ndjson-preview">${esc(rawPreviewLines)}</pre>
            </details>
          `}
        <div style="margin-top:12px;font-size:12px;color:var(--text-muted)">
          共享方式：下载 <code>.ndjson</code> 后，前往社区元数据仓库提交 Pull Request（详见 <code>docs/METADATA_SOURCES.md</code>）。
        </div>
      `,
      footHTML: `
        <a href="${esc(extSafeHttpURL(repoPRUrl) || 'https://github.com/BlackMuseCode/mangaalpha-metadata-repo')}" target="_blank" rel="noopener noreferrer" class="btn">前往社区仓库提 PR ↗</a>
        <button type="button" class="btn btn-primary" id="extmeta-export-download-btn" ${count <= 0 && !ndjsonText ? 'disabled' : ''}>下载 .ndjson</button>
      `,
      onMount: () => {
        const dlBtn = document.getElementById('extmeta-export-download-btn');
        if (!dlBtn) return;
        dlBtn.onclick = async () => {
          dlBtn.disabled = true;
          try {
            if (ndjsonText) {
              if (!extTriggerBlobDownload('mangaalpha-mappings.ndjson', ndjsonText)) {
                throw new Error('当前环境不支持浏览器 Blob 下载');
              }
              toast(`已导出 ${count} 条脱敏映射 (.ndjson)`);
              return;
            }
            const uid = (typeof state === 'object' && state && state.auth && state.auth.userId) || '';
            const headers = { 'Content-Type': 'application/json', 'X-FK115-UI': '1' };
            if (uid) headers['X-FK115-User-Id'] = uid;
            const resp = await fetch('/admin/api/metadata/mappings/export', {
              method: 'POST',
              credentials: 'same-origin',
              headers,
              body: JSON.stringify(Object.assign({}, exportPayload, { preview: false })),
            });
            if (!resp.ok) throw new Error(`导出下载失败 (${resp.status})`);
            const blob = await resp.blob();
            if (!extTriggerBlobDownload('mangaalpha-mappings.ndjson', blob)) {
              throw new Error('当前环境不支持浏览器 Blob 下载');
            }
            toast('脱敏映射包已开始下载');
          } catch (err) {
            toast(err.message, 'error');
          } finally {
            if (dlBtn.isConnected) dlBtn.disabled = false;
          }
        };
      },
    });
  }

  async function renderAdminBangumi(body) {
    const [st, libs, tracker, extOverview] = await Promise.all([
      api('/admin/api/bangumi/status'),
      api('/admin/api/libraries'),
      api('/admin/api/bangumi/tracker?limit=0').catch(() => ({})),
      api('/admin/api/metadata/overview').catch(() => ({})),
    ]);
    paintAdminBangumi(body, st, libs || [], tracker || {}, extOverview || {});
  }

  function paintAdminBangumi(body, st, libs = [], tracker = {}, extOverview = {}) {
    const arch = st.archive || {};
    const archSrc = st.archiveSource || { source: 'zh_cn', customUrl: '', metaUrl: '' };
    const defaultDowForSrc = archSrc.source === 'official' ? 3 : 4;
    const sched = st.archiveSchedule || { enabled: false, frequency: 'weekly', dayOfWeek: defaultDowForSrc, dayOfMonth: 1, timeOfDay: '06:00' };
    const tr = tracker || {};
    const ov = extOverview || {};
    const recommendedRepoUrl = ov.recommendedRepoUrl || DEFAULT_RECOMMENDED_META_REPO_URL;
    const repos = Array.isArray(ov.repos) ? ov.repos : [];
    const extSources = Array.isArray(ov.sources) ? ov.sources : [];
    const ovArch = (ov.archive && typeof ov.archive === 'object') ? ov.archive : {};
    const archReady = Boolean(arch.ready !== undefined ? arch.ready : ovArch.ready);
    const archNeedsTankobonReimport = Boolean(
      archReady && (arch.needsTankobonReimport || st.needsTankobonReimport || ovArch.needsTankobonReimport)
    );
    const activeSyncs = Array.isArray(ov.syncs) ? ov.syncs : (Array.isArray(ov.activeSyncs) ? ov.activeSyncs : []);
    const onlineEnrich = ov.onlineEnrich || ov.onlineEnrichStatus || null;

    if (typeof state === 'object' && state) {
      const nameMap = Object.assign({}, state.extSourceNames || {});
      extSources.forEach((s) => { if (s && s.id && s.name) nameMap[s.id] = s.name; });
      state.extSourceNames = nameMap;
    }

    const activeSyncBySource = new Map();
    activeSyncs.forEach((job) => {
      if (job && job.sourceId && (job.status === 'running' || job.status === 'queued')) {
        activeSyncBySource.set(job.sourceId, job);
      }
    });
    const attachedDictionaries = new Set(extSources
      .filter((s) => s.titleMode && extSchemaFormatMeta(s).raw === 'gallery_v1')
      .map((s) => s.tagDictSourceId).filter(Boolean));
    const bundledRepoKeys = new Map();
    repos.forEach((repo) => {
      try {
        const items = JSON.parse(repo.rawJson || '{}').sources || [];
        const keys = items.filter((s) => s.kind === 'offline_sqlite' && s.schema === 'gallery_v1').map((s) => s.defaultTagDictId);
        items.filter((s) => s.kind === 'tag_dictionary' && s.hiddenInBundle).forEach((s) => keys.push(s.id));
        bundledRepoKeys.set(repo.id, new Set(keys.filter(Boolean)));
      } catch (_) {}
    });
    const visibleMarketSources = extSources.filter((s) => s.kind !== 'bangumi_archive' &&
      !(s.kind === 'tag_dictionary' && (attachedDictionaries.has(s.id) || bundledRepoKeys.get(s.repoId)?.has(s.sourceKey))));
    const sourceByID = new Map(extSources.map((s) => [s.id, s]));
    const openDictStatus = document.getElementById('ems-dict-status');
    const openGallery = openDictStatus && sourceByID.get(openDictStatus.getAttribute('data-gallery-source'));
    if (openGallery) {
      const dictID = openGallery.tagDictSourceId;
      openDictStatus.textContent = extGalleryDictionaryStatus(sourceByID.get(dictID), activeSyncBySource.has(dictID));
    }
    const tagDictSources = extSources.filter((s) => s.kind === 'tag_dictionary');
    const topLevelLibs = libs.filter((l) => !l.unionParentId);
    const onlineEnrichRunning = Boolean(onlineEnrich && (onlineEnrich.running || onlineEnrich.status === 'running'));
    const onlineEnrichCooldown = Boolean(onlineEnrich && (onlineEnrich.circuitOpen || onlineEnrich.status === 'cooldown'));
    const onlineTotal = Number((onlineEnrich && onlineEnrich.total) || 0);
    const onlineProcessed = Number((onlineEnrich && onlineEnrich.processed) || 0);
    const onlineMatched = Number((onlineEnrich && onlineEnrich.matched) || 0);
    const onlineFailed = Number((onlineEnrich && onlineEnrich.failed) || 0);
    const onlineHTTPStatus = Number((onlineEnrich && onlineEnrich.httpStatus) || 0);
    const showOnlineEnrichBanner = Boolean(
      onlineEnrich && (
        onlineEnrichRunning
        || onlineEnrichCooldown
        || onlineHTTPStatus > 0
        || Boolean(onlineEnrich.cooldownUntil)
        || Boolean(onlineEnrich.lastError)
        || (onlineTotal + onlineProcessed + onlineMatched + onlineFailed) > 0
        || (onlineEnrich.status && onlineEnrich.status !== 'idle')
      )
    );

    const prevRepoEl = document.getElementById('extmeta-repo-url');
    const editingRepo = prevRepoEl && document.activeElement === prevRepoEl;
    const repoDraftVal = prevRepoEl ? prevRepoEl.value : ((typeof state === 'object' && state && typeof state.extMetaRepoDraft === 'string') ? state.extMetaRepoDraft : '');
    const repoSelStart = editingRepo ? prevRepoEl.selectionStart : null;
    const repoSelEnd = editingRepo ? prevRepoEl.selectionEnd : null;

    const prevGuideEl = document.getElementById('extmeta-guide-details');
    const guideOpen = prevGuideEl ? Boolean(prevGuideEl.open) : Boolean(state && state.extMetaGuideOpen);

    const exportOpen = Boolean(document.getElementById('extmeta-export-card')?.open);
    const prevExportAllLibsEl = document.getElementById('extmeta-export-all-libs');
    const prevExportIncludeNsfwEl = document.getElementById('extmeta-export-include-nsfw');
    const prevExportOriginsEls = Array.from(document.querySelectorAll('input[data-extmeta-export-origin]'));
    const prevExportLibEls = Array.from(document.querySelectorAll('input[data-extmeta-export-lib]'));
    const exportDraft = {
      allLibs: prevExportAllLibsEl ? Boolean(prevExportAllLibsEl.checked) : (state && state.extMetaExportDraft ? Boolean(state.extMetaExportDraft.allLibs) : true),
      libraryIds: prevExportLibEls.length > 0
        ? prevExportLibEls.filter((c) => c.checked).map((c) => c.value)
        : ((state && state.extMetaExportDraft && Array.isArray(state.extMetaExportDraft.libraryIds)) ? state.extMetaExportDraft.libraryIds : []),
      origins: prevExportOriginsEls.length > 0
        ? prevExportOriginsEls.filter((c) => c.checked).map((c) => c.value)
        : ((state && state.extMetaExportDraft && Array.isArray(state.extMetaExportDraft.origins)) ? state.extMetaExportDraft.origins : ['manual', 'agent']),
      includeNsfw: prevExportIncludeNsfwEl ? Boolean(prevExportIncludeNsfwEl.checked) : Boolean(state && state.extMetaExportDraft && state.extMetaExportDraft.includeNsfw),
    };

    const dlPct = arch.totalBytes > 0 ? Math.min(100, Math.round((arch.downloadedBytes / arch.totalBytes) * 100)) : 0;
    const prevInput = document.getElementById('bgm-proxy-url');
    const editingProxy = prevInput && document.activeElement === prevInput;
    const proxyInputVal = editingProxy ? prevInput.value : (st.proxyUrl || '');
    const selStart = editingProxy ? prevInput.selectionStart : null;
    const selEnd = editingProxy ? prevInput.selectionEnd : null;
    const oauthAppBox = document.getElementById('bgm-oauth-app-box');
    const editingOAuthApp = oauthAppBox && oauthAppBox.contains(document.activeElement);
    const trackerCustomIDDraft = editingOAuthApp ? (document.getElementById('bgm-tracker-oauth-cid')?.value ?? (tr.customOAuthClientId || '')) : (tr.customOAuthClientId || '');
    const trackerCustomSecDraft = editingOAuthApp ? (document.getElementById('bgm-tracker-oauth-csec')?.value || '') : '';
    const agentIncludeNsfw = !!state.bgmAgentIncludeNsfw;
    const buildAgentPrompt = (includeNsfw) => {
      const base = location.origin;
      const guideUrl = `${base}/api/agent/v1/guide`;
      const nsfwNote = includeNsfw
        ? '本次请同时包含 NSFW 作品（使用 nsfw=all）。'
        : '本次仅处理非 NSFW 作品（默认 nsfw=exclude）。';
      return `请帮我把 MangaAlpha（${base}）中规则未命中的漫画精确匹配并绑定 Bangumi 条目。\n请先读取公开内置指引：${guideUrl}\n然后严格按指引完成两步：\n1. 如尚未授权，先发起一键授权请求并把「授权确认链接」和「核对码」发给我，待我点击批准后自动领取 API Key；\n2. 领取授权后按内置防幻觉 SOP 逐条核实候选并批量绑定。${nsfwNote}\n遇到 Agent API 能力缺口或疑似 Bug 时，按内置指引生成脱敏 Markdown 草稿和 GitHub Issue 模板链接，交由我审阅后自行提交。勿代发或泄露隐私。`;
    };
    const agentPromptText = buildAgentPrompt(agentIncludeNsfw);
    const srcForm = document.getElementById('bgm-arch-source-form');
    const editingSrc = srcForm && srcForm.contains(document.activeElement);
    const srcState = editingSrc ? {
      source: document.getElementById('bgm-arch-source')?.value || archSrc.source || 'zh_cn',
      customUrl: document.getElementById('bgm-arch-custom-url')?.value ?? (archSrc.customUrl || ''),
    } : {
      source: archSrc.source || 'zh_cn',
      customUrl: archSrc.customUrl || '',
    };
    const schedForm = document.getElementById('bgm-arch-sched-form');
    const editingSched = schedForm && schedForm.contains(document.activeElement);
    const schedState = editingSched ? {
      enabled: document.getElementById('bgm-arch-sched-enabled')?.checked ?? !!sched.enabled,
      frequency: document.getElementById('bgm-arch-sched-freq')?.value || sched.frequency || 'weekly',
      dayOfWeek: Number(document.getElementById('bgm-arch-sched-dow')?.value ?? sched.dayOfWeek ?? defaultDowForSrc),
      dayOfMonth: Number(document.getElementById('bgm-arch-sched-dom')?.value ?? sched.dayOfMonth ?? 1),
      timeOfDay: document.getElementById('bgm-arch-sched-time')?.value || sched.timeOfDay || '06:00',
    } : {
      enabled: !!sched.enabled,
      frequency: sched.frequency || 'weekly',
      dayOfWeek: Number(sched.dayOfWeek ?? defaultDowForSrc),
      dayOfMonth: Number(sched.dayOfMonth ?? 1),
      timeOfDay: sched.timeOfDay || '06:00',
    };
    const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const checkResultLabel = (r) => ({
      up_to_date: '已是最新（已跳过下载）',
      updated: '已下载并更新离线库',
      failed: '检查或更新失败',
      canceled: '已取消',
    }[r] || r || '');

    body.innerHTML = `
      <div class="stat-grid stat-grid-4">
        <div class="stat-box"><div class="k">总系列数</div><div class="v">${Number(st.totalSeries || 0).toLocaleString()}${(!st.showNsfw && st.nsfwCount > 0) ? `<span class="stat-note">已隐藏 NSFW ${Number(st.nsfwCount).toLocaleString()} 部</span>` : ''}</div></div>
        <div class="stat-box"><div class="k">已匹配</div><div class="v" style="color:var(--success)">${Number(st.matchedCount || 0).toLocaleString()}</div></div>
        <div class="stat-box"><div class="k">待刮削</div><div class="v">${Number(st.pendingCount || 0).toLocaleString()}</div></div>
        <div class="stat-box"><div class="k">未匹配</div><div class="v" style="color:var(--warn)">${Number(st.unmatchedCount || 0).toLocaleString()}</div></div>
      </div>

      <details class="card extmeta-guide-card" id="extmeta-guide-details" ${guideOpen ? 'open' : ''}>
        <summary class="extmeta-guide-summary">
          <span class="extmeta-guide-title">
            <span class="extmeta-guide-caret">▶</span>
            <span>新手引导：多源元数据刮削、市场订阅与顺延链配置说明</span>
          </span>
          <span class="badge">快速上手</span>
        </summary>
        <div class="extmeta-guide-body">
          <ol class="extmeta-guide-list">
            <li><strong>内置 Bangumi 离线索引库</strong>：在下方「Bangumi 离线索引库」拉取中文简介增强镜像或官方原版快照，即可本地毫秒级完成常规漫画匹配，并支持 <code>api.bgm.tv</code> 实时搜索与 AI Agent 协助。</li>
            <li><strong>元数据市场与源管理</strong>。订阅仓库 <code>repo.json</code>，按需启用并下载扩展离线 SQLite 图库、标签翻译词典或社区脱敏映射包。</li>
            <li><strong>在书库管理刮削并配置顺延链</strong>。可在书库卡片或多选工具栏启动刮削，通过「顺延链」为每个顶层书库设置 <code>#1 → #2 → ...</code>。默认使用内置 Bangumi 源，所有离线源均未命中时由已启用的社区映射包兜底。 <a href="/admin?tab=libraries" data-nav style="color:var(--accent);font-weight:600">前往书库管理 →</a></li>
          </ol>
        </div>
      </details>

      <div class="card" id="extmeta-agent-card">
        <div class="section-head" style="margin-bottom:8px">
          <h3>使用 AI Agent 协助匹配未命中作品</h3>
          <span class="badge ${Number(st.unmatchedCount || 0) > 0 ? 'badge-accent' : 'badge-success'}">未命中 ${Number(st.unmatchedCount || 0).toLocaleString()} 部 · 待刮削 ${Number(st.pendingCount || 0).toLocaleString()} 部</span>
        </div>
        <p style="margin:0 0 10px;font-size:12.5px;color:var(--text-secondary);line-height:1.65">
          无需在服务器配置大模型 Key：直接将下方提示词复制给你手头的 <strong>Claude Code / Codex / Cursor / Antigravity / OpenClaw</strong> 等 AI Agent。
          Agent 会自动读取公开内置指引（不含任何私密书库数据），发给你一个带<strong>核对码</strong>的一键授权链接；你点击批准后，Agent 自动按防幻觉 SOP 核实候选并批量绑定。
        </p>
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:10px">
          <button type="button" class="btn btn-primary btn-sm" id="bgm-agent-copy-btn">复制给 AI Agent</button>
          <a class="btn btn-sm" href="/api/agent/v1/guide" target="_blank" rel="noopener noreferrer">查看内置匹配指引 ↗</a>
          <label class="check-row" style="font-size:12.5px;color:var(--text-secondary)">
            <input type="checkbox" id="bgm-agent-include-nsfw" ${agentIncludeNsfw ? 'checked' : ''}>
            <span>本次包含 NSFW 作品（默认排除）</span>
          </label>
        </div>
        <pre id="bgm-agent-prompt-box" class="code-box" style="margin:0;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.6;user-select:all">${esc(agentPromptText)}</pre>
      </div>

      <div class="grid-2" style="align-items:start">
        <div class="card" id="bgm-nsfw-info-card">
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px">
            <div>
              <h3 style="margin:0 0 4px">NSFW 分级识别与按账号隔离</h3>
              <div style="font-size:12.5px;color:var(--text-secondary);overflow-wrap:anywhere">
                系统自动识别 Bangumi <code>nsfw: true</code> 条目、扩展源 NSFW 条目及含成人目录特征的作品（非 <code>nsfw: true</code> 的普通受限标签作品不受影响），当前未隐藏书库中共识别 <strong>${Number(st.nsfwCount || 0).toLocaleString()}</strong> 部 NSFW 作品。默认对前台书架、Komga 客户端与 OPDS 隐藏；账号授权在「<a href="/admin?tab=users" data-nav style="color:var(--accent)">用户管理</a>」配置，个人显示开关在「<a href="/account" data-nav style="color:var(--accent)">账号设置</a>」调整。
              </div>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:8px">
              <a href="/admin?tab=users" data-nav class="btn btn-sm">前往用户管理</a>
              <a href="/account" data-nav class="btn btn-sm">前往账号设置</a>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="section-head" style="margin-bottom:8px">
            <h3>网络代理设置（Bangumi 与扩展元数据通用）</h3>
            <span class="badge ${st.proxyUrl ? 'badge-success' : ''}">${st.proxyUrl ? '已启用代理' : '当前为直连'}</span>
          </div>
          <p style="font-size:12.5px;color:var(--text-secondary);margin:0 0 12px">
            统一加速 GitHub 离线快照与元数据市场下载（中文简介增强版 / <code>bangumi/Archive</code> / 扩展源仓库）、软件版本更新检测与下载、<code>api.bgm.tv</code> 检索与封面抓取。<strong>仅作用于元数据与 GitHub 相关请求，绝不影响 115 网盘与 WebDAV 流量。</strong>
          </p>
          <div class="inline-action-bar">
            <input type="text" id="bgm-proxy-url" value="${esc(proxyInputVal)}" placeholder="留空直连；支持 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080" style="height:36px;padding:0 11px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg-input);color:var(--text)">
            <button type="button" class="btn btn-primary" id="bgm-proxy-save">保存代理</button>
            <button type="button" class="btn" id="bgm-proxy-test">测试连通性与延迟</button>
            ${st.proxyUrl ? `<button type="button" class="btn" id="bgm-proxy-clear">清空改回直连</button>` : ''}
          </div>
          <div id="bgm-proxy-probe-result" style="margin-top:10px;font-size:12.5px">${state.bgmProxyProbeHTML || ''}</div>
        </div>
      </div>

      <div class="card">
        <h3>Bangumi 离线索引库</h3>
        <p style="font-size:12.5px;color:var(--text-secondary)">
          支持默认<strong>中文简介增强镜像</strong>（全站非 NSFW 外文简介 AI 翻译为简体中文，与官方 100% 同构）或切换回 <code>bangumi/Archive</code> 官方原版 / 自定义源。拉取快照并校验 SHA256 后流式导入全量书籍主条目，几万部漫画可在本地 SQLite 毫秒级完成匹配，零 API 限流风险。
        </p>
        <form id="bgm-arch-source-form" style="margin:10px 0 12px;padding:10px 12px;border-radius:8px;background:var(--bg-input);border:1px solid var(--border)">
          <div style="font-size:12.5px;font-weight:600;margin-bottom:6px">离线快照数据源</div>
          <div class="inline-action-bar">
            <select id="bgm-arch-source" style="height:30px;padding:0 8px;border-radius:7px;border:1px solid var(--border-strong);background:var(--bg-card);color:var(--text)">
              <option value="zh_cn" ${srcState.source === 'zh_cn' ? 'selected' : ''}>中文简介增强镜像（默认 · xJogger/bangumi-archive-zh）</option>
              <option value="official" ${srcState.source === 'official' ? 'selected' : ''}>Bangumi 官方原版（bangumi/Archive）</option>
              <option value="custom" ${srcState.source === 'custom' ? 'selected' : ''}>自定义兼容源（aux/latest.json）</option>
            </select>
            <button type="submit" class="btn btn-sm" ${arch.updating ? 'disabled' : ''}>保存源</button>
          </div>
          <div id="bgm-arch-custom-wrap" style="margin-top:8px;display:${srcState.source === 'custom' ? '' : 'none'}">
            <input type="url" id="bgm-arch-custom-url" value="${esc(srcState.customUrl)}" placeholder="https://raw.githubusercontent.com/.../aux/latest.json" style="width:100%;height:30px;padding:0 10px;border-radius:7px;border:1px solid var(--border-strong);background:var(--bg-card);color:var(--text)">
          </div>
          ${archSrc.metaUrl ? `<div style="margin-top:6px;font-size:11.5px;color:var(--text-muted);word-break:break-all">当前元数据地址：<code>${esc(archSrc.metaUrl)}</code></div>` : ''}
        </form>
        <div style="font-size:13px;margin:12px 0;display:grid;gap:4px">
          <div>状态：${archReady ? `<span class="badge badge-success">已就绪 · ${Number(arch.subjectCount || 0).toLocaleString()} 条书籍条目</span>` : `<span class="badge badge-warn">尚未建立离线索引</span>`}</div>
          ${arch.dumpName ? `<div style="color:var(--text-muted);font-size:12px">快照版本：${esc(arch.dumpName)} · 导入于 ${fmtTime(arch.importedAt)}</div>` : ''}
          ${(arch.lastCheckAt || sched.lastCheckedAt) ? `<div style="color:var(--text-muted);font-size:12px">最近检查：${fmtTime(arch.lastCheckAt || sched.lastCheckedAt)}${checkResultLabel(arch.lastCheckResult || sched.lastResult) ? ` · ${esc(checkResultLabel(arch.lastCheckResult || sched.lastResult))}` : ''}</div>` : ''}
          ${arch.lastSyncAt ? `<div style="color:var(--text-muted);font-size:12px">最近元数据自动同步：${fmtTime(arch.lastSyncAt)} · 增量更新 ${Number(arch.lastSyncUpdatedSeries || 0).toLocaleString()} 部作品</div>` : ''}
          ${arch.updating ? `
            <div style="margin-top:6px">
              <div style="font-size:12px;color:var(--accent);margin-bottom:4px">正在更新：${esc(arch.phase || '下载/解析中')} ${arch.totalBytes > 0 ? `(${fmtBytes(arch.downloadedBytes)} / ${fmtBytes(arch.totalBytes)} · ${dlPct}%)` : ''}</div>
              <div class="progress-track"><span style="width:${dlPct || 35}%"></span></div>
            </div>` : ''}
          ${arch.lastError ? `<div style="color:var(--danger);font-size:12px">最近错误：${esc(arch.lastError)}</div>` : ''}
          ${arch.lastSyncError ? `<div style="color:var(--danger);font-size:12px">最近同步错误：${esc(arch.lastSyncError)}</div>` : ''}
        </div>
        ${archNeedsTankobonReimport ? `
        <div class="extmeta-warn-banner" id="bgm-arch-tankobon-banner" role="alert">
          <div class="extmeta-warn-banner-body">
            <strong>⚠ 需要重新导入：</strong>
            <span>当前 Bangumi 离线库版本早于 v6。重新导入后即可使用完整书籍关联，并自动补匹配番外、画集和第 0 卷。</span>
          </div>
          <button type="button" class="btn btn-sm" id="bgm-arch-reimport-tankobon-btn" ${arch.updating ? 'disabled' : ''}>重新导入离线库</button>
        </div>` : ''}
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn btn-primary" id="bgm-arch-update" ${arch.updating ? 'disabled' : ''}>${archReady ? '检查并更新离线索引库' : '一键下载并构建离线索引库'}</button>
          ${arch.updating ? `<button type="button" class="btn" id="bgm-arch-cancel">取消下载</button>` : ''}
        </div>

        <form id="bgm-arch-sched-form" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border)">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
            <strong style="font-size:13px">定时检查更新（服务器本机时区）</strong>
            <label class="check-row" style="font-size:12.5px">
              <input type="checkbox" id="bgm-arch-sched-enabled" ${schedState.enabled ? 'checked' : ''}>
              <span>启用定时更新</span>
            </label>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <select id="bgm-arch-sched-freq" style="height:30px;padding:0 8px;border-radius:7px;border:1px solid var(--border-strong);background:var(--bg-input);color:var(--text)">
              <option value="weekly" ${schedState.frequency === 'weekly' ? 'selected' : ''}>每周</option>
              <option value="monthly" ${schedState.frequency === 'monthly' ? 'selected' : ''}>每月</option>
            </select>
            <select id="bgm-arch-sched-dow" style="height:30px;padding:0 8px;border-radius:7px;border:1px solid var(--border-strong);background:var(--bg-input);color:var(--text);display:${schedState.frequency === 'weekly' ? '' : 'none'}">
              ${weekdays.map((lbl, idx) => `<option value="${idx}" ${schedState.dayOfWeek === idx ? 'selected' : ''}>${lbl}</option>`).join('')}
            </select>
            <select id="bgm-arch-sched-dom" style="height:30px;padding:0 8px;border-radius:7px;border:1px solid var(--border-strong);background:var(--bg-input);color:var(--text);display:${schedState.frequency === 'monthly' ? '' : 'none'}">
              ${Array.from({ length: 28 }, (_, i) => i + 1).map((d) => `<option value="${d}" ${schedState.dayOfMonth === d ? 'selected' : ''}>每月 ${d} 日</option>`).join('')}
            </select>
            <input type="time" id="bgm-arch-sched-time" value="${esc(schedState.timeOfDay)}" style="height:30px;padding:0 8px;border-radius:7px;border:1px solid var(--border-strong);background:var(--bg-input);color:var(--text)">
            <button type="submit" class="btn btn-sm">保存定时</button>
          </div>
          <div style="margin-top:6px;font-size:11.5px;color:var(--text-muted);line-height:1.5">
            ${sched.enabled && sched.nextRunAt ? `下次计划检查：<strong>${fmtTime(sched.nextRunAt)}</strong> · ` : ''}${archSrc.source === 'official'
              ? '官方原版每周三约 05:04 发布新快照（默认推荐周三 06:00）；'
              : '上游每周三约 05:04 发布，中文增强镜像于周三上午完成增量翻译发布（默认推荐周四 06:00，切换数据源时若未自定义时间会自动同步对应默认日）；'}快照未更新自动跳过下载，导入新版后自动本地增量同步已匹配作品的未锁定元数据（不重下封面、不覆盖手动锁定字段）。
          </div>
        </form>
      </div>

      ${showOnlineEnrichBanner ? `
            <div class="extmeta-enrich-banner">
              <span class="badge ${onlineEnrichCooldown ? 'badge-danger' : onlineEnrichRunning ? 'badge-accent' : ''}">
                ${onlineEnrichCooldown ? '在线补全已熔断保护' : onlineEnrichRunning ? '在线补全运行中' : onlineEnrich.status === 'canceled' ? '在线补全已取消' : onlineEnrich.status === 'success' ? '在线补全已完成' : '在线补全状态'}
              </span>
              <span>已处理 ${onlineProcessed}${onlineTotal > 0 ? ` / ${onlineTotal}` : ''}${(onlineEnrich.matched != null || onlineEnrich.failed != null) ? ` · 命中 ${onlineMatched} · 失败 ${onlineFailed}` : ''}</span>
              ${onlineHTTPStatus > 0 ? `<span class="badge badge-warn">HTTP ${onlineHTTPStatus}</span>` : ''}
              ${onlineEnrich.cooldownUntil ? `<span class="badge badge-warn">冷却至：${fmtTime(onlineEnrich.cooldownUntil)}</span>` : ''}
              ${onlineEnrich.lastError ? `<span style="color:var(--danger)">${esc(onlineEnrich.lastError)}</span>` : ''}
            </div>` : ''}

      <div class="card" id="extmeta-market-card">
        <div class="section-head" style="margin-bottom:8px">
          <h3>元数据市场与源管理</h3>
          <button type="button" class="btn btn-sm" id="extmeta-source-add-btn">+ 手动添加自定义源</button>
        </div>
        <p style="font-size:12.5px;color:var(--text-secondary);margin:0 0 10px">
          通过标准 <code>mangaalpha-repo-v1</code> 仓库清单订阅社区离线图库、标签翻译词典与脱敏映射包，也可手动接入服务器本地 SQLite 文件或兼容在线 API。
        </p>
        <div class="inline-action-bar">
          <input type="url" id="extmeta-repo-url" value="${esc(repoDraftVal)}" placeholder="输入元数据仓库 repo.json 地址（https://.../repo.json）" style="height:36px;padding:0 11px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg-input);color:var(--text)">
          <button type="button" class="btn btn-primary" id="extmeta-repo-subscribe-btn">订阅仓库</button>
        </div>
        <div class="extmeta-rec-row">
          <button type="button" class="btn btn-sm btn-rec-fill" id="extmeta-repo-fill-rec">填入社区推荐仓库地址</button>
          <span class="field-hint">点击仅预填地址，确认无误后再点击「订阅仓库」（不自动发起请求）。</span>
        </div>

        <div class="extmeta-subdivider">
          <div style="font-size:13px;font-weight:600;margin-bottom:8px">已订阅仓库（${repos.length}）</div>
          ${repos.length === 0
            ? `<div class="empty-box" style="padding:18px">暂未订阅外部元数据仓库。</div>`
            : `<div class="extmeta-repo-list">
                ${repos.map((r) => {
                  const safeHome = extSafeHttpURL(r.homepage);
                  return `
                    <div class="extmeta-repo-item">
                      <div class="extmeta-repo-info">
                        <div class="extmeta-source-title-row">
                          <strong>${esc(r.name || r.url)}</strong>
                          ${r.repoVersion ? `<span class="badge badge-accent">${esc(r.repoVersion)}</span>` : ''}
                          ${r.enabled === false ? `<span class="badge badge-warn">已停用</span>` : ''}
                        </div>
                        ${r.description ? `<div style="font-size:12px;color:var(--text-secondary);margin-top:3px">${esc(r.description)}</div>` : ''}
                        <div class="extmeta-repo-url"><code>${esc(r.url)}</code></div>
                        <div class="extmeta-source-meta">
                          <span>上次同步：${fmtTime(r.lastSyncedAt)}</span>
                          ${safeHome ? `<a href="${esc(safeHome)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">仓库主页 ↗</a>` : ''}
                        </div>
                        ${r.lastError ? `<div class="extmeta-source-err">同步错误：${esc(r.lastError)}</div>` : ''}
                      </div>
                      <div class="extmeta-repo-actions">
                        <button type="button" class="btn btn-sm" data-extmeta-repo-refresh="${esc(r.id)}">刷新</button>
                        <button type="button" class="btn btn-sm" data-extmeta-repo-del="${esc(r.id)}" data-extmeta-repo-name="${esc(r.name || r.url)}">删除</button>
                      </div>
                    </div>`;
                }).join('')}
              </div>`}
        </div>

        <div class="extmeta-subdivider" style="margin-bottom:0">
          <div class="section-head" style="margin-bottom:8px">
            <span style="font-size:13px;font-weight:600">已配置扩展数据源（${visibleMarketSources.length}）</span>
            <span class="badge">${visibleMarketSources.filter((s) => s.ready).length} 个已就绪</span>
          </div>
          ${visibleMarketSources.length === 0
            ? `<div class="empty-box" style="padding:18px">暂无扩展数据源，请订阅仓库或点击右上角「+ 手动添加自定义源」。</div>`
            : `<div class="extmeta-source-list">
                ${visibleMarketSources.map((s) => {
                  const km = extSourceKindMeta(s.kind);
                  const sf = extSchemaFormatMeta(s);
                  const syncJob = activeSyncBySource.get(s.id);
                  const syncPct = syncJob && syncJob.totalBytes > 0
                    ? Math.min(100, Math.round((Number(syncJob.downloadedBytes || 0) / Number(syncJob.totalBytes)) * 100))
                    : 35;
                  const indexedCount = Number((syncJob && (syncJob.indexedEntries ?? syncJob.indexed)) || 0);
                  const rawPhase = syncJob ? String(syncJob.phase || syncJob.status || '').trim() : '';
                  const syncPhaseLabel = ({
                    downloading: '下载中',
                    indexing: '建索引中',
                    syncing: '同步中',
                    running: '同步中',
                  }[rawPhase] || rawPhase || '同步中');
                  const dict = sourceByID.get(s.tagDictSourceId);
                  const isGallery = sf.raw === 'gallery_v1';
                  const dictStatus = extGalleryDictionaryStatus(dict, activeSyncBySource.has(s.tagDictSourceId));
                  return `
                    <div class="extmeta-source-card">
                      <div class="extmeta-source-head">
                        <div class="extmeta-source-info">
                          <div class="extmeta-source-title-row">
                            <strong>${esc(s.name)}</strong>
                            <span class="badge ${km.cls}">${esc(km.label)}</span>
                            ${sf.label ? `<span class="badge ${sf.cls}" title="${esc(sf.raw)}">${esc(sf.label)}</span>` : ''}
                            <span class="badge ${s.ready ? 'badge-success' : 'badge-warn'}">${s.ready ? '已就绪' : '未就绪'}</span>
                            <span class="badge ${s.enabled ? 'badge-accent' : ''}">${s.enabled ? '已启用' : '已停用'}</span>
                            ${s.kind === 'offline_sqlite' && s.importCovers ? `<span class="badge badge-accent">匹配时导入内嵌封面</span>` : ''}
                            ${s.onlineEnabled ? `<span class="badge badge-warn">在线补全已开</span>` : ''}
                          </div>
                          ${s.description ? `<div style="font-size:12px;color:var(--text-secondary);margin-top:4px">${esc(s.description)}</div>` : ''}
                          ${extWalWarningHTML(s)}
                          <div class="extmeta-source-meta">
                            <span>条目数：<strong>${Number(s.entryCount || 0).toLocaleString()}</strong></span>
                            ${Number(s.fileSize || 0) > 0 ? `<span>体积：${fmtBytes(s.fileSize)}</span>` : ''}
                            <span>更新频率：${esc(extAutoUpdateLabel(s.autoUpdate))}</span>
                            <span>上次更新：${fmtTime(s.lastUpdatedAt)}</span>
                            ${isGallery ? `<span>标题策略：${esc((EXT_GALLERY_TITLE_MODES[s.titleMode] || EXT_GALLERY_TITLE_MODES.zh_clean)[0])}</span>
                              <span>标签翻译：${esc(extTagDisplayModeLabel(s.tagDisplayMode))}${s.tagDisplayMode === 'raw' ? '' : `（${esc(dictStatus)}）`}</span>`
                              : dict ? `<span>词典：${esc(dict.name)}（${esc(extTagDisplayModeLabel(s.tagDisplayMode))}）</span>` : ''}
                          </div>
                          ${(s.localPath || s.downloadUrl || s.onlineApiUrl) ? `
                            <div class="extmeta-source-meta">
                              ${s.localPath ? `<span>本地路径：<code>${esc(s.localPath)}</code></span>` : ''}
                              ${s.downloadUrl ? `<span>下载地址：<code>${esc(s.downloadUrl)}</code></span>` : ''}
                              ${s.onlineApiUrl ? `<span>在线 API：<code>${esc(s.onlineApiUrl)}</code></span>` : ''}
                            </div>` : ''}
                          ${syncJob ? `
                            <div class="extmeta-sync-box">
                              <div style="font-size:12px;color:var(--accent);margin-bottom:4px">
                                同步状态：${esc(syncPhaseLabel)}
                                ${syncJob.totalBytes > 0 ? ` · ${fmtBytes(syncJob.downloadedBytes)} / ${fmtBytes(syncJob.totalBytes)} (${syncPct}%)` : ''}
                                ${indexedCount > 0 ? ` · 已建索引 ${indexedCount.toLocaleString()} 条` : ''}
                              </div>
                              <div class="progress-track"><span style="width:${syncPct}%"></span></div>
                            </div>` : ''}
                          ${s.lastError ? `<div class="extmeta-source-err">最近错误：${esc(s.lastError)}</div>` : ''}
                        </div>
                        <div class="extmeta-source-actions">
                          <label class="check-row" style="margin-right:4px">
                            <input type="checkbox" data-extmeta-src-toggle="${esc(s.id)}" ${s.enabled ? 'checked' : ''}>
                            <span>启用</span>
                          </label>
                          <button type="button" class="btn btn-sm" data-extmeta-src-sync="${esc(s.id)}" data-force="false" ${syncJob ? 'disabled' : ''}>${s.ready ? '检查更新' : '立即下载'}</button>
                          <button type="button" class="btn btn-sm" data-extmeta-src-sync="${esc(s.id)}" data-force="true" ${syncJob ? 'disabled' : ''}>强制重下</button>
                          <button type="button" class="btn btn-sm" data-extmeta-src-edit="${esc(s.id)}">配置</button>
                          <button type="button" class="btn btn-sm" data-extmeta-src-del="${esc(s.id)}" data-extmeta-src-name="${esc(s.name)}">删除</button>
                        </div>
                      </div>
                    </div>`;
                }).join('')}
              </div>`}
        </div>
      </div>

      <details class="card" id="extmeta-export-card">
        <summary>
          <strong>社区脱敏映射包导出（mangaalpha_mapping_v1）</strong>
          <span class="field-hint">展开可按书库脱敏导出 .ndjson 映射包或向社区提 PR</span>
        </summary>
        <div class="extmeta-export-body">
          <p style="font-size:12.5px;color:var(--text-secondary);margin:0 0 12px">
            将手动校对或 AI Agent 确认的高质量作品绑定导出为脱敏 <code>.ndjson</code> 映射包（仅含清洗标题、作者、目标源与条目 ID，自动过滤本地路径、IP、Token 与 URL），供自己备份或向社区仓库提 PR 共建共享。
          </p>
          <div class="field">
            <label>导出书库范围</label>
            <div class="extmeta-export-checks">
              <label class="check-row">
                <input type="checkbox" id="extmeta-export-all-libs" ${exportDraft.allLibs ? 'checked' : ''}>
                <span><strong>全部书库</strong></span>
              </label>
              ${topLevelLibs.map((l) => `
                <label class="check-row">
                  <input type="checkbox" data-extmeta-export-lib="${esc(l.id)}" value="${esc(l.id)}" ${!exportDraft.allLibs && exportDraft.libraryIds.includes(l.id) ? 'checked' : ''}>
                  <span>${esc(l.name)}${l.enabled === false ? ' <span class="badge badge-warn">已隐藏</span>' : ''}</span>
                </label>`).join('')}
            </div>
          </div>
          <div class="field">
            <label>包含的绑定来源</label>
            <div class="extmeta-export-checks">
              <label class="check-row"><input type="checkbox" data-extmeta-export-origin="manual" value="manual" ${exportDraft.origins.includes('manual') ? 'checked' : ''}><span>手动绑定 (manual)</span></label>
              <label class="check-row"><input type="checkbox" data-extmeta-export-origin="agent" value="agent" ${exportDraft.origins.includes('agent') ? 'checked' : ''}><span>AI Agent 绑定 (agent)</span></label>
              <label class="check-row"><input type="checkbox" data-extmeta-export-origin="auto" value="auto" ${exportDraft.origins.includes('auto') ? 'checked' : ''}><span>自动刮削命中 (auto)</span></label>
              <label class="check-row"><input type="checkbox" data-extmeta-export-origin="mapping" value="mapping" ${exportDraft.origins.includes('mapping') ? 'checked' : ''}><span>社区映射命中 (mapping)</span></label>
            </div>
          </div>
          <div class="field">
            <label class="check-row">
              <input type="checkbox" id="extmeta-export-include-nsfw" ${exportDraft.includeNsfw ? 'checked' : ''}>
              <span>包含 NSFW 条目（默认严格排除；公开共享前请先核对社区仓库收录规范）</span>
            </label>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
            <button type="button" class="btn btn-primary" id="extmeta-export-preview-btn">预览脱敏结果</button>
            <a href="${esc(extSafeHttpURL(extDeriveRepoPRURL(recommendedRepoUrl)))}" target="_blank" rel="noopener noreferrer" class="btn btn-sm">前往社区仓库提 PR ↗</a>
            <span class="field-hint">将先在弹窗展示脱敏条数、已排除 NSFW 数与前 30 条样本，确认无误后再下载 <code>.ndjson</code>。</span>
          </div>
        </div>
      </details>

      <div class="card" id="bgm-oauth-app-box">
        <div class="section-head" style="margin-bottom:8px;flex-wrap:wrap;gap:8px">
          <div>
            <h3 style="margin:0 0 4px">Bangumi 进度追踪器（全局 OAuth 应用配置）</h3>
            <div style="font-size:12.5px;color:var(--text-secondary)">
              每个账号独立绑定自己的 Bangumi 进度同步；管理员和普通用户均可在个人「账号设置」中管理自己的授权、开关与同步记录。
            </div>
          </div>
          <a href="/account" data-nav class="btn btn-sm btn-primary">前往「账号设置」管理我的同步 →</a>
        </div>
        <div style="margin-top:10px;padding:10px 12px;border-radius:8px;background:var(--bg-input);border:1px solid var(--border)">
          <div style="font-size:12.5px;font-weight:600;color:var(--text-secondary);margin-bottom:6px">
            全局自定义 Bangumi OAuth App（可选，默认使用官方内置应用${tr.usingCustomOAuthApp ? ' · 当前已启用自定义 App' : ''}）
          </div>
          <div style="font-size:12px;color:var(--text-muted);margin-bottom:8px">
            如需覆盖全服 OAuth 应用，可在 <a href="https://bgm.tv/dev/app" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">bgm.tv/dev/app ↗</a> 自建应用（回调地址留空即可）并填入下方，对全站所有用户生效。
          </div>
          <div class="inline-action-bar">
            <input type="text" id="bgm-tracker-oauth-cid" value="${esc(trackerCustomIDDraft)}" placeholder="自定义 App ID（例如 bgm...）"
              style="height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg-card);color:var(--text)">
            <input type="password" id="bgm-tracker-oauth-csec" autocomplete="off" value="${esc(trackerCustomSecDraft)}"
              placeholder="${tr.hasCustomOAuthSecret ? '已保存自定义 App Secret（留空保持不变）' : '自定义 App Secret'}"
              style="height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg-card);color:var(--text)">
            <button type="button" class="btn btn-sm" id="bgm-tracker-oauth-app-save">保存自定义 App</button>
            ${tr.usingCustomOAuthApp ? `<button type="button" class="btn btn-sm" id="bgm-tracker-oauth-app-reset">恢复默认内置 App</button>` : ''}
          </div>
        </div>
      </div>
    `;

    if (editingProxy) {
      const restored = document.getElementById('bgm-proxy-url');
      if (restored) {
        restored.focus();
        if (selStart !== null && selEnd !== null) {
          try { restored.setSelectionRange(selStart, selEnd); } catch (_) {}
        }
      }
    }
    if (editingRepo) {
      const restoredRepo = document.getElementById('extmeta-repo-url');
      if (restoredRepo) {
        restoredRepo.focus();
        if (repoSelStart !== null && repoSelEnd !== null) {
          try { restoredRepo.setSelectionRange(repoSelStart, repoSelEnd); } catch (_) {}
        }
      }
    }

    const guideDetailsEl = document.getElementById('extmeta-guide-details');
    if (guideDetailsEl) {
      guideDetailsEl.ontoggle = () => {
        if (typeof state === 'object' && state) state.extMetaGuideOpen = Boolean(guideDetailsEl.open);
      };
    }

    const repoInputEl = document.getElementById('extmeta-repo-url');
    if (repoInputEl) {
      repoInputEl.oninput = () => {
        if (typeof state === 'object' && state) state.extMetaRepoDraft = repoInputEl.value;
      };
    }
    const fillRecBtn = document.getElementById('extmeta-repo-fill-rec');
    if (fillRecBtn && repoInputEl) {
      fillRecBtn.onclick = () => {
        repoInputEl.value = recommendedRepoUrl;
        if (typeof state === 'object' && state) state.extMetaRepoDraft = recommendedRepoUrl;
        toast('已填入社区推荐仓库地址，请确认后点击「订阅仓库」');
      };
    }
    const repoSubBtn = document.getElementById('extmeta-repo-subscribe-btn');
    if (repoSubBtn && repoInputEl) {
      repoSubBtn.onclick = async () => {
        const url = repoInputEl.value.trim();
        if (!url) {
          toast('请输入元数据仓库 repo.json 地址', 'error');
          return;
        }
        repoSubBtn.disabled = true;
        try {
          await api('/admin/api/metadata/repos', { method: 'POST', body: { url } });
          if (typeof state === 'object' && state) state.extMetaRepoDraft = '';
          toast('仓库订阅成功');
          renderAdminBangumi(body);
        } catch (err) {
          repoSubBtn.disabled = false;
          toast(err.message, 'error');
        }
      };
    }

    body.querySelectorAll('button[data-extmeta-repo-refresh]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.getAttribute('data-extmeta-repo-refresh');
        btn.disabled = true;
        try {
          await api(`/admin/api/metadata/repos/${encodeURIComponent(id)}/refresh`, { method: 'POST' });
          toast('仓库已刷新');
          renderAdminBangumi(body);
        } catch (err) {
          btn.disabled = false;
          toast(err.message, 'error');
        }
      };
    });
    body.querySelectorAll('button[data-extmeta-repo-del]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.getAttribute('data-extmeta-repo-del');
        const name = btn.getAttribute('data-extmeta-repo-name') || id;
        if (!(await confirmModal(`确认删除订阅仓库「${name}」？该仓库下的订阅源及书库链引用将一并移除。`, { title: '删除元数据仓库', confirmText: '确认删除' }))) return;
        if (!btn.isConnected) return;
        btn.disabled = true;
        try {
          await api(`/admin/api/metadata/repos/${encodeURIComponent(id)}`, { method: 'DELETE' });
          toast('已删除订阅仓库');
          renderAdminBangumi(body);
        } catch (err) {
          btn.disabled = false;
          toast(err.message, 'error');
        }
      };
    });

    const addSourceBtn = document.getElementById('extmeta-source-add-btn');
    if (addSourceBtn) {
      addSourceBtn.onclick = () => openExtMetaAddSourceModal(tagDictSources, () => renderAdminBangumi(body));
    }

    body.querySelectorAll('input[data-extmeta-src-toggle]').forEach((cb) => {
      cb.onchange = async () => {
        const id = cb.getAttribute('data-extmeta-src-toggle');
        const src = sourceByID.get(id);
        if (!src) return;
        const nextEnabled = Boolean(cb.checked);
        cb.disabled = true;
        try {
          await api(`/admin/api/metadata/sources/${encodeURIComponent(id)}`, {
            method: 'PUT',
            body: {
              enabled: nextEnabled,
              ...(!src.importCoversAuto && { importCovers: src.kind === 'offline_sqlite' ? Boolean(src.importCovers) : false }),
            },
          });
          toast(nextEnabled ? `已启用数据源「${src.name}」` : `已停用数据源「${src.name}」`);
          renderAdminBangumi(body);
        } catch (err) {
          cb.checked = !nextEnabled;
          cb.disabled = false;
          toast(err.message, 'error');
        }
      };
    });

    body.querySelectorAll('button[data-extmeta-src-sync]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.getAttribute('data-extmeta-src-sync');
        const force = btn.getAttribute('data-force') === 'true';
        btn.disabled = true;
        try {
          if (!(await startOfflineDownload(`/admin/api/metadata/sources/${encodeURIComponent(id)}/sync`, { force }))) {
            btn.disabled = false;
            return;
          }
          toast(force ? '已开始强制重下并重建索引' : '已开始检查并同步数据源');
          renderAdminBangumi(body);
        } catch (err) {
          btn.disabled = false;
          toast(err.message, 'error');
        }
      };
    });

    body.querySelectorAll('button[data-extmeta-src-edit]').forEach((btn) => {
      btn.onclick = () => {
        const src = sourceByID.get(btn.getAttribute('data-extmeta-src-edit'));
        if (src) openExtMetaSourceModal(src, tagDictSources, () => renderAdminBangumi(body));
      };
    });

    body.querySelectorAll('button[data-extmeta-src-del]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.getAttribute('data-extmeta-src-del');
        const name = btn.getAttribute('data-extmeta-src-name') || id;
        if (!(await confirmModal(`确认删除数据源「${name}」？`, { title: '删除数据源', confirmText: '确认删除' }))) return;
        if (!btn.isConnected) return;
        btn.disabled = true;
        try {
          await api(`/admin/api/metadata/sources/${encodeURIComponent(id)}`, { method: 'DELETE' });
          toast('数据源已删除');
          renderAdminBangumi(body);
        } catch (err) {
          btn.disabled = false;
          toast(err.message, 'error');
        }
      };
    });

    if (exportOpen) document.getElementById('extmeta-export-card').open = true;
    const expAllLibsEl = document.getElementById('extmeta-export-all-libs');
    const expIncludeNsfwEl = document.getElementById('extmeta-export-include-nsfw');
    const expLibCbs = Array.from(body.querySelectorAll('input[data-extmeta-export-lib]'));
    const expOriginCbs = Array.from(body.querySelectorAll('input[data-extmeta-export-origin]'));
    const syncExportDraft = () => {
      if (typeof state === 'object' && state) {
        state.extMetaExportDraft = {
          allLibs: expAllLibsEl ? Boolean(expAllLibsEl.checked) : true,
          libraryIds: expLibCbs.filter((c) => c.checked).map((c) => c.value),
          origins: expOriginCbs.filter((c) => c.checked).map((c) => c.value),
          includeNsfw: expIncludeNsfwEl ? Boolean(expIncludeNsfwEl.checked) : false,
        };
      }
    };
    if (expAllLibsEl) {
      expAllLibsEl.onchange = () => {
        if (expAllLibsEl.checked) expLibCbs.forEach((c) => { c.checked = false; });
        syncExportDraft();
      };
    }
    expLibCbs.forEach((cb) => {
      cb.onchange = () => {
        if (cb.checked && expAllLibsEl) expAllLibsEl.checked = false;
        if (!expLibCbs.some((c) => c.checked) && expAllLibsEl) expAllLibsEl.checked = true;
        syncExportDraft();
      };
    });
    expOriginCbs.forEach((cb) => { cb.onchange = syncExportDraft; });
    if (expIncludeNsfwEl) expIncludeNsfwEl.onchange = syncExportDraft;

    const expPreviewBtn = document.getElementById('extmeta-export-preview-btn');
    if (expPreviewBtn) {
      expPreviewBtn.onclick = async () => {
        syncExportDraft();
        const allLibs = expAllLibsEl ? Boolean(expAllLibsEl.checked) : true;
        const libraryIds = allLibs ? [] : expLibCbs.filter((c) => c.checked).map((c) => c.value);
        const origins = expOriginCbs.filter((c) => c.checked).map((c) => c.value);
        const includeNsfw = expIncludeNsfwEl ? Boolean(expIncludeNsfwEl.checked) : false;
        if (origins.length === 0) {
          toast('请至少勾选一种绑定来源', 'error');
          return;
        }
        const payload = { libraryIds, origins, includeNsfw, preview: true };
        expPreviewBtn.disabled = true;
        try {
          const previewRes = await api('/admin/api/metadata/mappings/export', { method: 'POST', body: payload });
          openMappingExportPreviewModal(payload, previewRes, extDeriveRepoPRURL(recommendedRepoUrl));
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          if (expPreviewBtn.isConnected) expPreviewBtn.disabled = false;
        }
      };
    }

    document.getElementById('bgm-proxy-save').onclick = async () => {
      const proxyUrl = document.getElementById('bgm-proxy-url').value.trim();
      try {
        await api('/admin/api/bangumi/config', { method: 'PUT', body: { proxyUrl } });
        toast(proxyUrl ? '代理已保存并立即生效' : '已切换为直连模式');
        renderAdminBangumi(body);
      } catch (err) { toast(err.message, 'error'); }
    };
    const clearProxyBtn = document.getElementById('bgm-proxy-clear');
    if (clearProxyBtn) {
      clearProxyBtn.onclick = async () => {
        try {
          state.bgmProxyProbeHTML = '';
          await api('/admin/api/bangumi/config', { method: 'PUT', body: { proxyUrl: '' } });
          toast('已清空代理并恢复直连');
          renderAdminBangumi(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    }
    document.getElementById('bgm-proxy-test').onclick = async () => {
      const btn = document.getElementById('bgm-proxy-test');
      const probeBox = document.getElementById('bgm-proxy-probe-result');
      const proxyUrl = document.getElementById('bgm-proxy-url').value.trim();
      btn.disabled = true;
      if (probeBox) probeBox.innerHTML = `<span style="color:var(--text-secondary)">正在测试 GitHub 与 api.bgm.tv 连通性…</span>`;
      try {
        const rep = await api('/admin/api/bangumi/proxy/test', { method: 'POST', body: { proxyUrl } });
        const fmtItem = (label, p) => p && p.ok
          ? `<span style="color:var(--success)">✅ ${label}：连通 (${p.latencyMs} ms${p.detail ? ` · ${esc(p.detail)}` : ''})</span>`
          : `<span style="color:var(--danger)">❌ ${label}：失败 (${esc((p && p.error) || '超时')})</span>`;
        state.bgmProxyProbeHTML = `<div style="display:flex;flex-wrap:wrap;gap:16px;padding:8px 11px;border-radius:8px;background:var(--bg-input);border:1px solid var(--border)">
          <span>模式：<strong>${rep.direct ? '直连' : esc(rep.proxyUrl)}</strong></span>
          ${fmtItem('api.bgm.tv', rep.api)}
          ${fmtItem('GitHub 离线库源', rep.archive)}
        </div>`;
        if (probeBox) probeBox.innerHTML = state.bgmProxyProbeHTML;
      } catch (err) {
        toast(err.message, 'error');
        if (probeBox) probeBox.innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`;
      } finally {
        btn.disabled = false;
      }
    };

    const archSrcSel = document.getElementById('bgm-arch-source');
    if (archSrcSel) {
      archSrcSel.onchange = () => {
        const wrap = document.getElementById('bgm-arch-custom-wrap');
        if (wrap) wrap.style.display = archSrcSel.value === 'custom' ? '' : 'none';
      };
    }
    const archSrcFormEl = document.getElementById('bgm-arch-source-form');
    if (archSrcFormEl) {
      archSrcFormEl.onsubmit = async (e) => {
        e.preventDefault();
        const source = document.getElementById('bgm-arch-source')?.value || 'zh_cn';
        const customUrl = (document.getElementById('bgm-arch-custom-url')?.value || '').trim();
        try {
          await api('/admin/api/bangumi/archive/source', {
            method: 'PUT',
            body: { source, customUrl },
          });
          toast('离线索引数据源已保存；点击「检查并更新离线索引库」即可拉取对应源');
          renderAdminBangumi(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    }

    document.getElementById('bgm-arch-update').onclick = async () => {
      try {
        if (!(await startOfflineDownload('/admin/api/bangumi/archive/update', { force: false }))) return;
        toast('已开始检查并更新离线索引库');
        renderAdminBangumi(body);
      } catch (err) { toast(err.message, 'error'); }
    };
    const archReimportBtn = document.getElementById('bgm-arch-reimport-tankobon-btn');
    if (archReimportBtn) {
      archReimportBtn.onclick = async () => {
        if (archReimportBtn.disabled) return;
        archReimportBtn.disabled = true;
        try {
          if (!(await startOfflineDownload('/admin/api/bangumi/archive/update', { force: true }))) {
            archReimportBtn.disabled = false;
            return;
          }
          toast('已开始重新导入 Bangumi 离线索引库');
          renderAdminBangumi(body);
        } catch (err) {
          if (archReimportBtn.isConnected) archReimportBtn.disabled = false;
          toast(err.message, 'error');
        }
      };
    }
    const archSchedFreq = document.getElementById('bgm-arch-sched-freq');
    if (archSchedFreq) {
      archSchedFreq.onchange = () => {
        const isWeekly = archSchedFreq.value === 'weekly';
        const dow = document.getElementById('bgm-arch-sched-dow');
        const dom = document.getElementById('bgm-arch-sched-dom');
        if (dow) dow.style.display = isWeekly ? '' : 'none';
        if (dom) dom.style.display = isWeekly ? 'none' : '';
      };
    }
    const archSchedFormEl = document.getElementById('bgm-arch-sched-form');
    if (archSchedFormEl) {
      archSchedFormEl.onsubmit = async (e) => {
        e.preventDefault();
        try {
          await api('/admin/api/bangumi/archive/schedule', {
            method: 'PUT',
            body: {
              enabled: !!document.getElementById('bgm-arch-sched-enabled')?.checked,
              frequency: document.getElementById('bgm-arch-sched-freq')?.value || 'weekly',
              dayOfWeek: Number(document.getElementById('bgm-arch-sched-dow')?.value ?? 3),
              dayOfMonth: Number(document.getElementById('bgm-arch-sched-dom')?.value ?? 1),
              timeOfDay: document.getElementById('bgm-arch-sched-time')?.value || '06:00',
            },
          });
          toast('Bangumi 离线库定时更新配置已保存');
          renderAdminBangumi(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    }
    const cancelArch = document.getElementById('bgm-arch-cancel');
    if (cancelArch) {
      cancelArch.onclick = async () => {
        try { await api('/admin/api/bangumi/archive/cancel', { method: 'POST' }); renderAdminBangumi(body); }
        catch (err) { toast(err.message, 'error'); }
      };
    }
    const copyTextSafe = async (txt) => {
      if (navigator.clipboard && window.isSecureContext) {
        try { await navigator.clipboard.writeText(txt); return true; } catch (_) {}
      }
      const ta = document.createElement('textarea');
      ta.value = txt;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (_) {}
      document.body.removeChild(ta);
      return ok;
    };

    const agentNsfwCheck = document.getElementById('bgm-agent-include-nsfw');
    if (agentNsfwCheck) {
      agentNsfwCheck.onchange = () => {
        state.bgmAgentIncludeNsfw = !!agentNsfwCheck.checked;
        const box = document.getElementById('bgm-agent-prompt-box');
        if (box) box.textContent = buildAgentPrompt(state.bgmAgentIncludeNsfw);
      };
    }
    const agentCopyBtn = document.getElementById('bgm-agent-copy-btn');
    if (agentCopyBtn) {
      agentCopyBtn.onclick = async () => {
        const txt = buildAgentPrompt(!!state.bgmAgentIncludeNsfw);
        const ok = await copyTextSafe(txt);
        toast(ok ? '已复制提示词，直接粘贴给你的 AI Agent 即可' : '浏览器阻止自动复制，请手动全选下方文本框复制', ok ? 'info' : 'error');
      };
    }

    const oauthAppSaveBtn = document.getElementById('bgm-tracker-oauth-app-save');
    if (oauthAppSaveBtn) {
      oauthAppSaveBtn.onclick = async () => {
        const cid = (document.getElementById('bgm-tracker-oauth-cid')?.value || '').trim();
        const csec = (document.getElementById('bgm-tracker-oauth-csec')?.value || '').trim();
        oauthAppSaveBtn.disabled = true;
        try {
          const payload = { customOAuthClientId: cid };
          if (csec) payload.customOAuthClientSecret = csec;
          await api('/admin/api/bangumi/tracker/config', { method: 'PUT', body: payload });
          toast('全局自定义 Bangumi OAuth App 配置已保存');
          renderAdminBangumi(body);
        } catch (err) {
          toast(err.message || '保存自定义 OAuth App 失败', 'error');
        } finally {
          oauthAppSaveBtn.disabled = false;
        }
      };
    }
    const oauthAppResetBtn = document.getElementById('bgm-tracker-oauth-app-reset');
    if (oauthAppResetBtn) {
      oauthAppResetBtn.onclick = async () => {
        if (!(await confirmModal('确认清除自定义 App 配置并恢复官方内置 MangaAlpha 应用？', { title: '恢复内置 OAuth 应用', confirmText: '确认恢复' }))) return;
        if (!oauthAppResetBtn.isConnected) return;
        try {
          await api('/admin/api/bangumi/tracker/config', { method: 'PUT', body: { clearCustomOAuthApp: true } });
          toast('已恢复默认内置 Bangumi OAuth 应用');
          renderAdminBangumi(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    }

    const hasActive = Boolean(arch.updating)
      || activeSyncs.some((j) => j.status === 'queued' || j.status === 'running')
      || Boolean(onlineEnrich && (onlineEnrich.running || onlineEnrich.status === 'running' || onlineEnrich.status === 'cooldown'));
    if (hasActive) {
      schedulePoll(async () => {
        if (location.pathname !== '/admin' || state.adminTab !== 'bangumi') return;
        await renderAdminBangumi(body);
      }, 2200);
    } else {
      stopPolling();
    }
  }

  // --- Admin Jobs Tab (Adaptive Polling ONLY when active!) ---

  const sectionFlashTimers = new WeakMap();

  function jumpToSection(card) {
    if (!card) return;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    card.scrollIntoView?.({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
    if (sectionFlashTimers.has(card)) {
      clearTimeout(sectionFlashTimers.get(card));
      card.classList.remove('section-jump-flash');
      void card.offsetWidth;
    }
    card.classList.add('section-jump-flash');
    sectionFlashTimers.set(card, setTimeout(() => {
      card.classList.remove('section-jump-flash');
      sectionFlashTimers.delete(card);
    }, 1800));
  }

  async function renderAdminJobs(body) {
    const uid = currentUserId();
    const [pipelines, scans, bgmRuns, extScrapeRes, covers, maints, libs, kobo] = await Promise.all([
      api('/admin/api/pipelines?limit=20').catch(() => []),
      api('/admin/api/scans?limit=25'),
      api('/admin/api/bangumi/runs?limit=20').catch(() => []),
      api('/admin/api/metadata/scrape-runs').catch(() => []),
      api('/admin/api/cover-jobs?limit=20'),
      api('/admin/api/maintenance-jobs?limit=20'),
      api('/admin/api/libraries').catch(() => []),
      api('/admin/api/kobo/queue').catch(() => null),
    ]);
    if (body.isConnected === false || currentUserId() !== uid) return;
    const extRuns = Array.isArray(extScrapeRes)
      ? extScrapeRes
      : ((extScrapeRes && Array.isArray(extScrapeRes.runs)) ? extScrapeRes.runs : []);
    paintAdminJobs(
      body,
      pipelines || [],
      scans || [],
      covers || [],
      maints || [],
      bgmRuns || [],
      extRuns,
      Array.isArray(libs) ? libs : [],
      kobo?.koboQueue,
    );
  }

  function paintAdminJobs(body, pipelines = [], scans = [], covers = [], maints = [], bgmRuns = [], extScrapeRuns = [], libs = [], koboQueue = null) {
    const pipelineList = Array.isArray(pipelines) ? pipelines : [];
    const scanList = Array.isArray(scans) ? scans : [];
    const coverList = Array.isArray(covers) ? covers : [];
    const maintList = Array.isArray(maints) ? maints : [];
    const isActive = (r) => r && (r.status === 'queued' || r.status === 'running');
    const isCoverJob = (job) => job.operation === 'series_thumbnail' || job.operation === 'batch_book_covers';
    const archiveCoverJobs = maintList.filter(isCoverJob);
    const archiveMaintJobs = maintList.filter((job) => !isCoverJob(job));
    const coverJobs = [...coverList, ...archiveCoverJobs];
    const newestCoverCompletion = Math.max(0, ...coverJobs.map((job) => Date.parse(job.completedAt) || 0));
    const coverJobKey = `fk115_cover_job_completion_${currentUserId()}`;
    if (newestCoverCompletion > Number(localStorage.getItem(coverJobKey))) {
      localStorage.setItem(coverJobKey, String(newestCoverCompletion));
      bumpCoverVersion();
    }
    const scrapeRunsList = Array.isArray(extScrapeRuns)
      ? extScrapeRuns
      : ((extScrapeRuns && Array.isArray(extScrapeRuns.runs)) ? extScrapeRuns.runs : []);
    const bgmRunsList = Array.isArray(bgmRuns) ? bgmRuns : [];
    const libMap = new Map((Array.isArray(libs) ? libs : []).map((l) => [l.id, l]));
    const mergedScrapes = [];
    const seenScrapeIDs = new Set();
    const pushScrapeRun = (raw, engine) => {
      if (!raw || typeof raw !== 'object') return;
      const rid = String(raw.id || raw.runId || '').trim();
      if (rid) {
        if (seenScrapeIDs.has(rid)) return;
        seenScrapeIDs.add(rid);
      }
      mergedScrapes.push(Object.assign({}, raw, { _engine: engine }));
    };
    scrapeRunsList.forEach((r) => pushScrapeRun(r, 'extmeta'));
    bgmRunsList.forEach((r) => pushScrapeRun(r, 'bangumi'));
    const runSortTime = (r) => {
      const raw = String((r && (r.startedAt || r.createdAt)) || '').trim();
      if (!raw) return 0;
      const ts = Date.parse(raw);
      if (!Number.isNaN(ts)) return ts;
      const normalized = Date.parse(raw.replace(' ', 'T') + (/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? '' : 'Z'));
      return Number.isNaN(normalized) ? 0 : normalized;
    };
    mergedScrapes.sort((a, b) => {
      const tb = runSortTime(b);
      const ta = runSortTime(a);
      if (tb !== ta) return tb - ta;
      return String((b && (b.startedAt || b.createdAt)) || '').localeCompare(String((a && (a.startedAt || a.createdAt)) || ''));
    });

    const anyActive = pipelineList.some(isActive)
      || scanList.some(isActive)
      || mergedScrapes.some(isActive)
      || coverList.some(isActive)
      || maintList.some(isActive)
      || Boolean(koboQueue?.activeJob || koboQueue?.queuedCount);
    const jobLibrary = (r) => `<strong>${esc(r.libraryName || r.libraryId)}</strong>
      ${r.providerType ? `<span class="badge">${esc(providerLabel(r.providerType, r.webdavAccountName))}</span>` : ''}`;
    const scrapeTargetCell = (r) => {
      const ids = Array.isArray(r.libraryIds) ? r.libraryIds.filter(Boolean) : [];
      const isMulti = ids.length > 1;
      const singleLibID = !isMulti ? String(r.libraryId || (ids.length === 1 ? ids[0] : '') || '').trim() : '';
      const isSingle = Boolean(singleLibID);
      const libObj = isSingle ? libMap.get(singleLibID) : null;
      const targetName = r.libraryName
        || (ids.length > 0 ? ids.map((id) => (libMap.get(id) && libMap.get(id).name) || id).join('、') : '')
        || (libObj && libObj.name)
        || singleLibID
        || '全部未隐藏书库';
      const provType = isSingle ? (r.providerType || (libObj && libObj.providerType) || '') : '';
      const wdName = isSingle ? (r.webdavAccountName || (r.providerType ? '' : (libObj && libObj.webdavAccountName)) || '') : '';
      return `<strong>${esc(targetName)}</strong>${provType ? ` <span class="badge">${esc(providerLabel(provType, wdName))}</span>` : ''}`;
    };

    const jobSections = [
      ['kobo', 'Kobo 书库转换', Number(koboQueue?.queuedCount || 0) + Number(Boolean(koboQueue?.activeJob)), 0],
      ['pipelines', '自动化流水线', pipelineList.filter(isActive).length, pipelineList.length],
      ['scans', '书库扫描', scanList.filter(isActive).length, scanList.length],
      ['scrapes', '元数据刮削', mergedScrapes.filter(isActive).length, mergedScrapes.length],
      ['covers', '批量封面', coverJobs.filter(isActive).length, coverJobs.length],
      ['maint', '归档维护', archiveMaintJobs.filter(isActive).length, archiveMaintJobs.length],
    ];
    const requestedSection = new URLSearchParams(location.search).get('section');

    body.innerHTML = `
      <nav class="jobs-subnav" aria-label="后台任务分类">
        ${jobSections.map(([key, label, activeCount, total]) => `
          <button type="button" class="lib-pill${requestedSection === key ? ' active' : ''}" data-job-jump="${key}"
            ${requestedSection === key ? 'aria-current="location"' : ''}>
            ${label} <span class="badge${activeCount ? ' badge-accent' : ''}">${activeCount ? `运行中 ${activeCount}` : total}</span>
          </button>`).join('')}
      </nav>
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:14px">
        <span style="font-size:13px;color:var(--text-secondary)">
          ${anyActive ? '⚡ 检测到运行中任务，正在自动同步进度…' : '当前无运行中任务（空闲时不会后台轮询刷屏）'}
        </span>
        <button type="button" class="btn btn-sm" id="jobs-refresh-btn">手动刷新</button>
      </div>

      <div class="card" id="job-sec-kobo" data-job-section="kobo">
        <h3>Kobo 书库转换</h3>
        ${koboQueue ? `<dl class="kobo-actions">
          <div><dt>正在转换</dt><dd>${esc(koboQueue.activeJob?.bookId || '空闲')}</dd></div>
          <div><dt>排队</dt><dd>${koboQueue.queuedCount}</dd></div>
          <div><dt>QPS</dt><dd>${koboQueue.qps}</dd></div>
        </dl>` : '<div class="empty-box">暂无 Kobo 转换任务。</div>'}
      </div>

      <div class="card" id="job-sec-pipelines" data-job-section="pipelines">
        <h3>自动化流水线记录</h3>
        ${pipelineList.length === 0 ? `<div class="empty-box">暂无流水线运行记录。</div>` : `
          <div class="table-wrap"><table class="data-table">
            <thead><tr><th>书库</th><th>触发</th><th>阶段</th><th>状态</th><th>摘要 / 错误</th><th>开始时间</th><th>操作</th></tr></thead>
            <tbody>
              ${pipelineList.map((p) => `
                <tr>
                  <td>${jobLibrary(p)}</td>
                  <td><span class="badge">${esc(p.triggerType === 'scheduled' ? '定时' : '手动')}</span></td>
                  <td><span class="badge">${esc(pipelineStageLabel(p.stage))}</span></td>
                  <td><span class="badge ${p.status === 'success' ? 'badge-success' : p.status === 'failed' ? 'badge-danger' : 'badge-accent'}">${esc(p.status)}</span></td>
                  <td class="cell-wrap" style="font-size:12px">
                    ${p.summary ? `<div>${esc(p.summary)}</div>` : ''}
                    ${p.error ? `<div style="color:var(--danger)">${esc(p.error)}</div>` : ''}
                  </td>
                  <td>${fmtTime(p.startedAt || p.createdAt)}</td>
                  <td>${isActive(p) ? `<button type="button" class="btn btn-sm" data-cancel-pipeline="${esc(p.id)}">取消</button>` : ''}</td>
                </tr>`).join('')}
            </tbody>
          </table></div>`}
      </div>

      <div class="card" id="job-sec-scans" data-job-section="scans">
        <h3>书库扫描记录</h3>
        ${scanList.length === 0 ? `<div class="empty-box">暂无扫描记录。</div>` : `
          <div class="table-wrap"><table class="data-table">
            <thead><tr><th>书库</th><th>状态</th><th>统计</th><th>开始时间</th><th>错误信息</th><th>操作</th></tr></thead>
            <tbody>
              ${scanList.map((s) => `
                <tr>
                  <td>${jobLibrary(s)} ${s.triggerType === 'union_refresh' ? '<span class="badge badge-accent">合并刷新</span>' : ''}</td>
                  <td><span class="badge ${(s.status === 'completed' || s.status === 'success') ? 'badge-success' : s.status === 'failed' ? 'badge-danger' : 'badge-accent'}">${esc(s.status)}</span></td>
                  <td>${s.triggerType === 'union_refresh'
                    ? `合并系列 ${s.seriesSeen ?? 0} · 单册 ${s.booksSeen ?? 0}`
                    : `目录 ${s.directoriesSeen ?? s.directoriesScanned ?? 0} · 系列 ${s.seriesSeen ?? s.seriesFound ?? 0} · 单册 ${s.booksSeen ?? s.booksFound ?? 0}`}</td>
                  <td>${fmtTime(s.startedAt)}</td>
                  <td class="cell-wrap" style="color:var(--danger);font-size:12px">${esc(s.error || '')}</td>
                  <td>${isActive(s) ? `<button type="button" class="btn btn-sm" data-cancel-scan="${esc(s.id)}">取消</button>` : ''}</td>
                </tr>`).join('')}
            </tbody>
          </table></div>`}
      </div>

      <div class="card" id="job-sec-scrapes" data-job-section="scrapes">
        <h3>元数据刮削记录</h3>
        ${mergedScrapes.length === 0 ? `<div class="empty-box">暂无元数据刮削任务记录。</div>` : `
          <div class="table-wrap"><table class="data-table">
            <thead><tr><th>目标</th><th>模式 / 引擎</th><th>状态</th><th>进度</th><th>命中 / 未匹配 / 跳过</th><th>当前处理 / 开始时间</th><th>操作</th></tr></thead>
            <tbody>
              ${mergedScrapes.map((r) => {
                const rid = r.id || r.runId || '';
                const total = Number(r.totalSeries || 0);
                const proc = Number(r.processedSeries || 0);
                const pct = total > 0 ? Math.min(100, Math.round((proc / total) * 100)) : 0;
                const active = isActive(r);
                const errText = r.error || (Array.isArray(r.errors) && r.errors[0]) || '';
                const engineBadge = r._engine === 'bangumi'
                  ? `<span class="badge badge-bgm">Bangumi</span>`
                  : (r.allowOnline
                    ? `<span class="badge badge-warn">多源 · 含在线补全</span>`
                    : `<span class="badge">多源 · 纯离线</span>`);
                const cancelAttr = r._engine === 'bangumi' ? 'data-cancel-bgm-run' : 'data-cancel-extmeta-run';
                return `
                  <tr>
                    <td>${scrapeTargetCell(r)}</td>
                    <td>
                      <span class="badge">${esc(r.mode || 'incremental')}</span>
                      ${engineBadge}
                    </td>
                    <td><span class="badge ${(r.status === 'completed' || r.status === 'success') ? 'badge-success' : r.status === 'failed' ? 'badge-danger' : 'badge-accent'}">${esc(r.status)}</span></td>
                    <td style="min-width:140px">
                      <div style="font-size:12px">${proc} / ${total} (${pct}%)</div>
                      <div class="progress-track" style="margin-top:3px"><span style="width:${pct}%"></span></div>
                    </td>
                    <td><span style="color:var(--success)">${Number(r.matchedCount || 0)}</span> / <span style="color:var(--warn)">${Number(r.unmatchedCount || 0)}</span> / ${Number(r.skippedCount || 0)}</td>
                    <td class="cell-wrap" style="font-size:12px;color:var(--text-muted)">
                      <div>${esc(r.currentSeries || fmtTime(r.startedAt || r.createdAt))}</div>
                      ${errText ? `<div style="color:var(--danger)">${esc(errText)}</div>` : ''}
                    </td>
                    <td>${active && rid ? `<button type="button" class="btn btn-sm" ${cancelAttr}="${esc(rid)}">取消</button>` : ''}</td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table></div>`}
      </div>

      <div class="card" id="job-sec-covers" data-job-section="covers">
        <h3>批量首卷封面任务</h3>
        ${coverList.length === 0
          ? (archiveCoverJobs.length ? '' : '<div class="empty-box">暂无批量封面任务记录。</div>') : `
          <div class="table-wrap"><table class="data-table">
            <thead><tr><th>书库</th><th>状态</th><th>进度</th><th>生成 / 跳过 / 失败</th><th>当前处理</th><th>操作</th></tr></thead>
            <tbody>
              ${coverList.map((c) => `
                <tr>
                  <td>${jobLibrary(c)}</td>
                  <td><span class="badge ${(c.status === 'completed' || c.status === 'success') ? 'badge-success' : c.status === 'failed' ? 'badge-danger' : 'badge-accent'}">${esc(c.status)}</span></td>
                  <td>${c.processedSeries || 0} / ${c.totalSeries || 0}</td>
                  <td>${c.generatedCount || 0} / ${c.skippedCount || 0} / ${c.failedCount || 0}</td>
                  <td class="cell-wrap" style="font-size:12px;color:var(--text-muted)">${esc(c.currentSeries || fmtTime(c.startedAt))}</td>
                  <td>${isActive(c) ? `<button type="button" class="btn btn-sm" data-cancel-cover="${esc(c.id)}">取消</button>` : ''}</td>
                </tr>`).join('')}
            </tbody>
          </table></div>`}
        ${archiveCoverJobs.length ? renderMaintJobRows(archiveCoverJobs) : ''}
      </div>

      <div class="card" id="job-sec-maint" data-job-section="maint">
        <h3>归档健康检查与维护</h3>
        ${archiveMaintJobs.length === 0 ? `<div class="empty-box">暂无维护任务记录。</div>` : renderMaintJobRows(archiveMaintJobs)}
      </div>
    `;

    const pills = body.querySelectorAll('button[data-job-jump]');
    const jump = (section) => jumpToSection(body.querySelector(`#job-sec-${section}`));
    pills.forEach((pill) => {
      pill.onclick = () => {
        const section = pill.getAttribute('data-job-jump');
        const params = new URLSearchParams(location.search);
        params.set('tab', 'jobs');
        params.set('section', section);
        history.replaceState(history.state, '', `/admin?${params}`);
        pills.forEach((button) => {
          const active = button === pill;
          button.classList.toggle('active', active);
          if (active) button.setAttribute('aria-current', 'location');
          else button.removeAttribute('aria-current');
        });
        jump(section);
      };
    });
    if (!body.jobsInitialJumpDone) {
      body.jobsInitialJumpDone = true;
      if (jobSections.some(([key]) => key === requestedSection)) jump(requestedSection);
    }

    document.getElementById('jobs-refresh-btn').onclick = () => renderAdminJobs(body);
    body.querySelectorAll('button[data-cancel-pipeline]').forEach((btn) => {
      btn.onclick = async () => {
        try { await api(`/admin/api/pipelines/${encodeURIComponent(btn.getAttribute('data-cancel-pipeline'))}/cancel`, { method: 'POST' }); renderAdminJobs(body); }
        catch (err) { toast(err.message, 'error'); }
      };
    });
    body.querySelectorAll('button[data-cancel-scan]').forEach((btn) => {
      btn.onclick = async () => {
        try { await api(`/admin/api/scans/${encodeURIComponent(btn.getAttribute('data-cancel-scan'))}/cancel`, { method: 'POST' }); renderAdminJobs(body); }
        catch (err) { toast(err.message, 'error'); }
      };
    });
    body.querySelectorAll('button[data-cancel-extmeta-run]').forEach((btn) => {
      btn.onclick = async () => {
        const rid = btn.getAttribute('data-cancel-extmeta-run');
        btn.disabled = true;
        try {
          await api(`/admin/api/metadata/scrape-runs/${encodeURIComponent(rid)}/cancel`, { method: 'POST' });
          toast('已发送取消请求');
          renderAdminJobs(body);
        } catch (err) {
          btn.disabled = false;
          toast(err.message, 'error');
        }
      };
    });
    body.querySelectorAll('button[data-cancel-bgm-run]').forEach((btn) => {
      btn.onclick = async () => {
        const rid = btn.getAttribute('data-cancel-bgm-run');
        btn.disabled = true;
        try {
          await api(`/admin/api/bangumi/runs/${encodeURIComponent(rid)}/cancel`, { method: 'POST' });
          toast('已发送取消请求');
          renderAdminJobs(body);
        } catch (err) {
          btn.disabled = false;
          toast(err.message, 'error');
        }
      };
    });
    body.querySelectorAll('button[data-cancel-cover]').forEach((btn) => {
      btn.onclick = async () => {
        try { await api(`/admin/api/cover-jobs/${encodeURIComponent(btn.getAttribute('data-cancel-cover'))}/cancel`, { method: 'POST' }); renderAdminJobs(body); }
        catch (err) { toast(err.message, 'error'); }
      };
    });
    bindMaintCancelButtons(body, () => renderAdminJobs(body));

    if (anyActive) {
      schedulePoll(async () => {
        if (location.pathname !== '/admin' || state.adminTab !== 'jobs') return;
        await renderAdminJobs(body);
      }, 2400);
    } else {
      stopPolling();
    }
  }

  // --- Admin Cache & Settings Tab ---

  function normalizeUpdateVersion(raw) {
    return String(raw || '').trim().replace(/^[vV]/, '');
  }

  function isSelfUpdateBusyState(stName) {
    return ['backing_up', 'downloading', 'verifying', 'extracting', 'installing', 'restarting'].includes(String(stName || ''));
  }

  function selfUpdateLayoutLabel(layout) {
    switch (String(layout || '')) {
      case 'standalone': return '独立单文件';
      case 'symlink_current': return '软链接目录 (current → releases)';
      case 'docker': return 'Docker 容器';
      case 'android': return 'Android 客户端';
      case 'go_run': return '临时构建目录';
      case 'unsupported': return '自定义 / 不可自动替换布局';
      default: return layout ? String(layout) : '未检测';
    }
  }

  function requiredBackupBytesEstimate(dbSizeBytes) {
    const db = Math.max(0, Number(dbSizeBytes || 0));
    return db + Math.ceil(db / 5) + 64 * 1024 * 1024;
  }

  function reloadAfterSelfUpdate() {
    if (typeof location !== 'undefined' && typeof location.reload === 'function') {
      location.reload();
    }
  }

  function selfUpdateProgressHTML(upd, tracker) {
    const t = tracker || {};
    const stName = t.active && t.phase === 'restarting'
      ? 'restarting'
      : (t.active && t.phase === 'completed' ? 'completed' : String((upd && upd.selfUpdateState) || 'idle'));
    if (!stName || stName === 'idle') return '';

    if (stName === 'failed') {
      const errText = (upd && (upd.selfUpdateError || upd.selfUpdateMessage)) || '自升级失败';
      return `<div class="update-notice update-notice-danger" id="upd-self-progress-box">自升级失败：${esc(errText)}</div>`;
    }

    const stageLabels = {
      downloading: '下载安装包',
      verifying: 'SHA-256 校验',
      extracting: '解压与版本验证',
      backing_up: '备份数据库',
      installing: '替换程序文件',
      restarting: '平滑重启中',
      completed: '升级完成',
    };
    const badgeLabel = stageLabels[stName] || stName;
    let pct = 15;
    let detail = (upd && upd.selfUpdateMessage) || '';
    let sizeInfo = '';

    if (stName === 'downloading') {
      const done = Number(upd && upd.selfUpdateProgressBytes) || 0;
      const total = Number(upd && upd.selfUpdateTotalBytes) || 0;
      if (total > 0) {
        pct = Math.max(4, Math.min(100, Math.round((done * 100) / total)));
        sizeInfo = `${fmtBytes(done)} / ${fmtBytes(total)} (${pct}%)`;
      } else if (done > 0) {
        pct = 35;
        sizeInfo = fmtBytes(done);
      }
      if (!detail) detail = '正在下载更新包…';
    } else if (stName === 'verifying') {
      pct = 55;
    } else if (stName === 'extracting') {
      pct = 72;
    } else if (stName === 'backing_up') {
      pct = 84;
    } else if (stName === 'installing' || stName === 'restarting') {
      pct = 94;
      if (t.active && t.phase === 'restarting') {
        detail = `正在等待新版本 ${t.targetVersion || ''} 重新上线（期间短暂断连属正常现象）…`;
      }
    } else if (stName === 'completed') {
      pct = 100;
      detail = `已升级至 ${t.targetVersion || (upd && upd.currentVersion) || ''}，正在刷新页面…`;
    }

    return `
      <div class="update-progress-box" id="upd-self-progress-box">
        <div class="update-progress-head">
          <span><span class="badge badge-accent">${esc(badgeLabel)}</span> ${esc(detail)}</span>
          ${sizeInfo ? `<span style="color:var(--text-muted)">${esc(sizeInfo)}</span>` : ''}
        </div>
        <div class="progress-track"><span style="width:${pct}%"></span></div>
        ${upd && upd.selfUpdateBackupPath ? `<div style="font-size:12px;color:var(--text-muted)">数据库备份已保存：<code>${esc(upd.selfUpdateBackupPath)}</code></div>` : ''}
      </div>
    `;
  }

  function updateSelfUpdateProgressDOM(upd) {
    const slot = document.getElementById('upd-self-progress');
    if (slot) {
      slot.innerHTML = selfUpdateProgressHTML(upd, state.selfUpdateTracker);
    }
    const applyBtn = document.getElementById('upd-apply-btn');
    if (applyBtn) {
      const busy = Boolean((state.selfUpdateTracker && state.selfUpdateTracker.active) || isSelfUpdateBusyState(upd && upd.selfUpdateState));
      applyBtn.disabled = busy;
      applyBtn.textContent = busy ? '升级进行中…' : '一键下载并升级';
    }
  }

  function scheduleSelfUpdateTick(fn, ms) {
    if (typeof schedulePoll === 'function') {
      schedulePoll(fn, ms);
      return;
    }
    setTimeout(fn, ms);
  }

  function stopSelfUpdateTick() {
    if (typeof stopPolling === 'function') {
      stopPolling();
    }
  }

  function enterSelfUpdateRestart(tracker) {
    tracker.phase = 'restarting';
    tracker.restartStartedAt ??= Date.now();
  }

  async function pollSelfUpdateProgress() {
    const tracker = state.selfUpdateTracker;
    if (!tracker || !tracker.active) return;
    const targetVer = tracker.targetVersion;

    if (tracker.phase === 'applying') {
      try {
        const st = await api('/admin/api/update/status');
        if (!state.selfUpdateTracker || !state.selfUpdateTracker.active) return;
        state.updateStatus = st;
        paintAdminUpdateBanner(st);
        if (st && st.selfUpdateState === 'failed') {
          tracker.active = false;
          stopSelfUpdateTick();
          updateSelfUpdateProgressDOM(st);
          toast(st.selfUpdateError || '自升级失败', 'error');
          return;
        }
        if (st && st.selfUpdateState === 'idle' && targetVer && normalizeUpdateVersion(st.currentVersion) === normalizeUpdateVersion(targetVer)) {
          tracker.phase = 'completed';
          tracker.active = false;
          stopSelfUpdateTick();
          updateSelfUpdateProgressDOM(st);
          toast(`已升级至 ${st.currentVersion}`);
          setTimeout(reloadAfterSelfUpdate, 700);
          return;
        }
        if (st && st.selfUpdateState === 'restarting') {
          enterSelfUpdateRestart(tracker);
          updateSelfUpdateProgressDOM(st);
          scheduleSelfUpdateTick(pollSelfUpdateProgress, 800);
          return;
        }
        if (st && st.selfUpdateState === 'idle') {
          tracker.active = false;
          stopSelfUpdateTick();
          updateSelfUpdateProgressDOM(st);
          return;
        }
        updateSelfUpdateProgressDOM(st);
        scheduleSelfUpdateTick(pollSelfUpdateProgress, 700);
      } catch (err) {
        if (!state.selfUpdateTracker || !state.selfUpdateTracker.active) return;
        if (err && (err.status === 401 || err.status === 403 || err.code === 'USER_CONTEXT_MISMATCH')) {
          tracker.active = false;
          stopSelfUpdateTick();
          return;
        }
        // Network drop or gateway 502/503/504 during shutdown is expected; silently wait for /health.
        enterSelfUpdateRestart(tracker);
        updateSelfUpdateProgressDOM(state.updateStatus);
        scheduleSelfUpdateTick(pollSelfUpdateProgress, 800);
      }
      return;
    }

    // Phase 2: restarting -> poll /health without raising red error toasts on temporary disconnects.
    if (Date.now() - tracker.restartStartedAt > 90000) {
      tracker.active = false;
      stopSelfUpdateTick();
      const slot = document.getElementById('upd-self-progress');
      if (slot) {
        slot.innerHTML = `<div class="update-notice update-notice-warn" id="upd-self-progress-box">等待服务重启超时，请手动刷新页面确认当前运行版本。</div>`;
      }
      return;
    }

    let healthy = false;
    try {
      const resp = await fetch('/health', { method: 'GET', cache: 'no-store' });
      if (resp && resp.ok) {
        const body = await resp.json().catch(() => null);
        if (body && body.status === 'ok') {
          healthy = true;
        }
      }
    } catch (_) {
      healthy = false;
    }

    if (!state.selfUpdateTracker || !state.selfUpdateTracker.active) return;
    if (healthy) {
      try {
        const st = await api('/admin/api/update/status');
        if (!state.selfUpdateTracker || !state.selfUpdateTracker.active) return;
        state.updateStatus = st;
        if (st && st.selfUpdateState === 'failed') {
          tracker.active = false;
          stopSelfUpdateTick();
          paintAdminUpdateBanner(st);
          updateSelfUpdateProgressDOM(st);
          toast(st.selfUpdateError || '自升级失败，已保留原版本运行', 'error');
          return;
        }
        if (st && targetVer && normalizeUpdateVersion(st.currentVersion) === normalizeUpdateVersion(targetVer)) {
          tracker.phase = 'completed';
          tracker.active = false;
          stopSelfUpdateTick();
          paintAdminUpdateBanner(st);
          updateSelfUpdateProgressDOM(st);
          toast(`已升级至 ${st.currentVersion}`);
          setTimeout(reloadAfterSelfUpdate, 700);
          return;
        }
        if (st && isSelfUpdateBusyState(st.selfUpdateState) && st.selfUpdateState !== 'restarting') {
          // A connection drop during preparation can recover before restart starts.
          tracker.phase = 'applying';
          tracker.restartStartedAt = null;
          paintAdminUpdateBanner(st);
        }
      } catch (_) {
        // Old process may still be tearing down or new process may still be initializing; keep polling quietly.
      }
    }
    updateSelfUpdateProgressDOM(state.updateStatus);
    scheduleSelfUpdateTick(pollSelfUpdateProgress, 800);
  }

  function startSelfUpdateTracking(targetVersion, initialStatus) {
    const tracker = {
      active: true,
      phase: 'applying',
      targetVersion: String(targetVersion || (initialStatus && initialStatus.selfUpdateTargetVersion) || ''),
      restartStartedAt: null,
    };
    if (initialStatus && initialStatus.selfUpdateState === 'restarting') {
      enterSelfUpdateRestart(tracker);
    }
    state.selfUpdateTracker = tracker;
    updateSelfUpdateProgressDOM(initialStatus);
    scheduleSelfUpdateTick(pollSelfUpdateProgress, 600);
  }

  function openSelfUpdateConfirmModal(upd, onStarted) {
    if (typeof openModal !== 'function') return;
    const notesRaw = String((upd && upd.releaseNotes) || '').trim();
    const notesSummary = notesRaw.length > 1200 ? (notesRaw.slice(0, 1200) + '\n…') : notesRaw;
    const dbBytes = Number((upd && upd.dbSizeBytes) || 0);
    const freeBytes = Number((upd && upd.backupFreeBytes) || 0);
    const spaceKnown = Boolean(upd && upd.backupSpaceKnown);
    const reqBytes = requiredBackupBytesEstimate(dbBytes);
    const lowSpace = spaceKnown && freeBytes < reqBytes;

    openModal({
      title: `一键下载并升级至 ${upd.latestVersion || ''}`,
      maxWidth: '580px',
      bodyHTML: `
        <div style="display:grid;gap:12px;font-size:13.5px">
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
            <span>当前版本：<code>${esc(upd.currentVersion || '-')}</code></span>
            <span>→</span>
            <span>目标版本：<span class="badge badge-accent">${esc(upd.latestVersion || '-')}</span></span>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;font-size:12.5px;color:var(--text-secondary)">
            <span>运行平台：<code>${esc(upd.platform || '-')}</code></span>
            <span>部署布局：<span class="badge">${esc(selfUpdateLayoutLabel(upd.selfUpdateLayout))}</span></span>
          </div>
          ${notesSummary ? `
            <div>
              <div style="font-size:12.5px;color:var(--text-secondary);margin-bottom:4px">更新说明摘要</div>
              <pre class="diag-log-view" style="max-height:170px;margin-top:0">${esc(notesSummary)}</pre>
            </div>` : ''}
          <div style="padding:10px 12px;border-radius:var(--radius-sm);border:1px solid var(--border);background:var(--bg-input);display:grid;gap:6px">
            <label class="check-row" for="upd-backup-db-checkbox" style="font-weight:600;color:var(--text)">
              <input type="checkbox" id="upd-backup-db-checkbox">
              <span>升级前备份数据库</span>
            </label>
            <div id="upd-backup-space-hint" style="font-size:12px;color:var(--text-muted)">
              当前数据库（fake-komga-115.db）体积：${esc(fmtBytes(dbBytes))} · 备份盘可用空间：${spaceKnown ? esc(fmtBytes(freeBytes)) : '未知'}
            </div>
            ${lowSpace ? `<div class="update-notice update-notice-warn" id="upd-backup-space-warn" style="margin-bottom:0">备份盘剩余空间低于建议阈值（约 ${esc(fmtBytes(reqBytes))}），勾选备份将被拦截，建议先清理磁盘或取消勾选备份。</div>` : ''}
          </div>
          <div style="font-size:12px;color:var(--text-muted)">
            升级过程会先下载并严格校验 SHA256SUMS 与新版本可执行文件，校验全部通过后才会短暂重启服务（期间页面将自动重连并刷新）。
          </div>
        </div>
      `,
      footHTML: `
        <button type="button" class="btn btn-sm" id="upd-confirm-cancel">取消</button>
        <button type="button" class="btn btn-sm btn-primary" id="upd-confirm-submit">确认并开始升级</button>
      `,
      onMount: () => {
        const cancelBtn = document.getElementById('upd-confirm-cancel');
        if (cancelBtn) {
          cancelBtn.onclick = () => { if (typeof closeModal === 'function') closeModal(); };
        }
        const submitBtn = document.getElementById('upd-confirm-submit');
        if (submitBtn) {
          submitBtn.onclick = async () => {
            const backupDb = Boolean(document.getElementById('upd-backup-db-checkbox')?.checked);
            submitBtn.disabled = true;
            submitBtn.textContent = '启动升级中…';
            try {
              const nextSt = await api('/admin/api/update/apply', {
                method: 'POST',
                body: { version: upd.latestVersion || '', backupDb },
              });
              if (typeof closeModal === 'function') closeModal();
              state.updateStatus = nextSt;
              paintAdminUpdateBanner(nextSt);
              startSelfUpdateTracking(upd.latestVersion || (nextSt && nextSt.selfUpdateTargetVersion) || '', nextSt);
              toast('已开始下载并校验新版本');
              if (typeof onStarted === 'function') onStarted(nextSt);
            } catch (err) {
              toast(err.message, 'error');
              submitBtn.disabled = false;
              submitBtn.textContent = '确认并开始升级';
            }
          };
        }
      },
    });
  }

  async function renderAdminSettings(body) {
    const uid = state.auth?.userId;
    const [cache, settings, diagData, updStatus, apwData] = await Promise.all([
      api('/admin/api/cache'),
      api('/admin/api/settings'),
      api('/admin/api/diagnostics?limit=80').catch(() => ({ status: {}, events: [] })),
      api('/admin/api/update/status').catch(() => null),
      api('/admin/api/archive-passwords').catch(() => ({ groups: [], totalPasswords: 0, totalBindings: 0 })),
    ]);
    if (body.isConnected === false || state.auth?.userId !== uid) return;
    if (updStatus) {
      state.updateStatus = updStatus;
      paintAdminUpdateBanner(updStatus);
    }
    const upd = updStatus || {};
    const apwGroups = (apwData && Array.isArray(apwData.groups)) ? apwData.groups : [];
    const apwTotalBindings = Number(apwData && apwData.totalBindings) || 0;
    const isAndroidUA = navigator.userAgent.includes('FK115Android/');
    const selfUpdateBusy = isSelfUpdateBusyState(upd.selfUpdateState) || Boolean(state.selfUpdateTracker && state.selfUpdateTracker.active);
    const canSelfUpdate = !isAndroidUA && Boolean(upd.selfUpdateSupported) && Boolean(upd.hasUpdate);
    const entries = cache.entries || {};
    const rangeStat = entries.range || {};
    const pageStat = entries.page || {};
    const thumbStat = cache.seriesThumbnails || {};
    const bgmThumb = cache.bangumiCovers || {};
    const koboCache = cache.koboCache;
    const diagStatus = (diagData && diagData.status) || {};
    const diagEvents = (diagData && diagData.events) || [];
    const formatDiagLines = (events) => {
      if (!events || events.length === 0) return '（暂无诊断事件记录）';
      return events.slice().reverse().map((ev) => {
        const ts = (ev.ts || '').replace('T', ' ').replace(/\.\d+Z$/, 'Z');
        const parts = [`[${ts}]`, (ev.level || 'info').toUpperCase(), `${ev.component || 'core'}/${ev.stage || '-'}`];
        if (ev.action) parts.push(ev.action);
        if (ev.code) parts.push(`code=${ev.code}`);
        if (ev.status) parts.push(`http=${ev.status}`);
        if (ev.durationMs) parts.push(`${ev.durationMs}ms`);
        if (ev.detail) parts.push(ev.detail);
        if (ev.meta && Object.keys(ev.meta).length) parts.push(JSON.stringify(ev.meta));
        return parts.join(' ');
      }).join('\n');
    };

    body.innerHTML = `
      <div class="card" id="admin-low-bandwidth-card">
        <h3>省流模式全服策略</h3>
        <p class="field-hint">最大宽度 1280px · JPEG 75% · 保留 /raw 原图出口</p>
        <form class="inline-action-bar" id="admin-low-bandwidth-form">
          <label class="field">
            <span class="visually-hidden">省流模式全服策略</span>
            <select id="low-bandwidth-policy" name="low_bandwidth_policy">
              <option value="off" ${!settings.low_bandwidth_policy || settings.low_bandwidth_policy === 'off' ? 'selected' : ''}>默认关闭（各账号可自行开启）</option>
              <option value="default_on" ${settings.low_bandwidth_policy === 'default_on' ? 'selected' : ''}>全服默认开启（各账号可自行关闭）</option>
              <option value="force_on" ${settings.low_bandwidth_policy === 'force_on' ? 'selected' : ''}>强制全服开启（锁定个人开关，适合窄带公网）</option>
            </select>
          </label>
          <button type="submit" class="btn btn-primary btn-sm">保存省流策略</button>
        </form>
      </div>

      <div class="card">
        <div class="section-head" style="flex-wrap:wrap;gap:10px">
          <div>
            <h3 style="margin:0 0 4px">软件版本与更新检测</h3>
            <div style="font-size:12.5px;color:var(--text-secondary)">
              默认每 24 小时后台静默检查一次 GitHub Releases（自动复用「元数据刮削」页配置的网络代理；未配置则直连）。单文件与标准软链接目录部署支持后台一键下载、SHA-256 校验与平滑重启自升级；Docker / 只读 / 开发构建提供明确提示与手动下载链接。
            </div>
          </div>
          <label class="check-row" style="font-weight:600;color:var(--text)">
            <input type="checkbox" id="upd-auto-check" ${upd.autoCheckEnabled !== false ? 'checked' : ''}>
            <span>每 24 小时自动检查更新</span>
          </label>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:10px 0;font-size:13px">
          <span>当前版本：<code>${esc(upd.currentVersion || '-')}</code></span>
          <span class="badge">${esc(upd.platform || '-')}</span>
          ${upd.selfUpdateLayout ? `<span class="badge" id="upd-layout-badge">${esc(selfUpdateLayoutLabel(upd.selfUpdateLayout))}</span>` : ''}
          ${upd.inDocker ? `<span class="badge badge-accent">Docker 容器</span>` : ''}
          ${isAndroidUA ? `<span class="badge badge-accent">Android 客户端</span>` : ''}
          ${upd.hasUpdate
            ? `<span class="badge badge-accent">发现新版本：${esc(upd.latestVersion)}</span>`
            : (upd.latestVersion ? `<span class="badge badge-success">已是最新版本 (${esc(upd.latestVersion)})</span>` : `<span class="badge">尚未检查</span>`)}
          ${upd.checkedAt ? `<span style="font-size:12px;color:var(--text-muted)">最近检查：${fmtTime(upd.checkedAt)}</span>` : ''}
        </div>
        ${upd.lastError ? `<div style="font-size:12.5px;color:var(--danger);margin-bottom:10px">最近检查失败：${esc(upd.lastError)}（若无法直连 GitHub，可在「元数据刮削」页配置网络代理）</div>` : ''}
        ${!isAndroidUA && !upd.selfUpdateSupported && upd.selfUpdateReason ? `<div class="update-notice" id="upd-self-update-reason">${esc(upd.selfUpdateReason)}</div>` : ''}
        ${upd.inDocker && upd.dockerCommand ? `
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px">
            <div class="code-box" style="flex:1 1 200px;min-width:0;max-width:100%">${esc(upd.dockerCommand)}</div>
            <button type="button" class="btn btn-sm btn-primary" id="upd-copy-docker">复制拉取命令</button>
          </div>` : ''}
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
          <button type="button" class="btn btn-sm${(canSelfUpdate || (isAndroidUA && upd.hasUpdate) || (!isAndroidUA && !upd.inDocker && upd.hasUpdate && upd.assetUrl)) ? '' : ' btn-primary'}" id="upd-check-now" ${upd.checking || selfUpdateBusy ? 'disabled' : ''}>${upd.checking ? '检查中…' : '立即检查更新'}</button>
          ${isAndroidUA && upd.hasUpdate ? `<a class="btn btn-sm btn-primary" href="/__android/settings">打开手机端下载并校验安装</a>` : ''}
          ${canSelfUpdate ? `<button type="button" class="btn btn-sm btn-primary" id="upd-apply-btn" ${selfUpdateBusy ? 'disabled' : ''}>${selfUpdateBusy ? '升级进行中…' : '一键下载并升级'}</button>` : ''}
          ${!isAndroidUA && !upd.inDocker && upd.hasUpdate && upd.assetUrl ? `<a class="btn btn-sm ${canSelfUpdate ? '' : 'btn-primary'}" href="${esc(upd.assetUrl)}" target="_blank" rel="noopener noreferrer">${canSelfUpdate ? '手动下载 ' : '下载 '}${esc(upd.assetName)}${upd.assetSize ? ` (${fmtBytes(upd.assetSize)})` : ''}</a>` : ''}
          ${upd.releaseUrl ? `<a class="btn btn-sm" href="${esc(upd.releaseUrl)}" target="_blank" rel="noopener noreferrer">查看 GitHub Release 页面</a>` : ''}
          ${upd.hasUpdate && !upd.dismissed ? `<button type="button" class="btn btn-sm" id="upd-dismiss-ver">忽略 ${esc(upd.latestVersion)}</button>` : ''}
          ${upd.hasUpdate && upd.dismissed ? `<button type="button" class="btn btn-sm" id="upd-undismiss-ver">恢复顶部提示</button>` : ''}
        </div>
        <div id="upd-self-progress">${selfUpdateProgressHTML(upd, state.selfUpdateTracker)}</div>
        ${upd.releaseNotes ? `<details style="margin-top:10px" ${upd.hasUpdate ? 'open' : ''}><summary style="cursor:pointer;font-size:12.5px;color:var(--text-secondary)">查看 ${esc(upd.latestVersion || '最新')} 更新日志</summary><pre class="diag-log-view" style="max-height:220px">${esc(upd.releaseNotes)}</pre></details>` : ''}
      </div>

      <div class="card">
        <div class="section-head">
          <h3>磁盘与数据库缓存统计</h3>
          <button type="button" class="btn btn-sm" data-clear-cache="all">清空全部缓存</button>
        </div>
        <div class="stat-grid">
          <div class="stat-box">
            <div class="k">Range 分块缓存（115 / WebDAV）</div>
            <div class="v" style="font-size:17px">${fmtMiB(rangeStat.bytes)} · ${rangeStat.files ?? rangeStat.count ?? 0} 块</div>
            <button type="button" class="btn btn-sm" style="margin-top:8px" data-clear-cache="range">清理 Range</button>
          </div>
          <div class="stat-box">
            <div class="k">解压页面缓存</div>
            <div class="v" style="font-size:17px">${fmtMiB(pageStat.bytes)} · ${pageStat.files ?? pageStat.count ?? 0} 页</div>
            <button type="button" class="btn btn-sm" style="margin-top:8px" data-clear-cache="page">清理页面缓存</button>
          </div>
          <div class="stat-box">
            <div class="k">归档目录索引 (ZIP/RAR)</div>
            <div class="v" style="font-size:17px">${Number(cache.archiveIndexes || 0).toLocaleString()} 本</div>
            <button type="button" class="btn btn-sm" style="margin-top:8px" data-clear-cache="archive">清理索引</button>
          </div>
          <div class="stat-box">
            <div class="k">首卷缩略图缓存</div>
            <div class="v" style="font-size:17px">${fmtMiB(thumbStat.bytes)} · ${thumbStat.files ?? thumbStat.count ?? 0} 张</div>
            <button type="button" class="btn btn-sm" style="margin-top:8px" data-clear-cache="thumbnail">清理首卷封面</button>
          </div>
          ${koboCache ? `<div class="stat-box">
            <div class="k">Kobo KePub 缓存</div>
            <div class="v">${fmtBytes(koboCache.sizeBytes)} / ${koboCache.maxBytes / 1024 ** 3} GiB · ${koboCache.count} 本</div>
            <button type="button" class="btn btn-sm" data-clear-cache="kobo">清理 Kobo 缓存</button>
          </div>` : ''}
          <div class="stat-box">
            <div class="k">Bangumi 懒加载封面缓存</div>
            <div class="v" style="font-size:17px">${fmtMiB(bgmThumb.bytes)} · ${bgmThumb.files ?? bgmThumb.count ?? 0} 张</div>
            <button type="button" class="btn btn-sm" style="margin-top:8px" data-clear-cache="bangumi">清理 Bgm 封面</button>
          </div>
        </div>
      </div>

      <form class="card kobo-form" id="kobo-settings">
        <h3>Kobo 转换与上传设置</h3>
        <div class="grid-2">
          <label class="field">Kobo 转换 QPS<input name="kobo_convert_qps" type="number" min="0.001" step="any" required value="${esc(settings.kobo_convert_qps)}"></label>
          <label class="field">KePub 缓存上限（GiB）<input name="kobo_cache_max_gib" type="number" min="1" required value="${esc(settings.kobo_cache_max_gib)}"></label>
          <label class="field">Kobo 服务基础地址<input name="kobo_base_url" type="url" placeholder="留空自动识别" value="${esc(settings.kobo_base_url)}"></label>
          <label class="field">单本 EPUB 上限（MiB）<input name="kobo_upload_max_book_mib" type="number" min="1" required value="${esc(settings.kobo_upload_max_book_mib)}"></label>
          <label class="field">每位用户的上传配额（GiB）<input name="kobo_upload_user_quota_gib" type="number" min="1" required value="${esc(settings.kobo_upload_user_quota_gib)}"></label>
        </div>
        <label class="check-row"><input name="kobo_offline_compat_enabled" type="checkbox" ${settings.kobo_offline_compat_enabled === 'true' ? 'checked' : ''}> 启用 Kobo 离线兼容（实验）</label>
        <div><button type="submit" class="btn btn-primary">保存 Kobo 设置</button></div>
      </form>

      <form class="card" id="sys-settings-form">
        <h3>运行参数与缓存策略</h3>
        <div class="grid-2">
          <div class="field"><label>115 API 限速 (req/s)</label><input type="text" name="api_rate_per_second" value="${esc(settings.api_rate_per_second || '1')}"></div>
          <div class="field"><label>下载直链缓存秒数 (downurl_ttl_seconds)</label><input type="number" name="downurl_ttl_seconds" value="${esc(settings.downurl_ttl_seconds || '1200')}"></div>
          <div class="field"><label>Range 分块大小 (MiB)</label><input type="number" step="0.25" min="0.25" name="range_block_size_mib" value="${esc(bytesToMiBInput(settings.range_block_size, 1))}"></div>
          <div class="field"><label>Range 缓存上限 (MiB)</label><input type="number" step="1" min="0" name="range_cache_max_mib" value="${esc(bytesToMiBInput(settings.range_cache_max_bytes, 10240))}"></div>
          <div class="field"><label>页面缓存上限 (MiB)</label><input type="number" step="1" min="0" name="page_cache_max_mib" value="${esc(bytesToMiBInput(settings.page_cache_max_bytes, 5120))}"></div>
          <div class="field"><label>向后预读页数 (page_prefetch_count)</label><input type="number" name="page_prefetch_count" value="${esc(settings.page_prefetch_count || '2')}"></div>
          <div class="field"><label>单页最大允许体积 (MiB)</label><input type="number" step="1" min="1" name="max_page_size_mib" value="${esc(bytesToMiBInput(settings.max_page_size, 100))}"></div>
          <div class="field"><label>下一卷索引预热阈值（剩余页数 1-100）</label><input type="number" name="volume_index_prefetch_remaining_pages" value="${esc(settings.volume_index_prefetch_remaining_pages || '10')}"></div>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:18px;margin:10px 0 16px">
          <label class="check-row"><input type="checkbox" name="volume_index_prefetch_enabled" ${settings.volume_index_prefetch_enabled === 'true' ? 'checked' : ''}><span>启用下一卷目录索引自动预热</span></label>
        </div>
        <p style="margin:0 0 8px;font-size:12px;color:var(--text-muted)">请在「书库管理」的「定时任务」中配置定时扫库、元数据刮削与自动补封面。</p>
        <p style="margin:0 0 14px;font-size:12px;color:var(--text-muted)">NSFW 访问权限请在「<a href="/admin?tab=users" data-nav style="color:var(--accent)">用户管理</a>」授予，个人前台显示开关请在「<a href="/account" data-nav style="color:var(--accent)">账号设置</a>」调整。</p>
        <button type="submit" class="btn btn-primary">保存系统设置</button>
      </form>

      <div class="card">
        <div class="section-head" style="margin-bottom:8px">
          <h3 style="margin:0">已记住的压缩包密码（全服共享 · ${apwGroups.length} 组 · ${apwTotalBindings} 本）</h3>
          ${apwGroups.length > 0 ? `<button type="button" class="btn btn-sm" id="apw-clear-all">全部清空</button>` : ''}
        </div>
        <p style="font-size:12.5px;color:var(--text-secondary);margin-top:0">在网页阅读器打开加密 ZIP / RAR 并输入正确密码后会自动记住并绑定对应漫画，同文件夹其它文件也会自动尝试复用。删除或清空密码后将同步清理对应解密页缓存，下次打开会重新提示输入密码。</p>
        ${apwGroups.length === 0 ? `<div class="empty-box" style="padding:18px">暂未记住任何压缩包密码。</div>` : `
          <div style="display:grid;gap:12px">
            ${apwGroups.map((g, idx) => `
              <div style="border:1px solid var(--border);border-radius:10px;padding:12px 14px;background:var(--bg-soft, var(--bg))">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <span class="badge">密码 #${idx + 1}</span>
                    <code data-apw-text="${esc(g.id)}" data-apw-shown="0" style="font-size:13px;padding:2px 8px;border-radius:6px;background:var(--bg-input)">••••••••</code>
                    <button type="button" class="btn btn-sm" data-apw-toggle="${esc(g.id)}">显示</button>
                    <span style="font-size:12px;color:var(--text-muted)">绑定 ${(g.bindings || []).length} 本 · 更新于 ${fmtTime(g.updatedAt)}</span>
                  </div>
                  <button type="button" class="btn btn-sm" data-apw-del-group="${esc(g.id)}">删除此密码</button>
                </div>
                ${(g.bindings || []).length === 0 ? `<div style="font-size:12px;color:var(--text-muted)">暂无可见绑定条目</div>` : `
                  <div class="table-wrap"><table class="data-table">
                    <thead><tr><th>作品</th><th>卷名</th><th>书库</th><th>绑定时间</th><th>操作</th></tr></thead>
                    <tbody>
                      ${(g.bindings || []).map((b) => `
                        <tr>
                          <td>${b.seriesId ? `<a href="/series/${encodeURIComponent(b.seriesId)}" data-nav style="color:var(--accent)">${esc(b.seriesTitle || b.seriesId)}</a>` : esc(b.seriesTitle || '—')}</td>
                          <td style="font-size:12.5px">${esc(b.bookName)}</td>
                          <td style="font-size:12px;color:var(--text-secondary)">${esc(b.libraryName || '—')}</td>
                          <td style="font-size:12px;color:var(--text-muted)">${fmtTime(b.updatedAt)}</td>
                          <td><button type="button" class="btn btn-sm" data-apw-del-binding="${esc(b.bookId)}">解绑</button></td>
                        </tr>`).join('')}
                    </tbody>
                  </table></div>`}
              </div>`).join('')}
          </div>`}
      </div>

      <div class="card" id="admin-diagnostics-card">
        <div class="section-head" style="flex-wrap:wrap;gap:10px">
          <div>
            <h3 style="margin:0 0 4px">脱敏诊断日志与排障导出</h3>
            <div style="font-size:12.5px;color:var(--text-secondary)">
              仅按白名单记录启动、扫描、归档索引、单页读取、WebDAV/SAF 错误与耗时；自动脱敏凭据、Cookie、API Key、URL 与私人路径，本地限量轮转（上限约 2 MiB，不自动上传）。
            </div>
          </div>
          <label class="check-row" style="font-weight:600;color:var(--text)">
            <input type="checkbox" id="diag-verbose-toggle" ${diagStatus.verbose ? 'checked' : ''}>
            <span>详细排障模式</span>
          </label>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:10px 0 8px;font-size:12.5px;color:var(--text-muted)">
          <span class="badge ${diagStatus.verbose ? 'badge-accent' : ''}">${diagStatus.verbose ? '详细模式' : '精简模式（默认）'}</span>
          <span>已记录 ${Number(diagStatus.eventsCount || 0).toLocaleString()} 条 · 占用 ${fmtBytes(diagStatus.totalBytes || 0)}</span>
          ${diagStatus.hasAndroidLog ? `<span class="badge badge-success">含 Android 原生事件</span>` : ''}
          <button type="button" class="btn btn-sm" id="diag-refresh-btn">刷新预览</button>
          ${isAndroidUA
            ? `<a class="btn btn-sm btn-primary" href="/__android/settings">前往手机端设置导出 (.txt)</a>`
            : `<a class="btn btn-sm btn-primary" href="/admin/api/diagnostics/export" download>导出诊断报告 (.txt)</a>`}
          <button type="button" class="btn btn-sm" id="diag-clear-btn">清空日志</button>
        </div>
        <pre class="diag-log-view" id="diag-log-preview">${esc(formatDiagLines(diagEvents))}</pre>
      </div>
    `;

    const updApplyBtn = document.getElementById('upd-apply-btn');
    if (updApplyBtn && canSelfUpdate) {
      updApplyBtn.onclick = () => openSelfUpdateConfirmModal(upd);
    }
    if (upd.selfUpdateState === 'failed' && state.selfUpdateTracker) {
      state.selfUpdateTracker.active = false;
    }
    if (isSelfUpdateBusyState(upd.selfUpdateState) && !(state.selfUpdateTracker && state.selfUpdateTracker.active)) {
      startSelfUpdateTracking(upd.selfUpdateTargetVersion || upd.latestVersion || '', upd);
    } else if (state.selfUpdateTracker && state.selfUpdateTracker.active) {
      updateSelfUpdateProgressDOM(upd);
      scheduleSelfUpdateTick(pollSelfUpdateProgress, 700);
    }
    const updCheckBtn = document.getElementById('upd-check-now');
    if (updCheckBtn) {
      updCheckBtn.onclick = async () => {
        updCheckBtn.disabled = true;
        updCheckBtn.textContent = '检查中…';
        try {
          const st = await api('/admin/api/update/check', { method: 'POST' });
          state.updateStatus = st;
          paintAdminUpdateBanner(st);
          if (st && st.lastError) toast(`检查失败：${st.lastError}`, 'error');
          else if (st && st.hasUpdate) toast(`发现新版本 ${st.latestVersion}`);
          else toast('当前已是最新版本');
          renderAdminSettings(body);
        } catch (err) {
          toast(err.message, 'error');
          updCheckBtn.disabled = false;
          updCheckBtn.textContent = '立即检查更新';
        }
      };
    }
    const updAutoToggle = document.getElementById('upd-auto-check');
    if (updAutoToggle) {
      updAutoToggle.onchange = async (e) => {
        const autoCheckEnabled = e.target.checked;
        try {
          state.updateStatus = await api('/admin/api/update/config', { method: 'PUT', body: { autoCheckEnabled } });
          toast(autoCheckEnabled ? '已开启每 24 小时自动检查更新' : '已关闭后台自动检查更新');
        } catch (err) {
          e.target.checked = !autoCheckEnabled;
          toast(err.message, 'error');
        }
      };
    }
    const updCopyDocker = document.getElementById('upd-copy-docker');
    if (updCopyDocker && upd.dockerCommand) {
      updCopyDocker.onclick = async () => {
        try {
          await navigator.clipboard.writeText(upd.dockerCommand);
          toast('已复制 Docker 拉取命令');
        } catch (_) {
          toast(upd.dockerCommand);
        }
      };
    }
    const updDismissBtn = document.getElementById('upd-dismiss-ver');
    if (updDismissBtn && upd.latestVersion) {
      updDismissBtn.onclick = async () => {
        try {
          state.updateStatus = await api('/admin/api/update/config', { method: 'PUT', body: { dismissVersion: upd.latestVersion } });
          paintAdminUpdateBanner(state.updateStatus);
          toast(`已忽略 ${upd.latestVersion} 的顶部提醒`);
          renderAdminSettings(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    }
    const updUndismissBtn = document.getElementById('upd-undismiss-ver');
    if (updUndismissBtn) {
      updUndismissBtn.onclick = async () => {
        try {
          state.updateStatus = await api('/admin/api/update/config', { method: 'PUT', body: { dismissVersion: '' } });
          paintAdminUpdateBanner(state.updateStatus);
          renderAdminSettings(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    }

    body.querySelectorAll('button[data-clear-cache]').forEach((btn) => {
      btn.onclick = async () => {
        const ct = btn.getAttribute('data-clear-cache');
        if (!(await confirmModal(`确认清理缓存 (${ct})？`, { title: '清理缓存', confirmText: '确认清理' }))) return;
        if (!btn.isConnected) return;
        try {
          await api(`/admin/api/cache/${encodeURIComponent(ct)}`, { method: 'DELETE' });
          bumpCoverVersion();
          toast('缓存清理完成');
          renderAdminSettings(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    });

    const bandwidthForm = body.querySelector('#admin-low-bandwidth-form');
    if (bandwidthForm) bandwidthForm.onsubmit = async (event) => {
      event.preventDefault();
      const select = bandwidthForm.elements.low_bandwidth_policy;
      const save = bandwidthForm.querySelector('button[type="submit"]');
      if (save.disabled) return;
      save.disabled = select.disabled = true;
      try {
        await api('/admin/api/settings', { method: 'PUT', body: { low_bandwidth_policy: select.value } });
        if (bandwidthForm.isConnected) toast('省流策略已保存');
      } catch (err) {
        if (bandwidthForm.isConnected) toast(err.message, 'error');
      } finally {
        save.disabled = select.disabled = false;
      }
    };
    if (!body.settingsInitialJumpDone) {
      body.settingsInitialJumpDone = true;
      if (new URLSearchParams(location.search).get('section') === 'low-bandwidth') {
        jumpToSection(body.querySelector('#admin-low-bandwidth-card'));
      }
    }

    const koboSettingsForm = body.querySelector('#kobo-settings');
    if (koboSettingsForm) koboSettingsForm.onsubmit = async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const payload = Object.fromEntries(new FormData(form));
      payload.kobo_offline_compat_enabled = form.elements.kobo_offline_compat_enabled.checked;
      try {
        await api('/admin/api/settings', { method: 'PUT', body: payload });
        toast('Kobo 设置已保存');
        if (form.isConnected) await renderAdminSettings(body);
      } catch (err) { toast(err.message, 'error'); }
    };

    document.getElementById('sys-settings-form').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const payload = {};
      ['api_rate_per_second', 'downurl_ttl_seconds', 'page_prefetch_count', 'volume_index_prefetch_remaining_pages']
        .forEach((k) => { payload[k] = String(fd.get(k) || '').trim(); });
      const mibPairs = [
        ['range_block_size', 'range_block_size_mib', 'Range 分块大小'],
        ['range_cache_max_bytes', 'range_cache_max_mib', 'Range 缓存上限'],
        ['page_cache_max_bytes', 'page_cache_max_mib', '页面缓存上限'],
        ['max_page_size', 'max_page_size_mib', '单页最大允许体积'],
      ];
      for (const [byteKey, mibField, label] of mibPairs) {
        const converted = mibInputToBytes(fd.get(mibField));
        if (converted === null) {
          toast(`${label} 请输入有效的非负数字 (MiB)`, 'error');
          return;
        }
        payload[byteKey] = converted;
      }
      ['volume_index_prefetch_enabled']
        .forEach((k) => { payload[k] = e.target.elements[k].checked ? 'true' : 'false'; });
      try {
        await api('/admin/api/settings', { method: 'PUT', body: payload });
        state.taxonomies.loaded = false;
        toast('系统设置已保存');
        renderAdminSettings(body);
      } catch (err) { toast(err.message, 'error'); }
    };

    const apwPwMap = new Map(apwGroups.map((g) => [g.id, g.password || '']));
    body.querySelectorAll('button[data-apw-toggle]').forEach((btn) => {
      btn.onclick = () => {
        const gid = btn.getAttribute('data-apw-toggle');
        const codeEl = body.querySelector(`code[data-apw-text="${CSS.escape(gid)}"]`);
        if (!codeEl) return;
        const shown = codeEl.getAttribute('data-apw-shown') === '1';
        if (shown) {
          codeEl.textContent = '••••••••';
          codeEl.setAttribute('data-apw-shown', '0');
          btn.textContent = '显示';
        } else {
          codeEl.textContent = apwPwMap.get(gid) || '';
          codeEl.setAttribute('data-apw-shown', '1');
          btn.textContent = '隐藏';
        }
      };
    });
    const apwClearBtn = document.getElementById('apw-clear-all');
    if (apwClearBtn) {
      apwClearBtn.onclick = async () => {
        if (!(await confirmModal('确认清空全部已记住的压缩包密码？对应加密卷缓存也将同步清理，下次打开需重新输入密码。', { title: '清空压缩包密码', confirmText: '确认清空' }))) return;
        if (!apwClearBtn.isConnected) return;
        try {
          await api('/admin/api/archive-passwords', { method: 'DELETE' });
          toast('已清空全部压缩包密码');
          renderAdminSettings(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    }
    body.querySelectorAll('button[data-apw-del-group]').forEach((btn) => {
      btn.onclick = async () => {
        if (!(await confirmModal('确认删除此条已记住的密码并解除名下全部漫画绑定？', { title: '删除压缩包密码', confirmText: '确认删除' }))) return;
        if (!btn.isConnected) return;
        try {
          await api(`/admin/api/archive-passwords/${encodeURIComponent(btn.getAttribute('data-apw-del-group'))}`, { method: 'DELETE' });
          toast('压缩包密码已删除');
          renderAdminSettings(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    });
    body.querySelectorAll('button[data-apw-del-binding]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          await api(`/admin/api/archive-passwords/bindings/${encodeURIComponent(btn.getAttribute('data-apw-del-binding'))}`, { method: 'DELETE' });
          toast('已解除该卷密码绑定');
          renderAdminSettings(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    });

    const diagVerboseToggle = document.getElementById('diag-verbose-toggle');
    if (diagVerboseToggle) {
      diagVerboseToggle.onchange = async (e) => {
        const verbose = e.target.checked;
        try {
          await api('/admin/api/diagnostics/config', { method: 'PUT', body: { verbose } });
          toast(verbose ? '已开启详细诊断记录' : '已切换回精简诊断记录');
          renderAdminSettings(body);
        } catch (err) {
          e.target.checked = !verbose;
          toast(err.message, 'error');
        }
      };
    }
    const diagRefreshBtn = document.getElementById('diag-refresh-btn');
    if (diagRefreshBtn) {
      diagRefreshBtn.onclick = () => renderAdminSettings(body);
    }
    const diagClearBtn = document.getElementById('diag-clear-btn');
    if (diagClearBtn) {
      diagClearBtn.onclick = async () => {
        if (!(await confirmModal('确认清空当前所有本地诊断日志？', { title: '清空诊断日志', confirmText: '确认清空' }))) return;
        if (!diagClearBtn.isConnected) return;
        try {
          await api('/admin/api/diagnostics', { method: 'DELETE' });
          toast('诊断日志已清空');
          renderAdminSettings(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    }

    if (location.hash === '#diagnostics') {
      history.replaceState(null, '', location.pathname + location.search);
      requestAnimationFrame(() => {
        const diagCard = document.getElementById('admin-diagnostics-card');
        if (diagCard && typeof diagCard.scrollIntoView === 'function') {
          diagCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    }
  }

  // --- Admin Security & API Keys Tab ---

  // --- Admin Multi-User Management Tab ---

  async function renderAdminUsers(body) {
    const [users, libs] = await Promise.all([
      api('/admin/api/users'),
      api('/admin/api/libraries'),
    ]);
    const userList = Array.isArray(users) ? users : [];
    const topLibs = (Array.isArray(libs) ? libs : []).filter((l) => !l.unionParentId);
    const libNameMap = new Map(topLibs.map((l) => [l.id, l.name]));

    const renderLibScopeBadges = (u) => {
      if (u.role === 'admin' || u.allLibraries) {
        return `<span class="badge badge-accent">全部可见书库</span>`;
      }
      const ids = Array.isArray(u.allowedLibraryIds) ? u.allowedLibraryIds : [];
      if (ids.length === 0) {
        return `<span class="badge badge-danger">未分配任何书库</span>`;
      }
      return ids.map((lid) => `<span class="badge">${esc(libNameMap.get(lid) || lid)}</span>`).join(' ');
    };

    body.innerHTML = `
      <div class="card">
        <div class="section-head" style="margin-bottom:8px">
          <h3 style="margin:0">多用户与权限管理（${userList.length} 个账号）</h3>
          <button type="button" class="btn btn-primary btn-sm" id="btn-create-user">+ 新建普通用户</button>
        </div>
        <p style="font-size:12.5px;color:var(--text-secondary);margin-top:0;line-height:1.65">
          每位普通用户拥有完全独立的<strong>阅读进度、阅读历史、收藏夹、阅读列表、内置阅读器设置、API Key 与 Bangumi 进度追踪器</strong>；同时支持按账号精细控制可访问的书库范围与 NSFW 权限。普通用户不可访问管理后台、不可编辑作品元数据或自行修改用户名。
        </p>
        <div class="table-wrap"><table class="data-table">
          <thead>
            <tr>
              <th>用户名</th>
              <th>角色 / 状态</th>
              <th>书库权限</th>
              <th>NSFW 权限</th>
              <th>会话 / Key</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            ${userList.map((u) => {
              const isPrimaryAdmin = u.role === 'admin';
              const nsfwBadge = isPrimaryAdmin
                ? `<span class="badge badge-accent">允许${u.showNsfw ? '（当前开启）' : '（当前隐藏）'}</span>`
                : (u.allowNsfw
                  ? `<span class="badge badge-success">已授权${u.showNsfw ? '（当前开启）' : '（当前隐藏）'}</span>`
                  : `<span class="badge">禁止</span>`);
              return `
                <tr>
                  <td>
                    <strong>${esc(u.username)}</strong>
                    <div style="font-size:11.5px;color:var(--text-muted)">创建于 ${esc(fmtTime(u.createdAt))}</div>
                  </td>
                  <td>
                    <span class="badge ${isPrimaryAdmin ? 'badge-accent' : ''}">${isPrimaryAdmin ? '主管理员' : '普通用户'}</span>
                    ${u.enabled ? `<span class="badge badge-success">正常</span>` : `<span class="badge badge-danger">已停用</span>`}
                  </td>
                  <td class="cell-wrap">${renderLibScopeBadges(u)}</td>
                  <td>${nsfwBadge}</td>
                  <td style="font-size:12px;color:var(--text-secondary)">${Number(u.sessionCount || 0)} 会话 · ${Number(u.apiKeyCount || 0)} Key</td>
                  <td>
                    ${isPrimaryAdmin
                      ? `<a href="/admin?tab=security" data-nav class="btn btn-sm">管理凭据</a>`
                      : `<div class="table-actions">
                          <button type="button" class="btn btn-sm" data-usr-edit="${esc(u.id)}">编辑权限</button>
                          <button type="button" class="btn btn-sm" data-usr-reset="${esc(u.id)}">重置密码</button>
                          <button type="button" class="btn btn-sm" data-usr-toggle="${esc(u.id)}" data-usr-enabled="${u.enabled ? '1' : '0'}">${u.enabled ? '停用' : '启用'}</button>
                          <button type="button" class="btn btn-sm" data-usr-kick="${esc(u.id)}">下线</button>
                          <button type="button" class="btn btn-sm" data-usr-del="${esc(u.id)}">删除</button>
                        </div>`}
                  </td>
                </tr>`;
            }).join('')}
          </tbody>
        </table></div>
      </div>
    `;

    if (!body || !body.isConnected) return;
    const userByID = new Map(userList.map((u) => [u.id, u]));

    const createBtn = body.querySelector('#btn-create-user');
    if (createBtn) {
      createBtn.onclick = () => {
        openUserFormModal(null, topLibs, () => renderAdminUsers(body));
      };
    }

    body.querySelectorAll('button[data-usr-edit]').forEach((btn) => {
      btn.onclick = () => {
        const u = userByID.get(btn.getAttribute('data-usr-edit'));
        if (u) openUserFormModal(u, topLibs, () => renderAdminUsers(body));
      };
    });

    body.querySelectorAll('button[data-usr-reset]').forEach((btn) => {
      btn.onclick = () => {
        const u = userByID.get(btn.getAttribute('data-usr-reset'));
        if (!u) return;
        openModal({
          title: `重置用户「${u.username}」的登录密码`,
          maxWidth: '460px',
          bodyHTML: `
            <form id="usr-reset-form">
              <p style="font-size:12.5px;color:var(--text-secondary);margin-top:0">重置密码后该用户的所有活跃浏览器会话将立即下线，需要使用新密码重新登录。</p>
              <div class="field">
                <label>新密码（至少 8 位）</label>
                <input type="password" id="usr-reset-pw" autocomplete="new-password" required minlength="8">
              </div>
              <div class="field">
                <label>确认新密码</label>
                <input type="password" id="usr-reset-pw2" autocomplete="new-password" required minlength="8">
              </div>
              <button type="submit" class="btn btn-primary">确认重置密码</button>
            </form>`,
          onMount: () => {
            document.getElementById('usr-reset-form').onsubmit = async (e) => {
              e.preventDefault();
              const pw = document.getElementById('usr-reset-pw').value;
              const pw2 = document.getElementById('usr-reset-pw2').value;
              if (pw.length < 8) { toast('密码至少需要 8 位字符', 'error'); return; }
              if (pw !== pw2) { toast('两次输入的密码不一致', 'error'); return; }
              try {
                await api(`/admin/api/users/${encodeURIComponent(u.id)}/reset-password`, {
                  method: 'POST',
                  body: { password: pw },
                });
                closeModal();
                toast(`已重置「${u.username}」的密码`);
                renderAdminUsers(body);
              } catch (err) { toast(err.message, 'error'); }
            };
          },
        });
      };
    });

    body.querySelectorAll('button[data-usr-toggle]').forEach((btn) => {
      btn.onclick = async () => {
        const uid = btn.getAttribute('data-usr-toggle');
        const u = userByID.get(uid);
        if (!u) return;
        const nextEnabled = !u.enabled;
        if (!nextEnabled) {
          const confirmed = await confirmModal(
            `确认停用用户「${u.username}」？\n停用后将立即强制下线其所有会话，且其 API Key 与 Komga / OPDS Basic 登录将被拒绝；其阅读进度与收藏夹数据会保留，重新启用即可恢复。`,
            { title: '停用用户', confirmText: '确认停用' },
          );
          if (!confirmed || !btn.isConnected) return;
        }
        try {
          await api(`/admin/api/users/${encodeURIComponent(uid)}`, {
            method: 'PUT',
            body: { enabled: nextEnabled },
          });
          toast(nextEnabled ? `已启用用户「${u.username}」` : `已停用用户「${u.username}」`);
          renderAdminUsers(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    });

    body.querySelectorAll('button[data-usr-kick]').forEach((btn) => {
      btn.onclick = async () => {
        const uid = btn.getAttribute('data-usr-kick');
        const u = userByID.get(uid);
        if (!u) return;
        if (!(await confirmModal(`确认将用户「${u.username}」的所有登录会话强制下线？`, { title: '强制下线', confirmText: '确认下线' }))) return;
        if (!btn.isConnected) return;
        try {
          const res = await api(`/admin/api/users/${encodeURIComponent(uid)}/kick`, { method: 'POST' });
          toast(`已下线 ${Number(res?.kickedSessions || 0)} 个会话`);
          renderAdminUsers(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    });

    body.querySelectorAll('button[data-usr-del]').forEach((btn) => {
      btn.onclick = async () => {
        const uid = btn.getAttribute('data-usr-del');
        const u = userByID.get(uid);
        if (!u) return;
        const confirmed = await confirmModal(
          `确认永久删除用户「${u.username}」？\n此操作将彻底清除该用户的阅读进度、阅读历史、收藏夹、阅读列表、API Key 与个人 Bangumi 追踪配置，且不可恢复（不会影响共享书库或其他用户）。`,
          { title: '永久删除用户', confirmText: '永久删除' },
        );
        if (!confirmed || !btn.isConnected) return;
        try {
          await api(`/admin/api/users/${encodeURIComponent(uid)}`, { method: 'DELETE' });
          toast(`已删除用户「${u.username}」`);
          renderAdminUsers(body);
        } catch (err) { toast(err.message, 'error'); }
      };
    });
  }

  function openUserFormModal(existing, topLibs, onSaved) {
    const isEdit = Boolean(existing);
    const curAllLibs = isEdit ? Boolean(existing.allLibraries) : true;
    const curAllowedSet = new Set(isEdit && Array.isArray(existing.allowedLibraryIds) ? existing.allowedLibraryIds : []);
    const curAllowNSFW = isEdit ? Boolean(existing.allowNsfw) : false;

    openModal({
      title: isEdit ? `编辑用户「${existing.username}」` : '新建普通用户',
      maxWidth: '560px',
      bodyHTML: `
        <form id="usr-form">
          <div class="field">
            <label>用户名（2–64 个字符，普通用户不可自行修改）</label>
            <input type="text" id="usr-f-name" value="${esc(isEdit ? existing.username : '')}" required minlength="2" maxlength="64" placeholder="例如：alice">
          </div>
          ${!isEdit ? `
            <div class="field">
              <label>初始密码（至少 8 位）</label>
              <input type="password" id="usr-f-pw" autocomplete="new-password" required minlength="8" placeholder="至少 8 位字符">
            </div>
            <div class="field">
              <label>确认初始密码</label>
              <input type="password" id="usr-f-pw2" autocomplete="new-password" required minlength="8" placeholder="再次输入密码">
            </div>` : ''}
          <div class="field">
            <label>书库访问范围</label>
            <div style="display:flex;gap:14px;flex-wrap:wrap;margin-bottom:8px">
              <label class="check-row"><input type="radio" name="usr-lib-mode" value="all" ${curAllLibs ? 'checked' : ''}><span>全部可见书库（含未来新建书库）</span></label>
              <label class="check-row"><input type="radio" name="usr-lib-mode" value="custom" ${!curAllLibs ? 'checked' : ''}><span>仅允许指定书库</span></label>
            </div>
            <div id="usr-lib-picker" class="org-picker-list" style="${curAllLibs ? 'display:none' : ''}">
              ${topLibs.length === 0
                ? `<div style="font-size:12px;color:var(--text-muted);padding:8px">当前暂无书库，创建书库后可回来勾选。</div>`
                : topLibs.map((l) => `
                  <label class="org-check-item">
                    <input type="checkbox" name="usr-lib-id" value="${esc(l.id)}" ${curAllowedSet.has(l.id) ? 'checked' : ''}>
                    <span class="org-check-name">${esc(l.name)}</span>
                    <span class="badge">${esc(providerLabel(l.providerType, l.webdavAccountName))}</span>
                    ${l.enabled === false ? `<span class="badge">全局隐藏</span>` : ''}
                  </label>`).join('')}
            </div>
          </div>
          <div class="field">
            <label class="check-row">
              <input type="checkbox" id="usr-f-nsfw" ${curAllowNSFW ? 'checked' : ''}>
              <span>允许该用户访问 NSFW 作品（开启后用户可在「账号设置」中自行开关 NSFW 显示，默认仍关闭）</span>
            </label>
          </div>
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
            <button type="button" class="btn" id="usr-f-cancel">取消</button>
            <button type="submit" class="btn btn-primary" id="usr-f-submit">${isEdit ? '保存更改' : '创建用户'}</button>
          </div>
        </form>
      `,
      onMount: () => {
        document.getElementById('usr-f-cancel').onclick = closeModal;
        const picker = document.getElementById('usr-lib-picker');
        document.querySelectorAll('input[name="usr-lib-mode"]').forEach((r) => {
          r.onchange = () => {
            if (picker) picker.style.display = r.value === 'custom' && r.checked ? '' : (document.querySelector('input[name="usr-lib-mode"]:checked')?.value === 'custom' ? '' : 'none');
          };
        });
        document.getElementById('usr-form').onsubmit = async (e) => {
          e.preventDefault();
          const username = document.getElementById('usr-f-name').value.trim();
          const allLibraries = document.querySelector('input[name="usr-lib-mode"]:checked')?.value !== 'custom';
          const visibleLibSet = new Set(topLibs.map((l) => l.id));
          const preservedHiddenGrants = isEdit
            ? Array.from(curAllowedSet).filter((lid) => !visibleLibSet.has(lid))
            : [];
          const pickedVisible = Array.from(document.querySelectorAll('input[name="usr-lib-id"]:checked')).map((el) => el.value);
          const allowedLibraryIds = allLibraries ? [] : Array.from(new Set([...pickedVisible, ...preservedHiddenGrants]));
          const allowNsfw = Boolean(document.getElementById('usr-f-nsfw').checked);
          const btn = document.getElementById('usr-f-submit');
          btn.disabled = true;
          try {
            if (isEdit) {
              await api(`/admin/api/users/${encodeURIComponent(existing.id)}`, {
                method: 'PUT',
                body: { username, allLibraries, allowedLibraryIds, allowNsfw },
              });
              toast(`已更新用户「${username}」`);
            } else {
              const password = document.getElementById('usr-f-pw').value;
              const password2 = document.getElementById('usr-f-pw2').value;
              if (password.length < 8) { toast('密码至少需要 8 位字符', 'error'); btn.disabled = false; return; }
              if (password !== password2) { toast('两次输入的密码不一致', 'error'); btn.disabled = false; return; }
              await api('/admin/api/users', {
                method: 'POST',
                body: { username, password, allLibraries, allowedLibraryIds, allowNsfw },
              });
              toast(`已创建普通用户「${username}」`);
            }
            closeModal();
            if (onSaved) onSaved();
          } catch (err) {
            toast(err.message, 'error');
            btn.disabled = false;
          }
        };
      },
    });
  }

  // --- Collections & ReadLists Views ---

  async function loadSeriesCollectionsBar(seriesID) {
    const seq = routeSeq;
    const bar = document.getElementById('series-collections-bar');
    if (!bar) return;
    try {
      const items = await api(`/api/v1/series/${encodeURIComponent(seriesID)}/collections`);
      if (seq !== routeSeq || !bar.isConnected) return;
      if (!items || !items.length) {
        bar.style.display = 'none';
        bar.innerHTML = '';
        return;
      }
      bar.style.display = '';
      bar.innerHTML = `<span style="font-size:12px;color:var(--text-muted)">收藏夹：</span>` +
        items.map((c) => `<a href="/collections/${encodeURIComponent(c.id)}" data-nav class="chip chip-org">★ ${esc(c.name)}</a>`).join('');
    } catch (_) {}
  }

  async function loadBookReadListsBar(bookID) {
    const seq = routeSeq;
    const bar = document.getElementById('book-readlists-bar');
    if (!bar) return;
    try {
      const items = await api(`/api/v1/books/${encodeURIComponent(bookID)}/readlists`);
      if (seq !== routeSeq || !bar.isConnected) return;
      if (!items || !items.length) {
        bar.style.display = 'none';
        bar.innerHTML = '';
        return;
      }
      bar.style.display = '';
      bar.innerHTML = `<span style="font-size:12px;color:var(--text-muted)">阅读列表：</span>` +
        items.map((rl) => `<a href="/readlists/${encodeURIComponent(rl.id)}" data-nav class="chip chip-org">▤ ${esc(rl.name)}</a>`).join('');
    } catch (_) {}
  }

  function openCollectionFormModal(existing, onSaved) {
    const isEdit = !!existing;
    openModal({
      title: isEdit ? '编辑收藏夹' : '新建收藏夹',
      maxWidth: '480px',
      bodyHTML: `
        <form id="org-col-form" style="display:grid;gap:14px">
          <div class="field">
            <label for="org-col-name">收藏夹名称</label>
            <input id="org-col-name" type="text" value="${esc(existing ? existing.name : '')}" placeholder="例如：必看神作、周末补番" required>
          </div>
          <label class="org-check-row">
            <input type="checkbox" id="org-col-ordered" ${existing && existing.ordered ? 'checked' : ''}>
            <span>启用手动排序（支持在详情页调整作品顺序）</span>
          </label>
          ${isEdit ? `<label class="check-row">
            <input type="checkbox" id="org-col-kobo" ${existing.koboSync ? 'checked' : ''}> 同步到 Kobo
          </label>` : ''}
        </form>
      `,
      footHTML: `
        <button type="button" class="btn" id="org-col-cancel">取消</button>
        <button type="submit" form="org-col-form" class="btn btn-primary" id="org-col-save">${isEdit ? '保存修改' : '创建收藏夹'}</button>
      `,
      onMount: () => {
        document.getElementById('org-col-cancel').onclick = closeModal;
        focusIfDesktop(document.getElementById('org-col-name'));
        document.getElementById('org-col-form').onsubmit = async (e) => {
          e.preventDefault();
          const name = document.getElementById('org-col-name').value.trim();
          const ordered = document.getElementById('org-col-ordered').checked;
          if (!name) { toast('请输入收藏夹名称', 'error'); return; }
          const btn = document.getElementById('org-col-save');
          btn.disabled = true;
          try {
            if (isEdit) {
              await api(`/api/v1/collections/${encodeURIComponent(existing.id)}`, {
                method: 'PATCH',
                body: { name, ordered,
                  ...(Boolean(existing.koboSync) !== document.getElementById('org-col-kobo').checked
                    ? { koboSync: document.getElementById('org-col-kobo').checked } : {}),
                },
              });
              toast('收藏夹已更新');
            } else {
              await api('/api/v1/collections', {
                method: 'POST',
                body: { name, ordered, seriesIds: [] },
              });
              toast('收藏夹已创建');
            }
            closeModal();
            if (onSaved) onSaved();
          } catch (err) {
            toast(err.message, 'error');
            btn.disabled = false;
          }
        };
      },
    });
  }

  function openReadListFormModal(existing, onSaved) {
    const isEdit = !!existing;
    openModal({
      title: isEdit ? '编辑阅读列表' : '新建阅读列表',
      maxWidth: '500px',
      bodyHTML: `
        <form id="org-rl-form" style="display:grid;gap:14px">
          <div class="field">
            <label for="org-rl-name">阅读列表名称</label>
            <input id="org-rl-name" type="text" value="${esc(existing ? existing.name : '')}" placeholder="例如：联动阅读顺序、待看单册" required>
          </div>
          <div class="field">
            <label for="org-rl-summary">简介（可选）</label>
            <textarea id="org-rl-summary" rows="3" placeholder="记录阅读顺序说明或备注…">${esc(existing ? (existing.summary || '') : '')}</textarea>
          </div>
          <label class="org-check-row">
            <input type="checkbox" id="org-rl-ordered" ${!existing || existing.ordered ? 'checked' : ''}>
            <span>启用手动排序（按添加与调整后的顺序阅读）</span>
          </label>
          ${isEdit ? `<label class="check-row">
            <input type="checkbox" id="org-rl-kobo" ${existing.koboSync ? 'checked' : ''}> 同步到 Kobo
          </label>` : ''}
        </form>
      `,
      footHTML: `
        <button type="button" class="btn" id="org-rl-cancel">取消</button>
        <button type="submit" form="org-rl-form" class="btn btn-primary" id="org-rl-save">${isEdit ? '保存修改' : '创建阅读列表'}</button>
      `,
      onMount: () => {
        document.getElementById('org-rl-cancel').onclick = closeModal;
        focusIfDesktop(document.getElementById('org-rl-name'));
        document.getElementById('org-rl-form').onsubmit = async (e) => {
          e.preventDefault();
          const name = document.getElementById('org-rl-name').value.trim();
          const summary = document.getElementById('org-rl-summary').value.trim();
          const ordered = document.getElementById('org-rl-ordered').checked;
          if (!name) { toast('请输入阅读列表名称', 'error'); return; }
          const btn = document.getElementById('org-rl-save');
          btn.disabled = true;
          try {
            if (isEdit) {
              await api(`/api/v1/readlists/${encodeURIComponent(existing.id)}`, {
                method: 'PATCH',
                body: { name, summary, ordered,
                  ...(Boolean(existing.koboSync) !== document.getElementById('org-rl-kobo').checked
                    ? { koboSync: document.getElementById('org-rl-kobo').checked } : {}),
                },
              });
              toast('阅读列表已更新');
            } else {
              await api('/api/v1/readlists', {
                method: 'POST',
                body: { name, summary, ordered, bookIds: [] },
              });
              toast('阅读列表已创建');
            }
            closeModal();
            if (onSaved) onSaved();
          } catch (err) {
            toast(err.message, 'error');
            btn.disabled = false;
          }
        };
      },
    });
  }

  async function openAddSeriesToCollectionModal(seriesID, seriesTitle, onChanged) {
    let collections = [];
    try {
      const page = await api('/api/v1/collections?unpaged=true&sort=name,asc');
      collections = (page && page.content) || [];
    } catch (err) {
      toast(err.message, 'error');
      return;
    }
    const initialSet = new Set();
    collections.forEach((c) => {
      if ((c.seriesIds || []).includes(seriesID)) initialSet.add(c.id);
    });

    const renderListHTML = () => {
      if (!collections.length) {
        return `<div class="empty-box" style="padding:18px">还没有收藏夹，请在下方输入名称快速创建并加入。</div>`;
      }
      return `<div class="org-picker-list">${collections.map((c) => `
        <label class="org-check-item">
          <input type="checkbox" data-pick-col="${esc(c.id)}" ${(c.seriesIds || []).includes(seriesID) ? 'checked' : ''}>
          <span class="org-check-name">${esc(c.name)}</span>
          <span class="badge">${(c.seriesIds || []).length} 部</span>
        </label>
      `).join('')}</div>`;
    };

    openModal({
      title: `管理收藏夹 · ${seriesTitle}`,
      maxWidth: '520px',
      bodyHTML: `
        <div style="display:grid;gap:14px">
          <div id="org-col-picker-wrap">${renderListHTML()}</div>
          <form id="org-col-quick-create" class="org-quick-create">
            <input type="text" id="org-col-quick-name" placeholder="输入新收藏夹名称并直接加入…">
            <button type="submit" class="btn btn-sm btn-primary">新建并加入</button>
          </form>
        </div>
      `,
      footHTML: `
        <button type="button" class="btn" id="org-col-pick-cancel">关闭</button>
        <button type="button" class="btn btn-primary" id="org-col-pick-save">保存更改</button>
      `,
      onMount: (body) => {
        document.getElementById('org-col-pick-cancel').onclick = closeModal;
        document.getElementById('org-col-quick-create').onsubmit = async (e) => {
          e.preventDefault();
          const input = document.getElementById('org-col-quick-name');
          const name = input.value.trim();
          if (!name) return;
          try {
            const created = await api('/api/v1/collections', {
              method: 'POST',
              body: { name, ordered: false, seriesIds: [seriesID] },
            });
            collections.push(created);
            initialSet.add(created.id);
            input.value = '';
            document.getElementById('org-col-picker-wrap').innerHTML = renderListHTML();
            toast(`已创建并加入「${created.name}」`);
            if (onChanged) onChanged();
          } catch (err) { toast(err.message, 'error'); }
        };
        document.getElementById('org-col-pick-save').onclick = async () => {
          const btn = document.getElementById('org-col-pick-save');
          btn.disabled = true;
          try {
            const boxes = Array.from(body.querySelectorAll('input[data-pick-col]'));
            let changed = 0;
            for (const box of boxes) {
              const cid = box.getAttribute('data-pick-col');
              const checked = box.checked;
              const wasIn = initialSet.has(cid);
              if (checked === wasIn) continue;
              const col = collections.find((x) => x.id === cid);
              if (!col) continue;
              const nextIDs = checked
                ? [...(col.seriesIds || []), seriesID]
                : (col.seriesIds || []).filter((x) => x !== seriesID);
              await api(`/api/v1/collections/${encodeURIComponent(cid)}`, {
                method: 'PATCH',
                body: { seriesIds: nextIDs },
              });
              changed++;
            }
            if (changed > 0) toast('收藏夹已更新');
            closeModal();
            if (onChanged) onChanged();
          } catch (err) {
            toast(err.message, 'error');
            btn.disabled = false;
          }
        };
      },
    });
  }

  async function openAddBookToReadListModal(bookID, bookName, onChanged) {
    let readlists = [];
    try {
      const page = await api('/api/v1/readlists?unpaged=true&sort=name,asc');
      readlists = (page && page.content) || [];
    } catch (err) {
      toast(err.message, 'error');
      return;
    }
    const initialSet = new Set();
    readlists.forEach((rl) => {
      if ((rl.bookIds || []).includes(bookID)) initialSet.add(rl.id);
    });

    const renderListHTML = () => {
      if (!readlists.length) {
        return `<div class="empty-box" style="padding:18px">还没有阅读列表，请在下方输入名称快速创建并加入。</div>`;
      }
      return `<div class="org-picker-list">${readlists.map((rl) => `
        <label class="org-check-item">
          <input type="checkbox" data-pick-rl="${esc(rl.id)}" ${(rl.bookIds || []).includes(bookID) ? 'checked' : ''}>
          <span class="org-check-name">${esc(rl.name)}</span>
          <span class="badge">${(rl.bookIds || []).length} 册</span>
        </label>
      `).join('')}</div>`;
    };

    openModal({
      title: `加入阅读列表 · ${bookName}`,
      maxWidth: '520px',
      bodyHTML: `
        <div style="display:grid;gap:14px">
          <div id="org-rl-picker-wrap">${renderListHTML()}</div>
          <form id="org-rl-quick-create" class="org-quick-create">
            <input type="text" id="org-rl-quick-name" placeholder="输入新阅读列表名称并直接加入…">
            <button type="submit" class="btn btn-sm btn-primary">新建并加入</button>
          </form>
        </div>
      `,
      footHTML: `
        <button type="button" class="btn" id="org-rl-pick-cancel">关闭</button>
        <button type="button" class="btn btn-primary" id="org-rl-pick-save">保存更改</button>
      `,
      onMount: (body) => {
        document.getElementById('org-rl-pick-cancel').onclick = closeModal;
        document.getElementById('org-rl-quick-create').onsubmit = async (e) => {
          e.preventDefault();
          const input = document.getElementById('org-rl-quick-name');
          const name = input.value.trim();
          if (!name) return;
          try {
            const created = await api('/api/v1/readlists', {
              method: 'POST',
              body: { name, summary: '', ordered: true, bookIds: [bookID] },
            });
            readlists.push(created);
            initialSet.add(created.id);
            input.value = '';
            document.getElementById('org-rl-picker-wrap').innerHTML = renderListHTML();
            toast(`已创建并加入「${created.name}」`);
            if (onChanged) onChanged();
          } catch (err) { toast(err.message, 'error'); }
        };
        document.getElementById('org-rl-pick-save').onclick = async () => {
          const btn = document.getElementById('org-rl-pick-save');
          btn.disabled = true;
          try {
            const boxes = Array.from(body.querySelectorAll('input[data-pick-rl]'));
            let changed = 0;
            for (const box of boxes) {
              const rid = box.getAttribute('data-pick-rl');
              const checked = box.checked;
              const wasIn = initialSet.has(rid);
              if (checked === wasIn) continue;
              const rl = readlists.find((x) => x.id === rid);
              if (!rl) continue;
              const nextIDs = checked
                ? [...(rl.bookIds || []), bookID]
                : (rl.bookIds || []).filter((x) => x !== bookID);
              await api(`/api/v1/readlists/${encodeURIComponent(rid)}`, {
                method: 'PATCH',
                body: { bookIds: nextIDs },
              });
              changed++;
            }
            if (changed > 0) toast('阅读列表已更新');
            closeModal();
            if (onChanged) onChanged();
          } catch (err) {
            toast(err.message, 'error');
            btn.disabled = false;
          }
        };
      },
    });
  }

  async function renderCollections() {
    const seq = routeSeq;
    document.title = '收藏夹 · MangaAlpha';
    const sp = new URLSearchParams(location.search);
    const search = (sp.get('search') || '').trim();
    renderShell('collections', `<div class="boot-splash" style="min-height:40vh"><div class="spinner"></div><p>正在加载收藏夹…</p></div>`);
    try {
      const qs = new URLSearchParams({ size: '100', sort: 'name,asc' });
      if (search) qs.set('search', search);
      const page = await api(`/api/v1/collections?${qs.toString()}`);
      if (seq !== routeSeq) return;
      const items = (page && page.content) || [];
      const content = document.getElementById('page-content');
      if (!content) return;
      content.innerHTML = `
        <section class="section">
          <div class="section-head" style="flex-wrap:wrap;gap:10px">
            <h2>收藏夹（${page ? page.totalElements : items.length}）</h2>
            <div class="org-toolbar">
              <form id="collections-filter-form" class="org-search-form">
                <input type="text" id="collections-search-input" value="${esc(search)}" placeholder="筛选收藏夹…">
                <button type="submit" class="btn btn-sm">搜索</button>
              </form>
              <button type="button" class="btn btn-primary btn-sm" id="btn-create-collection">+ 新建收藏夹</button>
            </div>
          </div>
          ${items.length ? `
            <div class="poster-grid">
              ${items.map((c) => `
                <a href="/collections/${encodeURIComponent(c.id)}" data-nav class="poster-card">
                  <div class="poster-thumb">
                    <img loading="lazy" src="/api/v1/collections/${encodeURIComponent(c.id)}/thumbnail?v=${state.coverVer}" alt="${esc(c.name)}">
                    ${c.ordered ? `<span class="poster-badge-top-left">手动排序</span>` : ''}
                    <span class="poster-badge-top-right">${(c.seriesIds || []).length} 部</span>
                  </div>
                  <div class="poster-body">
                    <div class="poster-title" title="${esc(c.name)}">${esc(c.name)}</div>
                    <div class="poster-sub">共 ${(c.seriesIds || []).length} 部作品${c.filtered ? ' · 含已隐藏项' : ''}</div>
                  </div>
                </a>
              `).join('')}
            </div>
          ` : `
            <div class="empty-box">
              <p style="margin:0 0 12px">${search ? '没有找到匹配的收藏夹。' : '还没有创建任何收藏夹。你可以在这里创建，或从任意漫画详情页快速加入，与客户端实时同步。'}</p>
              <button type="button" class="btn btn-primary btn-sm" id="btn-empty-create-col">+ 创建收藏夹</button>
            </div>
          `}
        </section>
      `;
      document.getElementById('collections-filter-form').onsubmit = (e) => {
        e.preventDefault();
        const val = document.getElementById('collections-search-input').value.trim();
        navigate(val ? `/collections?search=${encodeURIComponent(val)}` : '/collections');
      };
      const openCreate = () => openCollectionFormModal(null, () => renderCollections());
      document.getElementById('btn-create-collection').onclick = openCreate;
      const emptyBtn = document.getElementById('btn-empty-create-col');
      if (emptyBtn) emptyBtn.onclick = openCreate;
    } catch (err) {
      if (seq !== routeSeq) return;
      toast(err.message, 'error');
    }
  }

  async function renderCollectionDetail(collectionID, { signal = null, throwOnAccessError = false, throwOnError = false } = {}) {
    const seq = routeSeq;
    renderShell('collections', `<div class="boot-splash" style="min-height:40vh"><div class="spinner"></div><p>正在加载收藏夹…</p></div>`);
    try {
      const reqOpts = signal ? { signal } : undefined;
      const [col, seriesPage] = await Promise.all([
        api(`/api/v1/collections/${encodeURIComponent(collectionID)}`, reqOpts),
        api(`/api/v1/collections/${encodeURIComponent(collectionID)}/series?unpaged=true`, reqOpts),
        ensureLibrariesLoaded(),
      ]);
      if (seq !== routeSeq) return;
      const items = (seriesPage && seriesPage.content) || [];
      document.title = `${col.name} · 收藏夹 · MangaAlpha`;
      const content = document.getElementById('page-content');
      if (!content) return;
      content.innerHTML = `
        <div style="margin-bottom:12px;font-size:13px;color:var(--text-muted)">
          <a href="/collections" data-nav data-nav-back style="color:var(--accent)">← 返回收藏夹列表</a>
          <span> / </span>
          <span>${esc(col.name)}</span>
        </div>
        <section class="card org-header-card">
          <div class="org-header-cover">
            <img src="/api/v1/collections/${encodeURIComponent(col.id)}/thumbnail?v=${state.coverVer}" alt="${esc(col.name)}">
          </div>
          <div class="org-header-main">
            <div class="detail-badges">
              <span class="badge badge-accent">收藏夹</span>
              <span class="badge">共 ${items.length} 部可见作品</span>
              <span class="badge">${col.ordered ? '手动排序' : '按书名排序'}</span>
              ${col.filtered ? `<span class="badge badge-warn">含隐藏/NSFW 过滤项</span>` : ''}
            </div>
            <h1 style="margin:6px 0 10px;font-size:22px">${esc(col.name)}</h1>
            <div class="detail-cta">
              <button type="button" class="btn" id="btn-edit-col">编辑收藏夹</button>
              <button type="button" class="btn" id="btn-delete-col">删除收藏夹</button>
              ${koboListControls(col.koboSync)}
            </div>
          </div>
        </section>
        <section class="section" style="margin-top:18px">
          ${items.length ? `
            <div class="poster-grid">
              ${items.map((s, idx) => {
                const meta = s.metadata || {};
                const title = meta.title || s.name || '未命名';
                const origDiff = s.name && s.name !== title ? s.name : '';
                const isOneShot = Boolean(s.oneshot);
                const pendingOverlay = typeof pendingSeriesCardOverlay === 'function' ? pendingSeriesCardOverlay(s) : null;
                const total = Number(s.booksCount || 0);
                const unread = pendingOverlay ? pendingOverlay.unread : Number(s.booksUnreadCount || 0);
                const read = pendingOverlay ? pendingOverlay.read : Number(s.booksReadCount || 0);
                const hasPendingSync = Boolean(pendingOverlay && pendingOverlay.hasPending);
                const pct = total > 0 ? Math.min(100, Math.round((read / total) * 100)) : 0;
                const subText = isOneShot
                  ? (origDiff ? `单篇 · ${origDiff}` : '单篇')
                  : (origDiff || `共 ${total} 册`);
                const subTooltip = isOneShot
                  ? subText
                  : (origDiff && total > 0 ? `${origDiff} · 共 ${total} 册` : subText);
                return `
                  <div class="poster-card org-member-card" data-series-id="${esc(s.id)}"${isOneShot ? ' data-oneshot="1"' : ''}>
                    <a href="/series/${encodeURIComponent(s.id)}" data-nav style="display:flex;flex-direction:column;flex:1">
                      <div class="poster-thumb">
                        <img loading="lazy" src="${coverThumbURL('series', s.id)}" alt="${esc(title)}">
                        ${col.ordered ? `<span class="poster-badge-top-left">#${idx + 1}</span>` : ''}
                        ${unread > 0 ? `<span class="poster-badge-top-right" title="${unread} 册未读">${unread}</span>` : ''}
                        ${isOneShot ? `<span class="poster-badge-bottom-left" title="单篇 (One-shot)">单篇</span>` : ''}
                        ${hasPendingSync ? `<span class="poster-badge-bottom-right" data-pending-sync-series="${esc(s.id)}">待同步</span>` : ''}
                        ${read > 0 ? `<div class="poster-progress-bar" title="已读 ${read} / ${total} 册"><span style="width:${pct}%"></span></div>` : ''}
                      </div>
                      <div class="poster-body">
                        <div class="poster-title" title="${esc(title)}">${esc(title)}</div>
                        <div class="poster-sub" title="${esc(subTooltip)}">${esc(subText)}</div>
                        ${librarySourceText(s.libraryId) ? `<div class="poster-source" title="${esc(librarySourceText(s.libraryId))}">${esc(librarySourceText(s.libraryId))}</div>` : ''}
                      </div>
                    </a>
                    <div class="org-card-actions">
                      ${col.ordered ? `
                        <button type="button" class="btn btn-sm" data-col-move="${idx}" data-dir="-1" ${idx === 0 ? 'disabled' : ''} title="前移">↑</button>
                        <button type="button" class="btn btn-sm" data-col-move="${idx}" data-dir="1" ${idx === items.length - 1 ? 'disabled' : ''} title="后移">↓</button>
                      ` : ''}
                      <button type="button" class="btn btn-sm" data-col-remove="${esc(s.id)}">移除</button>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          ` : `<div class="empty-box">该收藏夹暂无可见作品。请前往任意漫画详情页点击「+ 收藏夹」添加。</div>`}
        </section>
      `;

      bindKoboListControls(content, 'collections', collectionID, () => seq === routeSeq);
      document.getElementById('btn-edit-col').onclick = () => openCollectionFormModal(col, () => renderCollectionDetail(collectionID));
      const deleteColBtn = document.getElementById('btn-delete-col');
      deleteColBtn.onclick = async () => {
        if (!(await confirmModal(`确定删除收藏夹「${col.name}」？这不会删除其中的漫画文件。`, { title: '删除收藏夹', confirmText: '确认删除' }))) return;
        if (!deleteColBtn.isConnected) return;
        try {
          await api(`/api/v1/collections/${encodeURIComponent(collectionID)}`, { method: 'DELETE' });
          toast('收藏夹已删除');
          navigate('/collections', true);
        } catch (err) { toast(err.message, 'error'); }
      };

      const visibleIDs = items.map((s) => s.id);
      const saveSeriesOrder = async (nextIDs) => {
        try {
          await api(`/api/v1/collections/${encodeURIComponent(collectionID)}`, {
            method: 'PATCH',
            body: { seriesIds: nextIDs },
          });
          renderCollectionDetail(collectionID);
        } catch (err) { toast(err.message, 'error'); }
      };
      content.querySelectorAll('button[data-col-move]').forEach((btn) => {
        btn.onclick = () => {
          const i = Number(btn.getAttribute('data-col-move'));
          const d = Number(btn.getAttribute('data-dir'));
          const j = i + d;
          if (j < 0 || j >= visibleIDs.length) return;
          const next = visibleIDs.slice();
          [next[i], next[j]] = [next[j], next[i]];
          saveSeriesOrder(next);
        };
      });
      content.querySelectorAll('button[data-col-remove]').forEach((btn) => {
        btn.onclick = () => {
          const sid = btn.getAttribute('data-col-remove');
          saveSeriesOrder(visibleIDs.filter((id) => id !== sid));
        };
      });
    } catch (err) {
      if (seq !== routeSeq) return;
      if (throwOnError || (throwOnAccessError && typeof isAccessRevokedError === 'function' && isAccessRevokedError(err))) throw err;
      document.title = 'MangaAlpha';
      const content = document.getElementById('page-content');
      if (content) {
        content.innerHTML = `<section class="section"><div class="empty-box">无法加载该收藏夹：${esc(err.message)} <a href="/" data-nav class="btn btn-sm">返回书架首页</a></div></section>`;
      } else {
        toast(err.message, 'error');
      }
    }
  }

  async function renderReadLists() {
    const seq = routeSeq;
    document.title = '阅读列表 · MangaAlpha';
    const sp = new URLSearchParams(location.search);
    const search = (sp.get('search') || '').trim();
    renderShell('readlists', `<div class="boot-splash" style="min-height:40vh"><div class="spinner"></div><p>正在加载阅读列表…</p></div>`);
    try {
      const qs = new URLSearchParams({ size: '100', sort: 'name,asc' });
      if (search) qs.set('search', search);
      const page = await api(`/api/v1/readlists?${qs.toString()}`);
      if (seq !== routeSeq) return;
      const items = (page && page.content) || [];
      const content = document.getElementById('page-content');
      if (!content) return;
      content.innerHTML = `
        <section class="section">
          <div class="section-head" style="flex-wrap:wrap;gap:10px">
            <h2>阅读列表（${page ? page.totalElements : items.length}）</h2>
            <div class="org-toolbar">
              <form id="readlists-filter-form" class="org-search-form">
                <input type="text" id="readlists-search-input" value="${esc(search)}" placeholder="筛选阅读列表…">
                <button type="submit" class="btn btn-sm">搜索</button>
              </form>
              <button type="button" class="btn btn-primary btn-sm" id="btn-create-readlist">+ 新建阅读列表</button>
            </div>
          </div>
          ${items.length ? `
            <div class="poster-grid">
              ${items.map((rl) => `
                <a href="/readlists/${encodeURIComponent(rl.id)}" data-nav class="poster-card">
                  <div class="poster-thumb">
                    <img loading="lazy" src="/api/v1/readlists/${encodeURIComponent(rl.id)}/thumbnail?v=${state.coverVer}" alt="${esc(rl.name)}">
                    ${rl.ordered ? `<span class="poster-badge-top-left">有序</span>` : ''}
                    <span class="poster-badge-top-right">${(rl.bookIds || []).length} 册</span>
                  </div>
                  <div class="poster-body">
                    <div class="poster-title" title="${esc(rl.name)}">${esc(rl.name)}</div>
                    <div class="poster-sub" title="${esc(rl.summary || '')}">${esc(rl.summary || `共 ${(rl.bookIds || []).length} 册`)}${rl.filtered ? ' · 含已隐藏项' : ''}</div>
                  </div>
                </a>
              `).join('')}
            </div>
          ` : `
            <div class="empty-box">
              <p style="margin:0 0 12px">${search ? '没有找到匹配的阅读列表。' : '还没有创建任何阅读列表。你可以在这里创建，或将不同作品的单卷加入列表，与客户端实时同步。'}</p>
              <button type="button" class="btn btn-primary btn-sm" id="btn-empty-create-rl">+ 创建阅读列表</button>
            </div>
          `}
        </section>
      `;
      document.getElementById('readlists-filter-form').onsubmit = (e) => {
        e.preventDefault();
        const val = document.getElementById('readlists-search-input').value.trim();
        navigate(val ? `/readlists?search=${encodeURIComponent(val)}` : '/readlists');
      };
      const openCreate = () => openReadListFormModal(null, () => renderReadLists());
      document.getElementById('btn-create-readlist').onclick = openCreate;
      const emptyBtn = document.getElementById('btn-empty-create-rl');
      if (emptyBtn) emptyBtn.onclick = openCreate;
    } catch (err) {
      if (seq !== routeSeq) return;
      toast(err.message, 'error');
    }
  }

  let readListRenderSeq = 0;
  async function renderReadListDetail(readListID, { silent = false, signal = null, throwOnAccessError = false, throwOnError = false } = {}) {
    const seq = routeSeq;
    const rlSeq = ++readListRenderSeq;
    const startPath = location.pathname;
    const isCurrent = () => seq === routeSeq && rlSeq === readListRenderSeq && location.pathname === startPath;
    const prevScrollX = typeof window !== 'undefined' && typeof window.scrollX === 'number' ? window.scrollX : 0;
    const prevScrollY = typeof window !== 'undefined' && typeof window.scrollY === 'number' ? window.scrollY : 0;
    if (!silent) renderShell('readlists', `<div class="boot-splash" style="min-height:40vh"><div class="spinner"></div><p>正在加载阅读列表…</p></div>`);
    try {
      const reqOpts = signal ? { signal } : undefined;
      const [rl, booksPage] = await Promise.all([
        api(`/api/v1/readlists/${encodeURIComponent(readListID)}`, reqOpts),
        api(`/api/v1/readlists/${encodeURIComponent(readListID)}/books?unpaged=true`, reqOpts),
        ensureLibrariesLoaded(),
      ]);
      if (!isCurrent()) return false;
      const books = (booksPage && booksPage.content) || [];
      document.title = `${rl.name} · 阅读列表 · MangaAlpha`;
      const content = document.getElementById('page-content');
      if (!content) return false;
      content.innerHTML = `
        <div style="margin-bottom:12px;font-size:13px;color:var(--text-muted)">
          <a href="/readlists" data-nav data-nav-back style="color:var(--accent)">← 返回阅读列表</a>
          <span> / </span>
          <span>${esc(rl.name)}</span>
        </div>
        <section class="card org-header-card">
          <div class="org-header-cover">
            <img src="/api/v1/readlists/${encodeURIComponent(rl.id)}/thumbnail?v=${state.coverVer}" alt="${esc(rl.name)}">
          </div>
          <div class="org-header-main">
            <div class="detail-badges">
              <span class="badge badge-accent">阅读列表</span>
              <span class="badge">共 ${books.length} 册可见单卷</span>
              <span class="badge">${rl.ordered ? '手动排序' : '按文件名排序'}</span>
              ${rl.filtered ? `<span class="badge badge-warn">含隐藏/NSFW 过滤项</span>` : ''}
            </div>
            <h1 style="margin:6px 0 8px;font-size:22px">${esc(rl.name)}</h1>
            ${rl.summary ? `<p class="detail-summary" style="margin:0 0 12px">${esc(rl.summary)}</p>` : ''}
            <div class="detail-cta">
              <button type="button" class="btn" id="btn-edit-rl">编辑阅读列表</button>
              <button type="button" class="btn" id="btn-delete-rl">删除阅读列表</button>
              ${koboListControls(rl.koboSync)}
            </div>
          </div>
        </section>
        <section class="card" style="margin-top:18px">
          <div class="section-head" style="margin-bottom:12px">
            <h2>包含单册（${books.length}）</h2>
          </div>
          ${books.length ? `
            <div class="volume-list">
              ${books.map((rawB, idx) => {
                const b = typeof mergePendingBookProgress === 'function' ? mergePendingBookProgress(rawB) : rawB;
                const rp = b.readProgress;
                const pgCount = (b.media && b.media.pagesCount) || 0;
                const startPg = rp && !rp.completed && rp.page > 0 ? rp.page : 1;
                let stateBadge = `<span class="badge">未读</span>`;
                if (rp && rp.completed) stateBadge = `<span class="badge badge-success">已读</span>`;
                else if (rp && rp.page > 0) stateBadge = `<span class="badge badge-accent">第 ${rp.page}${pgCount > 0 ? ` / ${pgCount}` : ''} 页</span>`;
                return `
                  <div class="volume-row">
                    <div class="volume-info">
                      <div class="volume-title">
                        ${rl.ordered ? `<span class="badge" style="margin-right:6px">#${idx + 1}</span>` : ''}
                        <a href="/book/${encodeURIComponent(b.id)}" data-nav>${esc(b.name)}</a>
                      </div>
                      <div class="volume-meta">
                        ${stateBadge}
                        ${b._pendingSync ? `<span class="badge badge-warn" data-pending-sync-book="${esc(b.id)}">待同步</span>` : ''}
                        ${librarySourceText(b.libraryId) ? `<span class="badge">${esc(librarySourceText(b.libraryId))}</span>` : ''}
                        <a href="/series/${encodeURIComponent(b.seriesId)}" data-nav style="color:var(--accent)">${esc(b.seriesTitle || '查看系列')}</a>
                        <span>${esc(b.size || '')}</span>
                      </div>
                    </div>
                    <div class="volume-actions">
                      <a href="/reader/series/${encodeURIComponent(b.seriesId)}/book/${encodeURIComponent(b.id)}?page=${startPg}" class="btn btn-primary btn-sm">${rp && !rp.completed && rp.page > 0 ? '继续读' : '阅读'}</a>
                      ${rl.ordered ? `
                        <button type="button" class="btn btn-sm" data-rl-move="${idx}" data-dir="-1" ${idx === 0 ? 'disabled' : ''} title="上移">↑</button>
                        <button type="button" class="btn btn-sm" data-rl-move="${idx}" data-dir="1" ${idx === books.length - 1 ? 'disabled' : ''} title="下移">↓</button>
                      ` : ''}
                      <button type="button" class="btn btn-sm" data-rl-remove="${esc(b.id)}">移除</button>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          ` : `<div class="empty-box">该阅读列表暂无可见单册。可在系列页开启「批量选择」后点「加入阅读列表」，或在单卷详情页点击「+ 阅读列表」。</div>`}
        </section>
      `;

      bindKoboListControls(content, 'readlists', readListID, () => seq === routeSeq);
      document.getElementById('btn-edit-rl').onclick = () => openReadListFormModal(rl, () => renderReadListDetail(readListID));
      const deleteRlBtn = document.getElementById('btn-delete-rl');
      deleteRlBtn.onclick = async () => {
        if (!(await confirmModal(`确定删除阅读列表「${rl.name}」？这不会删除其中的漫画文件。`, { title: '删除阅读列表', confirmText: '确认删除' }))) return;
        if (!deleteRlBtn.isConnected) return;
        try {
          await api(`/api/v1/readlists/${encodeURIComponent(readListID)}`, { method: 'DELETE' });
          toast('阅读列表已删除');
          navigate('/readlists', true);
        } catch (err) { toast(err.message, 'error'); }
      };

      const visibleIDs = books.map((b) => b.id);
      const saveBookOrder = async (nextIDs) => {
        try {
          await api(`/api/v1/readlists/${encodeURIComponent(readListID)}`, {
            method: 'PATCH',
            body: { bookIds: nextIDs },
          });
          renderReadListDetail(readListID);
        } catch (err) { toast(err.message, 'error'); }
      };
      content.querySelectorAll('button[data-rl-move]').forEach((btn) => {
        btn.onclick = () => {
          const i = Number(btn.getAttribute('data-rl-move'));
          const d = Number(btn.getAttribute('data-dir'));
          const j = i + d;
          if (j < 0 || j >= visibleIDs.length) return;
          const next = visibleIDs.slice();
          [next[i], next[j]] = [next[j], next[i]];
          saveBookOrder(next);
        };
      });
      content.querySelectorAll('button[data-rl-remove]').forEach((btn) => {
        btn.onclick = () => {
          const bid = btn.getAttribute('data-rl-remove');
          saveBookOrder(visibleIDs.filter((id) => id !== bid));
        };
      });
      if (silent && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo(prevScrollX, prevScrollY);
      }
      return true;
    } catch (err) {
      if (!isCurrent()) return false;
      if (throwOnError || (throwOnAccessError && typeof isAccessRevokedError === 'function' && isAccessRevokedError(err))) throw err;
      if (!silent) {
        document.title = 'MangaAlpha';
        const content = document.getElementById('page-content');
        if (content) {
          content.innerHTML = `<section class="section"><div class="empty-box">无法加载该阅读列表：${esc(err.message)} <a href="/" data-nav class="btn btn-sm">返回书架首页</a></div></section>`;
        } else {
          toast(err.message, 'error');
        }
      }
      return false;
    }
  }

  // --- Reading History Timeline (/history) ---

  function historyTimestampMs(book) {
    const rp = book && book.readProgress;
    const raw = (rp && (rp.readDate || rp.lastModified || rp.created)) || '';
    if (!raw) return 0;
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? 0 : ms;
  }

  function historyDayKey(ms) {
    if (!ms) return 'unknown';
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function historyDayLabel(dayKey) {
    if (!dayKey || dayKey === 'unknown') return '更早';
    const parts = dayKey.split('-').map(Number);
    if (parts.length !== 3) return dayKey;
    const target = new Date(parts[0], parts[1] - 1, parts[2]);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const diffDays = Math.round((today.getTime() - target.getTime()) / 86400000);
    if (diffDays === 0) return '今天';
    if (diffDays === 1) return '1 天前';
    if (diffDays >= 2 && diffDays <= 6) return `${diffDays} 天前`;
    return dayKey;
  }

  function historyTimeText(ms) {
    if (!ms) return '';
    try {
      return new Date(ms).toLocaleTimeString('zh-CN', { hour: 'numeric', minute: '2-digit', hour12: true });
    } catch (_) {
      const d = new Date(ms);
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
  }

  function groupHistoryDays(groups) {
    const dayOrder = [];
    const dayMap = new Map();
    for (const g of groups) {
      if (!g || !g.primary) continue;
      const dayKey = g.dayKey || historyDayKey(historyTimestampMs(g.primary));
      if (!dayMap.has(dayKey)) {
        const dayObj = { dayKey, label: historyDayLabel(dayKey), entries: [] };
        dayMap.set(dayKey, dayObj);
        dayOrder.push(dayObj);
      }
      dayMap.get(dayKey).entries.push(g);
    }
    return dayOrder;
  }

  function renderHistoryEntryHTML(entry) {
    const mergeBook = (book) => (typeof mergePendingBookProgress === 'function' ? mergePendingBookProgress(book) : book);
    const b = mergeBook(entry.primary);
    const others = Array.isArray(entry.others) ? entry.others.map(mergeBook) : [];
    const entryKey = entry.groupKey
      ? `${entry.dayKey || 'unknown'}::${entry.groupKey}`
      : (entry.key || `${entry.dayKey || 'unknown'}::${b.seriesId || b.id}`);
    const rp = b.readProgress || {};
    const pg = Number(rp.page) || 1;
    const totalPg = Number((b.media && b.media.pagesCount) || 0);
    const completed = Boolean(rp.completed);
    const readerPage = completed ? 1 : pg;
    const readerURL = `/reader/series/${encodeURIComponent(b.seriesId)}/book/${encodeURIComponent(b.id)}?page=${readerPage}`;
    const seriesURL = (entry.mergedByBangumi && entry.bgmSubjectId)
      ? seriesVersionURL(b.seriesId)
      : `/series/${encodeURIComponent(b.seriesId)}`;
    const seriesTitle = entry.seriesTitle || b.seriesTitle || b.name || '未命名';
    const bookLabel = (b.metadata && b.metadata.title) ? b.metadata.title : b.name;
    const timeStr = historyTimeText(historyTimestampMs(b));
    const sourceText = librarySourceText(b.libraryId);
    const statusBadge = completed
      ? `<span class="badge badge-success">已读完</span>`
      : `<span class="badge badge-accent">第 ${pg}${totalPg > 0 ? ` / ${totalPg}` : ''} 页</span>`;

    const subHTML = others.length > 0 ? `
      <div class="history-entry-footer">
        <button type="button" class="history-more-btn" data-hist-toggle="${esc(entryKey)}" data-hist-count="${others.length}" aria-expanded="false">
          ▸ 当天另有 ${others.length} 卷
        </button>
        <a href="${seriesURL}" data-nav style="font-size:12px;color:var(--text-muted)">作品详情 →</a>
      </div>
      <div class="history-sub-list" data-hist-children="${esc(entryKey)}" hidden>
        ${others.map((ob) => {
          const orp = ob.readProgress || {};
          const opg = Number(orp.page) || 1;
          const ototal = Number((ob.media && ob.media.pagesCount) || 0);
          const odone = Boolean(orp.completed);
          const oUrl = `/reader/series/${encodeURIComponent(ob.seriesId)}/book/${encodeURIComponent(ob.id)}?page=${odone ? 1 : opg}`;
          const oName = (ob.metadata && ob.metadata.title) ? ob.metadata.title : ob.name;
          const oTime = historyTimeText(historyTimestampMs(ob));
          const isDiffVersion = Boolean(entry.mergedByBangumi) && (
            (ob.seriesId && b.seriesId && ob.seriesId !== b.seriesId) ||
            (ob.libraryId && b.libraryId && ob.libraryId !== b.libraryId)
          );
          const oSource = isDiffVersion ? librarySourceText(ob.libraryId) : '';
          return `
            <a class="history-sub-item" href="${oUrl}">
              <span class="history-sub-name" title="${esc(oName)}">${esc(oName)}</span>
              <span class="history-sub-meta">
                ${oSource ? `<span class="history-sub-source" title="${esc(oSource)}">${esc(oSource)}</span>` : ''}
                ${odone ? `<span class="badge badge-success">已读完</span>` : `<span class="badge badge-accent">第 ${opg}${ototal > 0 ? ` / ${ototal}` : ''} 页</span>`}
                ${ob._pendingSync ? `<span class="badge badge-warn" data-pending-sync-book="${esc(ob.id)}">待同步</span>` : ''}
                ${oTime ? `<span>${esc(oTime)}</span>` : ''}
              </span>
            </a>`;
        }).join('')}
      </div>` : '';

    return `
      <article class="history-entry">
        <div class="history-row">
          <a class="history-cover" href="${seriesURL}" data-nav title="查看作品详情：${esc(seriesTitle)}">
            <img loading="lazy" src="${coverThumbURL('series', b.seriesId)}" alt="${esc(seriesTitle)}">
          </a>
          <a class="history-main" href="${readerURL}" title="打开阅读器：${esc(bookLabel)}">
            <div class="history-title">${esc(seriesTitle)}</div>
            <div class="history-sub">
              <span class="history-vol" title="${esc(bookLabel)}">${esc(bookLabel)}</span>
              ${statusBadge}
              ${b._pendingSync ? `<span class="badge badge-warn" data-pending-sync-book="${esc(b.id)}">待同步</span>` : ''}
              ${timeStr ? `<span class="history-time">${esc(timeStr)}</span>` : ''}
            </div>
            ${sourceText ? `<div class="history-source">${esc(sourceText)}</div>` : ''}
          </a>
        </div>
        ${subHTML}
      </article>`;
  }

  let historyRenderSeq = 0;

  async function renderHistory({ silent = false, signal = null, throwOnAccessError = false, throwOnError = false } = {}) {
    const seq = routeSeq;
    const hSeq = ++historyRenderSeq;
    const prevScrollX = typeof window !== 'undefined' && typeof window.scrollX === 'number' ? window.scrollX : 0;
    const prevScrollY = typeof window !== 'undefined' && typeof window.scrollY === 'number' ? window.scrollY : 0;
    let restoredScroll = false;
    const restoreScroll = () => {
      if (!silent || restoredScroll) return;
      restoredScroll = true;
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo(prevScrollX, prevScrollY);
      }
    };
    document.title = '阅读历史 · MangaAlpha';
    const sp = new URLSearchParams(location.search);
    const search = (sp.get('search') || '').trim();
    const historyViewKey = `${search}|${mergedWorks() ? 1 : 0}`;
    if (!silent || !state.historyView || state.historyView.key !== historyViewKey) {
      state.historyView = { key: historyViewKey, pages: 1 };
    }
    const targetPages = silent
      ? Math.max(1, Number(state.historyView && state.historyView.pages) || 1)
      : 1;
    const expandedKeys = silent && typeof document !== 'undefined' &&
      typeof document.querySelectorAll === 'function'
      ? Array.from(document.querySelectorAll('[data-hist-toggle][aria-expanded="true"]'))
        .map((el) => el.getAttribute('data-hist-toggle'))
        .filter(Boolean)
      : [];
    if (!silent) renderShell('history', `<div class="boot-splash" style="min-height:40vh"><div class="spinner"></div><p>正在加载阅读历史…</p></div>`);

    const PAGE_SIZE = 30;
    const loadedGroups = [];
    const seenGroupKeys = new Set();
    let nextPage = 0;
    let totalPages = 1;
    let totalBooks = 0;
    let loadingMore = false;

    const fetchBatch = async () => {
      if (nextPage >= totalPages) return true;
      const tzOffset = -new Date().getTimezoneOffset();
      const url = `/admin/api/bookshelf/history?page=${nextPage}&size=${PAGE_SIZE}&tz_offset=${tzOffset}&merge_bangumi=${mergedWorks() ? '1' : '0'}${search ? '&search=' + encodeURIComponent(search) : ''}`;
      const page = await api(url, signal ? { signal } : undefined);
      if (seq !== routeSeq || hSeq !== historyRenderSeq) return false;
      const rows = (page && Array.isArray(page.content)) ? page.content : [];
      totalBooks = Number((page && (page.totalBooks ?? page.totalElements)) || 0);
      totalPages = Number((page && page.totalPages) || 0);
      nextPage += 1;
      for (const g of rows) {
        if (!g || !g.primary) continue;
        const dk = g.dayKey || historyDayKey(historyTimestampMs(g.primary));
        const gk = g.groupKey || g.primary.seriesId || g.primary.id;
        const dedupKey = `${dk}::${gk}`;
        if (seenGroupKeys.has(dedupKey)) continue;
        seenGroupKeys.add(dedupKey);
        loadedGroups.push(g);
      }
      return true;
    };

    const paint = () => {
      const content = document.getElementById('page-content');
      if (!content || seq !== routeSeq || hSeq !== historyRenderSeq) return;
      const days = groupHistoryDays(loadedGroups);
      const hasMore = nextPage < totalPages;
      content.innerHTML = `
        <section class="section">
          <div class="section-head">
            <h2>历史${totalBooks > 0 ? `（共 ${totalBooks.toLocaleString()} 卷记录）` : ''}</h2>
            <div class="org-toolbar history-toolbar">
              <form id="history-filter-form" class="org-search-form">
                <input type="text" id="history-search-input" value="${esc(search)}" placeholder="搜索历史漫画或卷名…">
                <button type="submit" class="btn btn-sm">搜索</button>
                <button type="button" class="btn btn-sm" id="btn-history-refresh">刷新</button>
              </form>
              <label class="pref-toggle pref-toggle-inline history-merge-toggle" for="history-merge-bgm" title="与书架联动：仅网页端合并显示，第三方客户端仍独立展示">
                <span class="pref-toggle-text">
                  <strong>合并相同 Bangumi ID</strong>
                </span>
                <span class="switch">
                  <input type="checkbox" id="history-merge-bgm" ${mergedWorks() ? 'checked' : ''}>
                  <span class="switch-track" aria-hidden="true"></span>
                </span>
              </label>
            </div>
          </div>
          ${days.length ? `
            <div class="history-timeline">
              ${days.map((day) => `
                <section class="history-day-group">
                  <div class="history-day-head">${esc(day.label)}</div>
                  <div class="history-list">
                    ${day.entries.map((entry) => renderHistoryEntryHTML(entry)).join('')}
                  </div>
                </section>
              `).join('')}
            </div>
            ${hasMore ? `
              <div class="pagination">
                <button type="button" class="btn" id="btn-history-more" ${loadingMore ? 'disabled' : ''}>${loadingMore ? '加载中…' : '加载更多历史'}</button>
              </div>` : ''}
          ` : `
            <div class="empty-box">
              <p style="margin:0">${search ? '没有找到匹配的阅读历史记录。' : '还没有阅读历史记录。打开任意漫画开始阅读后，这里会按时间线记录你的阅读足迹。'}</p>
            </div>
          `}
        </section>
      `;

      document.getElementById('history-filter-form').onsubmit = (e) => {
        e.preventDefault();
        const val = document.getElementById('history-search-input').value.trim();
        navigate(val ? `/history?search=${encodeURIComponent(val)}` : '/history');
      };
      document.getElementById('btn-history-refresh').onclick = () => renderHistory();
      const historyMergeToggle = document.getElementById('history-merge-bgm');
      if (historyMergeToggle) {
        historyMergeToggle.onchange = (e) => {
          localStorage.setItem('fk115_merge_bangumi', e.target.checked ? '1' : '0');
          renderHistory();
        };
      }
      content.querySelectorAll('button[data-hist-toggle]').forEach((btn) => {
        btn.onclick = () => {
          const key = btn.getAttribute('data-hist-toggle');
          const count = btn.getAttribute('data-hist-count') || '0';
          const list = content.querySelector(`[data-hist-children="${CSS.escape(key)}"]`);
          if (!list) return;
          const expanded = list.hasAttribute('hidden');
          if (expanded) list.removeAttribute('hidden');
          else list.setAttribute('hidden', '');
          btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
          btn.textContent = expanded ? `▾ 收起当天其余 ${count} 卷` : `▸ 当天另有 ${count} 卷`;
        };
      });
      const moreBtn = document.getElementById('btn-history-more');
      if (moreBtn) {
        moreBtn.onclick = async () => {
          if (loadingMore) return;
          loadingMore = true;
          moreBtn.disabled = true;
          moreBtn.textContent = '加载中…';
          try {
            const ok = await fetchBatch();
            if (!ok || seq !== routeSeq || hSeq !== historyRenderSeq) return;
            loadingMore = false;
            if (state.historyView && state.historyView.key === historyViewKey) {
              state.historyView.pages = Math.max(1, nextPage);
            }
            paint();
          } catch (err) {
            loadingMore = false;
            toast(err.message, 'error');
            paint();
          }
        };
      }
      if (expandedKeys.length) {
        expandedKeys.forEach((key) => {
          const btn = typeof content.querySelector === 'function'
            ? content.querySelector(`button[data-hist-toggle="${CSS.escape(key)}"]`) : null;
          const list = typeof content.querySelector === 'function'
            ? content.querySelector(`[data-hist-children="${CSS.escape(key)}"]`) : null;
          if (!btn || !list) return;
          list.removeAttribute('hidden');
          btn.setAttribute('aria-expanded', 'true');
          btn.textContent = `▾ 收起当天其余 ${btn.getAttribute('data-hist-count') || '0'} 卷`;
        });
      }
      restoreScroll();
    };

    try {
      // Start the first page immediately (matching the legacy parallel fetch) so a
      // non-silent render paints without waiting for library metadata.
      const librariesReady = ensureLibrariesLoaded();
      librariesReady.catch(() => {});
      while (nextPage < targetPages) {
        const before = nextPage;
        const ok = await fetchBatch();
        if (!ok || seq !== routeSeq || hSeq !== historyRenderSeq) return;
        if (nextPage === before) break;
      }
      await librariesReady;
      if (seq !== routeSeq || hSeq !== historyRenderSeq) return;
      state.historyView = { key: historyViewKey, pages: Math.max(1, nextPage) };
      paint();
    } catch (err) {
      if (seq !== routeSeq || hSeq !== historyRenderSeq) return;
      if (throwOnError || (throwOnAccessError && typeof isAccessRevokedError === 'function' && isAccessRevokedError(err))) throw err;
      if (!silent) {
        document.title = 'MangaAlpha';
        const content = document.getElementById('page-content');
        if (content) {
          content.innerHTML = `<section class="section"><div class="empty-box">无法加载阅读历史：${esc(err.message)} <a href="/" data-nav class="btn btn-sm">返回书架首页</a></div></section>`;
        } else {
          toast(err.message, 'error');
        }
      }
    }
  }

  // --- Personal Account Settings Page (/account) ---
  const koboDeviceAPI = '/admin/api/me/kobo/devices';
  const koboSendAPI = '/admin/api/kobo-send';

  function koboProgressBadge(book) {
    if (book.completed) return '<span class="badge badge-success">已读</span>';
    if (book.progressPercent > 0) return `<span class="badge badge-accent">在读 ${Math.round(book.progressPercent)}%</span>`;
    return '<span class="badge">未读</span>';
  }

  async function renderKoboSend() {
    const seq = routeSeq;
    const isCurrent = () => seq === routeSeq;
    document.title = '发送到 Kobo · MangaAlpha';
    renderShell('account', `
      <div class="section-head">
        <h1>发送到 Kobo</h1>
        <div class="kobo-actions">
          <a href="/account" data-nav class="btn btn-sm">← 返回账号设置</a>
          <a href="/account#kobo" data-nav class="btn btn-sm">管理 Kobo 设备</a>
        </div>
      </div>
      <section id="kobo-send-panel" class="card">正在加载…</section>`);
    const panel = document.getElementById('kobo-send-panel');
    const load = async () => {
      const data = await api(koboSendAPI, { isCurrent });
      const gib = 1024 ** 3;
      const used = data.usedBytes < gib ? fmtMiB(data.usedBytes) : `${(data.usedBytes / gib).toFixed(2)} GiB`;
      panel.innerHTML = `
        <div class="section-head">
          <div><h2>上传 EPUB</h2><div>已用 ${used} / ${data.quotaBytes / gib} GiB · 单本上限 ${data.maxBookBytes / 1024 ** 2} MiB</div></div>
        </div>
        <progress class="kobo-quota" aria-label="Kobo 存储配额" max="${data.quotaBytes}" value="${data.usedBytes}"></progress>
        <form id="kobo-upload-form" class="kobo-form">
          <label class="field kobo-drop-zone">选择或拖入 .epub / .kepub.epub
            <input name="file" type="file" accept=".epub,application/epub+zip">
            <span class="kobo-muted" data-kobo-file aria-live="polite"></span>
          </label>
          <label class="check-row"><input name="convertToKepub" type="checkbox" checked> 自动转为 KePub 格式（推荐）</label>
          <label class="field">接收设备<select name="targetDeviceId">
            <option value="">本人全部 Kobo 设备（默认）</option>
            ${data.devices.map(d => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('')}
          </select></label>
          <div class="kobo-actions"><button type="submit" class="btn btn-primary">上传到 Kobo</button><span role="status"></span></div>
        </form>
        <h2 class="kobo-subheading">已上传书籍</h2>
        ${data.uploads.length ? data.uploads.map(book => `<article class="kobo-book">
          ${book.hasCover ? `<img loading="lazy" alt="封面" src="${koboSendAPI}/${encodeURIComponent(book.id)}/cover">` : ''}
          <div class="kobo-book-info"><strong>${esc(book.title)}</strong>
            ${book.authors ? `<div>${esc(book.authors)}</div>` : ''}
            <div class="kobo-actions"><span>${fmtBytes(book.sizeBytes)}</span>${koboProgressBadge(book)}</div>
            <button type="button" class="btn btn-sm" data-kobo-delete-upload="${esc(book.id)}">删除（下次同步从 Kobo 移除）</button>
          </div>
        </article>`).join('') : '<p class="kobo-muted">暂无已上传书籍。</p>'}`;
      const form = panel.querySelector('form');
      const input = form.elements.file;
      const zone = panel.querySelector('.kobo-drop-zone');
      const fileLabel = zone.querySelector('[data-kobo-file]');
      let dropped;
      input.onchange = () => {
        dropped = null;
        fileLabel.textContent = input.files[0]?.name || '';
      };
      zone.ondragover = event => {
        event.preventDefault();
        zone.classList.add('dragging');
      };
      zone.ondragleave = () => zone.classList.remove('dragging');
      zone.ondrop = event => {
        event.preventDefault();
        zone.classList.remove('dragging');
        dropped = event.dataTransfer?.files[0];
        input.value = '';
        fileLabel.textContent = dropped?.name || '';
      };
      form.onsubmit = async event => {
        event.preventDefault();
        const file = dropped || input.files[0];
        if (!file || !/\.epub$/i.test(file.name)) {
          toast('请选择 .epub 或 .kepub.epub 文件', 'error');
          return;
        }
        if (file.size > data.maxBookBytes || file.size > data.quotaBytes - data.usedBytes) {
          toast('文件超过单本上限或剩余配额', 'error');
          return;
        }
        const convertToKepub = Boolean(form.elements.convertToKepub.checked);
        const targetDeviceId = String(form.elements.targetDeviceId.value || '');
        const button = form.querySelector('button');
        const status = form.querySelector('[role="status"]');
        button.disabled = true;
        status.textContent = '正在上传并处理 EPUB…';
        try {
          if (Number(file.size || 0) > CHUNKED_UPLOAD_THRESHOLD) {
            await uploadFileInChunks({
              baseURL: `${koboSendAPI}/upload`,
              file,
              initBody: { convertToKepub, targetDeviceId },
              completeBody: { convertToKepub, targetDeviceId },
              isCurrent,
              onProgress: ({ loaded, total, pct }) => {
                if (!isCurrent()) return;
                status.textContent = `正在分片上传：${pct}%（${fmtBytes(loaded)} / ${fmtBytes(total)}）…`;
              },
              onCompleting: () => {
                if (!isCurrent()) return;
                status.textContent = '已上传 100%，正在解析转换 EPUB…';
              },
            });
          } else {
            const body = new FormData();
            body.append('convertToKepub', String(convertToKepub));
            body.append('targetDeviceId', targetDeviceId);
            body.append('file', file);
            const hasXHR = typeof XMLHttpRequest === 'function' ||
              (typeof window !== 'undefined' && typeof window.XMLHttpRequest === 'function');
            if (typeof xhrUploadFormData === 'function' && hasXHR) {
              await xhrUploadFormData(`${koboSendAPI}/upload`, body, {
                onProgress: ({ loaded, total, computable, pct }) => {
                  if (!isCurrent()) return;
                  if (computable && loaded >= total) {
                    status.textContent = '已上传 100%，正在解析转换 EPUB…';
                  } else if (computable) {
                    status.textContent = `正在上传：${pct}%（${fmtBytes(loaded)} / ${fmtBytes(total)}）…`;
                  } else {
                    status.textContent = `正在上传：${fmtBytes(loaded)}…`;
                  }
                },
              });
            } else {
              await api(`${koboSendAPI}/upload`, { method: 'POST', body, isCurrent });
            }
          }
          if (!isCurrent()) return;
          await load();
          toast('上传成功');
        } catch (err) {
          if (err.name !== 'AbortError' && isCurrent()) status.textContent = err.message;
          if (isCurrent()) button.disabled = false;
        }
      };
      panel.querySelectorAll('[data-kobo-delete-upload]').forEach(button => {
        button.onclick = async () => {
          if (!(await confirmModal('删除上传的 EPUB？下次设备同步时将从 Kobo 移除。', { title: '删除上传', confirmText: '确认删除' })) || !isCurrent()) return;
          try {
            await api(`${koboSendAPI}/${encodeURIComponent(button.dataset.koboDeleteUpload)}`, { method: 'DELETE', isCurrent });
            await load();
            toast('已删除');
          } catch (err) {
            if (err.name !== 'AbortError') toast(err.message, 'error');
          }
        };
      });
    };
    try { await load(); }
    catch (err) { if (isCurrent() && err.name !== 'AbortError') panel.textContent = err.message; }
  }

  function koboDeviceFormHTML(models, device = {}) {
    const modelId = device.modelId || '';
    const options = color => models.filter(p => p.id && p.id !== 'custom' && p.isColor === color)
      .map(p => `<option value="${esc(p.id)}" ${modelId === p.id ? 'selected' : ''}>${esc(p.name)}（${p.width} × ${p.height}）</option>`).join('');
    const check = (name, label, checked) => `<label class="check-row"><input type="checkbox" name="${name}" ${checked ? 'checked' : ''}> ${label}</label>`;
    return `<form class="kobo-form" data-kobo-device-form>
      <div class="grid-2">
        <label class="field">设备名称<input name="name" required maxlength="128" value="${esc(device.name || '')}"></label>
        <label class="field">Kobo 型号<select name="modelId">
          <option value="">留空（保持原图分辨率与色彩）</option>
          <optgroup label="黑白">${options(false)}</optgroup><optgroup label="彩墨 Colour">${options(true)}</optgroup>
          <option value="custom" ${modelId === 'custom' ? 'selected' : ''}>自定义分辨率</option>
        </select></label>
      </div>
      <div data-kobo-custom ${modelId === 'custom' ? '' : 'hidden'}>
        <div class="grid-2">
          <label class="field">宽度（像素）<input name="customWidth" type="number" min="1" value="${esc(device.customWidth || '')}"></label>
          <label class="field">高度（像素）<input name="customHeight" type="number" min="1" value="${esc(device.customHeight || '')}"></label>
        </div>
        ${check('isColor', '彩墨屏幕', device.isColor)}
      </div>
      <div class="grid-2">
        <label class="field">阅读方向<select name="readingDirection">
          <option value="RTL">RTL · 从右向左</option><option value="LTR" ${device.readingDirection === 'LTR' ? 'selected' : ''}>LTR · 从左向右</option>
        </select></label>
        <label class="field">宽幅双页<select name="spreadMode">
          ${[['split', '切分'], ['rotate', '旋转'], ['keep', '保留']].map(([value, label]) => `<option value="${value}" ${device.spreadMode === value ? 'selected' : ''}>${label}</option>`).join('')}
        </select></label>
        <label class="field">Gamma<input type="number" name="gamma" min="0.1" max="10" step="any" required value="${esc(device.gamma || 1)}"></label>
      </div>
      <div class="kobo-actions">
        ${check('cropMargins', '裁边', device.cropMargins !== false)}
        ${check('antiRainbow', '彩墨消彩虹纹', device.antiRainbow)}
        ${check('unreadOnly', '仅同步未读/在读（读完自动移除）', device.unreadOnly)}
      </div>
      <div><button type="submit" class="btn btn-primary btn-sm">${device.id ? '保存设备设置' : '新增 Kobo 设备'}</button></div>
    </form>`;
  }

  function koboDevicePayload(elements) {
    const payload = {};
    for (const key of ['name', 'modelId', 'readingDirection', 'spreadMode']) payload[key] = elements[key].value.trim();
    for (const key of ['customWidth', 'customHeight', 'gamma']) payload[key] = Number(elements[key].value);
    for (const key of ['isColor', 'cropMargins', 'antiRainbow', 'unreadOnly']) payload[key] = elements[key].checked;
    return payload;
  }

  async function renderKoboDevices(panel, isCurrent, onCount = () => {}) {
    let syncURL = '';
    const deviceList = panel?.querySelector('[data-kobo-devices]');
    const wizard = panel?.querySelector('#kobo-wizard');
    if (!deviceList || !wizard) return;
    const endpoint = panel.querySelector('[name="apiEndpoint"]');
    const showError = err => { if (isCurrent() && err.name !== 'AbortError') toast(err.message, 'error'); };
    const copy = async value => {
      const copied = await copyTextSafeGlobal(value);
      toast(copied ? '已复制' : '请手动复制', copied ? undefined : 'error');
    };
    const setURL = value => {
      syncURL = value;
      endpoint.value = value;
    };
    const load = async () => {
      const { devices = [], models = [], koboBaseUrl = '' } = await api(koboDeviceAPI, { isCurrent });
      if (!isCurrent()) return;
      onCount(devices.length);
      deviceList.innerHTML = `
        ${syncURL ? `<label class="field">Kobo eReader.conf · [OneStoreServices]
          <input id="kobo-sync-snippet" value="${esc(`api_endpoint=${syncURL}`)}" readonly>
        </label><div class="kobo-actions"><button type="button" id="kobo-copy-endpoint" class="btn btn-sm">复制配置</button>
          <span class="kobo-muted">链接只在新增或重新生成时显示。</span></div>` : ''}
        ${devices.map(device => `<div class="kobo-device" data-kobo-device="${esc(device.id)}">
          <div class="kobo-actions"><strong>${esc(device.name)}</strong><span class="badge">${esc(device.tokenPreview)}…</span>
            <span class="kobo-muted">${device.lastSyncAt ? `最近同步 ${fmtTime(device.lastSyncAt * 1000)}` : '尚未同步'}</span></div>
          ${device.detectedModel && (device.matchedPreset?.id || device.detectedModel) !== device.modelId ? `<div class="kobo-actions">
            <span class="badge">检测到型号：${esc(device.detectedModel)}</span>
            ${device.matchedPreset ? '<button type="button" class="btn btn-sm" data-kobo-adopt>一键采用</button>' : ''}
          </div>` : ''}
          <details><summary>转换与同步设置</summary>${koboDeviceFormHTML(models, device)}</details>
          <div class="kobo-actions"><button type="button" class="btn btn-sm" data-kobo-rotate>重新生成同步链接</button>
            <button type="button" class="btn btn-sm" data-kobo-remove>删除设备</button></div>
        </div>`).join('')}
        ${devices.length ? '' : '<p class="kobo-muted">尚未配置 Kobo 同步设备，展开下方「新增 Kobo 设备」可生成专属同步地址。</p>'}
        ${koboBaseUrl ? `<p class="kobo-muted">同步服务器 ${esc(koboBaseUrl)}</p>` : ''}
        <details><summary>新增 Kobo 设备</summary>${koboDeviceFormHTML(models)}</details>`;
      deviceList.querySelector('#kobo-copy-endpoint')?.addEventListener('click', () => copy(`api_endpoint=${syncURL}`));
      for (const form of deviceList.querySelectorAll('[data-kobo-device-form]')) {
        const id = form.closest('[data-kobo-device]')?.dataset.koboDevice;
        const setupCustom = () => {
          const custom = form.elements.modelId.value === 'custom';
          form.querySelector('[data-kobo-custom]').hidden = !custom;
          form.elements.customWidth.required = custom;
          form.elements.customHeight.required = custom;
        };
        form.elements.modelId.onchange = setupCustom;
        setupCustom();
        form.onsubmit = async event => {
          event.preventDefault();
          const button = form.querySelector('button');
          button.disabled = true;
          try {
            const result = await api(id ? `${koboDeviceAPI}/${encodeURIComponent(id)}` : koboDeviceAPI,
              { method: id ? 'PATCH' : 'POST', body: koboDevicePayload(form.elements), isCurrent });
            if (result.syncUrl) setURL(result.syncUrl);
            await load();
            toast(id ? '设备设置已保存' : 'Kobo 设备已新增');
          } catch (err) { showError(err); }
          finally { button.disabled = false; }
        };
      }
      for (const row of deviceList.querySelectorAll('[data-kobo-device]')) {
        const url = `${koboDeviceAPI}/${encodeURIComponent(row.dataset.koboDevice)}`;
        const bind = (selector, action) => {
          const button = row.querySelector(selector);
          if (!button) return;
          button.onclick = async () => {
            button.disabled = true;
            try { if (await action()) await load(); }
            catch (err) { showError(err); }
            finally { button.disabled = false; }
          };
        };
        bind('[data-kobo-adopt]', async () => {
          await api(url, { method: 'PATCH', body: { adoptDetectedModel: true }, isCurrent });
          return true;
        });
        bind('[data-kobo-remove]', async () => {
          if (!(await confirmModal('删除设备并停用该同步链接？', { title: '删除 Kobo 设备', confirmText: '确认删除' })) || !isCurrent()) return false;
          await api(url, { method: 'DELETE', isCurrent });
          setURL('');
          return true;
        });
        bind('[data-kobo-rotate]', async () => {
          if (!(await confirmModal('重新生成后，设备上的旧同步链接会失效。', { title: '重新生成同步链接', confirmText: '重新生成' })) || !isCurrent()) return false;
          const result = await api(`${url}/rotate-token`, { method: 'POST', isCurrent });
          setURL(result.syncUrl);
          return true;
        });
      }
    };
    wizard.onsubmit = async event => {
      event.preventDefault();
      const output = panel.querySelector('#kobo-patch-result');
      try {
        const body = Object.fromEntries(new FormData(wizard));
        const result = await api('/admin/api/me/kobo/kobopatch', { method: 'POST', body, isCurrent });
        output.innerHTML = `<p class="kobo-warning">${esc(result.warning)}</p>
          <ol>${result.checklist.map(item => `<li>${esc(item)}</li>`).join('')}</ol>
          <pre class="kobo-patch-code">${esc(result.configuration)}\n\n${esc(result.yaml)}</pre>
          <button type="button" class="btn btn-sm">复制 YAML</button>`;
        output.querySelector('button').onclick = () => copy(result.yaml);
      } catch (err) { showError(err); }
    };
    try { await load(); }
    catch (err) { if (isCurrent() && err.name !== 'AbortError') deviceList.textContent = err.message; }
  }

  function koboListControls(enabled) {
    return `<label class="check-row"><input type="checkbox" id="kobo-list-sync" ${enabled ? 'checked' : ''}> 同步到 Kobo</label>
      <button type="button" class="btn btn-sm" id="kobo-preconvert" ${enabled ? '' : 'hidden'}>预先转换</button>`;
  }

  function bindKoboListControls(panel, kind, id, isCurrent) {
    const toggle = panel.querySelector('#kobo-list-sync');
    const convert = panel.querySelector('#kobo-preconvert');
    toggle.onchange = async () => {
      const koboSync = toggle.checked;
      toggle.disabled = true;
      try {
        await api(`/api/v1/${kind}/${encodeURIComponent(id)}`, { method: 'PATCH', body: { koboSync }, isCurrent });
        convert.hidden = !koboSync;
        toast(koboSync ? '已启用 Kobo 同步' : '已关闭 Kobo 同步');
      } catch (err) {
        toggle.checked = !koboSync;
        if (err.name !== 'AbortError') toast(err.message, 'error');
      } finally { toggle.disabled = false; }
    };
    convert.onclick = async () => {
      convert.disabled = true;
      try {
        const key = kind === 'collections' ? 'collectionId' : 'readListId';
        const result = await api('/admin/api/me/kobo/preconvert', { method: 'POST', body: { [key]: id }, isCurrent });
        toast(`已提交 ${result.queuedCount} 项转换`);
      } catch (err) {
        if (err.name !== 'AbortError') toast(err.message, 'error');
      } finally { convert.disabled = false; }
    };
  }


  function isAndroidClient() {
    return typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' && navigator.userAgent.includes('FK115Android/');
  }

  function isAndroidLocalClient() {
    return isAndroidClient() && (navigator.userAgent.includes('FK115AndroidLocal/')
      || Boolean(window.FK115AndroidBridge && typeof window.FK115AndroidBridge.isLocalMode === 'function'
        && window.FK115AndroidBridge.isLocalMode()));
  }

  function androidSettingsLink() {
    return '<a class="btn btn-sm" href="/__android/settings">手机端设置</a>';
  }

  function friendlyUALabel(ua = '') {
    if (/FK115Android\//i.test(ua)) return 'MangaAlpha Android';
    const platform = /Android/.test(ua) ? 'Android'
      : /iPad|iPhone|iPod/.test(ua) ? 'iOS'
      : /Windows/.test(ua) ? 'Windows'
      : /Macintosh/.test(ua) ? 'macOS'
      : /Linux/.test(ua) ? 'Linux' : '';
    const browser = /Edg(?:A|iOS)?\//.test(ua) ? 'Edge'
      : /(?:Firefox|FxiOS)\//.test(ua) ? 'Firefox'
      : /(?:Chrome|CriOS)\//.test(ua) ? 'Chrome'
      : /Safari\//.test(ua) ? 'Safari' : '';
    return [platform, browser].filter(Boolean).join(' · ') || '网页浏览器';
  }

  function accountConnectionRows(devices, sessions, clientConnections) {
    const time = (value) => new Date(value || 0).getTime() || 0;
    const deviceRows = devices.map((device) => ({
      device, sessions: [], current: Boolean(device.current), lastSeen: Number(device.lastSeenAt || 0) * 1000,
    }));
    const rowsByDevice = new Map(deviceRows.map((row) => [row.device.deviceId, row]));
    const currentDeviceRow = deviceRows.find((row) => row.current);
    const sessionRows = [];
    for (const session of sessions) {
      const row = (session.deviceId && rowsByDevice.get(session.deviceId))
        || (session.current ? currentDeviceRow : null);
      const lastSeen = time(session.lastSeenAt);
      if (row) {
        row.sessions.push(session);
        row.current ||= Boolean(session.current);
        row.lastSeen = Math.max(row.lastSeen, lastSeen);
      } else {
        sessionRows.push({ session, current: Boolean(session.current), lastSeen });
      }
    }
    const clientRows = clientConnections.map((conn) => ({ conn, lastSeen: time(conn.lastSeenAt) }));
    return [...deviceRows, ...sessionRows, ...clientRows].sort((a, b) =>
      Number(Boolean(b.current)) - Number(Boolean(a.current)) || b.lastSeen - a.lastSeen);
  }

  async function renderAccountDevices(panel, currentDevice, isCurrent, onCount = () => {}) {
    if (!panel) return;
    const deviceURL = '/admin/api/me/devices';
    const clientURL = '/admin/api/me/client-connections';
    const sessionURL = '/admin/api/auth/sessions';
    const deviceId = currentDevice?.deviceId ||
      (document.cookie || '').match(/(?:^|;\s*)fk115_device_id=([A-Za-z0-9._-]{4,64})(?:;|$)/)?.[1];
    const defaultLabel = () => window.MangaAlphaAndroid ? 'MangaAlpha Android' : friendlyUALabel(navigator.userAgent);
    await api(deviceURL + '/register', {
      method: 'POST', body: { deviceId, label: currentDevice ? '' : defaultLabel() }, isCurrent,
    }).catch(() => {});
    if (!isCurrent()) return;
    let loadFailed = false;
    const loadList = (url) => api(url, { isCurrent }).catch(() => {
      loadFailed = true;
      return [];
    });
    let [devices, sessions, clientConnections] = await Promise.all([
      loadList(deviceURL),
      loadList(sessionURL),
      api(clientURL, { isCurrent }).catch(() => []),
    ]);
    if (!isCurrent()) return;
    devices = Array.isArray(devices) ? devices : [];
    sessions = Array.isArray(sessions) ? sessions : [];
    clientConnections = Array.isArray(clientConnections) ? clientConnections : [];

    const standardKey = 'fk115_standard:' + state.auth.userId;
    const allowEinkRedirect = () => {
      try { sessionStorage.removeItem(standardKey); } catch (_) {}
    };
    const card = document.getElementById('devices');
    const toggle = card?.querySelector('#acc-eink-toggle');
    const einkLink = card?.querySelector('#acc-eink-open');
    if (einkLink) einkLink.onclick = allowEinkRedirect;
    const protocolLabels = new Map([['komga', 'Komga'], ['opds', 'OPDS'], ['userscript', '油猴脚本'], ['agent', 'Agent'], ['api', 'API']]);
    const sessionID = (session) => session.id || session.tokenPrefix;
    let editing = null;
    let busy = false;

    function render() {
      if (!isCurrent()) return;
      const rows = accountConnectionRows(devices, sessions, clientConnections);
      const current = rows.find((row) => row.device && row.current)?.device;
      if (current || !loadFailed) state.auth.einkDevice = Boolean(current?.isEink);
      if (toggle) {
        toggle.hidden = !current;
        toggle.disabled = busy;
        toggle.textContent = current?.isEink ? '将本设备设为标准版' : '将本设备设为电纸书模式';
        toggle.onclick = current ? () => updateDevice(current, { isEink: !current.isEink }) : null;
      }
      onCount(rows.length);
      panel.innerHTML = `
        ${loadFailed ? '<p class="kobo-muted" role="status">部分设备或会话加载失败，请重新打开账号设置。</p>' : ''}
        ${rows.length ? `<div class="table-wrap account-connections"><table class="data-table">
          <thead><tr><th>设备或客户端</th><th>连接 / Key</th><th>电纸书模式</th><th>最近活跃</th><th>操作</th></tr></thead>
          <tbody>${rows.map(({ device, sessions: linked, session, conn, current, lastSeen }, index) => {
            const ua = device?.userAgent || linked?.find((item) => item.userAgent)?.userAgent || session?.userAgent || conn?.userAgent;
            const label = device?.label || conn?.label || friendlyUALabel(ua);
            const canRename = Boolean(device || conn);
            const editingRow = canRename && editing === (device || conn);
            const offlineIDs = (linked || (session ? [session] : [])).filter((item) => !item.current && sessionID(item)).map(sessionID);
            const protocol = protocolLabels.get(conn?.lastPathKind);
            const authBadge = conn?.authKind === 'apikey'
              ? `<span class="badge badge-accent">🔑 Key：${esc(conn.apiKeyName || '未命名')} (${esc(conn.apiKeyPrefix)}…)</span>${protocol ? ` <span class="badge">${protocol}</span>` : ''}`
              : conn?.authKind === 'basic'
                ? `<span class="badge">🔐 账号密码${conn.lastPathKind === 'opds' ? ' · OPDS' : ''}</span>`
                : `<span class="badge">🌐 网页 / App ${device ? '登录' : '会话'}</span>`;
            return `<tr data-account-connection="${index}">
              <td>
                <strong>${esc(label)}</strong>
                ${ua ? `<span class="account-connection-ua" title="${esc(ua)}">${esc(ua)}</span>` : ''}
                ${editingRow ? `<form class="inline-action-bar account-connection-rename" data-connection-rename-form>
                  <input aria-label="设备或客户端名称" value="${esc(label)}" required maxlength="128">
                  <button type="submit" class="btn btn-sm btn-primary">保存</button>
                  <button type="button" class="btn btn-sm" data-connection-cancel>取消</button>
                </form>` : ''}
              </td>
              <td class="account-connection-badges">
                ${current ? '<span class="badge badge-accent">当前设备</span>' : ''}
                ${authBadge}
                ${device?.isEink ? '<span class="badge">墨水屏模式</span>' : ''}
                ${linked?.length > 1 ? `<span class="badge">${linked.length} 个会话</span>` : ''}
              </td>
              <td>${device ? `<label class="check-row"><input type="checkbox" data-device-eink aria-label="电纸书模式" ${device.isEink ? 'checked' : ''}>
                ${device.isEink ? '已开启' : '已关闭'}</label>` : '<span class="kobo-muted">—</span>'}</td>
              <td>${esc(fmtTime(lastSeen))}</td>
              <td><div class="inline-action-bar">
                ${canRename && !editingRow ? '<button type="button" class="btn btn-sm" data-connection-rename>改名</button>' : ''}
                ${offlineIDs.length ? '<button type="button" class="btn btn-sm" data-connection-offline>强制下线</button>' : ''}
                ${device ? '<button type="button" class="btn btn-sm" data-device-delete>删除</button>' : ''}
                ${conn ? '<button type="button" class="btn btn-sm" data-client-remove>移除记录</button>' : ''}
                ${conn?.authKind === 'apikey' && conn.apiKeyId ? '<button type="button" class="btn btn-sm" data-client-revoke>吊销此 Key</button>' : ''}
              </div></td>
            </tr>`;
          }).join('')}</tbody>
        </table></div>` : '<p class="kobo-muted">暂无已连接设备与客户端。</p>'}`;
      for (const el of panel.querySelectorAll('[data-account-connection]')) {
        const { device, sessions: linked, session, conn } = rows[Number(el.dataset.accountConnection)];
        const rename = el.querySelector('[data-connection-rename]');
        if (rename) rename.onclick = () => {
          editing = device || conn;
          render();
          panel.querySelector('[data-connection-rename-form] input')?.focus();
        };
        const form = el.querySelector('[data-connection-rename-form]');
        if (form) {
          form.querySelector('[data-connection-cancel]').onclick = () => {
            editing = null;
            render();
          };
          form.onsubmit = (event) => {
            event.preventDefault();
            const input = form.querySelector('input');
            const label = input.value.trim();
            if (!label) return;
            return device ? updateDevice(device, { label }) : updateClient(conn, { label });
          };
        }
        const checkbox = el.querySelector('[data-device-eink]');
        if (checkbox) checkbox.onchange = () => updateDevice(device, { isEink: checkbox.checked });
        const removeDevice = el.querySelector('[data-device-delete]');
        if (removeDevice) removeDevice.onclick = () => mutate(async () => {
          if (await confirmModal(`删除设备「${device.label || device.deviceId}」？`, { confirmText: '删除' }) && isCurrent()) {
            await api(deviceURL + '/' + encodeURIComponent(device.deviceId), { method: 'DELETE', isCurrent });
            devices = devices.filter((item) => item !== device);
          }
        });
        const offline = el.querySelector('[data-connection-offline]');
        if (offline) offline.onclick = () => mutate(async () => {
          for (const item of (linked || [session]).filter((s) => !s.current && sessionID(s))) {
            await api(sessionURL + '/' + encodeURIComponent(sessionID(item)), { method: 'DELETE', isCurrent });
            sessions = sessions.filter((s) => s !== item);
          }
          if (isCurrent()) toast('已强制下线');
        });
        const removeClient = el.querySelector('[data-client-remove]');
        if (removeClient) removeClient.onclick = () => updateClient(conn);
        const revoke = el.querySelector('[data-client-revoke]');
        if (revoke) revoke.onclick = () => mutate(async () => {
          if (!(await confirmModal('确认吊销该 API Key？', { title: '吊销 API Key', confirmText: '确认吊销' })) || !isCurrent()) return;
          await api('/admin/api/auth/api-keys/' + encodeURIComponent(conn.apiKeyId), { method: 'DELETE', isCurrent });
          if (isCurrent()) {
            toast('API Key 已吊销');
            await renderAccountPage();
          }
        });
      }
    }

    async function mutate(action) {
      if (!isCurrent() || busy) return;
      busy = true;
      if (toggle) toggle.disabled = true;
      panel.querySelectorAll('button, input').forEach((control) => { control.disabled = true; });
      try {
        await action();
      } catch (err) {
        if (isCurrent()) toast(err.message, 'error');
      } finally {
        busy = false;
        render();
      }
    }

    function updateDevice(device, body) {
      return mutate(async () => {
        const updated = await api(deviceURL + '/' + encodeURIComponent(device.deviceId), { method: 'PATCH', body, isCurrent });
        if (!isCurrent()) return;
        devices = devices.map((item) => item === device ? updated : item);
        if (body.label !== undefined) editing = null;
        if (updated.current && body.isEink === true) allowEinkRedirect();
      });
    }

    function updateClient(conn, body) {
      return mutate(async () => {
        const updated = await api(clientURL + '/' + encodeURIComponent(conn.id), {
          method: body ? 'PATCH' : 'DELETE', body, isCurrent,
        });
        if (!isCurrent()) return;
        clientConnections = body
          ? clientConnections.map((item) => item === conn ? updated : item)
          : clientConnections.filter((item) => item !== conn);
        if (editing === conn) editing = null;
      });
    }

    render();
  }

  function lowBandwidthPolicyLabel(policy) {
    if (policy === 'force_on') return '强制开启';
    if (policy === 'default_on') return '默认开启';
    return '默认关闭';
  }

  async function renderAccountPage() {
    const seq = routeSeq;
    const uid = state.auth?.userId || '';
    document.title = '账号设置 · MangaAlpha';
    renderShell('account', `<div class="boot-splash" style="min-height:40vh"><div class="spinner"></div><p>正在加载账号设置…</p></div>`);

    try {
      const [me, keys, tracker] = await Promise.all([
        api('/admin/api/me'),
        api('/admin/api/auth/api-keys'),
        api('/admin/api/bangumi/tracker?limit=20').catch(() => null),
      ]);
      if (seq !== routeSeq || (state.auth?.userId || '') !== uid) return;
      const content = document.getElementById('page-content');
      if (!content) return;

      const user = (me && me.user) || {};
      let preferences = me?.preferences || {};
      const visibleLibs = (me && Array.isArray(me.visibleLibraries)) ? me.visibleLibraries : [];
      const authorizedLibs = (me && Array.isArray(me.authorizedLibraries))
        ? me.authorizedLibraries
        : visibleLibs.map((l) => Object.assign({}, l, { hidden: false }));
      const hiddenLibIds = (me && Array.isArray(me.hiddenLibraryIds))
        ? me.hiddenLibraryIds
        : authorizedLibs.filter((l) => l && l.hidden).map((l) => l.id);
      const initialHiddenSet = new Set(hiddenLibIds);
      if (state.auth) {
        state.auth.authorizedLibrariesCount = authorizedLibs.length;
        state.auth.hasHiddenLibraries = initialHiddenSet.size > 0;
      }
      const clients = (me && me.clients) || {};
      const isAndroidUA = isAndroidClient();
      const komgaURL = clients.komgaUrl || location.origin;
      const koreaderURL = clients.koreaderOpdsUrl || `${location.origin}/api/opds/v1.2`;
      const komgaOpdsURL = clients.komgaOpdsUrl || `${location.origin}/opds/v1.2/catalog`;
      const tr = tracker || {};
      const trRecords = Array.isArray(tr.records) ? tr.records : [];
      const isAdmin = Boolean(me && me.isAdmin);
      const presetKey = (new URLSearchParams(location.search).get('presetKey') || '').trim();

      content.innerHTML = `
        <div class="section-head" style="margin-bottom:14px">
          <div>
            <h2 style="margin:0">账号设置</h2>
            <div style="font-size:12.5px;color:var(--text-secondary);margin-top:2px">以下设置仅影响当前登录账号，不会修改其他用户或全服配置。</div>
          </div>
          <div class="kobo-actions">
            ${isAdmin ? `<a href="/admin" data-nav class="btn btn-sm">前往管理后台 →</a>` : ''}
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <h3>我的账号与权限</h3>
            <div style="display:grid;gap:8px;font-size:13px;color:var(--text-secondary)">
              <div>用户名：<strong style="color:var(--text)">${esc(user.username || state.auth.username)}</strong>
                <span class="badge ${isAdmin ? 'badge-accent' : ''}" style="margin-left:6px">${isAdmin ? '管理员' : '普通用户'}</span>
              </div>
              <div>可访问书库：<span id="acc-visible-libs">
                ${visibleLibs.length === 0
                  ? `<span class="badge">${authorizedLibs.length > 0 ? '已全部隐藏' : '暂无可见书库'}</span>`
                  : visibleLibs.map((l) => `<a href="/libraries/${encodeURIComponent(l.id)}" data-nav class="badge">${esc(l.name)}</a>`).join(' ')}
              </span></div>
              ${user.allowNsfw ? `
                <div style="margin-top:6px;padding:10px 12px;border-radius:8px;background:var(--bg-input);border:1px solid var(--border)">
                  <label class="check-row" style="font-size:13px;font-weight:600;color:var(--text)">
                    <input type="checkbox" id="acc-show-nsfw" ${user.showNsfw ? 'checked' : ''}>
                    <span>在书架、Komga 客户端与 OPDS 中显示 NSFW 作品</span>
                  </label>
                  <div style="font-size:12px;color:var(--text-muted);margin-top:4px">此开关仅影响当前账号视图，不会影响其他用户。</div>
                </div>` : ''}
              <div>
                <label class="check-row">
                  <input type="checkbox" id="acc-low-bandwidth">
                  <span>省流模式（页面缩放至 1280px / JPEG 75% 节省流量）</span>
                </label>
                <div class="inline-action-bar acc-bandwidth-actions">
                  <span class="badge badge-accent" id="acc-low-bandwidth-policy">全服策略：${lowBandwidthPolicyLabel(preferences.lowBandwidthPolicy)}</span>
                  ${isAdmin ? '<a href="/admin?tab=settings&section=low-bandwidth" data-nav class="btn btn-sm">全服省流设置 →</a>' : ''}
                </div>
                <p id="acc-low-bandwidth-hint" class="acc-lib-filter-hint" hidden>管理员已全服强制开启省流模式</p>
                <button type="button" id="acc-low-bandwidth-reset" class="btn btn-sm" hidden>跟随全服策略</button>
              </div>
              ${authorizedLibs.length > 0 ? `
                <div class="acc-lib-filter-box" id="acc-lib-filter-box">
                  <div class="acc-lib-filter-head">
                    <div>
                      <div class="acc-lib-filter-title">选择显示的书库</div>
                      <div class="acc-lib-filter-hint">隐藏后在网页书架、历史、Komga 客户端与 OPDS 目录中不再展示，管理员新增授权书库默认显示；已收藏直链仍可打开</div>
                    </div>
                    <button type="button" class="btn btn-sm" id="acc-libs-show-all">全部显示</button>
                  </div>
                  <div class="acc-lib-list" id="acc-lib-list">
                    ${authorizedLibs.map((l) => {
                      const shown = !initialHiddenSet.has(l.id);
                      return `
                        <label class="acc-lib-item">
                          <input type="checkbox" class="acc-lib-check" data-acc-lib-id="${esc(l.id)}" ${shown ? 'checked' : ''}>
                          <span class="acc-lib-name" title="${esc(l.name)}">${esc(l.name)}</span>
                          <span class="badge">${esc(providerLabel(l.providerType, l.webdavAccountName))}</span>
                        </label>`;
                    }).join('')}
                  </div>
                </div>` : ''}
            </div>
          </div>

          <form class="card" id="acc-pw-form">
            <h3>${isAdmin ? '修改管理员用户名 / 密码' : '修改登录密码'}</h3>
            <p style="font-size:12.5px;color:var(--text-secondary);margin-top:0">
              当前用户名：<code>${esc(user.username || state.auth.username)}</code>${isAdmin ? '（可仅改用户名、仅改密码或同时修改）' : '（用户名由管理员统一维护，不可自助修改）'}
            </p>
            <div class="field">
              <label>当前密码</label>
              <input type="password" id="acc-cur-pw" autocomplete="current-password" required>
            </div>
            ${isAdmin ? `
              <div class="field">
                <label>新用户名（留空保持 <code>${esc(user.username || state.auth.username)}</code>）</label>
                <input type="text" id="acc-new-user" autocomplete="username" placeholder="${esc(user.username || state.auth.username)}">
              </div>` : ''}
            <div class="field">
              <label>新密码（${isAdmin ? '留空不改密码，修改需至少 8 位' : '至少 8 位'}）</label>
              <input type="password" id="acc-new-pw" autocomplete="new-password" ${isAdmin ? '' : 'required'} minlength="8">
            </div>
            <div class="field">
              <label>确认新密码</label>
              <input type="password" id="acc-new-pw2" autocomplete="new-password" ${isAdmin ? '' : 'required'} minlength="8">
            </div>
            <button type="submit" class="btn btn-primary">${isAdmin ? '更新凭据（自动注销其他设备会话）' : '保存新密码（自动注销其他设备会话）'}</button>
          </form>
        </div>

        ${displayPrefCardHTML()}

        <section class="card">
          <h3>内置阅读器偏好</h3>
          <p>所有阅读模式、双页错位、翻页方向、滤镜与快捷键默认值均按账号云端同步。</p>
          <a href="/reader/settings/reader?from=account" class="btn btn-sm">打开全局阅读器设置</a>
        </section>

        <div class="grid-2">
          <div class="card">
            <h3>阅读客户端接入地址</h3>
            <p style="font-size:12.5px;color:var(--text-secondary);margin-top:0">使用当前账号的用户名与密码登录。支持 API Key 的客户端也可使用本页生成的个人密钥。</p>
            <div style="display:grid;gap:10px">
              <div>
                <div style="font-size:12px;color:var(--text-secondary);margin-bottom:4px">
                  <a href="https://github.com/xJogger/MangaAlpha/releases/latest" target="_blank" rel="noopener noreferrer" style="color:var(--accent)"><strong>MangaAlpha 官方 Android 客户端 ↗</strong></a>（Android 首选）
                  ${isAndroidUA ? '<span class="badge badge-success">当前客户端</span>' : ''}
                  <div>首次启动时，选「电纸书模式（连接远程服务器）」或「阅读器模式（连接远程服务器）」，填入下方地址并登录，阅读进度、收藏夹和阅读列表随账号同步。要在 Android 设备上运行自己的书库，请选「服务器 + 阅读器模式（本机内嵌服务）」。</div>
                  <div>第三方 Komga 客户端共用此地址，包括 <a href="https://github.com/Mister-album/Koharia" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">Koharia ↗</a> 和装有 Komga 扩展的 <a href="https://mihon.app/" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">Mihon ↗</a>。</div>
                </div>
                <div style="display:flex;gap:6px;align-items:center">
                  <div class="code-box" style="flex:1;min-width:0;margin:0">${esc(komgaURL)}</div>
                  <button type="button" class="btn btn-sm" style="flex-shrink:0" data-acc-copy="${esc(komgaURL)}">复制</button>
                </div>
              </div>
              <div>
                <div style="font-size:12px;color:var(--text-secondary);margin-bottom:4px"><strong><a href="https://koreader.rocks/" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">KOReader ↗</a> 墨水屏 OPDS</strong>（封闭式墨水屏阅读器支持安装 KOReader 的设备，推荐搭配 <a href="https://github.com/hugo1120/opdsforcomic.koplugin/releases" target="_blank" rel="noopener noreferrer" style="color:var(--accent)"><code>opdsforcomic.koplugin</code> ↗</a> 插件）</div>
                <div style="display:flex;gap:6px;align-items:center">
                  <div class="code-box" style="flex:1;min-width:0;margin:0">${esc(koreaderURL)}</div>
                  <button type="button" class="btn btn-sm" style="flex-shrink:0" data-acc-copy="${esc(koreaderURL)}">复制</button>
                </div>
              </div>
              <div>
                <div style="font-size:12px;color:var(--text-secondary);margin-bottom:4px"><strong>标准 Komga OPDS v1.2</strong></div>
                <div style="display:flex;gap:6px;align-items:center">
                  <div class="code-box" style="flex:1;min-width:0;margin:0">${esc(komgaOpdsURL)}</div>
                  <button type="button" class="btn btn-sm" style="flex-shrink:0" data-acc-copy="${esc(komgaOpdsURL)}">复制</button>
                </div>
              </div>
            </div>
            <div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border)">
              <div style="font-size:12.5px;font-weight:600;margin-bottom:6px">Bangumi 浏览器油猴脚本</div>
              <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
                <a class="btn btn-sm" href="/bgm/userscript/latest.user.js" target="_blank" rel="noopener noreferrer">① 安装 / 更新油猴脚本</a>
                <button type="button" class="btn btn-sm btn-primary" id="acc-us-pair-key">② 一键配对个人专属 Key 到油猴</button>
              </div>
              <div id="bgm-us-status" style="margin-top:6px;font-size:12px;color:var(--text-muted)"></div>
            </div>
          </div>

          <div class="card" ${presetKey ? 'style="border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-soft)"' : ''}>
            <h3>我的 API Key（仅作用于当前账号权限）</h3>
            <p style="font-size:12.5px;color:var(--text-secondary);margin-top:0">${isAdmin
              ? '支持通过 <code>Authorization: Bearer &lt;密钥&gt;</code> 或 <code>X-API-Key: &lt;密钥&gt;</code> 访问 Komga 接口、油猴脚本与 AI Agent 接口（<code>GET /api/agent/v1/manifest</code>），随时可单独吊销。'
              : '可用于 Komga 客户端（<code>X-API-Key</code>）或油猴脚本免密认证，随时可单独吊销。'}</p>
            <div class="inline-action-bar" style="margin-bottom:12px">
              <input type="text" id="acc-ak-name" value="${esc(presetKey)}" placeholder="备注名称，例如：第三方客户端 / 油猴脚本" style="height:36px;padding:0 10px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg-input);color:var(--text)">
              <button type="button" class="btn btn-primary" id="acc-ak-create">生成 API Key</button>
            </div>
            <div id="acc-ak-revealed" style="display:none;margin-bottom:12px"></div>
            ${(keys || []).length === 0 ? `<div class="empty-box" style="padding:18px">暂未创建个人 API Key。</div>` : `
              <div class="table-wrap"><table class="data-table">
                <thead><tr><th>名称</th><th>前缀</th><th>最近使用</th><th>操作</th></tr></thead>
                <tbody>
                  ${keys.map((k) => `
                    <tr>
                      <td><strong>${esc(k.name)}</strong></td>
                      <td><code>${esc(k.keyPrefix)}…</code></td>
                      <td style="font-size:12px;color:var(--text-muted)">${fmtTime(k.lastUsedAt || k.createdAt)}</td>
                      <td><button type="button" class="btn btn-sm" data-acc-del-ak="${esc(k.id)}">吊销</button></td>
                    </tr>`).join('')}
                </tbody>
              </table></div>`}
          </div>
        </div>

        ${tracker ? `
        <div class="card">
          <div class="section-head" style="margin-bottom:8px">
            <h3>我的 Bangumi 进度追踪器（单向自动同步）</h3>
            <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
              ${tr.hasToken
                ? `<span class="badge ${tr.enabled ? 'badge-success' : ''}">${tr.enabled ? '已启用自动同步' : '已绑定（未开启同步）'}${tr.nickname || tr.username ? ` · ${esc(tr.nickname || tr.username)}${tr.username ? ` (@${esc(tr.username)})` : ''}` : ''}</span>`
                : `<span class="badge">未绑定 Bangumi 账号</span>`}
              ${tr.hasToken ? `<span class="badge ${tr.autoRefresh ? 'badge-accent' : ''}">${tr.autoRefresh ? 'OAuth 自动续期' : 'Personal Access Token'}</span>` : ''}
              ${tr.hasToken && tr.expired ? `<span class="badge badge-danger">授权已过期</span>` : (tr.hasToken && tr.expiresSoon ? `<span class="badge" style="color:var(--warn);border-color:var(--warn)">即将到期</span>` : '')}
            </div>
          </div>
          <p style="margin:0 0 12px;font-size:12.5px;color:var(--text-secondary);line-height:1.65">
            绑定你自己的 Bangumi 账号后，至少读完一卷或一话（标为已读）时会自动将卷 / 话进度单向同步到你的 Bangumi 收藏（仅翻页未读完不会触发同步，且与其他用户的进度和账号完全隔离）。
          </p>
          ${tr.hasToken ? `
            <div style="display:flex;flex-wrap:wrap;gap:14px;align-items:center;margin-bottom:10px;padding:8px 10px;border-radius:8px;background:var(--bg-input);border:1px solid var(--border);font-size:12px;color:var(--text-secondary)">
              <span>当前方式：<strong>${tr.autoRefresh ? 'Bangumi OAuth（自动续期）' : 'Personal Access Token'}</strong></span>
              ${tr.expiresAt ? `<span>到期：<strong style="color:${tr.expired ? 'var(--danger)' : tr.expiresSoon ? 'var(--warn)' : 'var(--text)'}">${esc(fmtTime(tr.expiresAt))}</strong></span>` : ''}
              ${tr.lastRefreshAt ? `<span>最近刷新：${esc(fmtTime(tr.lastRefreshAt))}</span>` : ''}
              ${tr.lastRefreshError ? `<span style="color:var(--danger)">最近刷新失败：${esc(tr.lastRefreshError)}</span>` : ''}
            </div>` : ''}
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px">
            <button type="button" class="btn btn-sm" id="acc-bgm-oauth-start">${tr.hasToken && tr.autoRefresh ? '重新进行 Bangumi OAuth 授权' : '使用 Bangumi OAuth 一键授权（推荐）'}</button>
            ${tr.hasToken && tr.autoRefresh ? `<button type="button" class="btn btn-sm" id="acc-bgm-oauth-refresh">立即刷新授权</button>` : ''}
            ${tr.hasToken ? `<button type="button" class="btn btn-sm" id="acc-bgm-test">测试连接</button>` : ''}
            ${tr.hasToken ? `<button type="button" class="btn btn-sm" id="acc-bgm-clear">解绑清空</button>` : ''}
          </div>
          <form id="acc-bgm-form" style="display:grid;gap:10px">
            <div style="display:flex;flex-wrap:wrap;gap:16px;align-items:center">
              <label class="check-row" style="font-size:13px;font-weight:600;color:var(--text)">
                <input type="checkbox" id="acc-bgm-enabled" ${tr.enabled ? 'checked' : ''}>
                <span>启用自动单向同步</span>
              </label>
              <label style="display:inline-flex;align-items:center;gap:8px;font-size:12.5px;color:var(--text-secondary)">
                <span>NSFW 策略：</span>
                <select id="acc-bgm-nsfw-mode" style="height:30px;padding:0 8px;border-radius:7px;border:1px solid var(--border-strong);background:var(--bg-input);color:var(--text)">
                  <option value="skip" ${(tr.nsfwMode || 'skip') === 'skip' ? 'selected' : ''}>跳过 NSFW 作品不同步（默认）</option>
                  <option value="private" ${tr.nsfwMode === 'private' ? 'selected' : ''}>以私密收藏（private）同步 NSFW</option>
                </select>
              </label>
              <label class="check-row" style="font-size:12.5px;color:var(--text-secondary)">
                <input type="checkbox" id="acc-bgm-private-default" ${tr.privateDefault ? 'checked' : ''}>
                <span>新建普通作品收藏时默认设为私密</span>
              </label>
              <button type="submit" class="btn btn-primary btn-sm" id="acc-bgm-save">保存追踪设置</button>
            </div>
            <details style="border:1px solid var(--border);border-radius:8px;padding:8px 10px;background:var(--bg-input)">
              <summary style="cursor:pointer;font-size:12.5px;font-weight:600;color:var(--text-secondary)">备选方式：手动粘贴 Personal Access Token 或 OAuth 回调链接</summary>
              <div style="display:grid;gap:10px;margin-top:8px">
                <div>
                  <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px">Personal Access Token（<a href="https://next.bgm.tv/demo/access-token" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">前往获取 ↗</a>）：</div>
                  <div class="inline-action-bar">
                    <input type="password" id="acc-bgm-token" autocomplete="off" placeholder="粘贴 Bangumi Personal Access Token" style="height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg-card);color:var(--text)">
                    <button type="submit" class="btn btn-sm">验证并保存 PAT</button>
                    <button type="button" class="btn btn-sm" id="acc-bgm-pat-test">测试输入 Token</button>
                  </div>
                </div>
                <div>
                  <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px">若 OAuth 弹窗被拦截，可手动粘贴回调 URL 或授权码 code：</div>
                  <div class="inline-action-bar">
                    <input type="text" id="acc-bgm-oauth-manual-code" placeholder="粘贴回调链接（含 ?code=...）或纯 code" style="height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg-card);color:var(--text)">
                    <button type="button" class="btn btn-sm" id="acc-bgm-oauth-manual-submit">提交完成授权</button>
                  </div>
                </div>
              </div>
            </details>
          </form>
          <div id="acc-bgm-test-result" style="margin-top:8px;font-size:12.5px"></div>
          ${trRecords.length > 0 ? `
            <div style="margin-top:12px">
              <div style="font-size:12.5px;font-weight:600;margin-bottom:6px;color:var(--text-secondary)">我的最近同步记录（最多 20 条）</div>
              <div class="table-wrap"><table class="data-table">
                <thead><tr><th>作品</th><th>Bangumi 条目</th><th>状态</th><th>远端进度</th><th>更新时间 / 说明</th><th>操作</th></tr></thead>
                <tbody>
                  ${trRecords.map((rec) => {
                    const statusBadge = rec.status === 'synced'
                      ? `<span class="badge badge-success">已同步</span>`
                      : rec.status === 'skipped'
                        ? `<span class="badge">已跳过</span>`
                        : `<span class="badge badge-danger">失败</span>`;
                    const progParts = [];
                    const tLbl = fmtBgmCollectionType(rec.remoteType);
                    if (tLbl) progParts.push(tLbl);
                    if (Number(rec.remoteVolStatus) > 0) progParts.push(`第 ${Number(rec.remoteVolStatus)} 卷`);
                    if (Number(rec.remoteEpStatus) > 0) progParts.push(`第 ${Number(rec.remoteEpStatus)} 话`);
                    if (rec.remotePrivate) progParts.push('私密');
                    return `
                      <tr>
                        <td>${rec.seriesId ? `<a href="/series/${encodeURIComponent(rec.seriesId)}" data-nav style="color:var(--accent);font-weight:500">${esc(rec.seriesTitle || rec.seriesId)}</a>` : esc(rec.seriesTitle || '—')}</td>
                        <td><a href="https://bgm.tv/subject/${rec.bgmSubjectId}" target="_blank" rel="noopener noreferrer" class="badge badge-bgm">#${rec.bgmSubjectId} ↗</a></td>
                        <td>${statusBadge}</td>
                        <td style="font-size:12px">${esc(progParts.join(' · ') || '—')}</td>
                        <td class="cell-wrap" style="font-size:12px;color:${rec.status === 'failed' ? 'var(--danger)' : 'var(--text-muted)'}">${esc(rec.lastError || fmtTime(rec.lastSyncedAt || rec.updatedAt))}</td>
                        <td>${rec.seriesId && rec.status === 'failed' ? `<button type="button" class="btn btn-sm" data-acc-retry-tracker="${esc(rec.seriesId)}">重试</button>` : ''}</td>
                      </tr>`;
                  }).join('')}
                </tbody>
              </table></div>
            </div>` : ''}
        </div>` : ''}

        <section class="card" id="devices">
          <div class="section-head account-devices-head">
            <h3>我的设备与连接 <span class="badge badge-accent" id="acc-connections-count" role="status">正在加载</span></h3>
            <div class="inline-action-bar">
              <button type="button" class="btn btn-sm" id="acc-eink-toggle" hidden>将本设备设为电纸书模式</button>
              <a href="/eink" class="btn btn-sm" id="acc-eink-open">进入电纸书界面</a>
              <a href="/kobo-send" data-nav class="btn btn-sm">发送到 Kobo</a>
            </div>
          </div>
          <h4>已连接设备与客户端</h4>
          <div id="acc-devices">正在加载设备与客户端…</div>
          <div id="kobo" class="account-kobo">
            <h4>Kobo 无线书库同步设备</h4>
            <div data-kobo-devices>正在加载 Kobo 设备…</div>
            <details>
              <summary>离线/屏蔽官方服务器（高级实验功能）</summary>
              <p class="kobo-warning"><strong>实验功能，需手工配置与数据库备份。</strong></p>
              <form id="kobo-wizard" class="kobo-form">
                <div class="grid-2">
                  <label class="field">固件版本<input name="firmwareVersion" required placeholder="4.38.12345" pattern="4[.][0-9]{1,2}[.][0-9]{5}"></label>
                  <label class="field">api_endpoint<input name="apiEndpoint" required type="url"></label>
                </div>
                <div><button type="submit" class="btn btn-sm">生成 kobopatch YAML</button></div>
              </form>
              <div id="kobo-patch-result" aria-live="polite"></div>
            </details>
          </div>
        </section>
      `;

      const isCurrent = () => seq === routeSeq && state.auth?.userId === uid && content.isConnected !== false;
      const kobo = document.getElementById('kobo');
      const countBadge = document.getElementById('acc-connections-count');
      let connectionsCount = 0;
      let koboCount = 0;
      const updateCount = () => {
        if (countBadge && isCurrent()) countBadge.textContent = `${connectionsCount + koboCount} 个连接`;
      };
      void renderKoboDevices(kobo, isCurrent, (count) => {
        koboCount = count;
        updateCount();
      });
      const connectionsLoaded = renderAccountDevices(document.getElementById('acc-devices'), me?.currentDevice, isCurrent, (count) => {
        connectionsCount = count;
        updateCount();
      });
      if (location.hash === '#kobo') {
        void connectionsLoaded.then(() => {
          if (!isCurrent()) return;
          const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
          kobo?.scrollIntoView?.({ block: 'start', behavior: reduceMotion ? 'auto' : 'smooth' });
        });
      }

      const bandwidthToggle = document.getElementById('acc-low-bandwidth');
      const bandwidthHint = document.getElementById('acc-low-bandwidth-hint');
      const bandwidthReset = document.getElementById('acc-low-bandwidth-reset');
      const bandwidthPolicy = document.getElementById('acc-low-bandwidth-policy');
      const syncBandwidth = (saving = false) => {
        const locked = preferences.lowBandwidthPolicy === 'force_on';
        bandwidthToggle.checked = locked || Boolean(preferences.lowBandwidthEffective);
        bandwidthToggle.disabled = locked || saving;
        bandwidthHint.hidden = !locked;
        bandwidthReset.hidden = locked || preferences.lowBandwidthMode == null;
        bandwidthReset.disabled = saving;
        if (bandwidthPolicy) bandwidthPolicy.textContent = `全服策略：${lowBandwidthPolicyLabel(preferences.lowBandwidthPolicy)}`;
      };
      async function saveBandwidth(body) {
        syncBandwidth(true);
        try {
          const response = await api('/admin/api/me/preferences', { method: 'PUT', body });
          if (seq === routeSeq && state.auth.userId === uid) preferences = response.preferences;
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          syncBandwidth();
        }
      }
      syncBandwidth();
      bandwidthToggle.onchange = () => saveBandwidth({ lowBandwidthMode: bandwidthToggle.checked });
      bandwidthReset.onclick = () => saveBandwidth({ clearLowBandwidthMode: true });

      const nsfwToggle = document.getElementById('acc-show-nsfw');
      if (nsfwToggle) {
        nsfwToggle.onchange = async (e) => {
          const want = e.target.checked;
          const startUser = state.auth.userId || '';
          nsfwToggle.disabled = true;
          try {
            const res = await api('/admin/api/me/preferences', { method: 'PUT', body: { showNsfw: want } });
            if ((state.auth.userId || '') !== startUser) return;
            const persisted = (res && typeof res.showNsfw === 'boolean') ? res.showNsfw : want;
            nsfwToggle.checked = persisted;
            const changed = Boolean(state.auth.showNsfw) !== persisted;
            state.auth.showNsfw = persisted;
            if (changed) bumpCoverVersion();
            state.taxonomies.loaded = false;
            toast(persisted ? '已开启显示 NSFW 作品' : '已隐藏 NSFW 作品');
          } catch (err) {
            nsfwToggle.checked = !want;
            toast(err.message, 'error');
          } finally {
            nsfwToggle.disabled = false;
          }
        };
      }

      const libFilterBox = document.getElementById('acc-lib-filter-box');
      if (libFilterBox && authorizedLibs.length > 0) {
        const showAllBtn = document.getElementById('acc-libs-show-all');
        const getLibCheckboxes = () => Array.from(content.querySelectorAll('input[data-acc-lib-id]'));
        let savingLibPrefs = false;
        let lastHiddenIds = Array.from(initialHiddenSet);

        const syncLibFilterUI = (hiddenIds) => {
          const hiddenSet = new Set(hiddenIds);
          getLibCheckboxes().forEach((cb) => {
            const lid = cb.getAttribute('data-acc-lib-id');
            cb.checked = !hiddenSet.has(lid);
          });
          if (showAllBtn) {
            showAllBtn.disabled = savingLibPrefs || hiddenSet.size === 0;
          }
          const visibleBox = document.getElementById('acc-visible-libs');
          if (visibleBox) {
            const nextVisible = authorizedLibs.filter((l) => !hiddenSet.has(l.id));
            visibleBox.innerHTML = nextVisible.length === 0
              ? `<span class="badge">${authorizedLibs.length > 0 ? '已全部隐藏' : '暂无可见书库'}</span>`
              : nextVisible.map((l) => `<a href="/libraries/${encodeURIComponent(l.id)}" data-nav class="badge">${esc(l.name)}</a>`).join(' ');
          }
        };

        const setLibControlsDisabled = (disabled) => {
          getLibCheckboxes().forEach((cb) => { cb.disabled = disabled; });
          if (showAllBtn) {
            showAllBtn.disabled = disabled || lastHiddenIds.length === 0;
          }
        };

        const saveHiddenLibraries = async (nextHiddenIds) => {
          if (savingLibPrefs) return;
          const startUser = state.auth.userId || '';
          const startSeq = routeSeq;
          savingLibPrefs = true;
          setLibControlsDisabled(true);
          try {
            const res = await api('/admin/api/me/preferences', {
              method: 'PUT',
              body: { hiddenLibraryIds: nextHiddenIds },
            });
            if (startSeq !== routeSeq || (state.auth.userId || '') !== startUser) return;
            const persistedHidden = (res && Array.isArray(res.hiddenLibraryIds)) ? res.hiddenLibraryIds : nextHiddenIds;
            lastHiddenIds = persistedHidden.slice();
            state.auth.hasHiddenLibraries = persistedHidden.length > 0;
            state.auth.authorizedLibrariesCount = authorizedLibs.length;
            state.taxonomies.loaded = false;
            try {
              const latestLibs = await api('/api/v1/libraries');
              if (startSeq === routeSeq && (state.auth.userId || '') === startUser) {
                state.libraries = latestLibs || [];
              }
            } catch (_) {}
            toast(
              persistedHidden.length === 0
                ? '已设为显示全部已授权书库'
                : (persistedHidden.length >= authorizedLibs.length
                  ? '已隐藏全部已授权书库'
                  : `已保存书库显示设置（已隐藏 ${persistedHidden.length} 个）`),
            );
          } catch (err) {
            if (startSeq === routeSeq && (state.auth.userId || '') === startUser) {
              toast(err.message, 'error');
            }
          } finally {
            savingLibPrefs = false;
            if (startSeq === routeSeq && (state.auth.userId || '') === startUser) {
              syncLibFilterUI(lastHiddenIds);
              setLibControlsDisabled(false);
            }
          }
        };

        syncLibFilterUI(lastHiddenIds);

        getLibCheckboxes().forEach((cb) => {
          cb.onchange = () => {
            if (savingLibPrefs) {
              syncLibFilterUI(lastHiddenIds);
              return;
            }
            const nextHidden = getLibCheckboxes()
              .filter((el) => !el.checked)
              .map((el) => el.getAttribute('data-acc-lib-id'))
              .filter(Boolean);
            saveHiddenLibraries(nextHidden);
          };
        });

        if (showAllBtn) {
          showAllBtn.onclick = () => {
            if (savingLibPrefs) return;
            syncLibFilterUI([]);
            saveHiddenLibraries([]);
          };
        }
      }

      bindDisplayPrefControls(content);

      document.getElementById('acc-pw-form').onsubmit = async (e) => {
        e.preventDefault();
        const currentPassword = document.getElementById('acc-cur-pw').value;
        const newUsername = isAdmin ? (document.getElementById('acc-new-user')?.value || '').trim() : '';
        const newPassword = document.getElementById('acc-new-pw').value;
        const newPassword2 = document.getElementById('acc-new-pw2').value;
        if (!newUsername && !newPassword) { toast('请填写要修改的新用户名或新密码', 'error'); return; }
        if (newPassword) {
          if (newPassword.length < 8) { toast('新密码至少需要 8 位字符', 'error'); return; }
          if (newPassword !== newPassword2) { toast('两次输入的新密码不一致', 'error'); return; }
        }
        try {
          const updated = await api('/admin/api/auth/credentials', {
            method: 'PUT',
            body: isAdmin ? { currentPassword, newUsername, newPassword } : { currentPassword, newPassword },
            allow401: true,
          });
          if (updated && updated.username) state.auth.username = updated.username;
          toast(isAdmin ? '管理员凭据已更新，其他设备会话已自动下线' : '登录密码已更新，其他设备会话已自动下线');
          renderAccountPage();
        } catch (err) { toast(err.message, 'error'); }
      };

      content.querySelectorAll('button[data-acc-copy]').forEach((btn) => {
        btn.onclick = async () => {
          const ok = await copyTextSafeGlobal(btn.getAttribute('data-acc-copy') || '');
          toast(ok ? '已复制到剪贴板' : '请手动选中复制', ok ? 'ok' : 'error');
        };
      });

      const accUsPairBtn = document.getElementById('acc-us-pair-key');
      if (accUsPairBtn) {
        accUsPairBtn.onclick = async () => {
          accUsPairBtn.disabled = true;
          const popup = window.open('about:blank', '_blank');
          try {
            const res = await api('/admin/api/bangumi/userscript/pair-key', { method: 'POST' });
            const hash = `server=${encodeURIComponent(location.origin)}&key=${encodeURIComponent(res.key)}`;
            const pairUrl = `${location.origin}${res.pairPath || '/bgm/userscript/pair'}#${hash}`;
            if (popup && !popup.closed) popup.location.href = pairUrl;
            else window.location.href = pairUrl;
            const stEl = document.getElementById('bgm-us-status');
            if (stEl) {
              const rotNote = res.rotatedOldKeys > 0 ? `（已自动吊销 ${res.rotatedOldKeys} 个旧油猴 Key）` : '';
              stEl.innerHTML = `<span style="color:var(--success)">✅ 已生成新专属 Key（前缀 <code>${esc(res.keyPrefix || '')}</code>）${rotNote}并打开配对页自动写入油猴存储。若未自动完成，请先点左侧「① 安装 / 更新油猴脚本」。</span>`;
            }
            toast('已打开配对页同步个人专属 Key 到油猴');
          } catch (err) {
            if (popup && !popup.closed) popup.close();
            toast(err.message || '配对失败', 'error');
          } finally {
            accUsPairBtn.disabled = false;
          }
        };
      }

      document.getElementById('acc-ak-create').onclick = async () => {
        const name = document.getElementById('acc-ak-name').value.trim();
        if (!name) { toast('请填写 API Key 备注名称', 'error'); return; }
        const startSeq = routeSeq;
        const startUser = state.auth.userId || '';
        try {
          const res = await api('/admin/api/auth/api-keys', { method: 'POST', body: { name } });
          if (startSeq !== routeSeq || (state.auth.userId || '') !== startUser) return;
          await renderAccountPage();
          if (startSeq !== routeSeq || (state.auth.userId || '') !== startUser) return;
          const rev = document.getElementById('acc-ak-revealed');
          if (rev) {
            rev.style.display = '';
            rev.innerHTML = `
              <div style="padding:10px 12px;border-radius:8px;background:var(--success-soft);border:1px solid var(--success)">
                <div style="font-size:12px;font-weight:600;color:var(--success);margin-bottom:4px">请立即复制保存，此完整密钥仅显示一次：</div>
                <div class="code-box" style="user-select:all">${esc(res.key)}</div>
              </div>`;
          }
        } catch (err) { toast(err.message, 'error'); }
      };

      content.querySelectorAll('button[data-acc-del-ak]').forEach((btn) => {
        btn.onclick = async () => {
          if (!(await confirmModal('确认吊销该 API Key？', { title: '吊销 API Key', confirmText: '确认吊销' }))) return;
          if (!btn.isConnected) return;
          try {
            await api(`/admin/api/auth/api-keys/${encodeURIComponent(btn.getAttribute('data-acc-del-ak'))}`, { method: 'DELETE' });
            toast('API Key 已吊销');
            renderAccountPage();
          } catch (err) { toast(err.message, 'error'); }
        };
      });

      if (tracker) {
        const oauthStartBtn = document.getElementById('acc-bgm-oauth-start');
        if (oauthStartBtn) {
          oauthStartBtn.onclick = async () => {
            oauthStartBtn.disabled = true;
            const box = document.getElementById('acc-bgm-test-result');
            if (box) box.innerHTML = `<span style="color:var(--text-secondary)">正在生成 Bangumi OAuth 授权链接…</span>`;
            try {
              const rep = await api('/admin/api/bangumi/tracker/oauth/start', { method: 'POST' });
              state.bgmOAuthLastState = rep.state || '';
              const popup = window.open(rep.authorizeUrl, 'mangaalpha_bgm_oauth', 'width=560,height=720');
              if (!popup && box) {
                box.innerHTML = `<span style="color:var(--warn)">浏览器拦截了弹窗，请点此 <a href="${esc(rep.authorizeUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-weight:600">手动打开 Bangumi 授权页 ↗</a></span>`;
              } else if (box) {
                box.innerHTML = `<span style="color:var(--text-secondary)">已打开 Bangumi 授权窗口，请在弹出的页面中点击「同意授权」…</span>`;
              }
            } catch (err) {
              toast(err.message || '启动 OAuth 授权失败', 'error');
              if (box) box.innerHTML = `<span style="color:var(--danger)">❌ ${esc(err.message)}</span>`;
            } finally {
              oauthStartBtn.disabled = false;
            }
          };
        }
        const oauthRefreshBtn = document.getElementById('acc-bgm-oauth-refresh');
        if (oauthRefreshBtn) {
          oauthRefreshBtn.onclick = async () => {
            oauthRefreshBtn.disabled = true;
            try {
              await api('/admin/api/bangumi/tracker/oauth/refresh', { method: 'POST' });
              toast('Bangumi OAuth 授权已刷新续期');
              renderAccountPage();
            } catch (err) {
              toast(err.message || '刷新失败', 'error');
              oauthRefreshBtn.disabled = false;
            }
          };
        }
        const manualBtn = document.getElementById('acc-bgm-oauth-manual-submit');
        if (manualBtn) {
          manualBtn.onclick = async () => {
            const val = (document.getElementById('acc-bgm-oauth-manual-code')?.value || '').trim();
            if (!val) { toast('请先粘贴回调链接或授权码 code', 'error'); return; }
            manualBtn.disabled = true;
            try {
              await api('/admin/api/bangumi/tracker/oauth/exchange', {
                method: 'POST',
                body: { codeOrUrl: val, state: state.bgmOAuthLastState || '' },
              });
              toast('Bangumi OAuth 授权绑定成功');
              renderAccountPage();
            } catch (err) {
              toast(err.message || '换取 OAuth Token 失败', 'error');
              manualBtn.disabled = false;
            }
          };
        }
        const formEl = document.getElementById('acc-bgm-form');
        if (formEl) {
          formEl.onsubmit = async (e) => {
            e.preventDefault();
            const tokVal = (document.getElementById('acc-bgm-token')?.value || '').trim();
            const payload = {
              enabled: Boolean(document.getElementById('acc-bgm-enabled')?.checked),
              nsfwMode: document.getElementById('acc-bgm-nsfw-mode')?.value || 'skip',
              privateDefault: Boolean(document.getElementById('acc-bgm-private-default')?.checked),
            };
            if (tokVal) payload.accessToken = tokVal;
            try {
              await api('/admin/api/bangumi/tracker/config', { method: 'PUT', body: payload });
              toast(tokVal ? 'Bangumi Token 验证通过，追踪器配置已保存' : 'Bangumi 追踪器配置已保存');
              renderAccountPage();
            } catch (err) { toast(err.message || '保存失败', 'error'); }
          };
        }
        const runAccTrackerTest = async (btn, useInput) => {
          if (!btn) return;
          btn.disabled = true;
          const box = document.getElementById('acc-bgm-test-result');
          const tokVal = useInput ? (document.getElementById('acc-bgm-token')?.value || '').trim() : '';
          if (box) box.innerHTML = `<span style="color:var(--text-secondary)">正在连接 api.bgm.tv 验证授权…</span>`;
          try {
            const rep = await api('/admin/api/bangumi/tracker/test', {
              method: 'POST',
              body: tokVal ? { accessToken: tokVal } : {},
            });
            if (rep && rep.ok && box) {
              box.innerHTML = `<span style="color:var(--success)">✅ 授权有效：${esc(rep.nickname || rep.username)}${rep.username ? ` (@${esc(rep.username)})` : ''} · 延迟 ${rep.latencyMs} ms</span>`;
            } else if (box) {
              box.innerHTML = `<span style="color:var(--danger)">❌ 验证失败：${esc((rep && rep.error) || 'Token 无效')}</span>`;
            }
          } catch (err) {
            if (box) box.innerHTML = `<span style="color:var(--danger)">❌ ${esc(err.message)}</span>`;
          } finally {
            btn.disabled = false;
          }
        };
        const tBtn = document.getElementById('acc-bgm-test');
        if (tBtn) tBtn.onclick = () => runAccTrackerTest(tBtn, false);
        const ptBtn = document.getElementById('acc-bgm-pat-test');
        if (ptBtn) ptBtn.onclick = () => runAccTrackerTest(ptBtn, true);
        const clearBtn = document.getElementById('acc-bgm-clear');
        if (clearBtn) {
          clearBtn.onclick = async () => {
            if (!(await confirmModal('确认解绑并清空个人 Bangumi 追踪器授权？', { title: '解绑 Bangumi 追踪器', confirmText: '确认解绑' }))) return;
            if (!clearBtn.isConnected) return;
            try {
              await api('/admin/api/bangumi/tracker/config', { method: 'PUT', body: { clearToken: true } });
              toast('已解绑 Bangumi 追踪器');
              renderAccountPage();
            } catch (err) { toast(err.message, 'error'); }
          };
        }
        content.querySelectorAll('button[data-acc-retry-tracker]').forEach((btn) => {
          btn.onclick = async () => {
            const sid = btn.getAttribute('data-acc-retry-tracker');
            btn.disabled = true;
            btn.textContent = '同步中…';
            try {
              await api(`/admin/api/series/${encodeURIComponent(sid)}/bangumi/tracker/retry`, { method: 'POST' });
              toast('已重试同步至 Bangumi');
              renderAccountPage();
            } catch (err) {
              toast(err.message || '重试同步失败', 'error');
              renderAccountPage();
            }
          };
        });
      }
    } catch (err) {
      if (seq !== routeSeq) return;
      toast(err.message, 'error');
    }
  }

  // --- AI Agent One-Click Authorization Page (/agent-auth/:requestID) ---

  async function renderAgentAuthPage(requestID) {
    if (!isAdminUser()) {
      document.title = '权限不足 · MangaAlpha';
      renderShell('account', `
        <div class="card" style="max-width:520px;margin:24px auto;text-align:center">
          <h2 style="margin:0 0 8px">需要管理员权限</h2>
          <p style="font-size:13px;color:var(--text-secondary);margin:0 0 16px">AI Agent 管理授权仅限管理员账号批准。请切换为管理员账号后再访问此链接。</p>
          <a href="/" data-nav class="btn btn-primary">返回书架首页</a>
        </div>`);
      return;
    }
    document.title = 'AI Agent 授权确认 · MangaAlpha';
    renderShell('admin', `<div class="boot-splash" style="min-height:40vh"><div class="spinner"></div><p>正在加载授权请求…</p></div>`);
    const content = document.getElementById('page-content');
    if (!content) return;

    const copySafe = async (txt) => {
      if (navigator.clipboard && window.isSecureContext) {
        try { await navigator.clipboard.writeText(txt); return true; } catch (_) {}
      }
      const ta = document.createElement('textarea');
      ta.value = txt;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (_) {}
      document.body.removeChild(ta);
      return ok;
    };

    try {
      const req = await api(`/admin/api/agent/auth-requests/${encodeURIComponent(requestID)}`);
      const isPending = req.status === 'pending';
      const defaultKeyName = `AI Agent · ${req.clientName || 'Assistant'}`;
      content.innerHTML = `
        <div class="card" style="max-width:560px;margin:24px auto">
          <div class="section-head" style="margin-bottom:10px">
            <h2 style="margin:0;font-size:20px">AI Agent 授权确认</h2>
            <span id="agent-auth-status-badge" class="badge ${req.status === 'approved' || req.status === 'consumed' ? 'badge-success' : req.status === 'rejected' ? 'badge-danger' : 'badge-accent'}">
              ${req.status === 'pending' ? '等待批准' : req.status === 'approved' ? '已批准（等待 Agent 领取）' : req.status === 'consumed' ? '已批准并已被领取' : '已拒绝'}
            </span>
          </div>
          <div style="padding:14px 16px;border-radius:10px;background:var(--bg-input);border:1px solid var(--border);text-align:center;margin-bottom:14px">
            <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px">安全核对码（请确认与 AI Agent 对话中展示的完全一致）</div>
            <div style="font-size:28px;font-weight:800;letter-spacing:4px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--accent)">${esc(req.verificationCode)}</div>
          </div>
          <div style="display:grid;gap:6px;font-size:13px;color:var(--text-secondary);margin-bottom:14px">
            <div>申请客户端：<strong style="color:var(--text)">${esc(req.clientName)}</strong></div>
            <div>申请用途：<strong style="color:var(--text)">${esc(req.purpose)}</strong></div>
            <div>请求来源 IP：<code>${esc(req.clientIp || '—')}</code> · 过期时间：${esc(fmtTime(req.expiresAt))}</div>
          </div>
          <div style="font-size:12px;color:var(--text-muted);line-height:1.6;padding:8px 10px;border-radius:8px;background:var(--bg-input);border:1px solid var(--border);margin-bottom:14px">
            批准后将自动签发一个专属 API Key 并一次性交付给该 AI Agent（不暴露你的登录密码）。你随时可以在
            <a href="/account" data-nav style="color:var(--accent)">「账号设置 → 我的 API Key」</a> 查看或吊销。
          </div>
          ${isPending ? `
            <div class="field" style="margin-bottom:14px">
              <label>API Key 备注名称（方便后续在「账号设置」识别与吊销）</label>
              <input type="text" id="agent-auth-key-name" value="${esc(defaultKeyName)}" maxlength="80">
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
              <button type="button" class="btn btn-primary" id="agent-auth-approve">批准授权并签发 API Key</button>
              <button type="button" class="btn" id="agent-auth-reject">拒绝请求</button>
              <a href="/admin?tab=bangumi" data-nav class="btn">返回管理后台</a>
            </div>
          ` : `
            <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
              <a href="/account" data-nav class="btn btn-primary">查看 / 管理 API Key</a>
              <a href="/admin?tab=bangumi" data-nav class="btn">返回元数据刮削</a>
            </div>
          `}
          <div id="agent-auth-result" style="margin-top:14px"></div>
        </div>
      `;

      if (isPending) {
        const approveBtn = document.getElementById('agent-auth-approve');
        const rejectBtn = document.getElementById('agent-auth-reject');
        const resultBox = document.getElementById('agent-auth-result');
        approveBtn.onclick = async () => {
          approveBtn.disabled = true;
          rejectBtn.disabled = true;
          const keyName = (document.getElementById('agent-auth-key-name')?.value || '').trim() || defaultKeyName;
          try {
            const res = await api(`/admin/api/agent/auth-requests/${encodeURIComponent(requestID)}/approve`, {
              method: 'POST',
              body: { keyName },
            });
            toast('已批准授权并签发 API Key');
            const stBadge = document.getElementById('agent-auth-status-badge');
            if (stBadge) {
              stBadge.className = 'badge badge-success';
              stBadge.textContent = '已批准（等待 Agent 领取）';
            }
            if (resultBox) {
              resultBox.innerHTML = `
                <div style="padding:12px 14px;border-radius:10px;background:var(--success-soft);border:1px solid var(--success)">
                  <div style="font-size:13px;font-weight:700;color:var(--success);margin-bottom:6px">✅ 授权已批准！支持自动轮询的 AI Agent 正在自动领取密钥并开始匹配。</div>
                  <div style="font-size:12px;color:var(--text-secondary);margin-bottom:8px">如果你的 Agent 处于纯网页对话环境不支持自动轮询，也可点击下方按钮手动复制密钥发回对话（此完整密钥仅显示一次）：</div>
                  <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
                    <code class="code-box" style="flex:1;min-width:200px;margin:0;user-select:all">${esc(res.key)}</code>
                    <button type="button" class="btn btn-sm btn-primary" id="agent-auth-copy-key">复制密钥</button>
                  </div>
                  <div style="margin-top:10px;font-size:12px">
                    <a href="/account" data-nav style="color:var(--accent)">前往「账号设置」查看 / 随时吊销 →</a>
                  </div>
                </div>`;
              const copyBtn = document.getElementById('agent-auth-copy-key');
              if (copyBtn) {
                copyBtn.onclick = async () => {
                  const ok = await copySafe(res.key);
                  toast(ok ? '已复制 API Key' : '请手动选中复制', ok ? 'info' : 'error');
                };
              }
            }
          } catch (err) {
            toast(err.message || '批准失败', 'error');
            approveBtn.disabled = false;
            rejectBtn.disabled = false;
          }
        };
        rejectBtn.onclick = async () => {
          approveBtn.disabled = true;
          rejectBtn.disabled = true;
          try {
            await api(`/admin/api/agent/auth-requests/${encodeURIComponent(requestID)}/reject`, { method: 'POST' });
            toast('已拒绝该授权请求');
            renderAgentAuthPage(requestID);
          } catch (err) {
            toast(err.message || '操作失败', 'error');
            approveBtn.disabled = false;
            rejectBtn.disabled = false;
          }
        };
      }
    } catch (err) {
      content.innerHTML = `
        <div class="card" style="max-width:520px;margin:24px auto;text-align:center">
          <h2 style="margin:0 0 8px">授权请求不可用</h2>
          <p style="font-size:13px;color:var(--text-secondary);margin:0 0 16px">${esc(err.message || '授权请求不存在或已过期，请让 AI Agent 重新发起申请。')}</p>
          <a href="/account" data-nav class="btn btn-primary">前往「账号设置」</a>
          <a href="/admin?tab=bangumi" data-nav class="btn" style="margin-left:8px">返回元数据刮削</a>
        </div>`;
    }
  }

  window.addEventListener('message', (event) => {
    if (event.origin !== location.origin) return;
    const data = event.data;
    if (!data) return;
    if (data.type === 'MANGAALPHA_USERSCRIPT_PAIRED' && data.ok) {
      toast('油猴脚本已自动接收并保存专属 Key');
      const stEl = document.getElementById('bgm-us-status');
      if (stEl) {
        stEl.innerHTML = `<span style="color:var(--success)">✅ 油猴脚本已成功保存服务器地址与专属 Key，现在打开任意 Bangumi 条目页即可生效。</span>`;
      }
      return;
    }
    if (data.type !== 'MANGAALPHA_BGM_OAUTH_DONE') return;
    toast(data.message || (data.ok ? 'Bangumi OAuth 授权成功' : 'Bangumi OAuth 授权失败'), data.ok ? 'ok' : 'error');
    if (location.pathname === '/account' || location.pathname === '/account/') {
      renderAccountPage();
      return;
    }
    const target = state.bgmOAuthRefreshTarget || document.getElementById('admin-tab-body');
    if (target && state.adminTab === 'bangumi') {
      renderAdminBangumi(target);
    }
  });

  const coverRetryDelays = [1500, 2500, 4000];
  const coverRetries = new WeakMap();

  function clearCoverRetry(img, retry) {
    clearTimeout(retry.timer);
    coverRetries.delete(img);
    img.classList.remove('cover-warming');
  }

  function handleCoverEvent({ target: img, type }) {
    if (img.tagName !== 'IMG') return;
    let retry = coverRetries.get(img);
    if (retry && (type === 'load' || retry.src !== img.src || retry.fallback)) {
      clearCoverRetry(img, retry);
      retry = undefined;
    }
    if (type !== 'error' || !img.isConnected || !img.src) return;

    let url;
    try {
      url = new URL(img.src);
    } catch (_) {
      if (retry) clearCoverRetry(img, retry);
      return;
    }
    const owner = url.searchParams.get('u');
    if (owner !== null && owner !== currentUserId()) {
      if (retry) clearCoverRetry(img, retry);
      return;
    }
    if (retry?.timer != null) return;
    if (url.origin !== location.origin || !/^\/api\/v1\/(series|books)\/[^/]+\/thumbnail$/.test(url.pathname) ||
        url.searchParams.get('defer') !== '1') return;

    if (!retry) {
      retry = { src: img.src, attempt: 0, timer: null, fallback: false };
      coverRetries.set(img, retry);
      img.classList.add('cover-warming');
    }
    if (retry.attempt === coverRetryDelays.length) {
      url.searchParams.delete('defer');
      retry.fallback = true;
      img.src = url.href;
      retry.src = img.src;
      return;
    }
    retry.timer = setTimeout(() => {
      retry.timer = null;
      if (!img.isConnected || img.src !== retry.src || (owner !== null && owner !== currentUserId())) {
        clearCoverRetry(img, retry);
        return;
      }
      url.searchParams.set('_r', String(++retry.attempt));
      img.src = url.href;
      retry.src = img.src;
    }, coverRetryDelays[retry.attempt]);
  }

  document.addEventListener('error', handleCoverEvent, true);
  document.addEventListener('load', handleCoverEvent, true);

  // --- Reader Return Silent Refresh ---

  let readerReturnSeq = 0;
  let readerReturnRecheckTimer = null;

  function isAccessRevokedError(err) {
    return Boolean(err && (err.status === 403 || err.status === 404 ||
      err.code === 'FORBIDDEN' || err.code === 'NOT_FOUND'));
  }

  function libraryIdSetChanged(previous, next) {
    const prev = Array.isArray(previous)
      ? previous.map((lib) => String(lib && lib.id)).sort() : [];
    const curr = Array.isArray(next)
      ? next.map((lib) => String(lib && lib.id)).sort() : [];
    if (prev.length !== curr.length) return true;
    return curr.some((id, index) => id !== prev[index]);
  }

  const PENDING_PROGRESS_PREFIX = 'fk115_reader_pending_progress_v1:';
  const PENDING_WRITER_PREFIX = 'fk115_reader_progress_writer_v1:';
  const PENDING_MAX = 50;
  const PENDING_GRACE_MS = 500;
  const pendingInFlight = new Map();
  let pendingGraceTimer = null;

  function pendingProgressStorageKey(uid) {
    return uid ? `${PENDING_PROGRESS_PREFIX}${encodeURIComponent(String(uid))}` : '';
  }

  function isValidPendingRecord(r, bid) {
    return Boolean(
      r && typeof r === 'object' && !Array.isArray(r) &&
      typeof r.bookId === 'string' && r.bookId && (bid === undefined || r.bookId === bid) &&
      typeof r.seriesId === 'string' && typeof r.writerId === 'string' && /^[a-f0-9]{32}$/i.test(r.writerId) &&
      Number.isSafeInteger(r.sequence) && r.sequence > 0 && typeof r.completed === 'boolean' &&
      (r.deleted ? r.page === 0 : (Number.isSafeInteger(r.page) && r.page > 0)),
    );
  }

  function writePendingProgressMap(uid, map) {
    const key = pendingProgressStorageKey(uid);
    if (!key || typeof localStorage === 'undefined') return;
    const entries = Object.entries(map || {}).filter(([bid, r]) => isValidPendingRecord(r, bid));
    try {
      if (!entries.length) {
        if (typeof localStorage.removeItem === 'function') localStorage.removeItem(key);
        else localStorage.setItem?.(key, '{}');
        return;
      }
      if (entries.length > PENDING_MAX) {
        entries.sort(([, a], [, b]) => (Number(b.updatedAt || 0) - Number(a.updatedAt || 0)) || (b.sequence - a.sequence));
        entries.length = PENDING_MAX;
      }
      localStorage.setItem?.(key, JSON.stringify(Object.fromEntries(entries)));
    } catch (_) {}
  }

  function readPendingProgressMap(uid = currentUserId()) {
    const key = pendingProgressStorageKey(uid);
    if (!key) return {};
    const out = {};
    try {
      const parsed = typeof localStorage !== 'undefined' ? JSON.parse(localStorage.getItem?.(key) || 'null') : null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [bid, r] of Object.entries(parsed)) {
          if (isValidPendingRecord(r, bid)) out[bid] = { ...r, writerId: r.writerId.toLowerCase() };
        }
      }
    } catch (_) {}
    if (typeof sessionStorage !== 'undefined') {
      const pfx = `${key}:`;
      try {
        const keys = typeof sessionStorage.key === 'function'
          ? Array.from({ length: sessionStorage.length || 0 }, (_, i) => sessionStorage.key(i))
          : Object.keys(sessionStorage);
        let migrated = false;
        let writer = '';
        for (const k of keys) {
          if (!k || !k.startsWith(pfx)) continue;
          try {
            const leg = JSON.parse(sessionStorage.getItem(k) || 'null');
            const bookId = decodeURIComponent(k.slice(pfx.length));
            const p = leg?.payload;
            if (bookId && Number.isSafeInteger(leg?.sequence) && leg.sequence > 0 &&
              (p === null || (p && Number.isSafeInteger(p.page) && p.page > 0 && typeof p.completed === 'boolean'))) {
              if (!writer) {
                const swRaw = sessionStorage.getItem?.(`${PENDING_WRITER_PREFIX}${encodeURIComponent(String(uid))}`) || '';
                let parsedWriter = '';
                if (/^[a-f0-9]{32}$/i.test(swRaw)) {
                  parsedWriter = swRaw;
                } else if (swRaw) {
                  try {
                    const swObj = JSON.parse(swRaw);
                    if (typeof swObj?.id === 'string' && /^[a-f0-9]{32}$/i.test(swObj.id)) parsedWriter = swObj.id;
                  } catch (_) {}
                }
                writer = (parsedWriter || Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('')).toLowerCase();
              }
              if (!out[bookId] || out[bookId].sequence < leg.sequence) {
                out[bookId] = {
                  bookId,
                  seriesId: '',
                  page: p ? p.page : 0,
                  totalPages: 0,
                  completed: Boolean(p?.completed),
                  writerId: writer,
                  sequence: leg.sequence,
                  updatedAt: Number(leg.updatedAt) || Date.now(),
                  ...(p === null ? { deleted: true } : {}),
                };
                migrated = true;
              }
            }
          } catch (_) {}
          sessionStorage.removeItem?.(k);
        }
        if (migrated) writePendingProgressMap(uid, out);
      } catch (_) {}
    }
    return out;
  }

  function serverProgressMatchesPending(rp, p) {
    if (!p) return true;
    if (p.deleted) return !rp || (!rp.completed && !(Number(rp.page) > 0));
    return Boolean(rp && Number(rp.page || 0) === p.page && Boolean(rp.completed) === p.completed);
  }

  function mergePendingBookProgress(book, uid = currentUserId()) {
    if (!book?.id) return book;
    const p = readPendingProgressMap(uid)[String(book.id)];
    if (!p || serverProgressMatchesPending(book.readProgress, p)) return book;
    if (p.deleted) return { ...book, readProgress: null, _pendingSync: true };
    const totalPages = Number(book.media?.pagesCount || p.totalPages || 0);
    return {
      ...book,
      ...(totalPages > 0 && !book.media?.pagesCount ? { media: { ...(book.media || {}), pagesCount: totalPages } } : {}),
      readProgress: {
        ...(book.readProgress || {}),
        page: p.page,
        completed: p.completed,
        readDate: new Date(Number(p.updatedAt) || Date.now()).toISOString(),
      },
      _pendingSync: true,
    };
  }

  function pendingSeriesCardOverlay(s, uid = currentUserId()) {
    if (!s?.id) return null;
    const list = Object.values(readPendingProgressMap(uid)).filter((r) => r?.seriesId === String(s.id));
    if (!list.length) return null;
    const total = Number(s.booksCount || 0);
    let read = Number(s.booksReadCount || 0);
    let unread = Number(s.booksUnreadCount || 0);
    if (total === 1) {
      list.sort((a, b) => (Number(b.updatedAt || 0) - Number(a.updatedAt || 0)) || (b.sequence - a.sequence));
      read = (!list[0].deleted && list[0].completed) ? 1 : 0;
      unread = 1 - read;
    } else if (total > 1) {
      const done = list.filter((r) => !r.deleted && r.completed).length;
      if (done > 0 && read < done) {
        read = Math.min(total, done);
        unread = Math.max(0, total - read);
      }
    }
    return { unread, read, hasPending: true };
  }

  function mergePendingSeriesDetailTarget(seriesID, books, rawBooks, startTarget, readBooksCount, booksTotal, hasMoreBooks) {
    if (!Array.isArray(books) || !books.some((b) => b?._pendingSync)) return { startTarget, readBooksCount };
    const pMap = readPendingProgressMap(currentUserId());
    let delta = 0;
    for (let i = 0; i < books.length; i += 1) {
      if (Boolean(books[i]?.readProgress?.completed) !== Boolean(rawBooks[i]?.readProgress?.completed)) {
        delta += books[i]?.readProgress?.completed ? 1 : -1;
      }
    }
    const nextRead = !hasMoreBooks
      ? books.filter((b) => b?.readProgress?.completed).length
      : Math.max(0, Math.min(Number(booksTotal || books.length), Number(readBooksCount || 0) + delta));
    const pendingBooks = books.filter((b) => b?._pendingSync && pMap[String(b.id)])
      .sort((a, b) => (Number(pMap[String(b.id)].updatedAt || 0) - Number(pMap[String(a.id)].updatedAt || 0)) || (pMap[String(b.id)].sequence - pMap[String(a.id)].sequence));
    if (!pendingBooks.length) return { startTarget, readBooksCount: nextRead };
    const latest = pendingBooks[0];
    const rec = pMap[String(latest.id)];
    const label = (b) => b.metadata?.title || b.name || '';
    const inProg = (!rec.deleted && latest.readProgress && !latest.readProgress.completed && Number(latest.readProgress.page) > 0)
      ? latest
      : books.find((b) => b?.readProgress && !b.readProgress.completed && Number(b.readProgress.page) > 0);
    let nextTarget = startTarget;
    if (inProg) {
      nextTarget = { bookId: inProg.id, bookName: label(inProg), page: Number(inProg.readProgress.page), completed: false, inProgress: true };
    } else {
      const nextUnread = books.slice(Math.max(0, books.indexOf(latest))).find((b) => b && !b.readProgress?.completed)
        || books.find((b) => b && !b.readProgress?.completed);
      if (nextUnread) {
        nextTarget = { bookId: nextUnread.id, bookName: label(nextUnread), page: 1, completed: false, inProgress: false };
      } else if (books.length && !hasMoreBooks) {
        nextTarget = { bookId: books[0].id, bookName: label(books[0]), page: 1, completed: true, inProgress: false };
      }
    }
    return { startTarget: nextTarget, readBooksCount: nextRead };
  }

  function syncPendingProgressBadgesInDom(uid = currentUserId()) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const pMap = uid ? readPendingProgressMap(uid) : {};
    const pSeries = new Set(Object.values(pMap).map((r) => r?.seriesId).filter(Boolean));
    const drop = (el) => (el.parentNode?.removeChild ? el.parentNode.removeChild(el) : el.remove?.());
    document.querySelectorAll('[data-pending-sync-book]').forEach((el) => {
      const bid = el.getAttribute?.('data-pending-sync-book');
      if (!bid || !pMap[bid]) drop(el);
    });
    document.querySelectorAll('[data-pending-sync-series]').forEach((el) => {
      const sid = el.getAttribute?.('data-pending-sync-series');
      if (!sid || !pSeries.has(sid)) drop(el);
    });
  }

  function clearPendingProgress(uid, { bookIds = [], seriesId = '' } = {}) {
    const id = uid ? String(uid) : currentUserId();
    if (!id) return;
    const bSet = new Set(bookIds.map((x) => String(x || '')).filter(Boolean));
    const map = readPendingProgressMap(id);
    let changed = false;
    for (const [bid, rec] of Object.entries(map)) {
      if (bSet.has(bid) || (seriesId && rec?.seriesId === String(seriesId))) {
        delete map[bid];
        changed = true;
      }
    }
    if (changed) writePendingProgressMap(id, map);
    if (typeof sessionStorage !== 'undefined' && typeof sessionStorage.removeItem === 'function') {
      const pfx = `${pendingProgressStorageKey(id)}:`;
      bSet.forEach((bid) => {
        try { sessionStorage.removeItem(pfx + encodeURIComponent(bid)); } catch (_) {}
      });
    }
    syncPendingProgressBadgesInDom(id);
  }

  function clearPendingProgressForBook(uid, bookId) { clearPendingProgress(uid, { bookIds: [bookId] }); }
  function clearPendingProgressForBooks(uid, bookIds) { clearPendingProgress(uid, { bookIds }); }
  function clearPendingProgressForSeries(uid, seriesId, bookIds = []) { clearPendingProgress(uid, { bookIds, seriesId }); }

  function removePendingIfUnchanged(uid, bookId, writerId, sequence) {
    const map = readPendingProgressMap(uid);
    const cur = map[bookId];
    if (!cur || cur.writerId !== String(writerId || '').toLowerCase() || cur.sequence > Number(sequence || 0)) return false;
    delete map[bookId];
    writePendingProgressMap(uid, map);
    syncPendingProgressBadgesInDom(uid);
    return true;
  }

  async function replayPendingProgressQueue({ immediate = false } = {}) {
    const uid = currentUserId();
    if (!uid || !state?.auth?.authenticated) return 0;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return 0;
    const recs = Object.values(readPendingProgressMap(uid))
      .filter((r) => r?.bookId)
      .sort((a, b) => (Number(a.updatedAt || 0) - Number(b.updatedAt || 0)) || (a.sequence - b.sequence));
    if (!recs.length) return 0;
    const now = Date.now();
    let minDelay = 0;
    const ready = recs.filter((r) => {
      const age = Number(r.updatedAt) > 0 ? now - Number(r.updatedAt) : PENDING_GRACE_MS;
      if (!immediate && age >= 0 && age < PENDING_GRACE_MS) {
        const w = PENDING_GRACE_MS - age;
        if (!minDelay || w < minDelay) minDelay = w;
        return false;
      }
      return true;
    });
    if (minDelay > 0 && typeof setTimeout === 'function') {
      if (pendingGraceTimer !== null && typeof clearTimeout === 'function') clearTimeout(pendingGraceTimer);
      pendingGraceTimer = setTimeout(() => {
        pendingGraceTimer = null;
        if (currentUserId() === uid) void replayPendingProgressQueue({ immediate: true });
      }, minDelay);
    }
    let synced = 0;
    let lastRec = null;
    for (const r of ready) {
      if (currentUserId() !== uid || !state.auth?.authenticated) break;
      const key = `${uid}:${r.bookId}`;
      if (pendingInFlight.get(key)) {
        await pendingInFlight.get(key);
        continue;
      }
      const job = (async () => {
        const headers = { 'X-FK115-User-Id': uid, 'X-FK115-Progress-Order': `${r.writerId}:${r.sequence}` };
        try {
          await api(`/api/v1/books/${encodeURIComponent(r.bookId)}/read-progress`, r.deleted
            ? { method: 'DELETE', headers }
            : { method: 'PATCH', body: { page: r.page, completed: Boolean(r.completed) }, headers });
          if (currentUserId() === uid) {
            removePendingIfUnchanged(uid, r.bookId, r.writerId, r.sequence);
            synced += 1;
            lastRec = r;
          }
        } catch (err) {
          if (err?.status === 404 || err?.status === 400) removePendingIfUnchanged(uid, r.bookId, r.writerId, r.sequence);
          else if (err?.status === 401 || err?.status === 403 || err?.recovered) throw err;
        }
      })();
      const settled = job.finally(() => {
        if (pendingInFlight.get(key) === settled) pendingInFlight.delete(key);
      });
      pendingInFlight.set(key, settled);
      try {
        await settled;
      } catch (_) {
        break;
      }
    }
    if (synced > 0 && currentUserId() === uid && typeof handleReaderReturn === 'function') {
      syncPendingProgressBadgesInDom(uid);
      if (lastRec) void handleReaderReturn({ userId: uid, seriesId: lastRec.seriesId || '', bookId: lastRec.bookId || '' }, { skipReplay: true });
    }
    return synced;
  }

  function patchSeriesCardProgress(cardEl, seriesObj) {
    if (!cardEl || !seriesObj) return;
    const thumb = cardEl.querySelector('.poster-thumb');
    if (!thumb) return;
    const removeEl = (el) => {
      if (!el) return;
      if (el.parentNode && typeof el.parentNode.removeChild === 'function') {
        el.parentNode.removeChild(el);
      } else if (typeof el.remove === 'function') {
        el.remove();
      }
    };
    const pendingOverlay = pendingSeriesCardOverlay(seriesObj);
    const unread = pendingOverlay ? pendingOverlay.unread : Number(seriesObj.booksUnreadCount || 0);
    const total = Number(seriesObj.booksCount || 0);
    const read = pendingOverlay ? pendingOverlay.read : Number(seriesObj.booksReadCount || 0);
    const hasPendingSync = Boolean(pendingOverlay && pendingOverlay.hasPending);
    const pct = total > 0 ? Math.min(100, Math.round((read / total) * 100)) : 0;

    let unreadBadge = thumb.querySelector('.poster-badge-top-right');
    if (unread > 0) {
      if (!unreadBadge) {
        unreadBadge = document.createElement('span');
        unreadBadge.className = 'poster-badge-top-right';
        thumb.appendChild(unreadBadge);
      }
      unreadBadge.textContent = String(unread);
      unreadBadge.setAttribute('title', `${unread} 册未读`);
    } else if (unreadBadge) {
      removeEl(unreadBadge);
    }

    let pendingBadge = thumb.querySelector('.poster-badge-bottom-right');
    if (hasPendingSync && typeof document !== 'undefined' && typeof document.createElement === 'function') {
      if (!pendingBadge) {
        pendingBadge = document.createElement('span');
        pendingBadge.className = 'poster-badge-bottom-right';
        pendingBadge.setAttribute('data-pending-sync-series', String(seriesObj.id || ''));
        pendingBadge.textContent = '待同步';
        thumb.appendChild(pendingBadge);
      }
    } else if (pendingBadge) {
      removeEl(pendingBadge);
    }

    let progressBar = thumb.querySelector('.poster-progress-bar');
    if (read > 0) {
      if (!progressBar) {
        progressBar = document.createElement('div');
        progressBar.className = 'poster-progress-bar';
        const fill = document.createElement('span');
        progressBar.appendChild(fill);
        thumb.appendChild(progressBar);
      }
      progressBar.setAttribute('title', `已读 ${read} / ${total} 册`);
      let fill = progressBar.querySelector('span');
      if (!fill) {
        fill = document.createElement('span');
        progressBar.appendChild(fill);
      }
      fill.style.width = `${pct}%`;
    } else if (progressBar) {
      removeEl(progressBar);
    }
  }

  function applyOptimisticOneShotProgress(detail) {
    const hero = document.querySelector('.detail-hero[data-oneshot-detail="1"]');
    if (!hero) return;
    const bookId = hero.getAttribute('data-oneshot-book-id') || '';
    const entries = Array.isArray(detail?.progress) ? detail.progress : [];
    const entry = entries.find((p) => p && String(p.bookId) === bookId)
      || (detail && String(detail.bookId || '') === bookId ? { bookId, page: Number(detail.page || 0), total: Number(detail.total || 0) } : null);
    if (!entry || !(Number(entry.page) > 0)) return;
    const page = Number(entry.page);
    const total = Number(entry.total || 0);
    const completed = entry.completed ?? (total > 0 && page >= total);
    const link = hero.querySelector('[data-oneshot-read-link]');
    if (link) {
      const label = completed ? '重新阅读' : `继续阅读（第 ${page} 页）`;
      link.setAttribute('title', label);
      link.innerHTML = `<span class="btn-part-fixed">▶\u00a0${esc(label)}</span>`;
      const href = link.getAttribute('href') || '';
      if (href) {
        link.setAttribute('href', href.replace(/([?&])page=\d+/, `$1page=${completed ? 1 : page}`));
      }
    }
    const badge = hero.querySelector('[data-oneshot-read-badge]');
    if (badge) {
      badge.className = completed ? 'badge badge-success' : 'badge badge-accent';
      badge.textContent = completed ? '已读完' : `阅读中 · 第 ${page}${total > 0 ? ` / ${total}` : ''} 页`;
    }
  }

  async function handleReaderReturn(detail, { failOnAccessError = false, timeoutMs = 0, skipReplay = false } = {}) {
    const uid = currentUserId();
    if (!uid) return;
    const payload = detail && typeof detail === 'object' ? detail : {};
    if (payload.userId && String(payload.userId) !== uid) return;
    if (!skipReplay && typeof replayPendingProgressQueue === 'function') {
      void replayPendingProgressQueue();
    }

    const rrSeq = ++readerReturnSeq;
    const seq = routeSeq;
    const pathname = location.pathname;
    const isStillCurrent = () => rrSeq === readerReturnSeq && seq === routeSeq && currentUserId() === uid && location.pathname === pathname;
    const explicitTimeoutMs = Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : (failOnAccessError && typeof AbortController === 'function'
        ? (typeof resolveAuthTimeoutMs === 'function' ? resolveAuthTimeoutMs() : 8000)
        : 0);
    const timeoutController = explicitTimeoutMs > 0 && typeof AbortController === 'function' ? new AbortController() : null;
    const opts = timeoutController
      ? { headers: { 'X-FK115-User-Id': uid }, signal: timeoutController.signal }
      : { headers: { 'X-FK115-User-Id': uid } };
    const prevScrollX = typeof window !== 'undefined' && typeof window.scrollX === 'number' ? window.scrollX : 0;
    const prevScrollY = typeof window !== 'undefined' && typeof window.scrollY === 'number' ? window.scrollY : 0;
    const restoreScroll = () => {
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo(prevScrollX, prevScrollY);
      }
    };
    const findSeriesCards = (sid) => {
      if (!sid) return [];
      return Array.from(document.querySelectorAll('[data-series-id]'))
        .filter((el) => el.getAttribute('data-series-id') === sid);
    };
    const resolveTargetSeriesId = async () => {
      if (payload.seriesId) return String(payload.seriesId);
      const bookId = payload.bookId || (Array.isArray(payload.progress) && payload.progress[0]?.bookId) || '';
      if (!bookId) return '';
      try {
        const book = await api(`/api/v1/books/${encodeURIComponent(bookId)}`, opts);
        return book && book.seriesId ? String(book.seriesId) : '';
      } catch (err) {
        if (failOnAccessError || isAccessRevokedError(err)) throw err;
        return '';
      }
    };
    const silentOpts = failOnAccessError
      ? { silent: true, ...(timeoutController ? { signal: timeoutController.signal } : {}), throwOnAccessError: true, throwOnError: true }
      : { silent: true, throwOnAccessError: true };
    let failedClosed = false;
    const scheduleSyncRecheck = () => {
      if (payload.syncPending !== true) return;
      if (readerReturnRecheckTimer !== null) clearTimeout(readerReturnRecheckTimer);
      const expectedSeq = routeSeq;
      const expectedPath = location.pathname;
      const expectedSearch = location.search;
      const expectedUid = currentUserId();
      readerReturnRecheckTimer = setTimeout(() => {
        readerReturnRecheckTimer = null;
        if (routeSeq !== expectedSeq || currentUserId() !== expectedUid) return;
        if (location.pathname !== expectedPath || location.search !== expectedSearch) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        void handleReaderReturn({ ...payload, syncPending: false }, { failOnAccessError });
      }, 450);
    };

    const runReaderReturnTasks = async () => {
      // 1. Home (/): silently refresh Continue Reading + matching poster cards without resetting scroll
      if (pathname === '/' || pathname === '') {
        if (failOnAccessError) {
          const libs = await api('/api/v1/libraries', opts);
          if (!isStillCurrent()) return;
          if (libraryIdSetChanged(state.libraries, libs)) {
            await renderHome();
            return;
          }
          state.libraries = Array.isArray(libs) ? libs : [];
        }
        const tasks = [];
        const continueSize = displayPref('homeContinueSize');
        const contEl = document.getElementById('home-continue');
        if (continueSize > 0 && contEl) {
          const fetchSize = typeof homeContinueFetchSize === 'function' ? homeContinueFetchSize(continueSize) : continueSize;
          tasks.push(
            api(`/admin/api/bookshelf/continue-reading?size=${fetchSize}&merge_bangumi=${mergedWorks() ? '1' : '0'}`, opts)
              .then((res) => {
                if (!isStillCurrent()) return;
                const slot = document.getElementById('home-continue');
                if (slot) {
                  slot.innerHTML = renderHomeContinueHTML(res, continueSize);
                  if (typeof syncHomeSlotGrid === 'function') syncHomeSlotGrid(slot, seq);
                }
              })
              .catch((err) => {
                if (failOnAccessError) throw err;
              }),
          );
        }
        tasks.push(
          resolveTargetSeriesId().then(async (targetSid) => {
            if (!targetSid || !isStillCurrent()) return;
            const cards = findSeriesCards(targetSid);
            if (cards.length === 0) return;
            const updatedSeries = await api(`/api/v1/series/${encodeURIComponent(targetSid)}`, opts);
            if (!isStillCurrent() || !updatedSeries) return;
            findSeriesCards(targetSid).forEach((card) => patchSeriesCardProgress(card, updatedSeries));
          }).catch((err) => {
            if (failOnAccessError || isAccessRevokedError(err)) throw err;
          }),
        );
        await Promise.all(tasks);
        if (isStillCurrent()) restoreScroll();
        return;
      }

      // 2. Series / One-Shot Detail (/series/:id): silent in-place refresh keeping scroll & list state
      const seriesMatch = pathname.match(/^\/series\/([^/]+)$/);
      if (seriesMatch) {
        const currentSeriesID = decodeURIComponent(seriesMatch[1]);
        const expectedReqSeq = (state.seriesDetailReqSeq || 0) + 1;
        const refreshed = await renderSeriesDetail(currentSeriesID, silentOpts);
        if (!refreshed && isStillCurrent() && state.seriesDetailReqSeq === expectedReqSeq && !failOnAccessError) {
          applyOptimisticOneShotProgress(payload);
          restoreScroll();
        }
        return;
      }

      // 3. Book Detail (/book/:id or /books/:id): silent in-place refresh keeping scroll
      const bookMatch = pathname.match(/^\/books?\/([^/]+)$/);
      if (bookMatch) {
        const currentBookID = decodeURIComponent(bookMatch[1]);
        await renderBookDetail(currentBookID, silentOpts);
        return;
      }

      // 4. Libraries Browse (/libraries or /libraries/:id): patch matching card(s) or silently refresh filtered grid
      if (pathname === '/libraries' || pathname.startsWith('/libraries/')) {
        const libraryID = pathname.startsWith('/libraries/') ? decodeURIComponent(pathname.slice('/libraries/'.length)) : '';
        const sp = new URLSearchParams(location.search);
        const hasReadStatusFilter = Boolean((sp.get('read_status') || '').trim());
        const targetSid = await resolveTargetSeriesId();
        if (!isStillCurrent()) return;
        if (failOnAccessError) {
          const libs = await api('/api/v1/libraries', opts);
          if (!isStillCurrent()) return;
          const nextLibraries = Array.isArray(libs) ? libs : [];
          if (libraryID && !nextLibraries.some((lib) => String(lib && lib.id) === libraryID)) {
            failedClosed = true;
            clearProtectedDom();
            await route();
            return;
          }
          const changed = libraryIdSetChanged(state.libraries, nextLibraries);
          state.libraries = nextLibraries;
          if (changed || (!targetSid && (pathname === '/libraries' || libraryID))) {
            await renderLibraries(libraryID, silentOpts);
            return;
          }
        }
        const matchedCards = targetSid ? findSeriesCards(targetSid) : [];
        if (!hasReadStatusFilter && matchedCards.length > 0) {
          const updatedSeries = await api(`/api/v1/series/${encodeURIComponent(targetSid)}`, opts);
          if (!isStillCurrent() || !updatedSeries) return;
          findSeriesCards(targetSid).forEach((card) => patchSeriesCardProgress(card, updatedSeries));
          restoreScroll();
          return;
        }
        const grid = document.getElementById('library-cards');
        const hasShelfView = Boolean(grid || (typeof document.querySelector === 'function' && document.querySelector('.shelf-empty-box')));
        if (!hasShelfView || (!hasReadStatusFilter && !mergedWorks())) return;
        const sort = sp.get('sort') || 'lastModifiedDate,desc';
        const isRandomSort = sort.trim().toLowerCase().includes('random');
        const infinite = Boolean(displayPref('shelfInfiniteScroll')) && !isRandomSort;
        if (typeof renderLibraries === 'function') {
          await renderLibraries(libraryID, silentOpts);
          return;
        }
        const rawPage = Math.max(0, parseInt(sp.get('page') || '0', 10) || 0);
        const page = infinite ? 0 : rawPage;
        const size = state.shelfView?.size || displayPref('shelfPageSize');
        const apiParams = new URLSearchParams();
        apiParams.set('page', String(page));
        apiParams.set('size', String(size));
        apiParams.set('sort', sort);
        if (libraryID) apiParams.set('library_id', libraryID);
        if (sp.get('q')) apiParams.set('search', sp.get('q'));
        if (sp.get('read_status')) apiParams.set('read_status', sp.get('read_status'));
        if (sp.get('scrape_status')) apiParams.set('scrape_status', sp.get('scrape_status'));
        if (sp.get('oneshot') !== null && sp.get('oneshot') !== '') apiParams.set('oneshot', sp.get('oneshot'));
        if (sp.get('status')) apiParams.set('status', sp.get('status'));
        if (sp.get('genre')) apiParams.set('genre', sp.get('genre'));
        if (sp.get('tag')) apiParams.set('tag', sp.get('tag'));
        if (sp.get('publisher')) apiParams.set('publisher', sp.get('publisher'));
        if (sp.get('author')) apiParams.set('author', sp.get('author'));
        const seriesPath = mergedWorks() ? '/admin/api/bookshelf/series' : '/api/v1/series';
        if (mergedWorks()) apiParams.set('merge_bangumi', '1');
        const res = await api(`${seriesPath}?${apiParams.toString()}`, opts);
        if (!isStillCurrent()) return;
        const items = (res && res.content) || [];
        const liveGrid = document.getElementById('library-cards');
        if (liveGrid) {
          liveGrid.innerHTML = items.map((item) => seriesCardHTML(item, libraryID)).join('');
        }
        const countChip = document.getElementById('shelf-count');
        if (countChip && res && typeof res.totalElements === 'number') {
          countChip.innerHTML = `共 <strong>${res.totalElements.toLocaleString()}</strong> 部作品`;
        }
        restoreScroll();
        return;
      }

      // 5. Collection Detail (/collections/:id): patch matching series cards in-place
      if (pathname.startsWith('/collections/')) {
        const cid = decodeURIComponent(pathname.slice('/collections/'.length));
        if (failOnAccessError) {
          const seriesPage = await api(`/api/v1/collections/${encodeURIComponent(cid)}/series?unpaged=true`, opts);
          if (!isStillCurrent()) return;
          const visibleIds = new Set(
            ((seriesPage && seriesPage.content) || [])
              .map((item) => (item && item.id != null ? String(item.id) : ''))
              .filter(Boolean),
          );
          const renderedCards = typeof document !== 'undefined' && typeof document.querySelectorAll === 'function'
            ? Array.from(document.querySelectorAll('[data-series-id]'))
            : [];
          const hasStaleCard = renderedCards.some((card) => {
            const sid = card && typeof card.getAttribute === 'function' ? card.getAttribute('data-series-id') : '';
            return Boolean(sid) && !visibleIds.has(sid);
          });
          if (hasStaleCard && typeof renderCollectionDetail === 'function') {
            await renderCollectionDetail(cid, {
              ...(timeoutController ? { signal: timeoutController.signal } : {}),
              throwOnAccessError: true,
              throwOnError: true,
            });
            restoreScroll();
            return;
          }
        }
        const targetSid = await resolveTargetSeriesId();
        if (!targetSid || !isStillCurrent()) return;
        if (findSeriesCards(targetSid).length === 0) return;
        const updatedSeries = await api(`/api/v1/series/${encodeURIComponent(targetSid)}`, opts);
        if (!isStillCurrent() || !updatedSeries) return;
        findSeriesCards(targetSid).forEach((card) => patchSeriesCardProgress(card, updatedSeries));
        restoreScroll();
        return;
      }

      // 6. ReadList Detail (/readlists/:id): silently refresh progress and keep scroll
      const readListMatch = pathname.match(/^\/readlists\/([^/]+)$/);
      if (readListMatch) {
        await renderReadListDetail(decodeURIComponent(readListMatch[1]), silentOpts);
        return;
      }

      // 7. Reading History (/history): silently refresh the timeline and keep scroll
      if (pathname === '/history') {
        await renderHistory(silentOpts);
        return;
      }
    };

    try {
      if (explicitTimeoutMs > 0 && typeof withRequestTimeout === 'function') {
        await withRequestTimeout(runReaderReturnTasks, {
          timeoutMs: explicitTimeoutMs,
          controller: timeoutController,
          code: 'BFCACHE_REFRESH_TIMEOUT',
          message: '连接超时，无法刷新页面内容',
        });
      } else {
        await runReaderReturnTasks();
      }
    } catch (err) {
      if (!isStillCurrent()) return;
      const isSessionRecovery = Boolean(
        err && (
          err.status === 401 ||
          err.recovered ||
          (err.status === 409 && err.code === 'USER_CONTEXT_MISMATCH')
        ),
      );
      if (isSessionRecovery) return;
      if (isAccessRevokedError(err)) {
        failedClosed = true;
        clearProtectedDom();
        await route();
        return;
      }
      if (failOnAccessError) {
        failedClosed = true;
        clearProtectedDom();
        renderBfcacheVisibilityRetry(err, explicitTimeoutMs);
        return;
      }
      // Silent refresh must never disrupt reading flow with error toasts.
    } finally {
      if (!failedClosed && isStillCurrent()) scheduleSyncRecheck();
    }
  }

  function consumeWebReaderReturnHint(expectedUserId) {
    try {
      const raw = sessionStorage.getItem('fk115_web_reader_return_v1');
      if (!raw) return null;
      sessionStorage.removeItem('fk115_web_reader_return_v1');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      const ts = Number(parsed.ts);
      if (!Number.isFinite(ts) || Date.now() - ts > 10 * 60 * 1000) return null;
      if (String(parsed.userId || '') !== String(expectedUserId || '')) return null;
      if (parsed.entryPathname !== undefined &&
          (typeof parsed.entryPathname !== 'string' || (parsed.entryPathname && !parsed.entryPathname.startsWith('/')))) {
        return null;
      }
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function maskApp() {
    const appEl = typeof document !== 'undefined' ? document.getElementById('app') : null;
    if (!appEl) return;
    if (appEl.style) appEl.style.visibility = 'hidden';
    if (typeof appEl.setAttribute === 'function') appEl.setAttribute('inert', '');
  }

  function unmaskApp() {
    const appEl = typeof document !== 'undefined' ? document.getElementById('app') : null;
    if (!appEl) return;
    if (appEl.style) appEl.style.visibility = '';
    if (typeof appEl.removeAttribute === 'function') appEl.removeAttribute('inert');
  }

  function clearProtectedDom() {
    try {
      const modalRoot = typeof document !== 'undefined' ? document.getElementById('modal-root') : null;
      if (modalRoot && modalRoot.firstElementChild && typeof closeModal === 'function') closeModal();
    } catch (_) { /* modal teardown must never block the fail-closed path */ }
    if (typeof closeConfirmModal === 'function') {
      try { closeConfirmModal(false); } catch (_) { /* ignore */ }
    }
    if (typeof stopPolling === 'function') {
      try { stopPolling(); } catch (_) { /* ignore */ }
    }
    if (typeof teardownShelfObserver === 'function') {
      try { teardownShelfObserver(); } catch (_) { /* ignore */ }
    }
    if (typeof teardownHomeGridObserver === 'function') {
      try { teardownHomeGridObserver(); } catch (_) { /* ignore */ }
    }
    state.seriesBooks = null;
    state.libraries = [];
    state.taxonomies = { loaded: false, genres: [], tags: [], publishers: [] };
    state.historyView = null;
    state.shelfView = null;
    if (typeof resetDisplayPrefs === 'function') {
      try { resetDisplayPrefs(); } catch (_) { /* ignore */ }
    }
    const appEl = typeof document !== 'undefined' ? document.getElementById('app') : null;
    if (appEl) {
      appEl.innerHTML = '';
      if (appEl.style) appEl.style.visibility = '';
      if (typeof appEl.removeAttribute === 'function') appEl.removeAttribute('inert');
    }
    if (typeof document !== 'undefined') document.title = 'MangaAlpha';
  }

  let bfcacheMaskSeq = 0;

  function resolveAuthTimeoutMs(overrideMs) {
    if (Number(overrideMs) > 0) return Number(overrideMs);
    if (typeof state !== 'undefined' && state && Number(state.authTimeoutMs) > 0) {
      return Number(state.authTimeoutMs);
    }
    return 8000;
  }

  function createTimeoutError(code = 'REQUEST_TIMEOUT', message = '连接超时，请稍后重试') {
    const err = new Error(message || '连接超时，请稍后重试');
    err.code = code || 'REQUEST_TIMEOUT';
    err.isTimeout = true;
    return err;
  }

  async function withRequestTimeout(taskOrFn, {
    timeoutMs = 8000,
    controller = null,
    code = 'REQUEST_TIMEOUT',
    message = '连接超时，请稍后重试',
  } = {}) {
    const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
    const activeController = controller || (ms > 0 && typeof AbortController === 'function' ? new AbortController() : null);
    const signal = activeController ? activeController.signal : undefined;
    const runTask = () => {
      try {
        return Promise.resolve(typeof taskOrFn === 'function' ? taskOrFn(signal) : taskOrFn);
      } catch (err) {
        return Promise.reject(err);
      }
    };
    if (ms <= 0 || typeof setTimeout !== 'function') {
      return runTask();
    }
    let timer = null;
    let timedOut = false;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const timeoutErr = createTimeoutError(code, message);
        if (activeController && typeof activeController.abort === 'function') {
          try { activeController.abort(); } catch (_) { /* ignore */ }
        }
        reject(timeoutErr);
      }, ms);
    });
    const taskPromise = runTask().catch((err) => {
      if (timedOut) {
        throw createTimeoutError(code, message);
      }
      throw err;
    });
    try {
      return await Promise.race([taskPromise, timeoutPromise]);
    } finally {
      if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
    }
  }

  function unauthAuthState(claimed, recovered) {
    return {
      claimed: Boolean(claimed),
      authenticated: false,
      userId: '',
      username: '',
      isAdmin: false,
      allowNsfw: false,
      showNsfw: false,
      ...(recovered ? { recoveredUnauthorized: true } : {}),
    };
  }

  function isAdminAuth(auth) {
    return Boolean(auth && (auth.isAdmin === true || auth.role === 'admin'));
  }

  function isReaderReturnCoveredPath(pathname) {
    const p = String(pathname || '/');
    return p === '/' || p === '' || p === '/libraries' || p.startsWith('/libraries/') ||
      /^\/(series|collections|readlists)\/[^/]+$/.test(p) || /^\/books?\/[^/]+$/.test(p) || p === '/history';
  }

  function renderRetryActionsLock(retryBtn, run) {
    if (!retryBtn) return;
    let busy = false;
    retryBtn.disabled = false;
    retryBtn.textContent = '重试';
    retryBtn.onclick = () => {
      if (busy || retryBtn.disabled) return;
      busy = true;
      retryBtn.disabled = true;
      retryBtn.textContent = '重试中…';
      return Promise.resolve(run()).finally(() => {
        busy = false;
        if (retryBtn.isConnected !== false) {
          retryBtn.disabled = false;
          retryBtn.textContent = '重试';
        }
      });
    };
  }

  async function fetchBfcacheAuthStatus(authTimeoutMs) {
    const hasExplicit = Number(authTimeoutMs) > 0 || (typeof state !== 'undefined' && Number(state?.authTimeoutMs) > 0);
    const ms = hasExplicit ? resolveAuthTimeoutMs(authTimeoutMs) : (typeof AbortController === 'function' ? resolveAuthTimeoutMs() : 0);
    if (ms <= 0) return api('/admin/api/auth/status', { allow401: true });
    return withRequestTimeout(
      (signal) => api('/admin/api/auth/status', signal ? { allow401: true, signal } : { allow401: true }),
      { timeoutMs: ms, code: 'AUTH_STATUS_TIMEOUT', message: '登录状态复核超时，请稍后重试。' },
    );
  }

  function renderBfcacheVisibilityRetry(err, authTimeoutMs) {
    const isTimeout = Boolean(err && (err.isTimeout || err.code === 'BFCACHE_REFRESH_TIMEOUT' || err.code === 'REQUEST_TIMEOUT'));
    const rawMsg = isTimeout ? '连接超时，请稍后重试' : (err?.message ? String(err.message) : '网络异常');
    const safeMsg = typeof esc === 'function' ? esc(rawMsg) : rawMsg;
    const body = `
      <section class="section">
        <div class="empty-box">
          <p style="margin:0 0 12px">暂时无法验证当前页面的最新内容与访问权限：${safeMsg}</p>
          <div style="display:flex;justify-content:center;flex-wrap:wrap;gap:8px">
            <button type="button" class="btn btn-primary btn-sm" id="btn-bfcache-retry">重试</button>
            <a href="/" data-nav class="btn btn-sm">返回书架首页</a>
          </div>
        </div>
      </section>`;
    if (typeof renderShell === 'function' && state.auth?.authenticated) {
      renderShell('', body);
    } else {
      const appEl = typeof document !== 'undefined' ? document.getElementById('app') : null;
      if (appEl) {
        appEl.innerHTML = `<div class="auth-screen"><div class="auth-card">${body}</div></div>`;
      }
      unmaskApp();
    }
    if (typeof document !== 'undefined') document.title = 'MangaAlpha';
    renderRetryActionsLock(
      typeof document !== 'undefined' ? document.getElementById('btn-bfcache-retry') : null,
      () => (Number(authTimeoutMs) > 0 ? route({ reuseAuth: false, authTimeoutMs }) : route()),
    );
  }

  function redirectUnauthLocation(claimed) {
    if (typeof navigate === 'function' && typeof location !== 'undefined' && location) {
      const target = claimed
        ? (location.pathname !== '/login' ? `/login?redirect=${encodeURIComponent((location.pathname || '/') + (location.search || ''))}` : '/login')
        : '/setup';
      navigate(target, true);
    } else {
      return route();
    }
  }

  function renderBfcacheAuthRetry(err, authTimeoutMs, expectedSeq) {
    const isTimeout = Boolean(err && (err.isTimeout || err.code === 'AUTH_STATUS_TIMEOUT' || err.code === 'REQUEST_TIMEOUT'));
    const msg = isTimeout
      ? '登录状态复核超时，请稍后重试。'
      : '暂时无法验证登录状态，请检查网络或稍后重试。';
    const appEl = typeof document !== 'undefined' ? document.getElementById('app') : null;
    if (appEl) {
      appEl.innerHTML = `
        <div class="auth-screen">
          <div class="auth-card">
            <h2 style="margin:0 0 8px">登录状态复核失败</h2>
            <p style="margin:0 0 16px;color:var(--text-secondary)">${msg}</p>
            <div style="display:flex;flex-wrap:wrap;gap:8px">
              <button type="button" class="btn btn-primary" id="btn-bfcache-retry">重试</button>
              <a href="/" data-nav class="btn">返回首页</a>
              <a href="/login" data-nav class="btn">前往登录</a>
            </div>
          </div>
        </div>`;
    }
    unmaskApp();
    if (typeof document !== 'undefined') document.title = 'MangaAlpha';
    const retryBtn = typeof document !== 'undefined' ? document.getElementById('btn-bfcache-retry') : null;
    if (retryBtn) {
      let busy = false;
      retryBtn.disabled = false;
      retryBtn.textContent = '重试';
      retryBtn.onclick = async () => {
        if (busy || retryBtn.disabled) return;
        busy = true;
        retryBtn.disabled = true;
        retryBtn.textContent = '复核中…';
        try {
          const st = await fetchBfcacheAuthStatus(authTimeoutMs);
          if (expectedSeq !== routeSeq) return;
          if (st && typeof st === 'object') {
            state.auth = st;
            state.authCheckedAt = Date.now();
            if (st.authenticated && typeof bumpCoverVersion === 'function') bumpCoverVersion();
          }
          clearProtectedDom();
          await route({ reuseAuth: true, ...(Number(authTimeoutMs) > 0 ? { authTimeoutMs } : {}) });
        } catch (retryErr) {
          if (expectedSeq !== routeSeq) return;
          state.authCheckedAt = 0;
          const isAuthDenied = Boolean(retryErr && (retryErr.status === 401 || retryErr.status === 403));
          state.auth = unauthAuthState(state.auth?.claimed, isAuthDenied);
          clearProtectedDom();
          if (isAuthDenied) return redirectUnauthLocation(state.auth.claimed);
          renderBfcacheAuthRetry(retryErr, authTimeoutMs, expectedSeq);
        } finally {
          busy = false;
        }
      };
    }
  }

  async function handleBfcacheReturn({ authTimeoutMs } = {}) {
    const effectiveTimeoutMs = Number(authTimeoutMs) > 0 || (typeof state !== 'undefined' && Number(state?.authTimeoutMs) > 0)
      ? resolveAuthTimeoutMs(authTimeoutMs)
      : (typeof AbortController === 'function' ? resolveAuthTimeoutMs() : 0);
    const seq = routeSeq;
    const prevUid = currentUserId();
    const prevAuthObj = state?.auth || {};
    const prevIsAdmin = isAdminAuth(prevAuthObj);
    const prevAllowNsfw = Boolean(prevAuthObj.allowNsfw);
    const prevShowNsfw = Boolean(prevAuthObj.showNsfw);
    const returnHint = prevUid ? consumeWebReaderReturnHint(prevUid) : null;
    state.authCheckedAt = 0;
    if (!prevAuthObj.authenticated) {
      clearProtectedDom();
      await route();
      return;
    }
    const maskToken = ++bfcacheMaskSeq;
    // Synchronously hide the old bfcache DOM until the account and permissions are re-verified.
    maskApp();
    let st;
    try {
      st = await fetchBfcacheAuthStatus(effectiveTimeoutMs);
    } catch (err) {
      if (seq !== routeSeq || maskToken !== bfcacheMaskSeq) {
        if (maskToken === bfcacheMaskSeq) unmaskApp();
        return;
      }
      clearProtectedDom();
      state.authCheckedAt = 0;
      if (err?.status === 401 || err?.status === 403) {
        state.auth = unauthAuthState(prevAuthObj.claimed, true);
        await redirectUnauthLocation(state.auth.claimed);
        return;
      }
      state.auth = unauthAuthState(prevAuthObj.claimed);
      renderBfcacheAuthRetry(err, effectiveTimeoutMs, seq);
      return;
    }
    if (seq !== routeSeq || maskToken !== bfcacheMaskSeq) {
      if (maskToken === bfcacheMaskSeq) unmaskApp();
      return;
    }
    if (!st?.claimed || !st?.authenticated || String(st.userId || '') !== prevUid) {
      state.auth = (st && typeof st === 'object') ? st : unauthAuthState(false);
      if (st?.authenticated && typeof bumpCoverVersion === 'function') bumpCoverVersion();
      clearProtectedDom();
      await route();
      return;
    }
    const permChanged = isAdminAuth(st) !== prevIsAdmin || Boolean(st.allowNsfw) !== prevAllowNsfw || Boolean(st.showNsfw) !== prevShowNsfw;
    const routeUncovered = typeof location !== 'undefined' && typeof location?.pathname === 'string' && !isReaderReturnCoveredPath(location.pathname);
    state.auth = st;
    state.authCheckedAt = Date.now();
    if (permChanged || routeUncovered) {
      if (permChanged && typeof bumpCoverVersion === 'function') bumpCoverVersion();
      clearProtectedDom();
      if (typeof replayPendingProgressQueue === 'function') void replayPendingProgressQueue();
      await route({ reuseAuth: true });
      return;
    }
    try {
      await handleReaderReturn(returnHint || {}, effectiveTimeoutMs > 0 ? { failOnAccessError: true, timeoutMs: effectiveTimeoutMs } : { failOnAccessError: true });
    } finally {
      if (maskToken === bfcacheMaskSeq) unmaskApp();
    }
  }

  let lastVisibilityAuthCheckAt = 0;
  let visibilityAuthCheckInFlight = null;

  async function handleVisibilityAuthCheck({ authTimeoutMs, minIntervalMs = 5000 } = {}) {
    if (typeof document !== 'undefined' && document.visibilityState && document.visibilityState !== 'visible') return;
    const prevAuthObj = state?.auth || {};
    const prevUid = currentUserId();
    if (!prevAuthObj.authenticated || !prevUid) return;
    if (typeof location !== 'undefined' && /^\/(login|setup)\/?$/.test(location?.pathname || '')) return;
    if (visibilityAuthCheckInFlight) return visibilityAuthCheckInFlight;
    const now = Date.now();
    const gap = Number(minIntervalMs) >= 0 ? Number(minIntervalMs) : 5000;
    if (gap > 0 && lastVisibilityAuthCheckAt > 0 && (now - lastVisibilityAuthCheckAt) < gap) return;
    lastVisibilityAuthCheckAt = now;
    const seq = routeSeq;
    const prevIsAdmin = isAdminAuth(prevAuthObj);
    const prevAllowNsfw = Boolean(prevAuthObj.allowNsfw);
    const prevShowNsfw = Boolean(prevAuthObj.showNsfw);
    const runCheck = (async () => {
      let st;
      try {
        st = await fetchBfcacheAuthStatus(authTimeoutMs);
      } catch (err) {
        if (seq !== routeSeq || !err || err.status !== 401) return;
        clearProtectedDom();
        if (err.recovered) return;
        if (typeof recoverUnauthorized === 'function') {
          recoverUnauthorized({ error: err.code || 'UNAUTHORIZED' });
          return;
        }
        state.auth = unauthAuthState(prevAuthObj.claimed);
        await route();
        return;
      }
      if (seq !== routeSeq) return;
      const unauthOrSwitched = !st?.claimed || !st?.authenticated || String(st.userId || '') !== prevUid;
      const downgraded = isAdminAuth(st) !== prevIsAdmin || Boolean(st.allowNsfw) !== prevAllowNsfw || Boolean(st.showNsfw) !== prevShowNsfw;
      if (unauthOrSwitched || downgraded) {
        state.authCheckedAt = unauthOrSwitched ? 0 : Date.now();
        state.auth = (!st?.claimed || !st?.authenticated) ? unauthAuthState(st?.claimed, true) : st;
        if (st?.authenticated && typeof bumpCoverVersion === 'function') bumpCoverVersion();
        clearProtectedDom();
        await route({ reuseAuth: Boolean(st?.authenticated) });
        return;
      }
      state.auth = st;
      state.authCheckedAt = Date.now();
    })();
    visibilityAuthCheckInFlight = runCheck;
    try {
      await runCheck;
    } finally {
      if (visibilityAuthCheckInFlight === runCheck) visibilityAuthCheckInFlight = null;
    }
  }

  if (typeof window !== 'undefined') {
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('mangaalpha:reader-return', (event) => {
        handleReaderReturn(event && event.detail ? event.detail : {});
      });
      window.addEventListener('pageshow', (event) => {
        if (event && event.persisted) {
          void handleBfcacheReturn();
        } else if (typeof replayPendingProgressQueue === 'function') {
          void replayPendingProgressQueue();
        }
      });
    }
    window.__mangaalphaOnReaderReturn = (detail) => handleReaderReturn(detail || {});
  }

  // --- Router ---

  function updateFooterVersion(auth) {
    const el = document.getElementById('site-footer-version');
    const sep = document.getElementById('site-footer-sep');
    if (!el) return;
    const raw = (auth && auth.authenticated && typeof auth.version === 'string') ? auth.version.trim() : '';
    if (!raw) {
      el.hidden = true;
      if (sep) sep.hidden = true;
      el.innerHTML = '';
      el.removeAttribute('href');
      el.removeAttribute('title');
      return;
    }
    const stableMatch = /^v\d+\.\d+\.\d+$/.test(raw);
    const previewMatch = raw.match(/^(v\d+\.\d+\.\d+)-(?:local-)?preview\b/i);
    const verLabel = previewMatch ? `${previewMatch[1]}-preview` : raw;
    const codename = (typeof auth.codename === 'string') ? auth.codename.trim() : '';
    const quote = (typeof auth.codenameQuote === 'string') ? auth.codenameQuote.trim() : '';
    el.innerHTML = `<span class="site-footer-ver-num">${esc(verLabel)}</span>${codename ? `<span class="site-footer-codename">${esc(codename)}</span>` : ''}`;
    let tip = raw;
    if (codename) tip += ` · ${codename}`;
    if (quote) tip += `\n${quote}`;
    el.title = tip;
    el.href = stableMatch
      ? `https://github.com/xJogger/MangaAlpha/releases/tag/${encodeURIComponent(raw)}`
      : 'https://github.com/xJogger/MangaAlpha/releases';
    el.hidden = false;
    if (sep) sep.hidden = false;
  }

  let routeSeq = 0;
  async function route({ reuseAuth = false, scrollTop = false, shelfAnchor = undefined, authTimeoutMs = undefined } = {}) {
    if (shelfAnchor === undefined) {
      try {
        shelfAnchor = (typeof history !== 'undefined' && history.state) ? (history.state.shelfAnchor ?? null) : null;
      } catch (_) {
        shelfAnchor = null;
      }
    }
    const seq = ++routeSeq;
    const maskedApp = typeof document !== 'undefined' ? document.getElementById('app') : null;
    if (maskedApp && ((maskedApp.style && maskedApp.style.visibility === 'hidden') ||
        (typeof maskedApp.hasAttribute === 'function' && maskedApp.hasAttribute('inert')))) {
      if (typeof clearProtectedDom === 'function') {
        clearProtectedDom();
      } else {
        maskedApp.innerHTML = '';
        if (maskedApp.style) maskedApp.style.visibility = '';
        if (typeof maskedApp.removeAttribute === 'function') maskedApp.removeAttribute('inert');
        if (typeof document !== 'undefined') document.title = 'MangaAlpha';
      }
    }
    closeActionMenu();
    if (state.pollFn) stopPolling();
    teardownShelfObserver();
    if (typeof teardownHomeGridObserver === 'function') teardownHomeGridObserver();
    closeConfirmModal(false);
    const prevUserId = (state.auth && state.auth.userId) || '';
    const prevAuthenticated = Boolean(state.auth && state.auth.authenticated);
    const prevShowNsfw = Boolean(state.auth?.showNsfw);
    const p = location.pathname;
    const needsAuth = !reuseAuth || !prevAuthenticated || !state.authCheckedAt ||
      Date.now() - state.authCheckedAt >= 60000 || /^\/(login|setup|account|admin)\/?$/.test(p);
    if (needsAuth) {
      let authErr = null;
      const wasUnauthRecovery = Boolean(state.auth?.recoveredUnauthorized);
      if (state.auth?.recoveredUnauthorized) delete state.auth.recoveredUnauthorized;
      const ms = Number(authTimeoutMs) > 0
        ? Number(authTimeoutMs)
        : (Number(state?.authTimeoutMs) > 0 ? Number(state.authTimeoutMs) : (typeof AbortController === 'function' ? 8000 : 0));
      try {
        let st;
        if (typeof fetchBfcacheAuthStatus === 'function' && ms > 0) {
          st = await fetchBfcacheAuthStatus(ms);
        } else if (ms > 0 && typeof setTimeout === 'function') {
          const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
          let timer = null;
          let timedOut = false;
          const mkTimeout = () => Object.assign(new Error('登录状态复核超时，请稍后重试。'), { code: 'AUTH_STATUS_TIMEOUT', isTimeout: true });
          const tp = new Promise((_, rej) => {
            timer = setTimeout(() => {
              timedOut = true;
              ctrl?.abort?.();
              rej(mkTimeout());
            }, ms);
          });
          const rp = Promise.resolve(api('/admin/api/auth/status', ctrl ? { allow401: true, signal: ctrl.signal } : { allow401: true }))
            .catch((e) => {
              if (timedOut) throw mkTimeout();
              throw e;
            });
          try {
            st = await Promise.race([rp, tp]);
          } finally {
            if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
          }
        } else {
          st = await api('/admin/api/auth/status', { allow401: true });
        }
        if (seq !== routeSeq) return;
        state.auth = st || { claimed: false, authenticated: false, username: '' };
        state.authCheckedAt = Date.now();
      } catch (err) {
        if (seq !== routeSeq) return;
        state.authCheckedAt = 0;
        if (err?.status === 401 || err?.status === 403) {
          state.auth = typeof unauthAuthState === 'function'
            ? unauthAuthState(state.auth?.claimed)
            : { claimed: Boolean(state.auth?.claimed), authenticated: false, userId: '', username: '' };
        } else if (!(p === '/login' && state.auth?.claimed === true && !state.auth.authenticated && wasUnauthRecovery)) {
          authErr = err;
        }
      }
      if (seq !== routeSeq) return;
      if (authErr) {
        if (typeof clearProtectedDom === 'function') clearProtectedDom();
        state.auth = typeof unauthAuthState === 'function'
          ? unauthAuthState(state.auth?.claimed)
          : { claimed: Boolean(state.auth?.claimed), authenticated: false, userId: '', username: '' };
        if (typeof renderBfcacheAuthRetry === 'function') {
          renderBfcacheAuthRetry(authErr, ms || 8000, seq);
        } else {
          const msg = (authErr.isTimeout || authErr.code === 'AUTH_STATUS_TIMEOUT' || authErr.code === 'REQUEST_TIMEOUT')
            ? '连接超时，请稍后重试。'
            : '暂时无法验证登录状态，请检查网络或稍后重试。';
          const appEl = typeof document !== 'undefined' ? document.getElementById('app') : null;
          if (appEl) {
            appEl.innerHTML = `<div class="auth-screen"><div class="auth-card"><h2>登录状态复核失败</h2><p>${msg}</p><button type="button" class="btn btn-primary" id="btn-bfcache-retry">重试</button><a href="/" data-nav class="btn">返回首页</a></div></div>`;
            if (appEl.style) appEl.style.visibility = '';
            appEl.removeAttribute?.('inert');
          }
          if (typeof document !== 'undefined') document.title = 'MangaAlpha';
          const btn = typeof document !== 'undefined' ? document.getElementById('btn-bfcache-retry') : null;
          if (btn) {
            let busy = false;
            btn.disabled = false;
            btn.onclick = () => {
              if (!busy && !btn.disabled) {
                busy = true;
                btn.disabled = true;
                btn.textContent = '复核中…';
                return Promise.resolve(route({ reuseAuth: false, scrollTop, shelfAnchor, authTimeoutMs })).finally(() => {
                  busy = false;
                });
              }
            };
          }
        }
        return;
      }
    }

    if (seq !== routeSeq) return;
    closeConfirmModal(false);
    const nextUserId = (state.auth && state.auth.userId) || '';
    if (nextUserId) {
      const savedRating = localStorage.getItem(`fk115_cover_nsfw_${nextUserId}`);
      const showNsfw = Boolean(state.auth.showNsfw);
      const previousCoverUserId = prevUserId || localStorage.getItem('fk115_cover_user_id');
      if ((previousCoverUserId && nextUserId !== previousCoverUserId) ||
          (prevUserId === nextUserId && prevShowNsfw !== showNsfw) ||
          (savedRating !== null && savedRating !== String(showNsfw))) {
        bumpCoverVersion();
      } else {
        loadCoverVersion();
      }
    }
    if (nextUserId !== prevUserId || prevAuthenticated !== Boolean(state.auth.authenticated)) {
      if (document.getElementById('modal-root')?.firstElementChild) closeModal();
      state.seriesBooks = null;
      state.libraries = [];
      state.taxonomies = { loaded: false, genres: [], tags: [], publishers: [] };
      resetDisplayPrefs();
      const appEl = document.getElementById('app');
      if (appEl && appEl.innerHTML) {
        appEl.innerHTML = '';
      }
    }
    updateFooterVersion(state.auth);
    if (state.auth.authenticated && nextUserId && typeof consumeWebReaderReturnHint === 'function') {
      let pendingReturnHint = null;
      try {
        pendingReturnHint = consumeWebReaderReturnHint(nextUserId);
      } catch (_) {
        pendingReturnHint = null;
      }
      if (pendingReturnHint && pendingReturnHint.syncPending === true &&
          typeof handleReaderReturn === 'function' && typeof setTimeout === 'function') {
        const hint = { ...pendingReturnHint, syncPending: false };
        const hintSeq = seq;
        setTimeout(() => {
          if (hintSeq !== routeSeq) return;
          if (String((state.auth && state.auth.userId) || '') !== nextUserId) return;
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          void handleReaderReturn(hint);
        }, 450);
      }
    }
    if (state.auth && state.auth.authenticated && nextUserId && typeof replayPendingProgressQueue === 'function') {
      void replayPendingProgressQueue();
    }
    if (state.seriesBooks && !isSeriesPath(state.seriesBooks.seriesId)) state.seriesBooks = null;
    if (!state.auth.claimed) {
      state.seriesBooksViewOverride = { seriesId: '', mode: '' };
      if (p !== '/setup') {
        history.replaceState(null, '', '/setup');
      }
      renderSetup();
      return;
    }

    if (p === '/setup') {
      state.seriesBooksViewOverride = { seriesId: '', mode: '' };
      navigate(state.auth.authenticated ? '/' : '/login', true);
      return;
    }

    if (p === '/login') {
      state.seriesBooksViewOverride = { seriesId: '', mode: '' };
      if (state.auth.authenticated) {
        const redir = new URLSearchParams(location.search).get('redirect') || '/';
        navigate(safeRedirectTarget(redir), true);
        return;
      }
      renderLogin();
      return;
    }

    if (!state.auth.authenticated) {
      state.seriesBooksViewOverride = { seriesId: '', mode: '' };
      const redir = encodeURIComponent(p + location.search);
      history.replaceState(null, '', `/login?redirect=${redir}`);
      renderLogin();
      return;
    }

    void ensureDisplayPrefs();

    if (p.startsWith('/series/')) {
      const targetSid = decodeURIComponent(p.slice('/series/'.length));
      if (!state.seriesBooksViewOverride || state.seriesBooksViewOverride.seriesId !== targetSid) {
        state.seriesBooksViewOverride = { seriesId: '', mode: '' };
      }
    } else if (!p.startsWith('/book/') && !p.startsWith('/books/') && !p.startsWith('/reader/')) {
      state.seriesBooksViewOverride = { seriesId: '', mode: '' };
    }

    if (p === '/' || p === '') {
      if (state.auth.einkDevice && new URLSearchParams(location.search).get('standard') !== '1') {
        let standard = false;
        try { standard = sessionStorage.getItem('fk115_standard:' + state.auth.userId) === '1'; } catch (_) {}
        if (!standard) {
          location.replace('/eink');
          return;
        }
      }
      await renderHome();
      return;
    }
    if (p === '/libraries') {
      await renderLibraries('', { scrollTop, shelfAnchor });
      return;
    }
    if (p.startsWith('/libraries/')) {
      const libID = decodeURIComponent(p.slice('/libraries/'.length));
      await renderLibraries(libID, { scrollTop, shelfAnchor });
      return;
    }
    if (p === '/collections') {
      await renderCollections();
      return;
    }
    if (p.startsWith('/collections/')) {
      const cid = decodeURIComponent(p.slice('/collections/'.length));
      await renderCollectionDetail(cid);
      return;
    }
    if (p === '/readlists') {
      await renderReadLists();
      return;
    }
    if (p.startsWith('/readlists/')) {
      const rid = decodeURIComponent(p.slice('/readlists/'.length));
      await renderReadListDetail(rid);
      return;
    }
    if (p === '/history') {
      await renderHistory();
      return;
    }
    if (p.startsWith('/series/')) {
      const sid = decodeURIComponent(p.slice('/series/'.length));
      await renderSeriesDetail(sid);
      if (scrollTop && seq === routeSeq) window.scrollTo({ top: 0, behavior: 'auto' });
      return;
    }
    if (p.startsWith('/book/')) {
      const bid = decodeURIComponent(p.slice('/book/'.length));
      await renderBookDetail(bid);
      if (scrollTop && seq === routeSeq) window.scrollTo({ top: 0, behavior: 'auto' });
      return;
    }
    if (p.startsWith('/books/')) {
      const bid = decodeURIComponent(p.slice('/books/'.length));
      await renderBookDetail(bid);
      if (scrollTop && seq === routeSeq) window.scrollTo({ top: 0, behavior: 'auto' });
      return;
    }
    if (p.startsWith('/agent-auth/')) {
      const rid = decodeURIComponent(p.slice('/agent-auth/'.length));
      await renderAgentAuthPage(rid);
      return;
    }
    if (p === '/kobo-send') {
      await renderKoboSend();
      return;
    }
    if (p === '/account' || p === '/account/') {
      await renderAccountPage();
      return;
    }
    if (p === '/admin' || p === '/admin/') {
      await renderAdmin();
      return;
    }

    renderShell('', `<div class="empty-box">页面不存在（404） · <a href="/" data-nav style="color:var(--accent)">返回书架首页</a></div>`);
  }

  route();
})();

window.addEventListener('fk115-folder', (event) => {
  const input = document.getElementById('nl-local-path');
  if (input && typeof event.detail === 'string') input.value = event.detail;
});
