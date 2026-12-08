// Canonical county exports carry the measurements for one road in several dictionaries.
// Treat them as a single change so a deletion, skip or manual status can never detach a GPS track.
const statusFields = ['driven', 'oneWay', 'skip'];
const roadFields = ['directionState', 'routeLog', 'roadComments'];
const expectedFormat = 'kjorelogg-progress-backup';

function invalid(reason) {
  throw Object.assign(new Error('Fylkesloggen kan ikke sammenstilles automatisk. ' + reason),
    {code: 'COUNTY_MERGE_FORMAT'});
}

function conflict(name) {
  throw Object.assign(new Error('Begge sjåførene har endret ' + name + '. Ingen sammenslåing er utført.'),
    {code: 'COUNTY_MERGE_CONFLICT', item: name});
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function list(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid('Ugyldig liste for ' + label + '.');
  return value;
}

function dictionary(value, label) {
  if (value === undefined) return {};
  if (!record(value)) invalid('Ugyldig objekt for ' + label + '.');
  return value;
}

function checkKey(key) {
  if (typeof key !== 'string' || !key || ['__proto__','prototype','constructor'].includes(key)) {
    invalid('En registrering mangler en gyldig nøkkel.');
  }
  return key;
}

// Compare only JSON-visible fields. In-memory exports can still have undefined object values.
// Compare arrays in place, without making another serialized copy of multi-megabyte GPS tracks.
function equal(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal(a[i], b[i])) return false;
    return true;
  }
  for (const key of Object.keys(a)) {
    if (a[key] !== undefined && (!Object.hasOwn(b, key) || !equal(a[key], b[key]))) return false;
  }
  for (const key of Object.keys(b)) {
    if (b[key] !== undefined && (!Object.hasOwn(a, key) || a[key] === undefined)) return false;
  }
  return true;
}

function choose(base, local, remote, label) {
  if (equal(local, remote)) return remote;
  if (equal(base, local)) return remote;
  if (equal(base, remote)) return local;
  conflict(label);
}

function outside(obj, keys) {
  return Object.fromEntries(Object.entries(obj).filter(([key]) => !keys.includes(key)));
}

function index(snapshot) {
  const roads = new Map(), extras = new Map();
  if (snapshot === null) return {roads, extras, other: undefined};
  if (!record(snapshot) || snapshot.app !== 'mr-veg-gps' || snapshot.version !== 13 ||
      snapshot.type !== 'FeatureCollection' || !Array.isArray(snapshot.features) || snapshot.features.length ||
      (snapshot.format ?? snapshot.properties?.format) !== expectedFormat || !record(snapshot.state)) {
    invalid('Det kreves en fremdriftseksport i format versjon 13.');
  }
  const state = snapshot.state, deletions = dictionary(snapshot.deletions,'slettinger');
  const idb = dictionary(snapshot.indexedDB,'tilleggsdata');
  if (list(idb.items,'kartfliser').length || Object.values(dictionary(snapshot.localStorage,'lokale kopier')).some(x => x !== null)) {
    invalid('Sikkerhetskopien inneholder eldre lagringsformater.');
  }
  function road(key) {
    checkKey(key);
    if (!roads.has(key)) roads.set(key, {progress: {}});
    return roads.get(key);
  }
  for (const field of statusFields) for (const key of list(state[field],field)) road(key).progress[field] = true;
  for (const source of [snapshot.deletedGeomKeys, snapshot.deletedGeom, deletions.geom, deletions.geomCache,
      state.deletedGeom, state.deletedGeomKeys]) {
    for (const key of list(source,'slettinger')) road(key).progress.deleted = true;
  }
  for (const field of roadFields) {
    for (const [key, value] of Object.entries(dictionary(snapshot[field],field))) road(key).progress[field] = value;
  }
  for (const [key, value] of Object.entries(dictionary(snapshot.geomCache,'veggeometri'))) road(key).geom = value;
  for (const item of list(snapshot.asphaltPlan,'asfaltplan')) {
    const key = 'ASPHALT::' + checkKey(item?.id);
    const entry = road(key);
    if (entry.progress.plan) invalid('Duplikat i asfaltplanen.');
    entry.progress.plan = item;
  }
  for (const item of list(idb.appdata,'tilleggsdata')) {
    const key = checkKey(item?.key);
    if (extras.has(key)) invalid('Duplikat i tilleggsdata.');
    extras.set(key, item);
  }
  // Keep unrecognized metadata, but never silently prefer one side if it was changed on both.
  const other = {
    root: outside(snapshot, ['settings','capabilities','exportedAt','features','state','deletions',
      'deletedGeomKeys','deletedGeom','asphaltPlan','geomCache','indexedDB','localStorage',...roadFields]),
    state: outside(state, [...statusFields,'deletedGeom','deletedGeomKeys']),
    deletions: outside(deletions, ['geom','geomCache']),
    idb: outside(idb, ['items','appdata'])
  };
  return {roads, extras, other};
}

