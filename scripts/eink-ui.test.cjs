const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const staticRoot = 'internal/httpserver/static';
const app = readFileSync(staticRoot + '/ui/app.js', 'utf8');
const eink = readFileSync(staticRoot + '/eink/eink.js', 'utf8');
const css = readFileSync(staticRoot + '/eink/eink.css', 'utf8');

test('e-ink uses legacy syntax, XHR, and black-and-white styling', () => {
  assert.doesNotThrow(() => new vm.Script(eink));
  assert.doesNotMatch(eink, /=>|\?\.|\?\?|\*\*|\.\.\.|\x60|\b(?:const|let|class|async|await|import|export|yield)\s/);
  assert.match(eink, /new XMLHttpRequest\(\)/);
  assert.match(eink, /window\.__fk115EinkKey = function/);
  assert.doesNotMatch(eink, /\b(?:fetch|URLSearchParams)\s*\(/);
  assert.doesNotMatch(css, /\b(?:transition|animation|box-shadow|backdrop-filter|opacity|gap)\s*:/);
  const colors = [...css.matchAll(/#[0-9a-f]{6}\b/gi)].map(([color]) => color);
  assert.deepEqual([...new Set(colors)].sort(), ['#000000', '#FFFFFF']);
  assert.match(css, /html, body\s*{[^}]*overflow:\s*hidden/);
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
