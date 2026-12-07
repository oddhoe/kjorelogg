const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const {createAppContext} = require('./app-vm.cjs');

const SOURCE = 'https://dronesoner.no/data/forbud_nsm_sensor.geojson';
const CACHE_KEY = '__nsm_zones_v1';
const NOW = Date.parse('2026-12-05T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const clone = value => JSON.parse(JSON.stringify(value));

function zones(overrides = {}) {
  return {
    type: 'FeatureCollection', source: SOURCE,
    retrieved: '2026-12-04', sourceCheckedAt: '2026-12-04T12:00:00Z',
    sourceDataLastEditedAt: '2024-11-01T10:00:00Z', sourceMissingGeometryCount: 0,
    features: [{type: 'Feature', properties: {navn: 'Syntetisk testsone'},
      geometry: {type: 'Polygon', coordinates: [
        [[7, 62], [7.01, 62], [7.01, 62.01], [7, 62.01], [7, 62]]
      ]}}],
    ...overrides
  };
}

function response(data = zones(), status = 200) {
  return {ok: status >= 200 && status < 300, status,
    headers: {get: () => null}, json: async () => clone(data)};
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {resolve = yes; reject = no;});
  return {promise, resolve, reject};
}

// Exercise the actual inline application. Only external I/O and time are replaced.
function app(options = {}) {
  const clock = {time: NOW};
  const timers = new Map();
  const cache = new Map();
  const calls = [], writes = [], warnings = [];
  let timerId = 0;
  if (options.cached) cache.set(CACHE_KEY, clone(options.cached));
  const state = {
    fetch: options.fetch || (async () => response()),
    read: options.read || (async key => clone(cache.get(key) ?? null)),
    write: options.write || (async (key, value) => {cache.set(key, clone(value)); return true;})
  };
  const setTimer = (fn, delay = 0, interval = false, args = []) => {
    const id = ++timerId;
    timers.set(id, {fn, due: clock.time + Math.max(0, Number(delay) || 0), delay, interval, args});
    return id;
  };
  const context = createAppContext({
    AbortController, queueMicrotask,
    indexedDB: options.noStorage ? undefined : {},
    navigator: {onLine: options.online !== false},
    Date: class extends Date {
      constructor(...args) {super(...(args.length ? args : [clock.time]));}
      static now() {return clock.time;}
    },
    console: {log() {}, error() {}, warn(...args) {warnings.push(args);}},
    fetch: (...args) => {calls.push(args); return state.fetch(...args);},
    setTimeout: (fn, delay, ...args) => setTimer(fn, delay, false, args),
    clearTimeout: id => timers.delete(id),
    setInterval: (fn, delay, ...args) => setTimer(fn, delay, true, args),
    clearInterval: id => timers.delete(id),
    ...options.globals
  });
  context.idbGetAppData = key => state.read(key);
  context.idbSetAppData = (key, value) => {
    writes.push({key, value: clone(value)});
    return state.write(key, value);
  };
  const evaluate = source => vm.runInContext(source, context);
  if (options.offline) evaluate('offlineMode = true');
  async function settle() {for (let i = 0; i < 25; i++) await Promise.resolve();}
  async function advance(ms) {
    await settle();
    const target = clock.time + ms;
    let iterations = 0;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.due <= target)
        .sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      assert.ok(++iterations < 100, 'fake timer loop did not settle');
      const [id, timer] = next;
      timers.delete(id);
      clock.time = timer.due;
      if (timer.interval) timers.set(id, {...timer, due: clock.time + timer.delay});
      timer.fn(...timer.args);
      await settle();
    }
    clock.time = target;
    await settle();
  }
  return {context, evaluate, clock, timers, cache, calls, writes, warnings, state, settle, advance,
    load: options => context.loadNsmZones(options),
    validate: data => context.validateNsmZones(data),
    freshness: data => context.getNsmFreshness(data, clock.time),
    status: (result, options) => context.getNsmStatus(result, options, clock.time)};
}

function cacheRecord(data = zones(), savedAt = NOW - 1000) {
  return {schema: 1, data, savedAt};
}

test('NSM accepts complete Polygon/MultiPolygon data and missing optional properties', () => {
  const subject = app();
  const data = zones();
  data.features.push({...clone(data.features[0]), properties: null,
    geometry: {type: 'MultiPolygon', coordinates: [clone(data.features[0].geometry.coordinates)]}});
  delete data.features[0].properties;
  assert.equal(subject.validate(data), data);
});

test('NSM rejects incomplete collections and invalid geometry instead of reporting an empty map as loaded', async t => {
  const cases = [
    ['null collection', () => null],
    ['wrong collection type', () => zones({type: 'Feature'})],
    ['missing features', () => {const data = zones(); delete data.features; return data;}],
    ['empty features', () => zones({features: []})],
    ['foreign source', () => zones({source: 'https://example.invalid/unrelated.geojson'})],
    ['null feature', () => zones({features: [null]})],
    ['wrong feature type', () => {const data = zones(); data.features[0].type = 'Unknown'; return data;}],
    ['null geometry', () => {const data = zones(); data.features[0].geometry = null; return data;}],
    ['line instead of zone', () => {const data = zones(); data.features[0].geometry = {type: 'LineString', coordinates: [[7, 62], [8, 63]]}; return data;}],
    ['empty polygon', () => {const data = zones(); data.features[0].geometry.coordinates = []; return data;}],
    ['empty multipolygon', () => {const data = zones(); data.features[0].geometry = {type: 'MultiPolygon', coordinates: []}; return data;}],
    ['short ring', () => {const data = zones(); data.features[0].geometry.coordinates = [[[7, 62], [8, 63], [7, 62]]]; return data;}],
    ['unclosed ring', () => {const data = zones(); data.features[0].geometry.coordinates[0][4] = [7.02, 62]; return data;}],
    ['longitude out of range', () => {const data = zones(); data.features[0].geometry.coordinates[0][1] = [181, 62]; return data;}],
    ['latitude out of range', () => {const data = zones(); data.features[0].geometry.coordinates[0][1] = [7, 91]; return data;}],
    ['nonfinite coordinate', () => {const data = zones(); data.features[0].geometry.coordinates[0][1] = [NaN, 62]; return data;}],
    ['string coordinate', () => {const data = zones(); data.features[0].geometry.coordinates[0][1] = ['7', 62]; return data;}],
    ['one corrupt zone among valid ones', () => {const data = zones(); data.features.push({type: 'Feature', properties: {}, geometry: null}); return data;}]
  ];
  const subject = app();
  for (const [name, build] of cases) await t.test(name, () => assert.throws(() => subject.validate(build())));
});

