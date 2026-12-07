const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {createAppContext} = require('./app-vm.cjs');

const required = ['tiles', 'appdata', 'progress_snapshots'];
function database(names) {
  const stores = new Set(names);
  return {
    stores,
    objectStoreNames: {contains: name => stores.has(name)},
    createObjectStore: name => stores.add(name),
    close() { this.closed = true; }
  };
}

function session(open) {
  const context = createAppContext({indexedDB: {open}});
  return () => vm.runInContext('openIDB()', context);
}
function succeed(db) {
  const req = {result: db};
  queueMicrotask(() => req.onsuccess());
  return req;
}
function fail(name) {
  const req = {error: Object.assign(new Error(name), {name})};
  queueMicrotask(() => req.onerror());
  return req;
}

test('V3 creates missing app stores without removing earlier ones; concurrent callers share a connection', async () => {
  const db = database(['tiles', 'existing']);
  const versions = [];
  const open = session((name, version) => {
    assert.equal(name, 'nvdb_tiles');
    versions.push(version);
    const req = {result: db};
    queueMicrotask(() => { req.onupgradeneeded(); req.onsuccess(); });
    return req;
  });
  const [one, two] = await Promise.all([open(), open()]);
  assert.equal(one, two);
  assert.equal(one, await open());
  assert.deepEqual(versions, [3]);
  assert.deepEqual([...db.stores].sort(), [...required, 'existing'].sort());
});

test('existing V4 sync schema opens and preserves its extra stores after V3 returns VersionError', async () => {
  const db = database([...required, 'sync_outbox', 'sync_meta']);
  db.createObjectStore = () => assert.fail('Should not alter the V4 schema');
  const versions = [];
  const open = session((_, version) => {
    versions.push(version);
    return version === 3 ? fail('VersionError') : succeed(db);
  });
  assert.equal(await open(), db);
  assert.deepEqual(versions, [3, 4]);
  assert.equal(db.stores.size, 5);
});

test('unreadable or incompatible databases do not silently start with fresh stores', async () => {
  const db = database(['tiles', 'sync_outbox']);
  const versions = [];
  const open = session((_, version) => {
    versions.push(version);
    return version === 3 ? fail('VersionError') : succeed(db);
  });
  await assert.rejects(open(), /mangler et nødvendig lager/);
  assert.equal(db.closed, true);
  assert.deepEqual(versions, [3, 4]);
  const denied = session((_, version) => {
    assert.equal(version, 3);
    return fail('SecurityError');
  });
  await assert.rejects(denied(), {name: 'SecurityError'});
});

test('a blocked upgrade is rejected, its late upgrade is aborted and a new open can succeed', async () => {
  const db = database(required);
  let blocked;
  let aborted = false;
  const open = session(() => {
    if (blocked) return succeed(db);
    blocked = {result: db, transaction: {abort() { aborted = true; }}};
    queueMicrotask(() => blocked.onblocked());
    return blocked;
  });
  await assert.rejects(open(), /annen Kjørelogg-fane/);
  blocked.onupgradeneeded();
  assert.equal(aborted, true);
  assert.equal(await open(), db);
});

test('a database deleted during the V3-to-V4 retry cannot accidentally be recreated as V4', async () => {
  const db = database([]);
  let aborted = false;
  const open = session((_, version) => {
    if (version === 3) return fail('VersionError');
    const req = {result: db, transaction: {abort() { aborted = true; }},
      error: Object.assign(new Error('abort'), {name: 'AbortError'})};
    queueMicrotask(() => {req.onupgradeneeded(); req.onerror();});
    return req;
  });
  await assert.rejects(open(), {name: 'AbortError'});
  assert.equal(aborted, true);
  assert.equal(db.stores.size, 0);
});
