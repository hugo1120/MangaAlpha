const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const staticRoot = 'internal/httpserver/static';
const app = readFileSync(staticRoot + '/ui/app.js', 'utf8');
const eink = readFileSync(staticRoot + '/eink/eink.js', 'utf8');
const css = readFileSync(staticRoot + '/eink/eink.css', 'utf8');
const html = readFileSync(staticRoot + '/eink/eink.html', 'utf8');

test('e-ink uses legacy syntax, XHR, and black-and-white styling', () => {
  assert.doesNotThrow(() => new vm.Script(eink));
  assert.doesNotMatch(eink, /=>|\?\.|\?\?|\*\*|\.\.\.|\x60|\b(?:const|let|class|async|await|import|export|yield)\s/);
  assert.match(eink, /new XMLHttpRequest\(\)/);
  assert.match(eink, /window\.__fk115EinkKey = function/);
  assert.doesNotMatch(eink, /\b(?:fetch|URLSearchParams)\s*\(/);
  assert.doesNotMatch(css, /\b(?:transition|animation|box-shadow|backdrop-filter|opacity|gap)\s*:|position\s*:\s*(?:fixed|sticky)/);
  const colors = [...css.matchAll(/#[0-9a-f]{6}\b/gi)].map(([color]) => color);
  assert.deepEqual([...new Set(colors)].sort(), ['#000000', '#FFFFFF']);
  assert.match(css, /html, body\s*{[^}]*overflow:\s*hidden/);
  assert.match(css, /\.tile\s*{[^}]*border: 0;[^}]*background: #FFFFFF;/);
  assert.match(css, /\.tile:focus\s*{[^}]*outline-offset:/);
  assert.match(css, /\.tile-cover img\s*{[^}]*box-sizing: border-box;[^}]*max-width: 100%;[^}]*max-height: 100%;[^}]*width: auto;[^}]*height: auto;[^}]*display: block;[^}]*border: 1px solid #000000;/);
  assert.match(css, /\.tile-cover\s*{[^}]*align-items: center;[^}]*justify-content: center;/);
  assert.doesNotMatch(css, /\.tile-cover\s*{[^}]*border\s*:/);
  assert.doesNotMatch(css, /grayscale\(/);
});

function shell(url, { width = 1200, height = 680, viewportHeight = height + 127, bridge, agent = '', savedMerge = '0' } = {}) {
  class Element {
    constructor(tagName = 'div') {
      this.tagName = tagName.toUpperCase();
      this.childNodes = [];
      this.style = {};
      this.attributes = {};
      this.options = this.childNodes;
      this.clientWidth = width;
      this.clientHeight = height;
      this.scrollWidth = 0;
    }
    set textContent(text) { this.text = text; this.childNodes.length = 0; }
    get textContent() { return this.text; }
    appendChild(child) {
      if (child.tagName === 'FRAGMENT') this.childNodes.push(...child.childNodes);
      else this.childNodes.push(child);
    }
    insertBefore(child, before) { this.childNodes.splice(this.childNodes.indexOf(before), 0, child); }
    getAttribute(name) { return this.attributes[name]; }
    setAttribute(name, value) { this.attributes[name] = value; }
    set value(value) {
      this.inputValue = this.tagName === 'SELECT' && !this.options.some((option) => option.value === value) ? '' : value;
    }
    get value() { return this.inputValue; }
  }
  const elements = {};
  for (const [, tag, id] of html.matchAll(/<(\w+)[^<>]*?\bid="([^"]+)"/g)) elements[id] = new Element(tag);
  for (const [, value] of html.matchAll(/<option value="([^"]+)"/g)) {
    const option = new Element('option');
    option.value = value;
    elements.sort.appendChild(option);
  }
  elements.standard.href = html.match(/<a href="([^"]+)" id="standard"/)[1];
  elements.modal.hidden = true;
  const body = new Element('body');
  body.setAttribute('data-user', 'reader/1');
  const requests = [];
  const timers = new Map();
  const stored = [];
  const events = {};
  const history = [];
  let nextTimer = 0;
  let locationURL = new URL(url, 'http://example.test');
  const location = {
    get pathname() { return locationURL.pathname; },
    get search() { return locationURL.search; },
    get searchParams() { return locationURL.searchParams; },
    set href(value) { locationURL = new URL(value, locationURL); },
  };
  const window = {
    location, MangaAlphaAndroid: bridge, innerWidth: width, innerHeight: viewportHeight,
    localStorage: {
      getItem: () => savedMerge,
      setItem: (...args) => stored.push(args),
    },
    setTimeout(callback, delay) { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    addEventListener(name, callback) { events[name] = callback; },
    history: { replaceState: (state, title, url) => history.push(new URL(url, locationURL)) },
  };
  vm.runInNewContext(eink, {
    window, navigator: { userAgent: agent },
    document: {
      body, getElementById: (id) => elements[id],
      createElement: (tag) => new Element(tag),
      createDocumentFragment: () => new Element('fragment'), addEventListener() {},
    },
    sessionStorage: { setItem: (...args) => stored.push(args) },
    XMLHttpRequest: class {
      open(method, url) { this.url = new URL(url, locationURL); }
      setRequestHeader() {}
      send() { requests.push(this); }
      abort() { this.aborted = true; }
      respond(data) { this.status = 200; this.responseText = JSON.stringify(data); this.onload(); }
    },
  });
  return {
    elements, requests, timers, stored, events, history, window,
    get list() { return requests.at(-1); },
    get card() { return elements.grid.childNodes[0]; },
    tick(delay) {
      const entry = [...timers].find(([, timer]) => timer.delay === delay);
      assert.ok(entry, 'scheduled delay ' + delay);
      timers.delete(entry[0]);
      entry[1].callback();
    },
  };
}