test('NSM freshness distinguishes source check, retrieval and technical source edit dates', () => {
  const subject = app();
  const fresh = subject.freshness(zones());
  assert.equal(fresh.checkedAt, Date.parse('2026-12-04T12:00:00Z'));
  assert.equal(fresh.retrievedAt, Date.parse('2026-12-04T00:00:00Z'));
  assert.equal(fresh.sourceEditedAt, Date.parse('2024-11-01T10:00:00Z'));
  assert.equal(fresh.stale, false, 'old edit date alone must not make a recently checked source stale');
  assert.equal(fresh.unknown, false);
  const legacy = zones({sourceCheckedAt: undefined});
  assert.equal(subject.freshness(legacy).unknown, true, 'a retrieval date does not prove a source check');
  assert.equal(subject.freshness(legacy).stale, false);
  const editOnly = zones({sourceCheckedAt: undefined, retrieved: undefined,
    sourceDataLastEditedAt: '2026-12-05T11:00:00Z'});
  assert.equal(subject.freshness(editOnly).unknown, true);
  assert.equal(subject.freshness(editOnly).checkedAt, null);
});

test('NSM staleness changes at seven days and never resets when a cached copy is saved again', () => {
  const subject = app();
  const checked = new Date(NOW - 7 * DAY).toISOString();
  const data = zones({sourceCheckedAt: checked, retrieved: '2026-12-05'});
  subject.clock.time = NOW - 1;
  assert.equal(subject.freshness(data).stale, false);
  subject.clock.time = NOW;
  assert.equal(subject.freshness(data).stale, true);
  assert.equal(subject.status({data, origin: 'cache', savedAt: NOW, warning: 'load-failed', storageWarning: null}).level, 'warning');
  const retrievalOnly = zones({sourceCheckedAt: undefined,
    retrieved: new Date(NOW - 8 * DAY).toISOString()});
  assert.equal(subject.freshness(retrievalOnly).stale, true);
});

test('NSM reports unknown source freshness for missing, invalid and future control dates', async t => {
  const subject = app();
  const dates = [undefined, null, '', 'not-a-date', '2026-02-30', '2026-12-06T12:00:00Z'];
  for (const sourceCheckedAt of dates) await t.test(String(sourceCheckedAt), () => {
    const data = zones({sourceCheckedAt});
    assert.equal(subject.freshness(data).unknown, true);
    assert.equal(subject.status({data, origin: 'file', savedAt: NOW, storageWarning: null, warning: null}).level, 'warning');
  });
});

test('NSM malformed retrieval or edit metadata cannot appear verified even with a valid control date', async t => {
  const subject = app();
  for (const field of ['retrieved', 'sourceDataLastEditedAt']) {
    for (const value of ['not-a-date', '2026-02-30', '2026-12-06T12:00:00Z']) {
      await t.test(field + ': ' + value, () => {
        const data = zones({[field]: value});
        const freshness = subject.freshness(data);
        assert.equal(freshness.unknown, true);
        assert.equal(freshness[field === 'retrieved' ? 'retrievedAt' : 'sourceEditedAt'], null);
        assert.equal(subject.status({data, origin: 'file', savedAt: NOW, warning: null, storageWarning: null}).level, 'warning');
      });
    }
  }
});

test('NSM known source geometry omissions remain available as information without suggesting a useless retry', () => {
  const subject = app();
  const data = zones({sourceMissingGeometryCount: 3});
  assert.equal(subject.freshness(data).missingGeometryCount, 3);
  const status = subject.status({data, origin: 'file', savedAt: NOW, storageWarning: null, warning: null});
  assert.equal(status.level, 'info');
  assert.equal(status.canRetry, false);
  assert.match([status.title, status.message, status.details].join(' '), /3/);
});

test('NSM offers retry only for failures that another read or render can address', async t => {
  const subject = app();
  const normal = {data: zones(), origin: 'file', savedAt: NOW, warning: null, storageWarning: false};
  const cases = [
    ['loaded', normal, {}, false],
    ['source geometry omissions', {...normal, data: zones({sourceMissingGeometryCount: 40})}, {}, false],
    ['unknown freshness', {...normal, data: zones({sourceCheckedAt: undefined})}, {}, false],
    ['stale copy', {...normal, data: zones({sourceCheckedAt: '2026-11-20T12:00:00Z', retrieved: '2026-11-20'})}, {}, false],
    ['offline copy', {...normal, origin: 'cache', warning: 'offline'}, {}, false],
    ['older available file', {...normal, origin: 'cache', warning: 'older-file'}, {}, false],
    ['failed new load', {...normal, origin: 'cache', warning: 'load-failed'}, {}, true],
    ['storage failure', {...normal, storageWarning: true}, {}, true],
    ['render failure', normal, {error: new Error('Simulated rendering failure')}, true],
    ['missing data', null, {error: new Error('Simulated loading failure')}, true]
  ];
  for (const [name, result, options, canRetry] of cases) await t.test(name, () => {
    const status = subject.status(result, options);
    assert.equal(status.canRetry, canRetry);
    assert.ok(status.label, 'the compact indicator must always describe the current state');
  });
});

test('NSM file success uses revalidation and persists original source metadata in its versioned cache', async () => {
  const data = zones();
  const subject = app({fetch: async () => response(data)});
  const result = await subject.load();
  assert.equal(result.origin, 'file');
  assert.equal(result.warning, null);
  assert.equal(result.savedAt, NOW);
  assert.equal(subject.calls.length, 1);
  assert.equal(subject.calls[0][0], './nsm-zones.geojson');
  assert.equal(subject.calls[0][1].cache, 'no-cache');
  await subject.settle();
  const saved = subject.cache.get(CACHE_KEY);
  assert.equal(saved.schema, 1);
  assert.equal(saved.savedAt, NOW);
  assert.deepEqual(saved.data, data);
  assert.equal(result.data.sourceCheckedAt, data.sourceCheckedAt);
  assert.equal(result.data.retrieved, data.retrieved);
});

