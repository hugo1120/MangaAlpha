const assert = require('node:assert/strict');
const fs = require('node:fs');
const { stripTypeScriptTypes } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../web/reader/host/KomgaHostBridge.ts'), 'utf8')
  .replace(/^import .*;$/gm, '')
  .replace(/^export /gm, '');
const bridgeScript = new vm.Script(stripTypeScriptTypes(source) + '\nglobalThis.bridge = KomgaHostBridge;');
const globalSetting = 'webui.reader.globalMeta';
const seriesSetting = 'webui.reader.series.example';
const pendingKey = 'fk115_reader_pending_meta_v1:u:reader';

function readerBrowser() {
  const storage = new Map();
  const localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    key: (index) => Array.from(storage.keys())[index] ?? null,
    get length() { return storage.size; },
  };
  const server = {
    remote: {},
    rejectPatches: false,
    requests: [],
    async fetch(url, init) {
      this.requests.push({ url, method: init.method });
      if (url === '/api/v2/users/me') return Response.json({ id: 'reader' });
      assert.equal(init.headers.get('X-FK115-User-Id'), 'reader');
      if (url.endsWith('/list')) {
        return Response.json(Object.fromEntries(Object.entries(this.remote)
          .map(([key, meta]) => [key, { value: JSON.stringify(meta) }])));
      }
      assert.equal(url, '/api/v1/client-settings/user');
      assert.equal(init.method, 'PATCH');
      if (this.rejectPatches) return new Response(null, { status: 503 });
      for (const [key, { changes }] of Object.entries(JSON.parse(init.body))) {
        const meta = this.remote[key] ??= {};
        for (const [field, value] of Object.entries(changes)) {
          if (value === null) delete meta[field];
          else meta[field] = value;
        }
      }
      return new Response(null, { status: 204 });
    },
  };
  function openReader() {
    const window = new EventTarget();
    const document = new EventTarget();
    const context = vm.createContext({
      window, document, localStorage, Headers, fetch: server.fetch.bind(server),
    });
    bridgeScript.runInContext(context);
    const { bridge } = context;
    const resumable = (target, event) => new Promise((resolve) => {
      bridge.onReaderMetadataRefreshed = resolve;
      target.dispatchEvent(new Event(event));
    });
    return {
      bridge,
      document,
      reconnect: () => resumable(window, 'online'),
      foreground: () => resumable(document, 'visibilitychange'),
    };
  }
  return { openReader, server, storage };
}

test('failed reader PATCH retains per-user edits and tombstones through a reload and reconnect', { timeout: 3000 }, async () => {
  const { openReader, server, storage } = readerBrowser();
  server.remote = {
    [globalSetting]: { keep: 'server', remove: 'old' },
    [seriesSetting]: { remove: 'old', unrelated: 'server' },
  };
  const { bridge } = openReader();
  server.rejectPatches = true;
  await bridge.executeOperation('UPDATE_GLOBAL_METADATA', {
    hasUpdates: true, updateInput: { metas: [{ key: 'local', value: 'edited' }] },
    hasPostUpdateDeletions: true, postUpdateDeleteInput: { keys: ['remove'] },
  });
  const id = bridge.getOrCreateMangaId('example');
  await bridge.executeOperation('UPDATE_MANGA_METADATA', {
    hasUpdates: true, updateInput: { metas: [{ mangaId: id, key: 'local', value: 'edited' }] },
    hasPostUpdateDeletions: true, postUpdateDeleteInput: { mangaId: id, keys: ['remove'] },
  });
  assert.deepEqual(JSON.parse(storage.get(pendingKey)), {
    [globalSetting]: { local: 'edited', remove: null },
    [seriesSetting]: { local: 'edited', remove: null },
  });
  assert.equal(server.remote[seriesSetting].remove, 'old');
  server.remote[globalSetting].keep = 'changed on another device';
  server.remote[seriesSetting].unrelated = 'changed on another device';

  const reopened = openReader();
  const settings = await reopened.bridge.executeOperation('GET_GLOBAL_METADATAS', {});
  assert.equal(settings.metas.nodes.find(({ key }) => key === 'local')?.value, 'edited');
  assert.equal(settings.metas.nodes.some(({ key }) => key === 'remove'), false);

  server.rejectPatches = false;
  await reopened.reconnect();
  assert.deepEqual(JSON.parse(storage.get(pendingKey)), {});
  assert.deepEqual(server.remote, {
    [globalSetting]: { keep: 'changed on another device', local: 'edited' },
    [seriesSetting]: { unrelated: 'changed on another device', local: 'edited' },
  });
});

test('foreground refresh clears remote deletions from an already-open reader cache', { timeout: 3000 }, async () => {
  const { openReader, server, storage } = readerBrowser();
  server.remote = {
    [globalSetting]: { remove: 'global', keep: 'global' },
    [seriesSetting]: { remove: 'series' },
  };
  const reader = openReader();
  await reader.bridge.executeOperation('GET_GLOBAL_METADATAS', {});
  const seriesCache = 'fk115_reader_series_meta_v2:u:reader:example';
  storage.set(seriesCache, JSON.stringify({ ...JSON.parse(storage.get(seriesCache)), fk115_local: '1' }));
  const otherUser = 'fk115_reader_series_meta_v2:u:another:example';
  storage.set(otherUser, '{"remove":"another user"}');
  delete server.remote[globalSetting].remove;
  delete server.remote[seriesSetting];

  await reader.foreground();
  const result = await reader.bridge.executeOperation('GET_GLOBAL_METADATA', { key: 'remove' });
  assert.equal(result.meta, null);
  assert.deepEqual(JSON.parse(storage.get(seriesCache)), { fk115_local: '1' });
  assert.deepEqual(JSON.parse(storage.get(otherUser)), { remove: 'another user' });
  assert.equal(server.requests.some(({ method }) => method === 'PATCH'), false);
});