const emptyRoad = {progress: {}};

// The cloud export contains the progress geometry, separately from the offline county package.
// A missing entry can be a lost local cache. Only a tombstone identifies a driver's deletion.
export function countySaveInventory(snapshot) {
  const removed = new Set();
  for (const field of [snapshot.deletedGeomKeys, snapshot.deletedGeom, snapshot.state?.deletedGeom,
      snapshot.state?.deletedGeomKeys, snapshot.deletions?.geom, snapshot.deletions?.geomCache]) {
    const keys = Array.isArray(field) ? field : Object.keys(field || {}).filter(key => field[key]);
    for (const key of keys) removed.add(key);
  }
  const active = [], accountedFor = new Set(removed);
  for (const [key, road] of Object.entries(snapshot.geomCache || {})) {
    if (key.startsWith('ASPHALT::') || removed.has(key)) continue;
    const parts = Array.isArray(road) ? road : road?.parts;
    if (!Array.isArray(parts) || !parts.some(part => Array.isArray(part) && part.length >= 2)) continue;
    accountedFor.add(key);
    if (!road.retiredFromNetwork) active.push(key);
  }
  const plans = snapshot.asphaltPlan?.length || 0;
  const hasContent = accountedFor.size > 0 || plans > 0 ||
    statusFields.some(field => snapshot.state?.[field]?.length) ||
    roadFields.some(field => Object.keys(snapshot[field] || {}).length);
  return {active, accountedFor, plans, hasContent};
}

export function checkCountyNetwork(previousRoads, inventory) {
  const missing = previousRoads.filter(key => !inventory.accountedFor.has(key));
  if (missing.length) {
    throw Error('Lagringen ble stoppet. ' + missing.length + ' vegstrekninger fra fylkesloggen mangler på enheten uten å være merket som slettet. ' +
      'Åpne «Last fylkets vegnett» og legg til manglende veger fra fylkespakken. Eksporter lokale endringer før du eventuelt henter fylkesloggen fra Nordland.');
  }
}

export function mergeCountyLogs(base, local, remote) {
  if (!local || !remote) invalid('Lokal eller delt fylkeslogg mangler.');
  const original = index(base), ours = index(local), theirs = index(remote);
  const metadata = choose(original.other, ours.other, theirs.other, 'formatet på fylkesloggen');
  const deleted = [];
  const state = {...metadata.state, driven: [], oneWay: [], skip: [], deletedGeom: deleted};
  const merged = {...metadata.root, features: [], state, geomCache: Object.create(null), asphaltPlan: [],
    deletedGeomKeys: deleted, deletions: {...metadata.deletions,geom: deleted}, exportedAt: new Date().toISOString(),
    settings: remote.settings, capabilities: remote.capabilities,
    localStorage: {...base?.localStorage, ...local.localStorage, ...remote.localStorage},
    indexedDB: {...metadata.idb, items: [], appdata: []}};
  for (const field of roadFields) merged[field] = Object.create(null);

  // Preserve the current county order and append newly registered local sections.
  const keys = new Set([...theirs.roads.keys(), ...ours.roads.keys(), ...original.roads.keys()]);
  for (const key of keys) {
    const b = original.roads.get(key) || emptyRoad, l = ours.roads.get(key) || emptyRoad,
      r = theirs.roads.get(key) || emptyRoad;
    const progress = choose(b.progress, l.progress, r.progress, key);
    const geom = choose(b.geom, l.geom, r.geom, key);
    // Measurements are tied to their road reference. Never reattach one driver's work to
    // a different geometry (or a deleted/replaced reference) supplied by the other.
    if (!equal(l.geom, r.geom) && (
      (!equal(l.geom, b.geom) && !equal(r.progress, b.progress) && !equal(l.progress, r.progress)) ||
      (!equal(r.geom, b.geom) && !equal(l.progress, b.progress) && !equal(l.progress, r.progress)))) conflict(key);
    if (geom !== undefined) merged.geomCache[key] = geom;
    if (progress.deleted) deleted.push(key);
    for (const field of statusFields) if (progress[field]) state[field].push(key);
    for (const field of roadFields) if (progress[field] !== undefined) merged[field][key] = progress[field];
    if (progress.plan) merged.asphaltPlan.push(progress.plan);
  }
  // The plan's order is meaningful to the drivers; grouping by road must not reorder its rows.
  const order = new Map();
  for (const row of [...(remote.asphaltPlan || []), ...(local.asphaltPlan || [])]) {
    if (!order.has(row.id)) order.set(row.id, order.size);
  }
  merged.asphaltPlan.sort((a, b) => order.get(a.id) - order.get(b.id));
  for (const key of new Set([...theirs.extras.keys(), ...ours.extras.keys(), ...original.extras.keys()])) {
    const chosen = choose(original.extras.get(key), ours.extras.get(key), theirs.extras.get(key), 'tilleggsdata ' + key);
    if (chosen !== undefined) merged.indexedDB.appdata.push(chosen);
  }
  return merged;
}