test('NSM shares concurrent loads, reuses recent file results briefly and honors force reload', async () => {
  const pending = deferred();
  const subject = app({fetch: () => pending.promise});
  const first = subject.load(), second = subject.load();
  await subject.settle();
  assert.equal(subject.calls.length, 1);
  pending.resolve(response());
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(clone(a.data), clone(b.data));
  subject.state.fetch = async () => response();
  assert.equal((await subject.load()).origin, 'memory');
  assert.equal(subject.calls.length, 1);
  assert.equal((await subject.load({force: true})).origin, 'file');
  assert.equal(subject.calls.length, 2);
  subject.clock.time += 5 * 60 * 1000;
  assert.equal((await subject.load()).origin, 'file');
  assert.equal(subject.calls.length, 3);
});

test('NSM simulated HTTP, network, JSON and validation failures use a good cache without overwriting it', async t => {
  const failures = [
    ['HTTP 404', async () => response(null, 404)],
    ['HTTP 503', async () => response(null, 503)],
    ['offline network error', async () => {throw new TypeError('Simulated network failure');}],
    ['invalid JSON', async () => ({ok: true, status: 200, json: async () => {throw new SyntaxError('Simulated bad JSON');}})],
    ['empty dataset', async () => response(zones({features: []}))]
  ];
  for (const [name, fetch] of failures) await t.test(name, async () => {
    const cached = cacheRecord();
    const subject = app({cached, fetch});
    const result = await subject.load();
    assert.equal(result.origin, 'cache');
    assert.equal(result.warning, 'load-failed');
    assert.equal(result.savedAt, cached.savedAt);
    assert.deepEqual(clone(result.data), cached.data);
    assert.equal(subject.writes.length, 0);
    assert.equal(subject.status(result).level, 'warning');
  });
});

test('NSM failures without usable data reject, clear the pending request and allow a later retry', async () => {
  const subject = app({fetch: async () => response(null, 503)});
  await assert.rejects(subject.load());
  const missing = subject.status(null, {error: new Error('Simulated outage')});
  assert.equal(missing.level, 'error');
  assert.ok(missing.title && missing.message);
  subject.state.fetch = async () => response();
  assert.equal((await subject.load()).origin, 'file');
  assert.equal(subject.calls.length, 2);
});

test('NSM fallback cache is rechecked on the next load instead of becoming permanent in-memory success', async () => {
  const subject = app({cached: cacheRecord(), fetch: async () => response(null, 503)});
  assert.equal((await subject.load()).origin, 'cache');
  subject.state.fetch = async () => response();
  assert.equal((await subject.load()).origin, 'file');
  assert.equal(subject.calls.length, 2);
});

test('NSM keeps known newer cached data when a deployment supplies older or undated data', async t => {
  const older = zones({sourceCheckedAt: '2026-11-01T00:00:00Z', retrieved: '2026-11-01'});
  const undated = zones({sourceCheckedAt: undefined, retrieved: undefined});
  for (const [name, data] of [['older', older], ['undated', undated]]) await t.test(name, async () => {
    const cached = cacheRecord();
    const subject = app({cached, fetch: async () => response(data)});
    const result = await subject.load();
    assert.equal(result.origin, 'cache');
    assert.equal(result.warning, 'older-file');
    assert.deepEqual(clone(result.data), cached.data);
    assert.equal(subject.writes.length, 0);
    assert.equal(subject.status(result).level, 'warning');
  });
});

test('NSM a later retrieval without source verification cannot replace a previously checked cache', async () => {
  const verified = zones({sourceCheckedAt: '2026-12-04T12:00:00Z', retrieved: '2026-12-02'});
  verified.features[0].properties.navn = 'Kontrollert testsone';
  const unverified = zones({sourceCheckedAt: undefined, retrieved: '2026-12-05'});
  unverified.features[0].properties.navn = 'Ukontrollert endring';
  const subject = app({cached: cacheRecord(verified), fetch: async () => response(unverified)});
  const result = await subject.load();
  assert.equal(result.origin, 'cache');
  assert.equal(result.warning, 'older-file');
  assert.equal(result.data.features[0].properties.navn, 'Kontrollert testsone');
  assert.deepEqual(clone(result.data), verified);
  assert.equal(subject.writes.length, 0);
  assert.equal(subject.cache.get(CACHE_KEY).data.features[0].properties.navn, 'Kontrollert testsone');
});

test('NSM invalid cache schema, data or timestamps cannot mask a successful file load', async t => {
  const invalid = [
    {schema: 99, data: zones(), savedAt: NOW - 1000},
    {schema: 1, data: zones({features: []}), savedAt: NOW - 1000},
    {schema: 1, data: zones(), savedAt: 'yesterday'},
    {schema: 1, data: zones(), savedAt: NOW + DAY}
  ];
  for (const [i, cached] of invalid.entries()) await t.test(String(i + 1), async () => {
    const subject = app({cached});
    const result = await subject.load();
    assert.equal(result.origin, 'file');
    assert.equal(subject.calls.length, 1);
  });
});

test('NSM invalid cached data is never used as fallback after a load failure', async () => {
  const subject = app({cached: cacheRecord(zones({features: []})), fetch: async () => response(null, 503)});
  await assert.rejects(subject.load());
});

test('NSM replacing corrupt cached data clears its storage warning after a successful write', async () => {
  const subject = app({cached: cacheRecord(zones({features: []}))});
  const result = await subject.load();
  assert.equal(result.origin, 'file');
  assert.equal(result.storageWarning, false);
  assert.equal(subject.writes.length, 1);
  assert.deepEqual(subject.cache.get(CACHE_KEY).data, zones());
  assert.equal(subject.status(result).level, 'info');
});