const series = { id: 's/1', name: '首卷作品', booksCount: 3 };
const book = { id: 'b1', name: '第一卷', seriesTitle: series.name, media: { pagesCount: 0 } };

test('primary navigation follows the pager and preserves the five destinations', () => {
  assert.match(html, /<header id="header">[\s\S]*id="recent"[\s\S]*id="continuing"[\s\S]*id="search"[\s\S]*id="standard"[\s\S]*<\/header>\s*<main id="grid"[\s\S]*<footer id="pager"[\s\S]*<\/footer>\s*<nav aria-label="主导航">/);
  const nav = html.match(/<nav aria-label="主导航">([\s\S]*?)<\/nav>/)[1];
  const links = [...nav.matchAll(/<a href="([^"]+)" id="([^"]+)">([^<]+)<\/a>/g)];
  assert.deepEqual(links.map((link) => link.slice(1)), [
    ['/eink', 'nav-home', '首页'],
    ['/eink/libraries', 'nav-libraries', '书库'],
    ['/eink/collections', 'nav-collections', '收藏'],
    ['/eink/readlists', 'nav-readlists', '列表'],
    ['/eink/history', 'nav-history', '历史'],
  ]);
  for (const [, path, id] of links) {
    assert.equal(shell(path).elements[id].getAttribute('aria-current'), 'page');
  }
  assert.equal(shell('/eink').elements.recent.getAttribute('aria-current'), 'true');
  assert.equal(shell('/eink?view=continue').elements.continuing.getAttribute('aria-current'), 'true');
});

function thumbnail(view, item, resource, deferred) {
  view.list.respond({ totalElements: 90, content: [item] });
  const frame = view.card.childNodes[0];
  assert.equal(frame.className, 'tile-cover');
  const image = frame.childNodes[0];
  assert.equal(image.tagName, 'IMG');
  assert.equal(image.alt, '');
  assert.equal(image.hidden, true);
  const base = '/api/v1/' + resource + '/' + encodeURIComponent(item.id) + '/thumbnail';
  assert.equal(image.src, base + (deferred ? '?defer=1&u=reader%2F1' : ''));
  return { image, base, frame };
}

test('only the official app gets the native settings link with default navigation', () => {
  for (const options of [{ bridge: { isApp: () => true } }, { agent: 'Mozilla/5.0 FK115Android/3.7' }]) {
    const view = shell('/eink', options);
    assert.equal(view.elements.standard.href, '/__android/settings');
    assert.equal(view.elements.standard.textContent, '模式设置');
    assert.equal(view.elements.standard.onclick, undefined);
    assert.deepEqual(view.stored, []);
  }
  const view = shell('/eink', { bridge: { isApp: () => false } });
  assert.equal(view.elements.standard.href, '/?standard=1');
  view.elements.standard.onclick({ preventDefault: () => assert.fail('expected native navigation') });
  assert.deepEqual(view.stored, [['fk115_standard:reader/1', '1']]);
});

test('all listing surfaces render thumbnails with the matching resource and cache scope', () => {
  for (const [path, item, resource, deferred] of [
    ['/eink', series, 'series', true],
    ['/eink?view=continue', book, 'books', true],
    ['/eink/libraries', series, 'series', true],
    ['/eink/libraries/local', series, 'series', true],
    ['/eink/collections', { id: 'c1' }, 'collections', false],
    ['/eink/collections/c1', series, 'series', true],
    ['/eink/readlists', { id: 'r1' }, 'readlists', false],
    ['/eink/readlists/r1', book, 'books', true],
    ['/eink/history', book, 'books', true],
    ['/eink/series/s1', book, 'books', true],
  ]) {
    const view = shell(path);
    const { image } = thumbnail(view, item, resource, deferred);
    image.onload();
    assert.equal(image.hidden, false);
    assert.equal(view.timers.size, 0);
  }
});

