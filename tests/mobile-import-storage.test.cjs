const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const {createAppContext} = require('./app-vm.cjs');

const road = 'Fv64_S1D1';
const original = 'Rv70_S1D1';
const recoveryKey = 'mr_veg_import_recovery_v1';
const routeStore = 'mr_veg_route_log_v1';
const snapshotKey = '__kjorelogg_progress_state_v3';
const input = {
  app: 'mr-veg-gps',
  state: {driven: [road], skip: ['Fv100_S2D1'], deletedGeom: ['Fv100_S2D1']},
  directionState: {[road]: {fwd: true, rev: true}},
  routeLog: {[road]: {fwd: [[5, 62.3, 7.1], [9, 62.31, 7.11]]}},
  geomCache: {[road]: {key: road, parts: [[[7.1, 62.3], [7.11, 62.31]]]}},
  roadComments: {[road]: {text: 'Kontrollert', ts: 32}},
  asphaltPlan: [{id: 'MR1', nr: 64, source: 'Asfaltplan'}],
  indexedDB: {appdata: [{key: 'ekstra', value: {count: 2}}]}
};
const file = data => ({text: async () => JSON.stringify(data)});
const quota = () => Object.assign(Error('Storage quota exceeded'), {name: 'QuotaExceededError'});

// IDB writes are staged until oncomplete. Aborts can occur after every put request was accepted.
function device() {
  const d = {rows: new Map(), local: new Map(), transactions: [], failIDB: false, failLocal: false};
  d.db = {transaction() {
    const changes = new Map();
    const tx = {objectStore() {return {
      put(record, key) {changes.set(key, structuredClone(record))},
      delete(key) {changes.set(key, undefined)}
    }}};
    d.transactions.push(changes);
    queueMicrotask(() => {
      if (d.failIDB) {
        tx.onerror({target: {error: quota()}});
        tx.onabort();
      } else {
        for (const [key, record] of changes) {
          if (record === undefined) d.rows.delete(key);
          else d.rows.set(key, record);
        }
        tx.oncomplete();
      }
    });
    return tx;
  }};
  return d;
}

async function boot(d, {withoutIDB = false} = {}) {
  const ctx = createAppContext({
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    console: {log() {}, warn() {}, error() {}},
    indexedDB: withoutIDB ? undefined : {}, db: d.db,
    localStorage: {
      getItem: k => d.local.get(k) ?? null,
      setItem(k, v) {if (d.failLocal) throw quota(); d.local.set(k, v)},
      removeItem(k) {if (k !== recoveryKey || !d.keepManifest) d.local.delete(k)}
    },
    read: async k => {if (d.failRead) throw Error('Database unavailable'); return structuredClone(d.rows.get(k))},
    write: async (k, value) => {
      if (d.failIDB) throw quota();
      d.rows.set(k, {value: structuredClone(value), ts: Date.now()});
      return true;
    },
    showMessage: text => { d.message = text; }
  });
  const run = script => vm.runInContext(script, ctx);
  await run(`(async()=>{
    openIDB=async()=>db;
    idbGetAppDataRecord=read;
    idbGetAppData=async k=>(await read(k))?.value;
    idbSetAppData=write;
    setMessage=showMessage;
    showAllImportedProgress=rebuildMapIfNeeded=renderAllViews=updateOfflineCacheInfo=()=>{};
    await loadPersistentAppState();
    _appReady=true;
  })()`);
  return {run, importFile: data => ctx.importAppDataFromFile(file(data))};
}

test('backup commits six stores and extras in one transaction and survives reload and repeated import', async () => {
  const d = device();
  const app = await boot(d);
  for (let i=0; i<2; i++) await app.importFile(input);
  assert.equal(d.transactions.length, 2);
  assert.equal(d.transactions[0].size, 8);
  assert.equal(d.rows.has(snapshotKey), false);
  assert.deepEqual(d.rows.get('ekstra').value, {count: 2});
  const reopened = await boot(d);
  assert.equal(reopened.run(`routeLog['${road}'].fwd.length`), 2);
  assert.equal(reopened.run(`drivenKeys.has('${road}')`), true);
  assert.equal(reopened.run(`roadComments['${road}'].text`), 'Kontrollert');
  assert.equal(reopened.run("asphaltPlan[0].id"), 'MR1');
  assert.equal(reopened.run("deletedGeomKeys.has('Fv100_S2D1')"), true);
});

test('an aborted IDB import survives reload in a verified local copy with edits and migrates when writable', async () => {
  const d = device();
  const app = await boot(d);
  d.failIDB = true;
  await app.importFile(input);
  assert.match(d.message, /lokale reserve/);
  assert.ok(d.local.has(recoveryKey));
  const offline = await boot(d, {withoutIDB: true});
  assert.equal(offline.run(`roadComments['${road}'].text`), 'Kontrollert');
  await offline.run(`roadComments['${road}'].text='Ny merknad';saveRoadComments();flushPendingIdbWrites()`);
  const recovered = await boot(d);
  assert.equal(recovered.run(`roadComments['${road}'].text`), 'Ny merknad');
  assert.equal(recovered.run(`routeLog['${road}'].fwd[1].ts`), 9);
  d.failIDB = false;
  const migrated = await boot(d);
  assert.equal(d.local.has(recoveryKey), false);
  assert.equal(migrated.run(`roadComments['${road}'].text`), 'Ny merknad');
  assert.deepEqual(d.rows.get('ekstra').value, {count: 2});
});