test('NSM retries a failed initial read and clears the warning only after verifying the saved copy', async () => {
  const subject = app();
  const normalRead = subject.state.read;
  subject.state.read = async key => {
    subject.state.read = normalRead;
    throw new Error('First transaction interrupted');
  };
  const result = await subject.load();
  assert.equal(result.storageWarning, false);
  assert.deepEqual(subject.cache.get(CACHE_KEY).data, zones());
});

test('NSM avoids rewriting a verified identical copy, but persists changes even with identical dates', async () => {
  const cached = cacheRecord();
  const subject = app({cached});
  const same = await subject.load();
  assert.equal(same.savedAt, cached.savedAt);
  assert.equal(same.storageWarning, false);
  assert.equal(subject.writes.length, 0);
  const revised = zones();
  revised.features[0].properties.navn = 'Oppdatert';
  subject.state.fetch = async () => response(revised);
  await subject.load({force:true});
  assert.equal(subject.writes.length, 1);
  assert.deepEqual(subject.cache.get(CACHE_KEY).data, revised);
});

test('NSM invalid cache metadata cannot supply a fallback when the file is unavailable', async t => {
  for (const [name, cached] of [
    ['wrong schema', {...cacheRecord(), schema: 99}],
    ['missing timestamp', {...cacheRecord(), savedAt: null}],
    ['future timestamp', {...cacheRecord(), savedAt: NOW + DAY}]
  ]) await t.test(name, async () => {
    const subject = app({cached, fetch: async () => response(null, 503)});
    await assert.rejects(subject.load());
  });
});

test('NSM offline mode and a disconnected browser use local cache without a network call', async t => {
  for (const options of [{offline: true}, {online: false}]) await t.test(JSON.stringify(options), async () => {
    const subject = app({...options, cached: cacheRecord()});
    const result = await subject.load();
    assert.equal(result.origin, 'cache');
    assert.equal(result.warning, 'offline');
    assert.equal(subject.calls.length, 0);
    assert.equal(subject.status(result).level, 'warning');
  });
});

test('NSM can use the packaged local file offline when no persistent cache exists', async () => {
  const subject = app({offline: true});
  const result = await subject.load();
  assert.equal(result.origin, 'file');
  assert.equal(subject.calls[0][0], './nsm-zones.geojson');
  assert.equal(result.warning, 'offline');
});

test('NSM fetch and response-body timeouts fall back and release the request for retry', async t => {
  for (const phase of ['fetch', 'body']) await t.test(phase, async () => {
    const never = deferred();
    const fetch = phase === 'fetch' ? () => never.promise : async () => ({ok: true, status: 200, json: () => never.promise});
    const subject = app({cached: cacheRecord(), fetch});
    const pending = subject.load();
    await subject.advance(10_001);
    const result = await pending;
    assert.equal(result.origin, 'cache');
    assert.equal(result.warning, 'load-failed');
    assert.equal(subject.calls[0][1].signal.aborted, true);
    subject.state.fetch = async () => response();
    assert.equal((await subject.load()).origin, 'file');
    assert.equal(subject.calls.length, 2);
    never.resolve(phase === 'fetch' ? response(zones({retrieved: '2026-01-01'})) : zones({retrieved: '2026-01-01'}));
    await subject.settle();
    assert.equal(subject.cache.get(CACHE_KEY).data.retrieved, '2026-12-04', 'late timed-out data must not overwrite a later success');
  });
});

test('NSM a timed-out load without cache rejects instead of leaving the map loading indefinitely', async () => {
  const subject = app({fetch: () => new Promise(() => {})});
  const rejected = assert.rejects(subject.load());
  await subject.advance(10_001);
  await rejected;
});

test('NSM unavailable or failing storage does not prevent successful map data loading', async t => {
  const cases = [
    ['no IndexedDB', {noStorage: true}],
    ['read denied', {read: async () => {throw new Error('Simulated storage access denied');}}],
    ['write quota error', {write: async () => {throw new Error('Simulated quota exceeded');}}]
  ];
  for (const [name, options] of cases) await t.test(name, async () => {
    const subject = app(options);
    const result = await subject.load();
    assert.equal(result.origin, 'file');
    assert.equal(result.data.features.length, 1);
    assert.ok(result.storageWarning, 'storage limitation should be reported, not silently discarded');
    assert.equal(subject.status(result).level, 'warning');
    if (name === 'read denied') {
      assert.equal(subject.writes.length, 1);
      assert.deepEqual(subject.cache.get(CACHE_KEY).data, zones(), 'a successful write must not conceal the earlier read failure');
    }
  });
});

test('NSM blocked cache reads and writes are bounded and do not leave file loading stuck', async t => {
  for (const kind of ['read', 'write']) await t.test(kind, async () => {
    const subject = app({[kind]: () => new Promise(() => {})});
    const pending = subject.load();
    // Both the initial access and its verification have bounded timeouts.
    await subject.advance(3_001);
    const result = await pending;
    assert.equal(result.origin, 'file');
    assert.ok(result.storageWarning);
    assert.equal(subject.calls.length, 1);
    if (kind === 'read') {
      assert.equal(subject.writes.length, 1);
      assert.deepEqual(subject.cache.get(CACHE_KEY).data, zones(), 'a successful write must not conceal a blocked read');
    }
  });
});

test('NSM secondary storage keeps only public zone data and survives a new, offline session', async () => {
  let stored;
  const globals = {Response, caches:{
    match: async (key, options) => {
      assert.equal(key, './nsm-zones.geojson');
      assert.equal(options.cacheName, 'kjorelogg-nsm-v1');
      return stored ? new Response(stored) : undefined;
    },
    open: async name => {
      assert.equal(name, 'kjorelogg-nsm-v1');
      return {put: async (key, response) => {
        assert.equal(key, './nsm-zones.geojson');
        stored = await response.text();
      }};
    }
  }};
  const denied = async () => {throw new Error('Storage denied')};
  const online = app({read:denied, write:denied, globals});
  assert.equal((await online.load()).storageWarning, false);
  assert.deepEqual(JSON.parse(stored).data, zones());
  const older = zones({sourceCheckedAt:'2026-12-01', retrieved:'2026-12-01'});
  const offline = app({cached:cacheRecord(older), online:false, globals});
  const copy = await offline.load();
  assert.deepEqual(clone(copy.data), zones());
  assert.equal(copy.warning, 'offline');
  assert.equal(copy.storageWarning, false);
  assert.equal(offline.calls.length, 0);
  const recovered = app({cached:cacheRecord(older), fetch:async()=>response(older), globals});
  const newest = await recovered.load();
  assert.deepEqual(clone(newest.data), zones());
  assert.equal(newest.warning, 'older-file');
});

