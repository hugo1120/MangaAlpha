const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const app = readFileSync('internal/httpserver/static/ui/app.js', 'utf8');

function load(start, end, bindings = {}) {
  const from = app.indexOf(start);
  const to = app.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from);
  const sandbox = vm.createContext(bindings);
  vm.runInContext(app.slice(from, to), sandbox);
  return sandbox;
}

test('Kobo upload badges give completion precedence and round in-progress percentages', () => {
  const { koboProgressBadge } = load('  function koboProgressBadge', '  async function renderKoboSend');
  assert.match(koboProgressBadge({ completed: true, progressPercent: 44 }), /已读/);
  assert.match(koboProgressBadge({ progressPercent: 44.7 }), /在读 45%/);
  assert.match(koboProgressBadge({ progressPercent: 0 }), /未读/);
});

test('Kobo device forms preserve the empty default model and send typed preferences', () => {
  const { koboDevicePayload } = load('  function koboDevicePayload', '  async function renderKoboDevices');
  const elements = {
    name: { value: ' Fixture ' }, modelId: { value: '' }, readingDirection: { value: 'RTL' }, spreadMode: { value: 'split' },
    customWidth: { value: '' }, customHeight: { value: '' }, gamma: { value: '1.2' },
    isColor: { checked: false }, cropMargins: { checked: true }, antiRainbow: { checked: false }, unreadOnly: { checked: true },
  };
  assert.deepEqual(JSON.parse(JSON.stringify(koboDevicePayload(elements))), {
    name: 'Fixture', modelId: '', readingDirection: 'RTL', spreadMode: 'split',
    customWidth: 0, customHeight: 0, gamma: 1.2, isColor: false, cropMargins: true, antiRainbow: false, unreadOnly: true,
  });
});

test('Kobo opt-in restores the checkbox after a failed write and preconverts the current list', async () => {
  const toggle = { checked: true };
  const convert = { hidden: true };
  const calls = [];
  const panel = { querySelector: key => key === '#kobo-list-sync' ? toggle : convert };
  let fail = true;
  const { bindKoboListControls } = load('  function bindKoboListControls', '  function browserDeviceLabel', {
    api: async (url, { method, body }) => {
      calls.push({ url, method, body: JSON.parse(JSON.stringify(body)) });
      if (fail) throw new Error('write failed');
      return { queuedCount: 1 };
    },
    toast() {},
  });
  bindKoboListControls(panel, 'readlists', 'fixture', () => true);
  await toggle.onchange();
  assert.equal(toggle.checked, false);
  assert.equal(toggle.disabled, false);
  assert.equal(convert.hidden, true);
  fail = false;
  toggle.checked = true;
  await toggle.onchange();
  assert.equal(convert.hidden, false);
  await convert.onclick();
  assert.deepEqual(calls.at(-1), {
    url: '/admin/api/me/kobo/preconvert', method: 'POST', body: { readListId: 'fixture' },
  });
});