for (const [name, imported] of Object.entries({
  backup: input,
  GeoJSON: {type: 'FeatureCollection', features: [{
    type: 'Feature', properties: {key: road, status: 'done'},
    geometry: {type: 'LineString', coordinates: [[7.1,62.3],[7.11,62.31]]}
  }]}
})) {
  test(name + ' quota failure preserves previous log in RAM and after background flush and reload', async () => {
    const d = device();
    const app = await boot(d);
    await app.importFile({app: 'mr-veg-gps', state: {driven: [original]}, routeLog: {[original]: input.routeLog[road]}});
    const previousRows = structuredClone(d.rows);
    d.failIDB = d.failLocal = true;
    await assert.rejects(app.importFile(imported), /IndexedDB: for lite ledig lagringsplass. Lokal reserve: for lite/);
    assert.equal(app.run(`drivenKeys.has('${original}') && !drivenKeys.has('${road}')`), true);
    assert.deepEqual(d.rows, previousRows);
    d.failIDB = d.failLocal = false;
    await app.run('flushForAppHidden(); flushPendingIdbWrites()');
    const restored = await boot(d);
    assert.equal(restored.run(`Object.keys(routeLog).join()`), original);
    assert.equal(restored.run(`routeLog['${original}'].fwd.length`), 2);
    assert.equal(d.local.has(recoveryKey), false);
    await restored.importFile(imported);
    assert.equal(restored.run(`drivenKeys.has('${road}')`), true);
  });
}

test('legacy localStorage-only backup retains driven points and direction flags', async () => {
  const d = device();
  const app = await boot(d, {withoutIDB: true});
  await app.importFile({app:'mr-veg-gps',localStorage:{
    mr_veg_dir_state_v1:JSON.stringify(input.directionState),
    [routeStore]: JSON.stringify(input.routeLog)
  }});
  const reopened = await boot(d, {withoutIDB: true});
  assert.equal(reopened.run(`routeLog['${road}'].fwd.length`), 2);
  assert.equal(reopened.run(`directionState['${road}'].rev`), true);
});

test('unread existing database prevents import, including writes to recovery', async () => {
  const d = device();
  const app = await boot(d);
  app.run('_appReady=false');
  await assert.rejects(app.importFile(input), /eksisterende loggen/);
  assert.equal(d.transactions.length, 0);
  assert.equal(d.local.has(recoveryKey), false);
});


test('interruption after IDB commit cannot restore an older import over confirmed progress', async () => {
  const d = device();
  const app = await boot(d);
  d.failIDB = true;
  await app.importFile(input);
  d.failIDB = false;
  d.keepManifest = true;
  await app.importFile({app:'mr-veg-gps',state:{driven:[original]},routeLog:{[original]: input.routeLog[road]}});
  assert.ok(d.local.has(recoveryKey));
  d.keepManifest = false;
  const reopened = await boot(d);
  assert.equal(reopened.run('Object.keys(routeLog).join()'), original);
  assert.equal(d.local.has(recoveryKey), false);
});

test('an unchanged reserve is left alone on open and an older tab cannot overwrite a newer edit', async () => {
  const d = device();
  const first = await boot(d, {withoutIDB:true});
  await first.importFile(input);
  const saved = d.local.get(recoveryKey);
  const second = await boot(d, {withoutIDB:true});
  assert.equal(d.local.get(recoveryKey), saved);
  assert.equal(await first.run(`roadComments['${road}'].text='Ny'; saveRoadComments(); flushPendingIdbWrites()`), true);
  assert.equal(await second.run(`roadComments['${road}'].text='Gammel fane'; saveRoadComments(); flushPendingIdbWrites()`), false);
  assert.equal(second.run(`roadComments['${road}'].text`), 'Gammel fane');
  const reopened = await boot(d, {withoutIDB:true});
  assert.equal(reopened.run(`roadComments['${road}'].text`), 'Ny');
});

test('optional snapshot failure leaves confirmed primary stores usable', async () => {
  const app = await boot(device());
  await app.run(`idbSetAppData=async (k,v)=>{if(k===PROGRESS_IDB_KEY)throw Error('quota');return write(k,v)}`);
  assert.equal(await app.run('flushProgressPersistence()'), true);
  assert.equal(app.run('_storageFailures.size'), 0);
});


test('a recovery copy and unreadable IDB receipt stop boot without changing either version', async () => {
  const d = device();
  const app = await boot(d);
  d.failIDB = true;
  await app.importFile(input);
  const saved = d.local.get(recoveryKey);
  const previousRows = structuredClone(d.rows);
  d.failRead = true;
  d.failIDB = false;
  await assert.rejects(boot(d), /En lokal importkopi finnes.*nyest/);
  assert.deepEqual(d.rows, previousRows);
  assert.equal(d.local.get(recoveryKey), saved);
});