test('NSM denied secondary and primary storage keeps the warning and still draws the file', async () => {
  const denied = async () => {throw new Error('Storage denied')};
  const subject = app({noStorage:true, globals:{caches:{match:denied, open:denied}}});
  const result = await subject.load();
  assert.equal(result.origin, 'file');
  assert.equal(result.storageWarning, true);
});

test('NSM saves and verifies the complete shipped file using localStorage after IDB and Cache Storage fail', async () => {
  const store = new Map([['user-log', 'behold']]);
  const localStorage = {getItem:key=>store.get(key)??null,setItem:(key,value)=>store.set(key,value)};
  const denied = async () => {throw Object.assign(new Error('denied'), {name:'SecurityError'})};
  const globals = {localStorage,caches:{match:denied,open:denied}};
  const data = JSON.parse(fs.readFileSync(path.join(__dirname,'../docs/nsm-zones.geojson'),'utf8'));
  const first = app({read:denied,write:denied,globals,fetch:async()=>response(data)});
  first.clock.time=Math.max(first.clock.time,Date.parse(data.sourceCheckedAt));
  assert.equal((await first.load()).storageWarning,false);
  assert.equal(store.size,2);
  assert.equal(store.get('user-log'),'behold');
  const next = app({noStorage:true,online:false,globals});
  next.clock.time=first.clock.time;
  const offline = await next.load();
  assert.equal(offline.storageWarning,false);
  assert.deepEqual(clone(offline.data),data);
  assert.equal(next.calls.length,0);
});

test('NSM all stores failing reports a bounded, sanitized explanation, including a failed write readback', async () => {
  const fail = name => async () => {throw Object.assign(new Error('sensitive failure context'),{name})};
  const globals = {caches:{match:fail('SecurityError'),open:fail('SecurityError')},
    localStorage:{getItem:()=>null,setItem(){}}};
  const subject=app({read:fail('VersionError'),write:fail('VersionError'),globals});
  const result=await subject.load(),details=subject.status(result).details;
  assert.equal(result.storageWarning,true);
  assert.match(details,/IndexedDB: databasen har en annen versjon/);
  assert.match(details,/Cache Storage: tilgang sperret/);
  assert.match(details,/Nettleserlager: kunne ikke bekrefte kopien/);
  assert.doesNotMatch(details,/sensitive failure context/);
});

test('NSM local fallback leaves an older copy intact when a replacement would exceed the size limit', async () => {
  const old=cacheRecord(),stored=JSON.stringify(old);
  const fresh=zones({sourceCheckedAt:'2026-12-05T10:00:00Z'});
  fresh.features[0].properties.navn='a'.repeat(524288);
  let writes=0;
  const subject=app({noStorage:true,globals:{localStorage:{getItem:()=>stored,setItem(){writes++}}},
    fetch:async()=>response(fresh)});
  const result=await subject.load();
  assert.equal(writes,0);
  assert.equal(result.storageWarning,true);
  assert.match(subject.status(result).details,/for stor/);
});

test('NSM invalid secondary data cannot supply an offline fallback', async () => {
  const globals = {caches:{match:async () => new Response(JSON.stringify(cacheRecord(zones({features:[]}))))}};
  const subject = app({noStorage:true,online:false,globals,fetch:async () => response(null,503)});
  await assert.rejects(subject.load());
});

test('NSM reference cache is excluded from driving-progress backup without excluding user data', () => {
  const subject = app();
  subject.context.fixture = [{key: CACHE_KEY, value: cacheRecord()},
    {key: 'user_custom_progress', value: {note: 'retain me'}}];
  const items = subject.evaluate('getBackupAppDataItems(fixture)');
  assert.deepEqual(clone(items), [{key: 'user_custom_progress', value: {note: 'retain me'}}]);
});

function eventTarget() {
  const listeners = new Map();
  return {listeners,
    addEventListener(name, callback) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(callback);
    },
    removeEventListener(name, callback) {listeners.get(name)?.delete(callback);},
    emit(name, event) {for (const callback of [...(listeners.get(name) || [])]) callback(event);},
    count(name) {return listeners.get(name)?.size || 0;}
  };
}

