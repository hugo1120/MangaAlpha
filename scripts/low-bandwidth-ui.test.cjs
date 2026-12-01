const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const source = readFileSync('internal/httpserver/static/ui/app.js', 'utf8');

test('policy options and account preference controls use the settings contract', async () => {
  const options = source.match(/<select id="low-bandwidth-policy"[\s\S]*?<\/select>/)[0];
  assert.deepEqual([...options.matchAll(/<option value="([^"]+)"/g)].map(match => match[1]),
    ['off', 'default_on', 'force_on']);
  assert.match(source, /'volume_index_prefetch_remaining_pages', 'low_bandwidth_policy'/);

  const controls = {
    'acc-low-bandwidth': {},
    'acc-low-bandwidth-hint': {},
    'acc-low-bandwidth-reset': {},
  };
  const state = { auth: { userId: 'reader' } };
  const calls = [];
  let next = { lowBandwidthPolicy: 'force_on', lowBandwidthMode: false, lowBandwidthEffective: true };
  const context = vm.createContext({
    document: { getElementById: id => controls[id] },
    state, uid: 'reader', routeSeq: 1, seq: 1,
    preferences: { lowBandwidthPolicy: 'default_on', lowBandwidthMode: null, lowBandwidthEffective: true },
    api: async (url, opts) => {
      calls.push([url, opts.method, JSON.parse(JSON.stringify(opts.body))]);
      return { preferences: next };
    },
  });
  const start = source.indexOf('      const bandwidthToggle =');
  const end = source.indexOf('      const nsfwToggle =', start);
  vm.runInContext(source.slice(start, end), context);

  const toggle = controls['acc-low-bandwidth'];
  const hint = controls['acc-low-bandwidth-hint'];
  const reset = controls['acc-low-bandwidth-reset'];
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, false);
  assert.equal(reset.hidden, true);

  toggle.checked = false;
  await toggle.onchange();
  assert.deepEqual(calls, [['/admin/api/me/preferences', 'PUT', { lowBandwidthMode: false }]]);
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, true);
  assert.equal(hint.hidden, false);

  context.preferences = { lowBandwidthPolicy: 'off', lowBandwidthMode: true, lowBandwidthEffective: true };
  vm.runInContext('syncBandwidth()', context);
  assert.equal(reset.hidden, false);
  next = { lowBandwidthPolicy: 'off', lowBandwidthMode: null, lowBandwidthEffective: false };
  await reset.onclick();
  assert.deepEqual(calls[1][2], { clearLowBandwidthMode: true });
  assert.equal(toggle.checked, false);
});

test('cellular download retries once only after user confirmation', async () => {
  const start = source.indexOf('  async function startOfflineDownload(');
  const end = source.indexOf('  function recoverUserContext(', start);
  const error = Object.assign(new Error('当前处于移动蜂窝网络，下载离线数据可能消耗较多流量'), {
    status: 409, code: 'CELLULAR_CONFIRM_REQUIRED',
  });
  assert.match(source, /err\.code = data && \(data\.code \|\| data\.error\)/);
  for (const [confirm, switchUser, attempts] of [[true, false, 2], [false, false, 1], [true, true, 1]]) {
    const requests = [];
    const state = { auth: { userId: 'owner' } };
    const context = {
      state,
      api: async (url, opts) => {
        requests.push([url, JSON.parse(JSON.stringify(opts.body))]);
        if (requests.length === 1) throw error;
      },
      confirmModal: async message => {
        assert.equal(message, error.message);
        if (switchUser) state.auth.userId = 'another';
        return confirm;
      },
    };
    const download = vm.runInNewContext(source.slice(start, end) + '\nstartOfflineDownload', context);
    const url = '/admin/api/bangumi/archive/update';
    assert.equal(await download(url, { force: true }), attempts === 2);
    assert.equal(requests.length, attempts);
    assert.deepEqual(requests[0], [url, { force: true }]);
    if (attempts === 2) assert.deepEqual(requests[1], [url, { force: true, allowCellular: true }]);
  }
});
