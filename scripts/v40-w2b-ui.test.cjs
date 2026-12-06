const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const {
  UI_SRC_DIR,
  LEGACY_APP_JS,
  MAX_MODULE_LINES,
  listAppJSModules,
  readAppJSSource,
  checkAppJSBundle,
} = require('./ui-bundle.cjs');

const appSource = readAppJSSource();
const cssSource = fs.readFileSync(path.join(__dirname, '../internal/httpserver/static/ui/app.css'), 'utf8');

function extractSlice(startMarker, endMarker, source = appSource) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  const end = endMarker ? source.indexOf(endMarker, start + startMarker.length) : source.length;
  assert.ok(end > start, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test('2A: static/ui/src modules satisfy count, line limits, syntax validity, legacy removal, and fallback', () => {
  const modules = listAppJSModules();
  assert.ok(modules.length >= 6 && modules.length <= 8, `expected 6~8 modules, got ${modules.length}`);
  assert.deepEqual(modules, [...modules].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.equal(fs.existsSync(LEGACY_APP_JS), false, 'legacy monolithic app.js must be deleted');

  const report = checkAppJSBundle();
  assert.equal(report.modules.length, modules.length);
  for (const mod of report.modules) {
    assert.ok(mod.lines >= 1200 && mod.lines <= 3000, `module ${mod.name} has ${mod.lines} lines (target 1200~3000)`);
    assert.ok(mod.lines <= MAX_MODULE_LINES);
  }
  assert.doesNotThrow(() => new vm.Script(appSource, { filename: 'app.js' }));

  // Verify readAppJSSource falls back to legacyPath when srcDir is missing/empty
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-bundle-test-'));
  try {
    const legacyFixture = path.join(tmpDir, 'app.js');
    fs.writeFileSync(legacyFixture, '(() => { /* legacy fallback */ })();\n', 'utf8');
    const fallbackSrc = readAppJSSource({ srcDir: path.join(tmpDir, 'nonexistent-src'), legacyPath: legacyFixture });
    assert.match(fallbackSrc, /legacy fallback/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3A + P1-B6: 4-way bounded fetch cover warmer caps concurrency at 4, never appends _r=, honors Retry-After, and aborts on route change', async () => {
  const origin = 'https://fixture.example';
  const listeners = new Map();
  const timers = [];
  const inFlight = [];
  const abortedUrls = [];
  const seenUrls = [];
  let maxObservedConcurrency = 0;

  const MockURL = class extends URL {};
  MockURL.createObjectURL = () => `blob:${origin}/cover`;
  MockURL.revokeObjectURL = () => {};

  const ctx = vm.createContext({
    URL: MockURL,
    AbortController,
    location: { origin },
    state: { coverVer: 42 },
    currentUserId: () => 'u-warm',
    document: {
      addEventListener(type, listener) { listeners.set(type, listener); },
    },
    fetch: (url, opts = {}) => new Promise((resolve, reject) => {
      seenUrls.push(url);
      const entry = { url, opts, resolve, reject };
      inFlight.push(entry);
      maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlight.length);
      if (opts.signal) {
        opts.signal.addEventListener('abort', () => {
          abortedUrls.push(url);
          const idx = inFlight.indexOf(entry);
          if (idx >= 0) inFlight.splice(idx, 1);
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      }
    }),
    setTimeout(run, delay) {
      const t = { run, delay, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout(t) {
      if (t) t.cleared = true;
    },
  });

  vm.runInContext([
    extractSlice('  function coverThumbURL(', '  function isSeriesPath('),
    extractSlice('  const coverRetryDelays', '  // --- Reader Return Silent Refresh ---'),
    'globalThis.abortCoverWarmers = abortCoverWarmers;',
  ].join('\n'), ctx);

  const makeImg = (id) => {
    const classes = new Set();
    const frameClasses = new Set();
    const frame = {
      classes: frameClasses,
      classList: { add: (n) => frameClasses.add(n), remove: (n) => frameClasses.delete(n) },
    };
    return {
      tagName: 'IMG',
      src: origin + ctx.coverThumbURL('series', id),
      isConnected: true,
      classes,
      frame,
      parentElement: frame,
      closest: () => frame,
      classList: { add: (n) => classes.add(n), remove: (n) => classes.delete(n) },
    };
  };

  // Trigger 10 cold cover errors simultaneously
  const imgs = Array.from({ length: 10 }, (_, i) => makeImg(`s-${i}`));
  for (const img of imgs) {
    listeners.get('error')({ type: 'error', target: img });
    assert.equal(img.classes.has('cover-warming'), true);
    assert.equal(img.frame.classes.has('cover-warming-frame'), true);
  }
  assert.equal(timers.length, 10);
  // Fire all initial 1200ms timers
  for (const t of timers.splice(0)) {
    assert.equal(t.delay, 1200);
    t.run();
  }

  // Strictly capped at 4 concurrent in-flight fetch probes
  assert.equal(inFlight.length, 4);
  assert.equal(maxObservedConcurrency, 4);

  // First in-flight returns 503 with Retry-After: 6 -> releases slot immediately and schedules 6000ms backoff
  const first = inFlight.shift();
  first.resolve({ status: 503, headers: { get: (k) => (k === 'Retry-After' ? '6' : null) } });
  await new Promise((r) => setImmediate(r));

  assert.equal(inFlight.length, 4, 'queued 5th cover must take the freed slot');
  assert.equal(maxObservedConcurrency, 4, 'concurrency must never exceed 4');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 6000, 'Retry-After: 6 must override shorter default backoff');

  // Every fetch URL must remain completely clean without &_r=
  for (const u of seenUrls) {
    assert.equal(u.includes('_r='), false, `unexpected _r= in ${u}`);
    assert.match(u, /\?u=u-warm&v=42&defer=1$/);
  }

  // Route transition aborts all 4 active fetches, clears queued covers & timers, and removes warming classes
  ctx.abortCoverWarmers();
  await new Promise((r) => setImmediate(r));
  assert.equal(abortedUrls.length, 4, 'all 4 in-flight fetch controllers must be aborted');
  assert.equal(inFlight.length, 0);
  assert.equal(timers[0].cleared, true);
  for (const img of imgs) {
    assert.equal(img.classes.has('cover-warming'), false);
    assert.equal(img.frame.classes.has('cover-warming-frame'), false);
  }
});

test('3A + P1-2: collections and readlists cold covers warm via bounded 503 -> 200 retry without _r=', async () => {
  const origin = 'https://fixture.example';
  const listeners = new Map();
  const timers = [];
  const inFlight = [];
  const seenUrls = [];
  const createdBlobs = [];
  const revokedBlobs = [];

  const MockURL = class extends URL {};
  MockURL.createObjectURL = (blob) => {
    const u = `blob:${origin}/warmed-${createdBlobs.length + 1}`;
    createdBlobs.push({ u, blob });
    return u;
  };
  MockURL.revokeObjectURL = (u) => { revokedBlobs.push(u); };

  const ctx = vm.createContext({
    URL: MockURL,
    AbortController,
    location: { origin },
    state: { coverVer: 77 },
    currentUserId: () => 'u-org',
    document: {
      addEventListener(type, listener) { listeners.set(type, listener); },
    },
    fetch: (url, opts = {}) => new Promise((resolve, reject) => {
      seenUrls.push(url);
      inFlight.push({ url, opts, resolve, reject });
    }),
    setTimeout(run, delay) {
      const t = { run, delay, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout(t) {
      if (t) t.cleared = true;
    },
  });

  vm.runInContext([
    extractSlice('  function coverThumbURL(', '  function isSeriesPath('),
    extractSlice('  const coverRetryDelays', '  // --- Reader Return Silent Refresh ---'),
  ].join('\n'), ctx);

  const makeImg = (type, id) => {
    const classes = new Set();
    const frameClasses = new Set();
    const frame = {
      classes: frameClasses,
      classList: { add: (n) => frameClasses.add(n), remove: (n) => frameClasses.delete(n) },
    };
    return {
      tagName: 'IMG',
      src: origin + ctx.coverThumbURL(type, id),
      isConnected: true,
      classes,
      frame,
      parentElement: frame,
      closest: () => frame,
      classList: { add: (n) => classes.add(n), remove: (n) => classes.delete(n) },
    };
  };

  const colImg = makeImg('collections', 'col-1');
  const rlImg = makeImg('readlists', 'rl-1');

  listeners.get('error')({ type: 'error', target: colImg });
  listeners.get('error')({ type: 'error', target: rlImg });
  assert.equal(colImg.classes.has('cover-warming'), true);
  assert.equal(rlImg.classes.has('cover-warming'), true);
  assert.equal(timers.length, 2, 'both collections and readlists cold covers must schedule warming probes');

  // Fire initial 1200ms retry timers -> both enter fetch warmer
  for (const t of timers.splice(0)) {
    assert.equal(t.delay, 1200);
    t.run();
  }
  assert.equal(inFlight.length, 2);

  // First probe returns 503 for both -> schedules second backoff (2000ms)
  for (const req of inFlight.splice(0)) {
    assert.equal(req.url.includes('_r='), false);
    assert.match(req.url, /^https:\/\/fixture\.example\/api\/v1\/(collections|readlists)\/[^/]+\/thumbnail\?u=u-org&v=77&defer=1$/);
    req.resolve({ status: 503, headers: { get: () => null } });
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(timers.length, 2);

  // Second probe returns 200 with blob payload
  for (const t of timers.splice(0)) {
    assert.equal(t.delay, 2000);
    t.run();
  }
  assert.equal(inFlight.length, 2);
  for (const req of inFlight.splice(0)) {
    req.resolve({
      status: 200,
      headers: { get: () => null },
      blob: async () => ({ type: 'image/jpeg', size: 128 }),
    });
  }
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.match(colImg.src, /^blob:https:\/\/fixture\.example\/warmed-/);
  assert.match(rlImg.src, /^blob:https:\/\/fixture\.example\/warmed-/);
  for (const u of seenUrls) {
    assert.equal(u.includes('_r='), false, `unexpected _r= in ${u}`);
  }

  // Simulating image load clears warming classes and revokes temporary object URLs
  listeners.get('load')({ type: 'load', target: colImg });
  listeners.get('load')({ type: 'load', target: rlImg });
  assert.equal(colImg.classes.has('cover-warming'), false);
  assert.equal(rlImg.classes.has('cover-warming'), false);
  assert.equal(revokedBlobs.length, 2);
});

test('3A + P1-B6: CSS warming skeleton uses theme variables only, detached new Image() removed, and collections/readlists use coverThumbURL', () => {
  const warmingIdx = cssSource.indexOf('.cover-warming-frame,');
  assert.ok(warmingIdx >= 0, 'expected .cover-warming-frame skeleton rule in app.css');
  const warmingSlice = cssSource.slice(warmingIdx);
  assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(warmingSlice), false, 'warming skeleton CSS must not hardcode colors');
  assert.match(warmingSlice, /var\(--bg-hover\)/);
  assert.match(warmingSlice, /var\(--bg-card\)/);
  assert.match(warmingSlice, /prefers-reduced-motion:\s*reduce/);

  // No detached new Image() preloads in series/book detail
  assert.equal(appSource.includes("new Image().src = coverThumbURL("), false);

  // All collection & readlist thumbnails go through coverThumbURL(...)
  const orgSlice = extractSlice('  async function renderCollections()', '  // --- Reading History Timeline (/history) ---');
  assert.equal(/\/api\/v1\/(collections|readlists)\/[^'"]+\/thumbnail/.test(orgSlice), false, 'raw thumbnail URL strings must be replaced with coverThumbURL');
  assert.ok(orgSlice.includes("coverThumbURL('collections', c.id)"));
  assert.ok(orgSlice.includes("coverThumbURL('collections', col.id)"));
  assert.ok(orgSlice.includes("coverThumbURL('readlists', rl.id)"));
});

test('3A: series detail in cover mode does not destroy or re-render cover <img> nodes when async maintOnly=1 resolves', async () => {
  const maintDeferred = Promise.withResolvers();
  const detailSlice = extractSlice('  // --- Series Detail View (/series/:id) ---', '  // --- Bangumi Match Modal ---');
  const actionMenuSlice = extractSlice('  // --- Action Menus ---', '  // --- Navigation ---');

  let booksBodyInnerHTMLWrites = 0;
  let coverObserverBinds = 0;
  const elements = new Map();
  const makeNode = (id = '') => {
    let html = '';
    const node = {
      id,
      open: false,
      isConnected: true,
      textContent: '',
      className: '',
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      get innerHTML() { return html; },
      set innerHTML(val) {
        if (id === 'series-books-body') booksBodyInnerHTMLWrites += 1;
        html = String(val || '');
        for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
          if (!elements.has(m[1])) makeNode(m[1]);
        }
      },
      getAttribute: () => null,
      setAttribute() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    if (id) elements.set(id, node);
    return node;
  };
  const pageContent = makeNode('page-content');
  const booksBody = makeNode('series-books-body');
  const maintPanel = makeNode('series-maint-panel');
  const maintStats = makeNode('series-maint-stats');
  const maintJobs = makeNode('series-maint-jobs');
  makeNode('series-actions');
  makeNode('series-versions');

  const ctx = vm.createContext({
    URLSearchParams,
    CSS: { escape: (v) => String(v) },
    document: {
      title: '',
      getElementById: (id) => elements.get(id) || null,
      addEventListener() {},
    },
    window: {
      scrollX: 0,
      scrollY: 0,
      scrollTo() {},
      addEventListener() {},
      IntersectionObserver: class {
        constructor() { coverObserverBinds += 1; }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    },
    location: { pathname: '/series/ser-cover', search: '', origin: 'http://localhost' },
    localStorage: { getItem: () => null, setItem() {} },
    routeSeq: 1,
    state: {
      auth: { authenticated: true, userId: 'u-admin', isAdmin: true, role: 'admin' },
      coverVer: 5,
      seriesBooksViewOverride: { seriesId: 'ser-cover', mode: 'cover' },
      seriesBooks: null,
      libraries: [],
    },
    isAdminUser: () => true,
    displayPref: () => 'cover',
    saveDisplayPref: async () => {},
    pageGridColumns: () => 5,
    alignedGridPageSize: () => 60,
    esc: (v) => String(v ?? ''),
    fmtBytes: (n) => `${n} B`,
    fmtTime: (t) => String(t || ''),
    providerLabel: () => 'local',
    librarySourceText: () => '',
    renderSeriesTrackerBadge: () => '',
    renderShell: (_nav, html) => { pageContent.innerHTML = html; },
    navigate() {},
    toast() {},
    confirmModal: async () => true,
    openModal() {},
    closeModal() {},
    schedulePoll() {},
    stopPolling() {},
    loadSeriesCollectionsBar() {},
    api: async (url) => {
      if (url.includes('maintOnly=1')) return maintDeferred.promise;
      if (url.includes('/maintenance-jobs')) return [];
      return {
        series: { id: 'ser-cover', name: 'Cover Mode Test', booksCount: 2, booksReadCount: 0, metadata: { title: 'Cover Mode Test' } },
        books: [
          { id: 'b1', name: 'Vol 1', number: 1, size: '10 MB', media: { pagesCount: 20 } },
          { id: 'b2', name: 'Vol 2', number: 2, size: '12 MB', media: { pagesCount: 22 } },
        ],
        booksTotal: 2,
        hasMoreBooks: false,
        bookExtras: {},
        library: { id: 'l1', name: '主库', providerType: 'local' },
      };
    },
  });

  vm.runInContext(actionMenuSlice + '\n' + detailSlice, ctx);
  await ctx.renderSeriesDetail('ser-cover', { throwOnError: true });
  assert.equal(booksBodyInnerHTMLWrites, 1, 'initial render writes booksBody once');

  // Open maintenance panel and resolve async maintOnly=1 with bookMaint payload
  maintPanel.open = true;
  const statsPending = maintPanel.ontoggle();
  maintDeferred.resolve({
    indexSummary: '已有 2 卷索引',
    coverSummary: '已缓存',
    downloadStat: '尚无统计',
    bookMaint: {
      b1: { indexStatus: '索引：20 页', downloadStat: '5 MB/s' },
    },
  });
  await statsPending;

  assert.equal(booksBodyInnerHTMLWrites, 1, 'cover mode must NOT rewrite booksBody.innerHTML on maintOnly=1 resolve');
  assert.match(maintStats.innerHTML, /已有 2 卷索引/);
});

test('P1-C1: centralized schedulePoll/stopPolling prevents visibilitychange double-fire and rejects stale routeSeq', async () => {
  const timers = [];
  const docListeners = new Map();
  const doc = {
    hidden: false,
    visibilityState: 'visible',
    addEventListener(type, fn) { docListeners.set(type, fn); },
  };
  const pollSlice = extractSlice('  let pollRunSeq = 0;', '  async function api(');
  const state = {
    routeSeq: 1,
    pollTimer: null,
    pollFn: null,
    pollRun: null,
    pollSeq: null,
    pollToken: 0,
    pollInFlight: false,
    pollInFlightToken: 0,
    authCheckedAt: 123,
  };
  const ctx = vm.createContext({
    document: doc,
    state,
    routeSeq: 1,
    setTimeout(fn, ms) {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout(t) { if (t) t.cleared = true; },
  });
  vm.runInContext(pollSlice, ctx);

  // 1. In-flight poll must NOT be double-fired by visibilitychange
  let inFlightCalls = 0;
  const gate = Promise.withResolvers();
  ctx.schedulePoll(async () => {
    inFlightCalls += 1;
    await gate.promise;
  }, 1000, 1);
  assert.equal(timers.length, 1);
  timers.shift().fn();
  assert.equal(inFlightCalls, 1);
  assert.equal(state.pollInFlight, true);

  // Simulate tab switch back while poll is still in flight
  docListeners.get('visibilitychange')();
  assert.equal(inFlightCalls, 1, 'visibilitychange must NOT re-enter while pollInFlight is true');

  gate.resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(state.pollInFlight, false);

  // 2. After route advances to seq=2, stale seq=1 calls to schedulePoll/stopPolling are ignored
  ctx.routeSeq = 2;
  state.routeSeq = 2;
  let newRoutePollRan = 0;
  ctx.schedulePoll(() => { newRoutePollRan += 1; }, 2000, 2);
  assert.equal(timers.length, 1);

  // Stale route seq=1 tries to stopPolling and schedulePoll
  ctx.stopPolling(1);
  assert.equal(timers[0].cleared, false, 'stale stopPolling(1) must NOT cancel seq=2 timer');
  assert.notEqual(state.pollFn, null);

  let zombieRan = 0;
  ctx.schedulePoll(() => { zombieRan += 1; }, 500, 1);
  assert.equal(timers.length, 1, 'stale schedulePoll(..., 1) must NOT schedule zombie timer');

  timers.shift().fn();
  assert.equal(newRoutePollRan, 1);
  assert.equal(zombieRan, 0);
});

test('P1-C1: admin tabs, update banner, agent-auth, and self-update poller discard stale routeSeq responses without zombie polls or surprise reloads', async () => {
  const adminLibSlice = extractSlice('  function paintAdminUpdateBanner(st) {', '  async function renderAdminSources(body) {');
  const jobsSlice = extractSlice('  // --- Admin Jobs Tab (Adaptive Polling ONLY when active!) ---', '  // --- Admin Cache & Settings Tab ---');
  const settingsSlice = extractSlice('  // --- Admin Cache & Settings Tab ---', '  // --- Admin Security & API Keys Tab ---');
  const usersSlice = extractSlice('  // --- Admin Multi-User Management Tab ---', '  function openUserFormModal(');
  const agentSlice = extractSlice('  // --- AI Agent One-Click Authorization Page (/agent-auth/:requestID) ---', "  window.addEventListener('message'");

  const overviewGate = Promise.withResolvers();
  const jobsGate = Promise.withResolvers();
  const usersGate = Promise.withResolvers();
  const bannerGate = Promise.withResolvers();
  const agentGate = Promise.withResolvers();
  const updateGate = Promise.withResolvers();

  let pollScheduled = 0;
  let pollStopped = 0;
  let reloadCalls = 0;
  const body = { innerHTML: 'initial', isConnected: true, querySelector: () => null, querySelectorAll: () => [] };
  const bannerSlot = { innerHTML: '', isConnected: true };
  const pageContent = { innerHTML: 'initial-agent', isConnected: true };

  const ctx = vm.createContext({
    URLSearchParams,
    Date,
    navigator: { userAgent: 'Mozilla/5.0' },
    location: { pathname: '/admin', search: '?tab=jobs', origin: 'http://localhost', reload: () => { reloadCalls += 1; } },
    history: { replaceState() {} },
    localStorage: { getItem: () => '0', setItem() {} },
    document: {
      title: '',
      getElementById: (id) => {
        if (id === 'admin-update-banner') return bannerSlot;
        if (id === 'page-content') return pageContent;
        return null;
      },
    },
    routeSeq: 10,
    state: {
      routeSeq: 10,
      adminTab: 'jobs',
      auth: { authenticated: true, userId: 'u-admin', isAdmin: true, role: 'admin' },
      updateStatus: null,
      selfUpdateTracker: null,
    },
    currentUserId: () => 'u-admin',
    isAdminUser: () => true,
    isAndroidClient: () => false,
    esc: (v) => String(v ?? ''),
    fmtBytes: (n) => `${n}`,
    fmtTime: (t) => String(t || ''),
    providerLabel: (p) => String(p || ''),
    pipelineStageLabel: (s) => String(s || ''),
    renderMaintJobRows: () => '',
    bindMaintCancelButtons() {},
    bumpCoverVersion() {},
    renderShell: () => {},
    toast() {},
    navigate() {},
    schedulePoll: (_fn, _ms, expectedSeq) => {
      if (expectedSeq !== undefined && expectedSeq !== ctx.routeSeq) return;
      pollScheduled += 1;
    },
    stopPolling: (expectedSeq) => {
      if (expectedSeq !== undefined && expectedSeq !== ctx.routeSeq) return;
      pollStopped += 1;
    },
    setTimeout: (fn) => { fn(); return 1; },
    api: async (url) => {
      if (url === '/admin/api/status') return overviewGate.promise;
      if (url.startsWith('/admin/api/scans')) return jobsGate.promise;
      if (url === '/admin/api/users') return usersGate.promise;
      if (url === '/admin/api/update/status') return ctx.state.selfUpdateTracker ? updateGate.promise : bannerGate.promise;
      if (url.startsWith('/admin/api/agent/auth-requests/')) return agentGate.promise;
      return [];
    },
  });

  vm.runInContext([adminLibSlice, jobsSlice, usersSlice, agentSlice, settingsSlice].join('\n'), ctx);

  // Kick off async renders at routeSeq = 10
  const pBanner = ctx.refreshAdminUpdateBanner();
  const pOverview = ctx.renderAdminOverview(body);
  const pJobs = ctx.renderAdminJobs(body);
  const pUsers = ctx.renderAdminUsers(body);
  const pAgent = ctx.renderAgentAuthPage('req-1');

  // Start self-update tracking on settings at seq=10, then start a poll tick
  ctx.state.adminTab = 'settings';
  ctx.startSelfUpdateTracking('v4.0.0', { selfUpdateState: 'downloading' });
  pollScheduled = 0;
  const pSelfUpd = ctx.pollSelfUpdateProgress();

  // User navigates away -> routeSeq increments to 11
  ctx.routeSeq = 11;
  ctx.state.routeSeq = 11;
  ctx.location.pathname = '/libraries';

  // Now all stale seq=10 responses resolve late
  bannerGate.resolve({ hasUpdate: true, latestVersion: 'v9.9.9' });
  overviewGate.resolve({ libraries: 99 });
  jobsGate.resolve([{ id: 's1', status: 'running', libraryId: 'l1' }]);
  usersGate.resolve([{ id: 'u1', username: 'alice', role: 'user', enabled: true }]);
  agentGate.resolve({ status: 'pending', verificationCode: '1234', clientName: 'Codex' });
  updateGate.resolve({ selfUpdateState: 'idle', currentVersion: 'v4.0.0' });

  await Promise.all([pBanner, pOverview, pJobs, pUsers, pAgent, pSelfUpd]);

  assert.equal(body.innerHTML, 'initial', 'stale admin tab responses must not overwrite DOM');
  assert.equal(bannerSlot.innerHTML, '', 'stale update banner must not paint after navigation');
  assert.equal(pageContent.innerHTML, 'initial-agent', 'stale agent auth response must not overwrite DOM');
  assert.equal(pollScheduled, 0, 'stale jobs/self-update responses must not schedule zombie polls');
  assert.equal(pollStopped, 0, 'stale responses must not stop the new route poller');
  assert.equal(reloadCalls, 0, 'stale self-update completion must not reload unrelated page');
});

test('P1-C4: libraries browse lazily loads & caches state.taxonomies/state.libraries and resize preserves #filter-form without blurring input', async () => {
  const apiCalls = [];
  const chipsSlice = extractSlice('  function posterSkeletonHTML(', '  // --- Setup & Login Views ---');
  const shelfSlice = extractSlice('  function renderHome(', '  // --- Series Detail View (/series/:id) ---');

  const elements = new Map();
  let filterFormCreateCount = 0;
  function makeEl(id = '', tag = 'div') {
    let html = '';
    const attrs = new Map();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      value: '',
      hidden: false,
      disabled: false,
      checked: false,
      textContent: '',
      className: '',
      clientWidth: 1286,
      isConnected: true,
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      querySelectorAll: () => [],
      querySelector: () => null,
      get innerHTML() { return html; },
      set innerHTML(val) {
        html = String(val || '');
        const tagRe = /<([a-z0-9-]+)\b([^>]*?\sid="([^"]+)"[^>]*)>/gi;
        for (const m of html.matchAll(tagRe)) {
          const cid = m[3];
          if (cid === 'filter-form') filterFormCreateCount += 1;
          const child = makeEl(cid, m[1]);
          if (/\bhidden\b/i.test(m[2])) child.hidden = true;
          if (/\bdisabled\b/i.test(m[2])) child.disabled = true;
          const valMatch = m[2].match(/\bvalue="([^"]*)"/i);
          if (valMatch) child.value = valMatch[1];
          elements.set(cid, child);
        }
      },
    };
    if (id) elements.set(id, el);
    return el;
  }
  const pageContent = makeEl('page-content', 'main');
  const winEvents = new Map();
  const win = {
    innerWidth: 1350,
    innerHeight: 900,
    scrollX: 0,
    scrollY: 0,
    scrollTo() {},
    addEventListener: (t, fn) => winEvents.set(t, fn),
    removeEventListener: (t, fn) => { if (winEvents.get(t) === fn) winEvents.delete(t); },
  };
  const ctx = vm.createContext({
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    window: win,
    document: {
      title: '',
      getElementById: (id) => elements.get(id) || null,
    },
    location: { pathname: '/libraries', search: '' },
    history: { state: null, replaceState() {} },
    localStorage: { getItem: () => '0', setItem() {} },
    routeSeq: 1,
    state: {
      auth: { authenticated: true, userId: 'u1', showNsfw: false, authorizedLibrariesCount: 1, hasHiddenLibraries: false },
      libraries: [],
      librariesScopeKey: '',
      taxonomies: { loaded: false, key: '', genres: [], tags: [], publishers: [] },
      coverVer: 100,
      shelfObserver: null,
      shelfAbort: null,
    },
    isAbortError: (e) => Boolean(e && e.name === 'AbortError'),
    teardownShelfObserver() {
      ctx.state.shelfResizeCleanup?.();
      ctx.state.shelfResizeCleanup = null;
    },
    displayPref: (name) => (name === 'shelfInfiniteScroll' ? false : 36),
    mergedWorks: () => false,
    providerLabel: () => 'local',
    seriesCardHTML: (s) => `<a class="poster-card" data-series-id="${s.id}">${s.name}</a>`,
    renderShell: (_nav, html) => { pageContent.innerHTML = html; },
    navigate() {},
    esc: (v) => String(v ?? ''),
    api: async (url) => {
      apiCalls.push(url);
      if (url === '/api/v1/libraries') return [{ id: 'lib1', name: '主库', providerType: 'local' }];
      if (url === '/api/v1/genres') return ['科幻', '冒险'];
      if (url === '/api/v1/tags') return ['经典'];
      if (url === '/api/v1/publishers') return ['讲谈社'];
      if (url.startsWith('/api/v1/series?')) {
        return { content: [{ id: 's1', name: '作品 1' }], totalElements: 50, totalPages: 2 };
      }
      return [];
    },
  });
  vm.runInContext(chipsSlice + '\n' + shelfSlice, ctx);

  // 1. First render with collapsed advanced panel & no URL taxonomy params -> ZERO taxonomy fetches!
  await ctx.renderLibraries('');
  assert.equal(apiCalls.filter((u) => u === '/api/v1/libraries').length, 1);
  assert.equal(apiCalls.filter((u) => /^\/api\/v1\/(genres|tags|publishers)$/.test(u)).length, 0, 'taxonomies must be deferred while advanced panel is collapsed');

  // 2. Expanding #f-adv-toggle fetches taxonomies ONCE and stores in state.taxonomies
  elements.get('f-adv-toggle').onclick();
  await new Promise((r) => setImmediate(r));
  assert.equal(apiCalls.filter((u) => /^\/api\/v1\/(genres|tags|publishers)$/.test(u)).length, 3);
  assert.equal(ctx.state.taxonomies.loaded, true);
  assert.deepEqual(ctx.state.taxonomies.genres, ['科幻', '冒险']);

  // 3. Turning to page 1 reuses BOTH state.libraries AND state.taxonomies (0 redundant requests!)
  ctx.location.search = '?page=1';
  await ctx.renderLibraries('');
  assert.equal(apiCalls.filter((u) => u === '/api/v1/libraries').length, 1, 'libraries must be reused from cache');
  assert.equal(apiCalls.filter((u) => /^\/api\/v1\/(genres|tags|publishers)$/.test(u)).length, 3, 'taxonomies must be reused from state.taxonomies');
  assert.match(elements.get('f-genre').innerHTML, /科幻/);

  // 4. Resize silent refresh updates #shelf-results-region WITHOUT recreating #filter-form or clearing #f-q draft text
  const formBeforeResize = elements.get('filter-form');
  const formCreatesBeforeResize = filterFormCreateCount;
  elements.get('f-q').value = '正在输入的关键词';
  pageContent.clientWidth = 1140;
  elements.get('library-cards').clientWidth = 1140;
  winEvents.get('resize')();
  await new Promise((r) => setTimeout(r, 230));
  assert.equal(filterFormCreateCount, formCreatesBeforeResize, 'resize must not overwrite #filter-form');
  assert.equal(elements.get('filter-form'), formBeforeResize);
  assert.equal(elements.get('f-q').value, '正在输入的关键词', 'unsaved search input must survive resize');

  // 5. Bumping coverVer invalidates cache on next navigation + expand
  ctx.state.coverVer = 101;
  ctx.location.search = '?genre=%E7%A7%91%E5%B9%BB';
  await ctx.renderLibraries('');
  assert.equal(apiCalls.filter((u) => u === '/api/v1/libraries').length, 2, 'coverVer change invalidates libraries cache');
  assert.equal(apiCalls.filter((u) => /^\/api\/v1\/(genres|tags|publishers)$/.test(u)).length, 6, 'coverVer change invalidates taxonomies cache');
});

test('P1-C4: history "load more" incrementally appends new entries while keeping expanded items open', async () => {
  const historySlice = extractSlice('  // --- Reading History Timeline (/history) ---', '  // --- Personal Account Settings Page (/account) ---');

  // Minimal DOM supporting querySelector, querySelectorAll, insertAdjacentHTML, hidden, attributes
  const attrsToMap = (raw) => {
    const map = new Map();
    for (const m of String(raw || '').matchAll(/([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g)) {
      map.set(m[1], m[2] !== undefined ? m[2] : '');
    }
    return map;
  };
  function createHistoryDOM() {
    const byId = new Map();
    const toggles = new Map();
    const childrenLists = new Map();
    const dayLists = new Map();
    let timelineHTML = '';

    const registerSnippet = (html) => {
      for (const m of html.matchAll(/<button\b([^>]*data-hist-toggle="([^"]+)"[^>]*)>([\s\S]*?)<\/button>/g)) {
        const key = m[2];
        const a = attrsToMap(m[1]);
        const btn = {
          textContent: m[3].trim(),
          getAttribute: (k) => (a.has(k) ? a.get(k) : null),
          setAttribute: (k, v) => a.set(k, String(v)),
        };
        toggles.set(key, btn);
      }
      for (const m of html.matchAll(/<div\b([^>]*data-hist-children="([^"]+)"[^>]*)>/g)) {
        const key = m[2];
        const a = attrsToMap(m[1]);
        const list = {
          hasAttribute: (k) => a.has(k),
          setAttribute: (k, v) => a.set(k, String(v)),
          removeAttribute: (k) => a.delete(k),
        };
        childrenLists.set(key, list);
      }
      for (const m of html.matchAll(/<section\b[^>]*data-hist-day="([^"]+)"[^>]*>/g)) {
        const dayKey = m[1];
        if (!dayLists.has(dayKey)) {
          let listHTML = '';
          const dayList = {
            appends: 0,
            insertAdjacentHTML(_pos, chunk) {
              this.appends += 1;
              listHTML += chunk;
              registerSnippet(chunk);
            },
            get html() { return listHTML; },
          };
          dayLists.set(dayKey, {
            list: dayList,
            querySelector: (sel) => (sel === '.history-list' ? dayList : null),
          });
        }
      }
    };

    const timeline = {
      appends: 0,
      insertAdjacentHTML(_pos, chunk) {
        this.appends += 1;
        timelineHTML += chunk;
        registerSnippet(chunk);
      },
      querySelector(sel) {
        const m = sel.match(/^\[data-hist-day="(.+)"\]$/);
        if (m) return dayLists.get(m[1]) || null;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'button[data-hist-toggle]' || sel === '[data-hist-toggle]') return Array.from(toggles.values());
        return [];
      },
    };

    let contentInnerWrites = 0;
    const moreBtn = { disabled: false, textContent: '加载更多历史', hidden: false };
    const moreWrap = { removed: false, remove() { this.removed = true; } };
    const heading = { textContent: '' };
    const content = {
      get writes() { return contentInnerWrites; },
      set innerHTML(val) {
        contentInnerWrites += 1;
        timelineHTML = String(val || '');
        toggles.clear();
        childrenLists.clear();
        dayLists.clear();
        registerSnippet(timelineHTML);
      },
      get innerHTML() { return timelineHTML; },
      querySelector(sel) {
        if (sel === '.history-timeline') return timeline;
        const cm = sel.match(/^\[data-hist-children="(.+)"\]$/);
        if (cm) return childrenLists.get(cm[1]) || null;
        const bm = sel.match(/^button\[data-hist-toggle="(.+)"\]$/);
        if (bm) return toggles.get(bm[1]) || null;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'button[data-hist-toggle]' || sel === '[data-hist-toggle]') return Array.from(toggles.values());
        return [];
      },
    };
    byId.set('page-content', content);
    byId.set('history-filter-form', {});
    byId.set('history-search-input', { value: '' });
    byId.set('btn-history-refresh', {});
    byId.set('history-merge-bgm', {});
    byId.set('btn-history-more', moreBtn);
    byId.set('history-more-wrap', moreWrap);
    byId.set('history-heading', heading);

    return { byId, content, timeline, toggles, childrenLists, dayLists, moreBtn, moreWrap };
  }

  const dom = createHistoryDOM();
  const ctx = vm.createContext({
    URLSearchParams,
    Date,
    CSS: { escape: (v) => String(v) },
    document: {
      title: '',
      getElementById: (id) => dom.byId.get(id) || null,
      querySelectorAll: () => [],
    },
    window: { scrollX: 0, scrollY: 0, scrollTo() {} },
    location: { pathname: '/history', search: '' },
    localStorage: { getItem: () => '0', setItem() {} },
    routeSeq: 1,
    state: { coverVer: 1, auth: { authenticated: true, userId: 'u1' } },
    currentUserId: () => 'u1',
    coverThumbURL: (t, id) => `/api/v1/${t}/${id}/thumbnail?u=u1&v=1&defer=1`,
    seriesVersionURL: (id) => `/series/${id}?versions=1`,
    librarySourceText: () => '主库 · local',
    ensureLibrariesLoaded: async () => [],
    mergedWorks: () => false,
    renderShell() {},
    navigate() {},
    toast() {},
    esc: (v) => String(v ?? ''),
    api: async (url) => {
      if (url.includes('page=0')) {
        return {
          totalElements: 2,
          totalBooks: 5,
          totalPages: 2,
          content: [{
            dayKey: '2026-12-06',
            groupKey: 'ser-1',
            seriesTitle: '系列一',
            primary: { id: 'b1', seriesId: 'ser-1', name: '第1卷', readProgress: { page: 5, readDate: '2026-12-06T10:00:00Z' } },
            others: [{ id: 'b2', seriesId: 'ser-1', name: '第2卷', readProgress: { page: 3, readDate: '2026-12-06T09:00:00Z' } }],
          }],
        };
      }
      return {
        totalElements: 2,
        totalBooks: 5,
        totalPages: 2,
        content: [
          {
            dayKey: '2026-12-06',
            groupKey: 'ser-2',
            seriesTitle: '系列二',
            primary: { id: 'b3', seriesId: 'ser-2', name: '第1卷', readProgress: { page: 2, readDate: '2026-12-06T08:00:00Z' } },
            others: [],
          },
          {
            dayKey: '2026-12-05',
            groupKey: 'ser-3',
            seriesTitle: '系列三',
            primary: { id: 'b4', seriesId: 'ser-3', name: '第1卷', readProgress: { page: 8, readDate: '2026-12-05T12:00:00Z' } },
            others: [{ id: 'b5', seriesId: 'ser-3', name: '第2卷', readProgress: { page: 1, readDate: '2026-12-05T11:00:00Z' } }],
          },
        ],
      };
    },
  });

  vm.runInContext(historySlice, ctx);
  await ctx.renderHistory();
  assert.equal(dom.content.writes, 1);

  // User expands ser-1 on page 0
  const toggle1 = dom.toggles.get('2026-12-06::ser-1');
  const list1 = dom.childrenLists.get('2026-12-06::ser-1');
  assert.ok(toggle1 && list1);
  toggle1.onclick();
  assert.equal(toggle1.getAttribute('aria-expanded'), 'true');
  assert.equal(list1.hasAttribute('hidden'), false);

  // User clicks "加载更多历史" -> incrementally appends without rewriting #page-content or collapsing toggle1!
  await dom.moreBtn.onclick();
  assert.equal(dom.content.writes, 1, 'load more must incrementally append without wiping #page-content');
  assert.equal(dom.dayLists.get('2026-12-06').list.appends, 1, 'same-day entry appended into existing day list');
  assert.equal(dom.timeline.appends, 1, 'new day section appended into timeline');
  assert.equal(toggle1.getAttribute('aria-expanded'), 'true', 'previously expanded toggle must stay expanded');
  assert.equal(list1.hasAttribute('hidden'), false, 'previously expanded list must stay visible');
  assert.equal(dom.moreWrap.removed, true, 'pagination wrapper removed when no more pages');

  // Newly appended toggle on day 2026-12-05 is also interactive
  const toggle3 = dom.toggles.get('2026-12-05::ser-3');
  const list3 = dom.childrenLists.get('2026-12-05::ser-3');
  assert.ok(toggle3 && list3);
  toggle3.onclick();
  assert.equal(toggle3.getAttribute('aria-expanded'), 'true');
  assert.equal(list3.hasAttribute('hidden'), false);
});