test('cold covers stay hidden through two delayed retries and a single fallback', () => {
  const view = shell('/eink');
  const { image, base } = thumbnail(view, series, 'series', true);
  for (const retry of [1, 2]) {
    image.onerror();
    assert.equal(image.hidden, true);
    view.tick(retry * 2000);
    assert.equal(image.src, base + '?defer=1&u=reader%2F1&_r=' + retry);
  }
  image.onerror();
  assert.equal(image.src, base + '?u=reader%2F1');
  image.onerror();
  assert.equal(image.onerror, null);
  assert.equal(image.hidden, true);
  assert.equal(view.timers.size, 0);
});

test('changing pages, resizing to a new capacity, and leaving cancel scheduled covers', () => {
  for (const move of [
    (view) => view.elements.next.onclick(),
    (view) => {
      view.elements.grid.clientHeight = 320;
      view.events.resize();
      view.tick(80);
    },
    (view) => view.events.pagehide(),
  ]) {
    const view = shell('/eink');
    const { image } = thumbnail(view, series, 'series', true);
    image.onerror();
    assert.equal(view.timers.size, 1);
    move(view);
    assert.equal(view.timers.size, 0);
    assert.equal(image.onerror, null);
  }
});

test('library controls drive the series API and preserve filters through search and paging', () => {
  const view = shell('/eink/libraries?page=3&sort=bgmRank,asc&merge=0&search=Fixture', { savedMerge: '1' });
  const { elements, window } = view;
  assert.equal(view.list.url.pathname, '/admin/api/bookshelf/series');
  assert.deepEqual(Object.fromEntries(view.list.url.searchParams), { sort: 'bgmRank,asc', page: '2', size: '15', search: 'Fixture' });
  assert.equal(elements['search-sort'].value, 'bgmRank,asc');
  assert.equal(elements['search-merge'].value, '0');
  assert.equal(elements.search.action, '/eink/libraries');
  assert.equal(elements['search-input'].value, 'Fixture');
  assert.equal(elements.merge.checked, false);
  assert.equal(view.requests[0].url.pathname, '/api/v1/libraries');
  view.requests[0].respond([{ id: 'local', name: '本地' }]);
  assert.equal(elements['library-links'].hidden, false);
  assert.equal(elements['library-select'].hidden, true);
  const [all, local] = elements['library-links'].childNodes;
  assert.equal(all.textContent, '全部书库');
  assert.equal(all.getAttribute('aria-current'), 'page');
  assert.equal(local.href, '/eink/libraries/local?sort=bgmRank%2Casc&merge=0&search=Fixture');
  thumbnail(view, series, 'series', true);
  elements.next.onclick();
  assert.deepEqual(Object.fromEntries(view.history[0].searchParams), { search: 'Fixture', sort: 'bgmRank,asc', merge: '0', page: '4' });
  elements.sort.value = 'metadata.titleSort,asc';
  elements.sort.onchange();
  assert.deepEqual(Object.fromEntries(window.location.searchParams), { sort: 'metadata.titleSort,asc', merge: '0', search: 'Fixture' });
  elements.merge.checked = true;
  elements.merge.onchange();
  assert.deepEqual(view.stored, [['fk115_merge_bangumi', '1']]);
  assert.deepEqual(Object.fromEntries(window.location.searchParams), { sort: 'bgmRank,asc', merge: '1', search: 'Fixture' });

  const scoped = shell('/eink/libraries/local?page=2', { width: 360, savedMerge: '1' });
  assert.deepEqual(Object.fromEntries(scoped.list.url.searchParams), { sort: 'lastModifiedDate,desc', library_id: 'local', merge_bangumi: '1', page: '1', size: '6' });
  scoped.requests[0].respond([{ id: 'local', name: '本地' }]);
  assert.equal(scoped.elements['view-title'].textContent, '本地');
  assert.equal(scoped.elements['library-links'].hidden, true);
  assert.equal(scoped.elements['library-select'].hidden, false);
  scoped.elements['library-select'].value = scoped.elements['library-select'].options[0].value;
  scoped.elements['library-select'].onchange();
  assert.equal(scoped.window.location.pathname, '/eink/libraries');
  assert.equal(scoped.window.location.searchParams.has('page'), false);

  const many = shell('/eink/libraries');
  many.requests[0].respond(Array.from({ length: 7 }, (_, id) => ({ id, name: '书库 ' + id })));
  assert.equal(many.elements['library-links'].hidden, true);
  assert.equal(many.elements['library-select'].options.length, 8);
});

