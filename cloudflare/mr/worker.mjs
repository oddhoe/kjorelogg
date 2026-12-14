const chunkBytes=1024*1024,maxBytes=32*chunkBytes,legacyMax=1800000;
const noStore={'Cache-Control':'no-store'};
const json=(data,status=200,headers={})=>Response.json(data,{status,headers:{...noStore,...headers}});
const empty=status=>new Response(null,{status,headers:noStore});
const latestVersion='SELECT COALESCE(MAX(version),0) FROM county_log';
const chunkPath=/^\/api\/logg\/upload\/([a-f0-9-]{36})\/(complete|0|[1-9][0-9]?)$/;
function integerHeader(req,name){
 const text=req.headers.get(name);
 if(!text||!/^\d+$/.test(text))return null;
 const n=Number(text);
 return Number.isSafeInteger(n)&&n<Number.MAX_SAFE_INTEGER?n:null;
}
async function readLimited(req,limit){
 if(Number(req.headers.get('Content-Length'))>limit)return null;
 const reader=req.body?.getReader();
 if(!reader)return new Uint8Array();
 const data=new Uint8Array(limit);
 let end=0;
 try{
  for(;;){
   const {done,value}=await reader.read();
   if(done)return data.subarray(0,end);
   if(value.length>limit-end){await reader.cancel();return null}
   data.set(value,end);end+=value.length;
  }
 }finally{reader.releaseLock()}
}
function decodePart(text){
 if('fromBase64' in Uint8Array&&typeof Uint8Array.fromBase64==='function')return Uint8Array.fromBase64(text);
 return Uint8Array.from(atob(text),c=>c.charCodeAt(0));
}
function validPart(text,bytes,index){
 const padding=(3-bytes%3)%3;
 return text.length===4*Math.ceil(bytes/3)&&(!padding||text.endsWith('='.repeat(padding)))
  &&!(/[^a-zA-Z0-9+/]/).test(text.slice(0,text.length-padding))&&(index!==0||text.startsWith('H4sI'));
}
async function createCountyTables(db){
 await db.batch([
  db.prepare('CREATE TABLE IF NOT EXISTS county_log (version INTEGER PRIMARY KEY, saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, body BLOB NOT NULL)'),
  db.prepare('CREATE TABLE IF NOT EXISTS county_upload (id TEXT PRIMARY KEY, base INTEGER NOT NULL, bytes INTEGER NOT NULL, parts INTEGER NOT NULL, published INTEGER, created INTEGER NOT NULL DEFAULT (unixepoch()))'),
  db.prepare('CREATE TABLE IF NOT EXISTS county_part (id TEXT NOT NULL REFERENCES county_upload(id) ON DELETE CASCADE, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(id,part)) WITHOUT ROWID')
 ]);
}
async function getPart(db,id,index){
 return db.prepare('SELECT data FROM county_part WHERE id=? AND part=?').bind(id,index).first('data');
}
async function getCountyLog(db,manifest,version=null){
 const query=version===null
  ?db.prepare('SELECT version,body FROM county_log ORDER BY version DESC LIMIT 1')
  :db.prepare('SELECT version,body FROM county_log WHERE version=?').bind(version);
 const row=await query.first();
 if(!row)return empty(version===null?204:404);
 const headers={...noStore,'X-Version':String(row.version),'Content-Type':'application/octet-stream'};
 if(typeof row.body!=='string')return new Response(new Uint8Array(row.body),{headers});
 const id=row.body;
 const upload=await db.prepare('SELECT bytes,parts FROM county_upload WHERE id=? AND published=?').bind(id,row.version).first();
 if(!upload)return empty(500);
 if(manifest)return json({id,size:upload.bytes,chunkBytes},200,{'X-Version':String(row.version)});
 // Older clients expect the original gzip response. Read only one immutable part at a time.
 let index=0;
 const stream=new ReadableStream({async pull(controller){
  const data=await getPart(db,id,index++);
  if(!data)throw Error('Mangler en del av fylkesloggen.');
  controller.enqueue(decodePart(data));
  if(index===upload.parts)controller.close();
 }});
 return new Response(stream,{headers});
}
async function beginUpload(req,db){
 const size=integerHeader(req,'X-Compressed-Bytes'),base=integerHeader(req,'X-Base-Version');
 if(base===null||size===null||size<18)return empty(400);
 if(size>maxBytes)return empty(413);
 // Disconnected clients can leave staged parts. Only expired, unpublished uploads are removed.
 await db.prepare('DELETE FROM county_upload WHERE id IN (SELECT id FROM county_upload WHERE published IS NULL AND created < unixepoch()-86400 LIMIT 4)').run();
 const id=crypto.randomUUID();
 const saved=await db.prepare('INSERT INTO county_upload(id,base,bytes,parts) SELECT ?,?,?,? WHERE ('+latestVersion+')=?')
  .bind(id,base,size,Math.ceil(size/chunkBytes),base).run();
 return saved.meta.changes?json({id,chunkBytes},201):empty(409);
}
async function putPart(req,db,upload,index){
 if(upload.published!==null)return empty(410);
 if(index>=upload.parts)return empty(400);
 const bytes=Math.min(chunkBytes,upload.bytes-index*chunkBytes);
 const raw=await readLimited(req,4*Math.ceil(bytes/3));
 if(!raw)return empty(413);
 const encoded=new TextDecoder().decode(raw);
 if(!validPart(encoded,bytes,index))return empty(400);
 const saved=await db.prepare('INSERT INTO county_part(id,part,data) SELECT id,?,? FROM county_upload WHERE id=? AND published IS NULL ON CONFLICT(id,part) DO NOTHING')
  .bind(index,encoded,upload.id).run();
 // Retrying a lost response is safe, but cannot replace an acknowledged part.
 if(!saved.meta.changes&&(await getPart(db,upload.id,index))!==encoded)return empty(422);
 return empty(204);
}
async function finishUpload(db,upload){
 if(upload.published!==null)return json({version:upload.published});
 const id=upload.id;
 const [saved]=await db.batch([
  db.prepare('INSERT INTO county_log(version,body) SELECT base+1,id FROM county_upload WHERE id=? AND published IS NULL AND base=('+latestVersion+') AND parts=(SELECT count(*) FROM county_part WHERE id=?)').bind(id,id),
  db.prepare('UPDATE county_upload SET published=base+1 WHERE id=? AND published IS NULL AND EXISTS(SELECT 1 FROM county_log WHERE version=county_upload.base+1 AND body=county_upload.id)').bind(id)
 ]);
 if(saved.meta.changes)return json({version:upload.base+1});
 const state=await db.prepare('SELECT published,('+latestVersion+') AS latest FROM county_upload WHERE id=?').bind(id).first();
 if(!state)return empty(410);
 if(state.published!==null)return json({version:state.published});
 return empty(state.latest!==upload.base?409:422);
}
async function countyApi(req,db,url,role='driver',sharedDrivers=false){
 const match=url.pathname.match(chunkPath);
 let version=null;
 if(url.searchParams.has('version')){
  if(!sharedDrivers||role!=='driver'||req.method!=='GET'||url.pathname!=='/api/logg')return empty(403);
  const values=url.searchParams.getAll('version');
  if(values.length!==1||!/^[1-9][0-9]*$/.test(values[0]))return empty(400);
  version=Number(values[0]);
  if(!Number.isSafeInteger(version))return empty(400);
 }
 if(role==='reader'){
  if(req.method!=='GET')return empty(403);
  if(url.pathname!=='/api/logg'&&(!match||match[2]==='complete'))return empty(404);
  // A reader can be the first visitor to an empty database. Never initialize it on their behalf.
  const initialized=await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='county_log'").first();
  if(!initialized)return empty(match?404:204);
 }else{
  if(role!=='driver'||(req.method!=='GET'&&req.headers.get('Origin')!==url.origin))return empty(403);
  if(sharedDrivers&&req.method!=='GET'){
   // An already open driver page can otherwise publish an unchecked snapshot after the update.
   if(req.method==='POST'&&url.pathname==='/api/logg')return empty(428);
   const multipartWrite=(req.method==='POST'&&url.pathname==='/api/logg/upload')||
    (match&&req.method===(match[2]==='complete'?'POST':'PUT'));
   if(multipartWrite&&req.headers.get('X-County-Save-Protocol')!=='2')return empty(428);
  }
  await createCountyTables(db);
 }
 if(url.pathname==='/api/logg'){
  if(req.method==='GET')return getCountyLog(db,url.searchParams.get('parts')==='1',version);
  if(req.method!=='POST')return empty(405);
  // Compatibility with the previously deployed single-request client.
  const base=integerHeader(req,'X-Base-Version');
  if(base===null)return empty(400);
  const raw=await readLimited(req,legacyMax);
  if(!raw)return empty(413);
  if(raw.length<18||raw[0]!==31||raw[1]!==139||raw[2]!==8)return empty(400);
  const result=await db.prepare('INSERT INTO county_log(version,body) SELECT ?,? WHERE ('+latestVersion+')=?')
   .bind(base+1,raw.slice().buffer,base).run();
  return result.meta.changes?json({version:base+1}):empty(409);
 }
 if(url.pathname==='/api/logg/upload')return req.method==='POST'?beginUpload(req,db):empty(405);
 if(!match)return empty(404);
 const [,id,part]=match;
 const upload=await db.prepare('SELECT id,base,bytes,parts,published FROM county_upload WHERE id=?').bind(id).first();
 if(!upload)return empty(404);
 if(part==='complete')return req.method==='POST'?finishUpload(db,upload):empty(405);
 const index=Number(part);
 if(req.method==='PUT')return putPart(req,db,upload,index);
 if(req.method!=='GET')return empty(405);
 if(upload.published===null||index>=upload.parts)return empty(404);
 const data=await getPart(db,id,index);
 return data?new Response(data,{headers:{...noStore,'Content-Type':'text/plain'}}):empty(500);
}
let keys,expires=0;
const bytes=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
// A JSON binding can be an array, or encoded as JSON in a Worker secret.
// A bad list must never silently restore a removed driver from the legacy binding.
function addresses(list,legacy){
 if(list===undefined)list=legacy===undefined?[]:[legacy];
 else if(typeof list==='string'){
  try{list=JSON.parse(list)}catch{return null}
 }
 if(!Array.isArray(list)||list.some(v=>typeof v!=='string'||!(/^[^@\s,;]+@[^@\s,;]+$/.test(v.trim()))))return null;
 return new Set(list.map(v=>v.trim().toLowerCase()));
}
async function requestRole(req,env){
 const {ACCESS_ISSUER:issuer,ACCESS_AUDIENCE:audience}=env;
 if(!issuer||!audience||(env.DRIVER_EMAILS===undefined&&!env.DRIVER_EMAIL))return null;
 const drivers=addresses(env.DRIVER_EMAILS,env.DRIVER_EMAIL);
 const readers=addresses(env.READER_EMAILS,env.READER_EMAIL);
 try{
  const token=req.headers.get('Cf-Access-Jwt-Assertion')||'';
  const [header,payload,sig]=token.split('.');
  const unpack=x=>JSON.parse(new TextDecoder().decode(bytes(x)));
  const h=unpack(header),p=unpack(payload),now=Date.now()/1000;
  if(h.alg!=='RS256'||p.iss!==issuer||!Array.isArray(p.aud)||!p.aud.includes(audience)||!(p.exp>now)||p.nbf>now)return null;
  const email=typeof p.email==='string'&&p.email.trim().toLowerCase();
  if(!email||p.type!=='app'||typeof p.sub!=='string'||!p.sub.trim()||'common_name' in p)return null;
  // Only verified MR identities can reach either page. Explicit read-only takes precedence.
  const role=drivers?.has(email)&&readers&&!readers.has(email)?'driver':'reader';
  if(!keys||expires<Date.now()){
   const res=await fetch(issuer+'/cdn-cgi/access/certs');
   if(!res.ok)return null;
   keys=(await res.json()).keys;expires=Date.now()+300000;
  }
  const jwk=keys.find(k=>k.kid===h.kid);
  const key=await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
  const valid=await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,bytes(sig),new TextEncoder().encode(header+'.'+payload));
  return valid?role:null;
 }catch{return null}
}
// Browser-only helpers derived from the Nordland pilot. Kept inline for a single-file
// Worker deployment, independent of the pinned HTML version and the daily NSM update.
const mergeSource=String.raw`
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

// A round-trip through mergeRoadIntoGeomCache materializes the derived ferryOnly
// flag. Compare its effective value, retaining any explicit override in the data.
function sameGeometry(a,b) {
  if (!record(a) || !record(b) || a.ferryOnly === b.ferryOnly) return equal(a,b);
  function normalized(road) {
    if (road.ferryOnly !== undefined) return road;
    if (typeof isFerryRoad === 'function') return {...road, ferryOnly:isFerryRoad(road)};
    if (!road.typeVeg && !road.typeVegText && !road.typeveg && !road.typeVeg_sosi) return {...road, ferryOnly:false};
    return road;
  }
  return equal(normalized(a),normalized(b));
}

function choose(base, local, remote, label, same=equal) {
  if (same(local, remote)) return remote;
  if (same(base, local)) return remote;
  if (same(base, remote)) return local;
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
function countySaveInventory(snapshot) {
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

function checkCountyNetwork(previousRoads, inventory) {
  const missing = previousRoads.filter(key => !inventory.accountedFor.has(key));
  if (missing.length) {
    throw Error('Lagringen ble stoppet. ' + missing.length + ' vegstrekninger fra fylkesloggen mangler på enheten uten å være merket som slettet. ' +
      'Kontroller «Fremdrift → Last fylkets vegnett». Eksporter lokale endringer før du eventuelt henter fylkesloggen fra MR.');
  }
}

function mergeCountyLogs(base, local, remote) {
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
    const geom = choose(b.geom, l.geom, r.geom, key, sameGeometry);
    // Measurements are tied to their road reference. Never reattach one driver's work to
    // a different geometry (or a deleted/replaced reference) supplied by the other.
    if (!sameGeometry(l.geom, r.geom) && (
      (!sameGeometry(l.geom, b.geom) && !equal(r.progress, b.progress) && !equal(l.progress, r.progress)) ||
      (!sameGeometry(r.geom, b.geom) && !equal(l.progress, b.progress) && !equal(l.progress, r.progress)))) conflict(key);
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
  const tiltak = new Set();
  for (const row of merged.asphaltPlan) {
    const id = String(row.tiltakId ?? '').trim();
    if (!id) continue;
    if (tiltak.has(id)) conflict('tiltak ' + id);
    tiltak.add(id);
  }
  merged.asphaltPlan.sort((a, b) => order.get(a.id) - order.get(b.id));
  for (const key of new Set([...theirs.extras.keys(), ...ours.extras.keys(), ...original.extras.keys()])) {
    const chosen = choose(original.extras.get(key), ours.extras.get(key), theirs.extras.get(key), 'tilleggsdata ' + key);
    if (chosen !== undefined) merged.indexedDB.appdata.push(chosen);
  }
  return merged;
}
`;
const streamSource=String.raw`
// Each published part has its own GET. Browser backpressure keeps compressed data bounded.
function countyPartStream(manifest, maxBytes, readPart, progress = () => {}) {
  const {id, size, chunkBytes} = manifest;
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
      !Number.isSafeInteger(size) || size < 18 || size > maxBytes || chunkBytes !== 1048576) {
    throw Error('Ugyldig innholdsoversikt for fylkesloggen.');
  }
  const count = Math.ceil(size / chunkBytes);
  let index = 0;
  return new ReadableStream({async pull(controller) {
    progress('Henter del ' + (index + 1) + ' av ' + count + ' …');
    const response = await readPart(id, index);
    if (!response.ok) throw Error('Kunne ikke hente en del av fylkesloggen (HTTP ' + response.status + ').');
    const expected = Math.min(chunkBytes, size - index * chunkBytes);
    const encoded = await response.text();
    if (encoded.length !== 4 * Math.ceil(expected / 3)) throw Error('Nedlastingen av fylkesloggen er ufullstendig.');
    const bytes = typeof Uint8Array.fromBase64 === 'function'
      ? Uint8Array.fromBase64(encoded) : Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    if (bytes.length !== expected) throw Error('Nedlastingen av fylkesloggen er ufullstendig.');
    controller.enqueue(bytes);
    if (++index === count) controller.close();
  }}, {highWaterMark:0});
}

`;
function countyClientScript(sharedDrivers){
 return String.raw`(function client(){
 const exportButton=document.getElementById('btn-export');
 const versionKey='kjorelogg_mr_base_version',maxBytes=32*1024*1024;
 const sharedDrivers=${sharedDrivers};
 ${streamSource}
 ${sharedDrivers?mergeSource:''}
 let busy=false,replacing=false,baseVersion='0',baseRoads=null;
 try{baseVersion=localStorage.getItem(versionKey)||'0'}catch(e){}
 function remember(version,roads=null){
  baseVersion=String(version);
  baseRoads=roads;
  try{localStorage.setItem(versionKey,baseVersion)}catch(e){}
 }
 // A restored file, a snapshot and a reset are not edits based on the last
 // downloaded version. Compare them as independent copies on the next save.
 const importFromCounty=importAppDataFromFile;
 if(sharedDrivers){
  function localReplacement(fn,changed){
   return async function(...args){
    if(busy||replacing)throw Error('Vent til den pågående behandlingen av fylkesloggen er ferdig.');
    replacing=true;
    const generation=typeof _dataGeneration==='number'?_dataGeneration:0;
    try{
     const result=await fn.apply(this,args);
     if(changed(result,generation))remember(0);
     return result;
    }finally{replacing=false}
   };
  }
  importAppDataFromFile=localReplacement(importFromCounty,()=>true);
  if(typeof restoreFromIdbSnapshot==='function')restoreFromIdbSnapshot=localReplacement(restoreFromIdbSnapshot,Boolean);
  if(typeof resetAll==='function')resetAll=localReplacement(resetAll,(_,before)=>before!==_dataGeneration);
 }
 function action(label,fn){
  const el=document.createElement('button');el.className=exportButton.className;el.textContent=label;
  exportButton.parentNode.insertBefore(el,exportButton);
  el.onclick=async()=>{
   if(busy||replacing||!_appReady||document.getElementById('mr-county-view'))return;
   busy=true;
   try{await fn(message=>{el.textContent=message})}catch(e){alert(e.message)}finally{busy=false;el.textContent=label}
  };
 }
 async function request(path,init={}){
  if(sharedDrivers&&init.method&&init.method!=='GET'){
   init={...init,headers:{...init.headers,'X-County-Save-Protocol':'2'}};
  }
  const res=await fetch('/api/logg'+path,{...init,redirect:'error',cache:'no-store'});
  if(res.status===409){
   const error=Error('Nyere fylkeslogg finnes. Eksporter lokale endringer før du henter fylkesloggen.');
   error.status=409;throw error;
  }
  if(res.status===403)throw Error('Ingen skrivetilgang eller utløpt innlogging. Eksporter lokale endringer før du logger inn igjen.');
  if(res.status===413)throw Error('Loggen overskrider pilotens grense på 32 MiB komprimert. Eksporter GeoJSON lokalt.');
  if(res.status===507)throw Error('Fylkesdatabasen har ikke plass til lagringen. Eksporter lokale endringer før du henter fylkesloggen.');
  if(res.status===428)throw Error('Lagringsfunksjonen er oppdatert. Eksporter lokale endringer, last inn MR-piloten på nytt og prøv igjen.');
  if(!res.ok)throw Error('Cloudflare svarte '+res.status+'. Lokale registreringer er beholdt.');
  return res;
 }
 function encode(blob){
  return new Promise((resolve,reject)=>{
   const reader=new FileReader();
   reader.onload=()=>resolve(reader.result.split(',')[1]);
   reader.onerror=()=>reject(reader.error);
   reader.readAsDataURL(blob);
  });
 }
 async function compressedStream(res,progress){
  if(!res.headers.get('Content-Type')?.startsWith('application/json'))return res.body;
  return countyPartStream(await res.json(),maxBytes,(id,i)=>request('/upload/'+id+'/'+i),progress);
 }
 function compressLog(data){
  return new Response(new Blob([JSON.stringify(data)]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
 }
 function parseLog(stream){
  return new Response(stream.pipeThrough(new DecompressionStream('gzip'))).json();
 }
 async function publish(body,expectedVersion,progress){
  checkReadyToSave();
  if(body.size>maxBytes)throw Error('Fylkesloggen er større enn 32 MiB komprimert. Eksporter GeoJSON lokalt.');
  const start=await request('/upload',{method:'POST',headers:{'X-Base-Version':expectedVersion,'X-Compressed-Bytes':String(body.size)}});
  const {id,chunkBytes}=await start.json(),path='/upload/'+id;
  if(chunkBytes!==1048576||typeof id!=='string'||!id)throw Error('Ugyldig svar ved oppstart av lagringen.');
  const parts=Math.ceil(body.size/chunkBytes);
  for(let i=0;i<parts;i++){
   progress('Lagrer del '+(i+1)+' av '+parts+' …');
   const part=await encode(body.slice(i*chunkBytes,(i+1)*chunkBytes));
   await request(path+'/'+i,{method:'PUT',headers:{'Content-Type':'text/plain'},body:part});
  }
  checkReadyToSave();
  const result=await request(path+'/complete',{method:'POST'});
  const stored=(await result.json()).version;
  if(!Number.isSafeInteger(stored)||stored!==Number(expectedVersion)+1)throw Error('Fikk ikke bekreftet versjonen. Kontroller med «Vis fylkeslogg fra MR» før du lagrer igjen.');
  return stored;
 }
 async function savedSnapshot(version){
  const res=await request('?parts=1'+(version?'&version='+encodeURIComponent(version):''));
  const found=res.headers.get('X-Version');
  if(!found||!res.body||!/^\d+$/.test(found)||(version&&found!==version))
   throw Error('Finner ikke riktig grunnversjon for sammenslåing. Eksporter den lokale loggen før du henter fylkesloggen.');
  return {version:found,data:await parseLog(await compressedStream(res))};
 }
 function checkReadyToSave(){
  if(gps.watching)throw Error('Stopp GPS før du lagrer fylkesloggen.');
  if(sharedDrivers&&((typeof _downloadInProgress!=='undefined'&&_downloadInProgress)||(typeof _importBusy!=='undefined'&&_importBusy))){
   throw Error('Vent til nedlasting eller innlegging av fylkets vegnett er ferdig før du lagrer fylkesloggen.');
  }
 }
 async function prepareSave(checks){
  await flushPendingIdbWrites();
  const snapshot=await exportAppData(true);
  checkReadyToSave();
  const inventory=checks?.countySaveInventory(snapshot);
  if(inventory&&!inventory.hasContent){
   throw Error('Fylkesloggen på enheten er tom. Åpne «Fremdrift → Last fylkets vegnett» for å legge til vegnettet før du lagrer.');
  }
  return {body:await compressLog(snapshot),inventory};
 }
 function inventoryText(inventory){
  return inventory.active.length+' vegstrekninger med geometri · '+inventory.plans+' asfalttiltak.';
 }
 action('Lagre fylkeslogg i MR',async progress=>{
  checkReadyToSave();
  progress('Forbereder fylkesloggen …');
  const originalVersion=baseVersion;
  if(!/^(0|[1-9][0-9]*)$/.test(originalVersion)||!Number.isSafeInteger(Number(originalVersion)))throw Error('Ukjent lokal grunnversjon. Eksporter lokale endringer før du henter fylkesloggen.');
  const checks=sharedDrivers?{countySaveInventory,checkCountyNetwork,mergeCountyLogs}:null;
  const {body,inventory}=await prepareSave(checks);
  let base=null;
  if(checks&&originalVersion!=='0'){
   if(baseRoads===null){
    progress('Kontrollerer vegnettet mot versjon '+originalVersion+' …');
    base=(await savedSnapshot(originalVersion)).data;
    baseRoads=checks.countySaveInventory(base).active;
   }
   checks.checkCountyNetwork(baseRoads,inventory);
  }
  try{
   const stored=await publish(body,originalVersion,progress);
   remember(stored,inventory?.active);
   alert('Fylkesloggen er lagret i MR.'+(inventory?' Versjon '+stored+' · '+inventoryText(inventory):''));return;
  }catch(error){if(error.status!==409||!checks)throw error}
  progress('Sammenligner sjåførenes endringer …');
  if(originalVersion!=='0'&&!base)base=(await savedSnapshot(originalVersion)).data;
  const local=await parseLog(body.stream());
  for(let attempt=0;attempt<2;attempt++){
   const latest=await savedSnapshot(null);
   let combined,mergedInventory;
   try{
    combined=checks.mergeCountyLogs(base,local,latest.data);
    mergedInventory=checks.countySaveInventory(combined);
    checks.checkCountyNetwork(checks.countySaveInventory(latest.data).active,mergedInventory);
   }catch(error){
    throw Error('Kunne ikke slå sammen kjøringene. '+error.message+' Eksporter lokale endringer før du henter fylkesloggen.');
   }
   try{
    const stored=await publish(await compressLog(combined),latest.version,progress);
    // The local device still contains its original branch until an explicit import succeeds.
    alert('Begge sjåførenes endringer er lagret i versjon '+stored+'. '+inventoryText(mergedInventory)+' Velg «Hent fylkeslogg fra MR» før neste kjøring for å få den samlede loggen på denne enheten.');return;
   }catch(error){if(error.status!==409)throw error}
  }
  throw Error('En annen sjåfør lagret på nytt under sammenslåingen. Dine lokale endringer er beholdt. Prøv å lagre igjen.');
 });
 async function loadCountyLog(progress,readOnly){
  if(gps.watching)throw Error('Stopp GPS før du henter fylkesloggen.');
  if(!readOnly)checkReadyToSave();
  const res=await request('?parts=1');
  if(res.status===204){alert('Det er ennå ingen lagret fylkeslogg i MR.');return}
  if(!readOnly&&!confirm('Hente felles fylkeslogg til denne enheten? Lokale kjøringer og merknader kan bli erstattet. Velg Avbryt og deretter Eksporter hvis du har ulagret arbeid.'))return;
  const compressed=await compressedStream(res,progress);
  const blob=await new Response(compressed.pipeThrough(new DecompressionStream('gzip'))).blob();
  const version=res.headers.get('X-Version');
  if(!/^[1-9][0-9]*$/.test(version)||!Number.isSafeInteger(Number(version)))throw Error('Fylkesloggen mangler et gyldig versjonsnummer.');
  if(!readOnly){
   try{
    checkReadyToSave();
    await importFromCounty(blob);
    remember(version);alert('Fylkesloggen er hentet.');return;
   }catch(error){if(error.code!=='IMPORT_STORAGE_UNAVAILABLE')throw error}
  }
  const {openCountyView}=await import('./mr-county-view.js');
  openCountyView(JSON.parse(await blob.text()),version,!readOnly);
 }
 action('Hent fylkeslogg fra MR',progress=>loadCountyLog(progress,false));
 action('Vis fylkeslogg fra MR',progress=>loadCountyLog(progress,true));
})();`;
}
const readerAssets=new Set([
 'mr-reader.html','mr-county-view.js','mr-reader-dashboard.js','mr-reader-data.js','mr-reader-map.js',
 'mr-reader-asphalt.js','vendor/leaflet.js','vendor/leaflet.css'
]);
export default {async fetch(req,env){
 const url=new URL(req.url);
 const role=url.hostname===env.PILOT_HOST?await requestRole(req,env):null;
 if(!role)return new Response('Ingen tilgang',{status:403,headers:noStore});
 if(role==='reader'&&req.method!=='GET')return empty(403);
 const headers={'Cache-Control':'no-store'};
 if(url.pathname==='/api/logg'||url.pathname.startsWith('/api/logg/')){
  try{return await countyApi(req,env.DB,url,role,env.DRIVER_EMAILS!==undefined)}catch(error){
   console.error('D1 request failed',error.name);
   if(/SQLITE_FULL|database or disk is full/i.test([error.message,error.cause?.message].join(' ')))return empty(507);
   return empty(503);
  }
 }
 if(req.method!=='GET')return new Response(null,{status:405});
 let path=url.pathname==='/'?'index.html':url.pathname.slice(1);
 if(role==='reader'&&path==='index.html')path='mr-reader.html';
 const driverAsset=role==='driver'&&(path==='index.html'||path==='nsm-zones.geojson'||/^vendor\/[a-zA-Z0-9_.\/-]+$/.test(path));
 if(!readerAssets.has(path)&&!driverAsset)return empty(404);
 // Sonefilen fornyes av den daglige, validerte kildekontrollen på main.
 const source='https://raw.githubusercontent.com/oddhoe/kjorelogg/'+env.APP_REVISION+'/docs/';
 const assetUrl=path==='nsm-zones.geojson'?'https://raw.githubusercontent.com/oddhoe/kjorelogg/main/docs/nsm-zones.geojson':source+path;
 const res=await fetch(assetUrl);
 if(!res.ok)return new Response('Kilde utilgjengelig',{status:res.status});
 if(path==='mr-reader.html')return new Response(res.body,{headers:{...noStore,'Content-Type':'text/html;charset=utf-8'}});
 const mime={js:'text/javascript',css:'text/css',png:'image/png',geojson:'application/geo+json'};
 if(path!=='index.html')return new Response(res.body,{headers:{...(path==='nsm-zones.geojson'||readerAssets.has(path)?{'Cache-Control':'no-cache'}:{}),'Content-Type':mime[path.split('.').pop()]||'application/octet-stream'}});
 let html=await res.text();
 const markers=['async function exportAppData(){',' const ts=new Date(),fileName=`kjorelogg-fremdrift-backup-','bootApp().then('];
 if(!markers.every(m=>html.split(m).length===2))return new Response('Ukjent appversjon',{status:503});
 html=html.replace(markers[0],'async function exportAppData(forCloud=false){').replace(markers[1],' if(forCloud)return payload;\n'+markers[1]).replace(markers[2],()=> countyClientScript(env.DRIVER_EMAILS!==undefined)+'\n'+markers[2]);
 return new Response(html,{headers:{...headers,'Content-Type':'text/html;charset=utf-8'}});
}};