function mapApp(options = {}) {
  const elements = new Map();
  const makeElement = () => ({...eventTarget(), dataset: {}, style: {}, attributes: {}, textContent: '',
    open: false, hidden: false, focusCalls: 0,
    focus() {this.focusCalls++;},
    getAttribute(name) {return this.attributes[name] ?? null;},
    setAttribute(name, value) {this.attributes[name] = String(value);}});
  for (const id of ['nsm-status', 'nsm-status-toggle', 'nsm-status-label', 'nsm-status-title',
    'nsm-status-message', 'nsm-status-details', 'nsm-close', 'nsm-retry']) {
    elements.set(id, makeElement());
  }
  const generic = makeElement();
  const window = eventTarget();
  const document = {...eventTarget(), hidden: false,
    getElementById: id => elements.get(id) || generic,
    createElement: () => makeElement(), querySelector: () => null, querySelectorAll: () => []};
  const constructed = {polygons: [], clusters: [], markers: [], labels: []};
  const control = {failGeoJSON: false};
  function layerGroup(kind, children = []) {
    return {kind, children,
      addTo(target) {target.addLayer(this); return this;},
      addLayer(layer) {this.children.push(layer); return this;},
      clearLayers() {this.children.length = 0; return this;},
      getLayers() {return this.children;}};
  }
  const L = {
    geoJSON(data, options) {
      if (control.failGeoJSON) throw new Error('Simulated Leaflet rendering error');
      const layers = data.features.map(feature => {
        const layer = {
          bindTooltip(label) {constructed.labels.push(label); return this;},
          getBounds: () => ({getCenter: () => ({lat: 62, lng: 7})})
        };
        options.onEachFeature(feature, layer);
        return layer;
      });
      const polygons = layerGroup('polygons', layers);
      constructed.polygons.push(polygons);
      return polygons;
    },
    layerGroup() {const group = layerGroup('clusters'); constructed.clusters.push(group); return group;},
    point: (x, y) => ({x, y}), divIcon: options => options,
    marker(position, options) {
      const marker = {...eventTarget(), position, options,
        bindTooltip() {return this;},
        on(name, callback) {this.addEventListener(name, callback); return this;},
        addTo(target) {target.addLayer(this); return this;}};
      constructed.markers.push(marker);
      return marker;
    }
  };
  const subject = app({...options, globals: {window, document, L}});
  const existingListeners = {online: window.count('online'), offline: window.count('offline'),
    visibility: document.count('visibilitychange')};
  const target = {...eventTarget(), layers: new Set(), panes: new Map(), credits: [], zoom: 12, invalidations: [],
    invalidateSize(options) {this.invalidations.push(options); return this;},
    getPane(name) {return this.panes.get(name);},
    createPane(name) {const pane = {style: {}}; this.panes.set(name, pane); return pane;},
    getZoom() {return this.zoom;},
    on(names, callback) {for (const name of names.split(' ')) this.addEventListener(name, callback); return this;},
    off(name, callback) {this.removeEventListener(name, callback); return this;},
    addLayer(layer) {this.layers.add(layer); return this;},
    removeLayer(layer) {this.layers.delete(layer); return this;},
    hasLayer(layer) {return this.layers.has(layer);},
    project: (position, zoom) => ({x: position.lng * 2 ** zoom, y: position.lat * 2 ** zoom}),
    unproject: (point, zoom) => ({lng: point.x / 2 ** zoom, lat: point.y / 2 ** zoom}),
    setView(position, zoom) {this.zoom = zoom; this.emit('zoomend'); return this;},
    remove() {this.emit('unload'); this.layers.clear();}
  };
  target.attributionControl = {addAttribution: credit => target.credits.push(credit)};
  subject.context.testMap = target;
  subject.evaluate('map = testMap');
  return {...subject, target, elements, window, document, constructed, control, existingListeners,
    state: () => subject.evaluate('nsmMapStates.get(testMap)'),
    add: options => subject.context.addNsmZones(target, options)};
}

test('NSM missing data has an accessible compact alert and successful retry visibly resolves the failure', async () => {
  const subject = mapApp({fetch: async () => response(null, 503)});
  const pending = subject.add();
  assert.equal(subject.elements.get('nsm-status').dataset.level, 'info');
  assert.equal(subject.elements.get('nsm-retry').disabled, true);
  assert.equal(await pending, null);
  const box = subject.elements.get('nsm-status');
  const label = subject.elements.get('nsm-status-label');
  const retry = subject.elements.get('nsm-retry');
  assert.equal(box.dataset.level, 'error');
  assert.equal(box.open, false, 'a new error must not force the details panel open');
  assert.equal(box.attributes.role, undefined, 'native details semantics must remain intact');
  assert.equal(label.attributes.role, 'alert');
  assert.equal(label.attributes['aria-live'], 'assertive');
  assert.match(label.textContent, /NSM.*mangl/i);
  assert.match(subject.elements.get('nsm-status-title').textContent, /NSM/);
  assert.match(subject.elements.get('nsm-status-message').textContent, /ikke.*fritt/);
  assert.equal(retry.disabled, false);
  assert.equal(retry.hidden, false);
  const recovery = deferred();
  subject.context.fetch = () => recovery.promise;
  retry.onclick();
  assert.equal(retry.hidden, false, 'an active retry must remain visible');
  assert.equal(retry.disabled, true);
  assert.match(retry.textContent, /Prøver igjen/);
  assert.equal(box.dataset.level, 'error', 'the error must remain explicit until recovery succeeds');
  recovery.resolve(response());
  await subject.state().pending;
  assert.equal(box.dataset.level, 'info');
  assert.equal(box.open, false);
  assert.equal(label.attributes.role, 'status');
  assert.match(label.textContent, /NSM.*1 son/);
  assert.doesNotMatch(label.textContent, /mangl|feil/i);
  assert.equal(subject.state().error, null);
  assert.equal(retry.hidden, true);
  assert.equal(subject.target.layers.size, 1);
  assert.equal(subject.target.credits.length, 1);
});