test('series details link accessible versions and recalculate capacity after the bar appears', () => {
  const view = shell('/eink/series/s1?sort=bgmRank,asc&merge=1', { height: 650 });
  assert.equal(view.list.url.searchParams.get('size'), '15');
  assert.equal(view.requests[1].url.pathname, '/admin/api/bookshelf/versions/s1');
  const firstRequest = view.list;
  view.elements.grid.clientHeight = 620;
  view.requests[1].respond({ versions: [
    { id: 's1', library: '本地', booksCount: 3 },
    { id: 's2', library: 'WebDAV', booksCount: 2 },
  ] });
  assert.equal(view.elements.versions.hidden, false);
  assert.equal(firstRequest.aborted, true);
  assert.equal(view.list.url.searchParams.get('size'), '10');
  const [current, other] = view.elements['version-links'].childNodes;
  assert.equal(current.getAttribute('aria-current'), 'page');
  assert.equal(other.href, '/eink/series/s2?sort=bgmRank%2Casc&merge=1');
  assert.equal(view.elements['search-merge'].value, '1');
});

test('capacity and full-width cover slots fit the measured grid', () => {
  for (const [width, height, viewportHeight, cols, rows] of [
    [344, 673, 800, 2, 3],
    [584, 673, 800, 3, 3],
    [752, 897, 1024, 4, 4],
    [1184, 673, 800, 5, 3],
    [564, 161, 270, 3, 1],
    [564, 127, 270, 3, 1],
  ]) {
    const view = shell('/eink', { width, height, viewportHeight });
    assert.equal(Number(view.list.url.searchParams.get('size')), cols * rows);
    const { frame } = thumbnail(view, series, 'series', true);
    const cardWidth = parseInt(view.card.style.width);
    const cardHeight = parseInt(view.card.style.height);
    assert.equal(view.card.style.margin, '3px 4px');
    assert.ok((cardWidth + 8) * cols <= width);
    assert.ok((cardHeight + 6) * rows <= height);
    assert.equal(parseInt(frame.style.width), cardWidth - 8);
    assert.equal(view.elements.grid.className, viewportHeight <= 370 ? 'compact-tiles' : '');
    assert.equal(parseInt(frame.style.height), cardHeight - (viewportHeight <= 370 ? 44 : 62));
  }
});

test('account re-registers the browser without overwriting its saved profile', async () => {
  const start = app.indexOf('  function browserDeviceLabel()');
  const end = app.indexOf('  async function renderAccountPage()', start);
  assert.ok(start >= 0 && end > start);
  const calls = [];
  const controls = { '#acc-eink-open': {}, '#acc-eink-toggle': {} };
  const panel = {
    querySelector: (selector) => controls[selector],
    querySelectorAll: () => [],
  };
  const state = { auth: { userId: 'alice' } };
  const current = { deviceId: 'browser-id', label: '<Tablet>', isEink: true, current: true, lastSeenAt: 10 };
  const remote = { ...current, deviceId: 'remote-id', label: 'Remote', current: false };
  const context = {
    panel, current, state, navigator: { userAgent: 'Android Chrome/66' }, window: {},
    document: { cookie: 'other=x; fk115_device_id=browser-id' },
    sessionStorage: { removeItem() {} },
    esc: (text) => text.replace(/</g, '&lt;'),
    fmtTime: (value) => String(value),
    api: async (url, { method = 'GET', body } = {}) => {
      calls.push({ url, method, body: body && JSON.parse(JSON.stringify(body)) });
      if (method === 'GET') return [current, remote];
      if (method === 'PATCH') return { ...current, ...body };
    },
  };
  vm.createContext(context);
  await vm.runInContext(app.slice(start, end) + 'renderAccountDevices(panel, current, () => true)', context);
  assert.deepEqual(calls[0], {
    url: '/admin/api/me/devices/register', method: 'POST', body: { deviceId: 'browser-id', label: '' },
  });
  assert.equal(calls[1].url, '/admin/api/me/devices');
  assert.equal(state.auth.einkDevice, true);
  assert.match(panel.innerHTML, /&lt;Tablet/);
  assert.match(panel.innerHTML, /remote-id/);
  assert.match(panel.innerHTML, /href="\/eink"/);
  await controls['#acc-eink-toggle'].onclick();
  assert.deepEqual(calls[2], {
    url: '/admin/api/me/devices/browser-id', method: 'PATCH', body: { isEink: false },
  });
  assert.equal(state.auth.einkDevice, false);
});