test('NSM uses one initially closed native details panel positioned over the map', () => {
  const html = fs.readFileSync(path.join(__dirname, '../docs/index.html'), 'utf8');
  const panel = html.match(/<details\b([^>]*\bid="nsm-status"[^>]*)>([\s\S]*?)<\/details>/);
  assert.ok(panel, 'the whole NSM notice must be a native details panel');
  assert.doesNotMatch(panel[1], /(?:^|\s)open(?:\s|=|$)/);
  assert.doesNotMatch(panel[1], /\brole=/, 'native details must not be replaced by alert semantics');
  assert.match(panel[2], /<summary\b[^>]*\bid="nsm-status-toggle"[^>]*>[\s\S]*?id="nsm-status-label"[\s\S]*?<\/summary>/);
  for (const id of ['nsm-status-title', 'nsm-status-message', 'nsm-status-details', 'nsm-retry', 'nsm-close']) {
    assert.ok(panel[2].includes('id="' + id + '"'), id + ' must collapse with the full panel');
  }
  assert.doesNotMatch(panel[2], /<details\b/, 'a nested dates-only expander must not leave the full warning permanently visible');
  const style = [...html.matchAll(/(?:#nsm-status|\.nsm-status)\s*\{([^}]+)\}/g)].map(match => match[1]).join(';');
  assert.match(style, /position\s*:\s*absolute/);
  assert.match(style, /\btop\s*:/);
  assert.match(style, /\bright\s*:/);
});

test('NSM keeps the map compact when only the offline copy fails and preserves higher priority warnings', async () => {
  const subject = mapApp({write: async () => {throw new Error('Simulated quota exceeded');}});
  await subject.add();
  const elements = subject.elements;
  assert.equal(elements.get('nsm-status').open, false);
  assert.equal(elements.get('nsm-status-label').textContent, 'NSM · reservekopi usikker');
  assert.match(elements.get('nsm-status-message').textContent, /uten nett/);
  assert.equal(elements.get('nsm-retry').hidden, false);

  const stale = zones({sourceCheckedAt: '2026-11-20T12:00:00Z', retrieved: '2026-11-20'});
  const status = app().status({data: stale, origin: 'file', storageWarning: true});
  assert.match(status.label, /utdaterte/);
  assert.match(status.message, /reservekopien/);
});

test('NSM normal source limitations start compact and show full source context when the user opens the panel', async () => {
  const data = zones({features: Array.from({length: 157}, () => clone(zones().features[0])),
    sourceMissingGeometryCount: 40, sourceRecordCount: 197});
  const subject = mapApp({fetch: async () => response(data)});
  await subject.add();
  const box = subject.elements.get('nsm-status');
  const summary = subject.elements.get('nsm-status-toggle');
  assert.equal(box.open, false);
  assert.equal(box.dataset.level, 'info');
  assert.equal(subject.elements.get('nsm-status-label').textContent, 'NSM · 157 soner ⓘ');
  assert.equal(subject.elements.get('nsm-retry').hidden, true);
  box.open = true;
  box.emit('toggle');
  assert.equal(summary.attributes['aria-expanded'], 'true');
  assert.match(subject.elements.get('nsm-status-message').textContent, /40/);
  const details = subject.elements.get('nsm-status-details').textContent;
  assert.match(details, /dronesoner\.no/);
  assert.match(details, /2026/);
  assert.match(details, /2024/);
  assert.match(details, /hentet|kopi/i);
  assert.match(details, /kontroll/i);
});

test('NSM repeated refreshes preserve one overlay, zoom handler and source attribution', async () => {
  const subject = mapApp();
  await subject.add();
  for (let i = 0; i < 3; i++) await subject.add({force: true});
  assert.equal(subject.target.layers.size, 1);
  assert.equal(subject.target.count('zoomend'), 1);
  assert.equal(subject.target.credits.length, 1);
  assert.equal(subject.window.count('online'), subject.existingListeners.online + 1);
  assert.equal(subject.document.count('visibilitychange'), subject.existingListeners.visibility + 1);
  assert.equal([...subject.timers.values()].filter(timer => timer.interval).length, 1);
});

test('NSM online/offline changes during loading queue one refresh and finish with the current mode', async t => {
  for (const initialOffline of [true, false]) await t.test(initialOffline ? 'offline to online' : 'online to offline', async () => {
    const firstRead = deferred();
    let reads = 0;
    const cached = cacheRecord();
    const subject = mapApp({offline: initialOffline, online: !initialOffline, cached,
      read: async () => ++reads === 1 ? firstRead.promise : clone(cached)});
    const pending = subject.add();
    await subject.settle();
    assert.equal(reads, 1);
    assert.equal(subject.calls.length, initialOffline ? 0 : 1);

    subject.context.navigator.onLine = initialOffline;
    subject.evaluate('offlineMode = ' + String(!initialOffline));
    subject.window.emit(initialOffline ? 'online' : 'offline');
    // Several triggers during the same load must coalesce into one refresh.
    subject.add({force: true});
    subject.add({force: true});
    await subject.settle();
    assert.equal(reads, 1, 'a second loader must wait for the active one');
    firstRead.resolve(clone(cached));
    await pending;
    await subject.settle();

    assert.equal(reads, 2, 'only one refresh should follow the active load');
    assert.equal(subject.calls.length, 1, 'only the online pass should fetch the file');
    const final = subject.state();
    assert.equal(final.loading, false);
    assert.equal(final.pending, null);
    assert.equal(final.result.warning, initialOffline ? null : 'offline');
    assert.equal(subject.elements.get('nsm-status').dataset.level, initialOffline ? 'info' : 'warning');
    assert.equal(/Frakoblet/.test(subject.elements.get('nsm-status-message').textContent), !initialOffline);
    assert.equal(subject.elements.get('nsm-retry').disabled, false);
    assert.equal(subject.elements.get('nsm-retry').hidden, true, 'a mode change alone is not an actionable retry failure');
    assert.equal(subject.target.count('zoomend'), 1);
    assert.equal(subject.window.count('online'), subject.existingListeners.online + 1);
    assert.equal(subject.window.count('offline'), subject.existingListeners.offline + 1);
    assert.equal(subject.target.layers.size, 1);
    assert.equal(subject.target.credits.length, 1);
  });
});

test('NSM zoom keeps cluster markers below level 13 and polygons from level 13', async () => {
  const subject = mapApp();
  await subject.add();
  const state = subject.state();
  assert.equal(subject.target.hasLayer(state.clusters), true);
  assert.equal(subject.target.hasLayer(state.polygons), false);
  subject.target.zoom = 13;
  subject.target.emit('zoomend');
  assert.equal(subject.target.hasLayer(state.clusters), false);
  assert.equal(subject.target.hasLayer(state.polygons), true);
  subject.target.zoom = 12;
  subject.target.emit('zoomend');
  assert.equal(subject.target.hasLayer(state.clusters), true);
  assert.equal(subject.target.hasLayer(state.polygons), false);
  assert.equal(subject.target.layers.size, 1);
});

test('NSM keeps already drawn zones visible while a replacement is loading or cannot be drawn', async () => {
  const subject = mapApp();
  await subject.add();
  const previous = [...subject.target.layers][0];
  const deferredResponse = deferred();
  subject.context.fetch = () => deferredResponse.promise;
  const pending = subject.add({force: true});
  await subject.settle();
  assert.equal(subject.target.hasLayer(previous), true);
  assert.equal(subject.elements.get('nsm-retry').disabled, true);
  assert.equal(subject.elements.get('nsm-retry').hidden, true, 'a healthy background refresh must not expose a retry button');
  subject.control.failGeoJSON = true;
  deferredResponse.resolve(response(zones({sourceCheckedAt: '2026-12-05T11:00:00Z'})));
  assert.equal(await pending, null);
  assert.equal(subject.target.hasLayer(previous), true);
  assert.equal(subject.target.layers.size, 1);
  assert.equal(subject.elements.get('nsm-status').dataset.level, 'warning');
  assert.equal(subject.elements.get('nsm-retry').disabled, false);
  assert.equal(subject.elements.get('nsm-retry').hidden, false, 'a real rendering failure must offer retry');
});

test('NSM status reevaluates aging data while the map stays open', async () => {
  const data = zones({sourceCheckedAt: new Date(NOW - 7 * DAY + 30_000).toISOString(), retrieved: '2026-11-28'});
  const subject = mapApp({fetch: async () => response(data)});
  await subject.add();
  assert.equal(subject.elements.get('nsm-status').dataset.level, 'info');
  await subject.advance(60_000);
  assert.equal(subject.elements.get('nsm-status').dataset.level, 'warning');
  assert.match(subject.elements.get('nsm-status-title').textContent, /utdater/);
  assert.match(subject.elements.get('nsm-status-label').textContent, /utdater/i);
  assert.equal(subject.elements.get('nsm-status').open, false);
  assert.equal(subject.elements.get('nsm-retry').hidden, true);
  assert.equal(subject.calls.length, 1, 'age display should not cause automatic minute-by-minute downloads');
});

test('NSM map removal releases refresh listeners, timers and the retry callback', async () => {
  const subject = mapApp();
  await subject.add();
  subject.target.remove();
  assert.equal(subject.target.count('zoomend'), 0);
  assert.equal(subject.window.count('online'), subject.existingListeners.online);
  assert.equal(subject.window.count('offline'), subject.existingListeners.offline);
  assert.equal(subject.document.count('visibilitychange'), subject.existingListeners.visibility);
  assert.equal(subject.timers.size, 0);
  assert.equal(subject.elements.get('nsm-retry').onclick, null);
  assert.equal(subject.elements.get('nsm-close').onclick, null);
  assert.equal(subject.state(), undefined);
});

test('NSM full-panel toggles resize the map, close restores focus, and removal releases the callbacks', async () => {
  const subject = mapApp();
  const pending = subject.add();
  const loadingInvalidations = subject.target.invalidations.length;
  assert.ok(loadingInvalidations > 0, 'the initial status must update the map viewport');
  await pending;
  const loadedInvalidations = subject.target.invalidations.length;
  assert.ok(loadedInvalidations > loadingInvalidations, 'the changed status must update the map viewport');
  subject.context.updateNsmStatus(subject.target, subject.state());
  assert.equal(subject.target.invalidations.length, loadedInvalidations, 'unchanged periodic status must not resize unnecessarily');

  const box = subject.elements.get('nsm-status');
  const summary = subject.elements.get('nsm-status-toggle');
  const close = subject.elements.get('nsm-close');
  assert.equal(box.count('toggle'), 1);
  box.open = true;
  box.emit('toggle');
  assert.equal(summary.attributes['aria-expanded'], 'true');
  assert.equal(subject.target.invalidations.length, loadedInvalidations + 1);
  close.onclick();
  assert.equal(box.open, false);
  assert.equal(summary.focusCalls, 1);
  box.emit('toggle');
  assert.equal(summary.attributes['aria-expanded'], 'false');
  assert.ok(subject.target.invalidations.length >= loadedInvalidations + 2);
  const finalInvalidations = subject.target.invalidations.length;
  subject.target.remove();
  assert.equal(box.count('toggle'), 0);
  assert.equal(close.onclick, null);
  box.emit('toggle');
  assert.equal(subject.target.invalidations.length, finalInvalidations, 'removed maps must not receive details resize callbacks');
});

test('NSM preserves the user panel choice across periodic status updates, new failures and retry', async () => {
  const subject = mapApp();
  await subject.add();
  const box = subject.elements.get('nsm-status');
  const close = subject.elements.get('nsm-close');
  box.open = true;
  box.emit('toggle');
  await subject.advance(60_000);
  assert.equal(box.open, true);
  await subject.add({force: true});
  assert.equal(box.open, true, 'successful background refresh must not close a panel the user opened');
  close.onclick();
  box.emit('toggle');
  subject.context.fetch = async () => response(null, 503);
  await subject.add({force: true});
  assert.equal(box.open, false, 'a new failure must use the compact alert without opening the panel');
  assert.equal(box.dataset.level, 'warning');
  assert.equal(subject.elements.get('nsm-retry').hidden, false);
  await subject.advance(60_000);
  assert.equal(box.open, false);
  await subject.add({force: true});
  assert.equal(box.open, false, 'the same failure must not undo dismissal on a later refresh');
  box.open = true;
  box.emit('toggle');
  subject.context.fetch = async () => response();
  subject.elements.get('nsm-retry').onclick();
  await subject.state().pending;
  assert.equal(box.open, true, 'a deliberate retry must preserve the open panel');
  assert.equal(box.dataset.level, 'info');
  assert.equal(subject.elements.get('nsm-retry').hidden, true);
});

test('NSM late loading response cannot add layers or credits after the target map has been removed', async () => {
  const deferredResponse = deferred();
  const subject = mapApp({fetch: () => deferredResponse.promise});
  const pending = subject.add();
  subject.target.remove();
  subject.evaluate('map = null');
  deferredResponse.resolve(response());
  assert.equal(await pending, null);
  assert.equal(subject.target.layers.size, 0);
  assert.equal(subject.target.credits.length, 0);
  assert.equal(subject.constructed.polygons.length, 0);
  assert.equal(subject.timers.size, 0);
});

test('NSM tooltips accept absent names and treat source names as text', async () => {
  const data = zones();
  data.features[0].properties = null;
  data.features.push({...clone(zones().features[0]), properties: {navn: '<img src=x onerror=alert(1)>'}});
  const subject = mapApp({fetch: async () => response(data)});
  assert.ok(await subject.add());
  assert.equal(subject.constructed.labels[0].textContent, 'NSM sensorforbud');
  assert.equal(subject.constructed.labels[1].textContent, 'NSM sensorforbud · <img src=x onerror=alert(1)>');
  assert.equal(subject.constructed.labels[1].innerHTML, undefined);
});
