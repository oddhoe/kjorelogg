const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const worker = readFileSync(join(__dirname,'../cloudflare/mr/worker.mjs'),'utf8');
const asModule = text => import('data:text/javascript;base64,' + Buffer.from(text).toString('base64'));
const api = asModule(worker+'\nexport {mergeSource,streamSource};')
  .then(({mergeSource,streamSource})=>asModule(mergeSource+streamSource+'\nexport {mergeCountyLogs,countyPartStream};'));
const empty = () => ({
  app:'mr-veg-gps',type:'FeatureCollection',features:[],format:'kjorelogg-progress-backup',version:13,
  state:{driven:[],oneWay:[],skip:[],deletedGeom:[]},geomCache:{},roadComments:{},directionState:{},routeLog:{},asphaltPlan:[],
  indexedDB:{items:[],appdata:[]},localStorage:{mirror:null},deletions:{geom:[]},deletedGeomKeys:[],
  settings:{county:15},capabilities:{compactBackup:true},exportedAt:'2026-12-01'
});
function drive(log,key,ts) {
  log.state.oneWay.push(key);
  log.directionState[key] = {fwd:true,fwdLastTs:ts};
  log.routeLog[key] = {fwd:[[ts,67,14],[ts+5,67.01,14.01]]};
  log.geomCache[key] = {parts:[[[14,67],[14.01,67.01]]]};
}
function remove(log,key) {
  for (const f of ['driven','oneWay','skip']) log.state[f] = log.state[f].filter(x => x !== key);
  for (const f of ['routeLog','geomCache','directionState','roadComments']) delete log[f][key];
  log.state.deletedGeom.push(key);
  log.deletedGeomKeys.push(key);
  log.deletions.geom.push(key);
}
const isConflict = error => error.code === 'COUNTY_MERGE_CONFLICT';
const formatError = error => error.code === 'COUNTY_MERGE_FORMAT';

test('two drivers starting an empty county retain independent measurements, plans, additional data and published device settings', async () => {
  const {mergeCountyLogs} = await api;
  const local = empty(), remote = empty();
  drive(local,'FV17',10);
  drive(remote,'FV82',20);
  remote.roadComments.FV82={text:'Bilder'};
  local.settings.county=18;
  remote.state.skip.push('FV81');
  remote.asphaltPlan=[{id:'b',surveyRuns:[]},{id:'a',markedDate:'2026-12-01'}];
  local.asphaltPlan=[{id:'c',laidDate:'2026-12-04'}];
  local.indexedDB.appdata.push({key:'a',value:[1,2]});
  remote.indexedDB.appdata.push({key:'b',value:{a:2}});
  const originalLocal = structuredClone(local), originalRemote = structuredClone(remote);
  const merged=mergeCountyLogs(null,local,remote);
  assert.deepEqual(merged.state.oneWay,['FV82','FV17']);
  assert.deepEqual(merged.state.skip,['FV81']);
  assert.deepEqual(merged.directionState.FV17,local.directionState.FV17);
  assert.equal(merged.routeLog.FV82,remote.routeLog.FV82);
  assert.equal(merged.routeLog.FV17,local.routeLog.FV17);
  assert.equal(merged.geomCache.FV82,remote.geomCache.FV82);
  assert.deepEqual(merged.roadComments.FV82,{text:'Bilder'});
  assert.deepEqual(merged.asphaltPlan.map(p=>p.id),['b','a','c']);
  assert.deepEqual(merged.indexedDB.appdata.map(i=>i.key),['b','a']);
  assert.deepEqual(merged.settings,remote.settings);
  assert.deepEqual(local,originalLocal); assert.deepEqual(remote,originalRemote);
});

test('independent deletions retain tombstones, commits can be replayed and array order cannot create conflicting changes', async () => {
  const {mergeCountyLogs} = await api;
  const base = empty();
  drive(base,'gone',1); drive(base,'keep',2);
  base.asphaltPlan=[{id:'crew2'}]; base.indexedDB.appdata=[{key:'old',value:2}];
  const local=structuredClone(base), remote=structuredClone(base);
  remove(local,'gone'); local.indexedDB.appdata=[]; local.asphaltPlan=[];
  remote.state.oneWay.reverse();
  remote.roadComments.keep={text:'Merkes i morgen'};
  const merged=mergeCountyLogs(base,local,remote);
  assert.deepEqual(merged.state.oneWay,['keep']);
  assert.deepEqual(merged.state.deletedGeom,['gone']); assert.deepEqual(merged.deletions.geom,['gone']);
  assert.deepEqual(merged.deletedGeomKeys,['gone']); assert.ok(!merged.geomCache.gone && !merged.routeLog.gone);
  assert.deepEqual(merged.roadComments.keep,remote.roadComments.keep);
  assert.deepEqual(merged.indexedDB.appdata,[]); assert.deepEqual(merged.asphaltPlan,[]);
  const retried = mergeCountyLogs(base,local,structuredClone(merged));
  assert.deepEqual(retried.state,merged.state);
  assert.deepEqual(retried.routeLog,merged.routeLog);
});

test('conflicting changes across measurement fields, references, tombstones, asphalt rows or extra items never overwrite either driver', async () => {
  const {mergeCountyLogs} = await api;
  const base=empty(); drive(base,'FV17',10); base.asphaltPlan=[{id:'a',surveyRuns:[]}];
  for (const [editLocal,editRemote] of [
    [l=>l.routeLog.FV17.fwd.push([99,66,13]), r=>r.roadComments.FV17='radio'],
    [l=>remove(l,'FV17'),r=>r.roadComments.FV17='radio'],
    [l=>l.directionState.FV17.rev=true,r=>r.geomCache.FV17.parts=[[[16,68],[17,69]]]],
    [l=>l.asphaltPlan[0].surveyRuns.push('A'),r=>r.asphaltPlan[0].surveyRuns.push('B')],
    [l=>l.asphaltPlan=[],r=>r.roadComments['ASPHALT::a']='utsatt'],
    [l=>l.indexedDB.appdata=[{key:'x',value:1}],r=>r.indexedDB.appdata=[{key:'x',value:2}]]
  ]) {
    const local=structuredClone(base),remote=structuredClone(base);editLocal(local);editRemote(remote);
    const before=JSON.stringify([local,remote]);
    assert.throws(()=>mergeCountyLogs(base,local,remote),isConflict);
    assert.equal(JSON.stringify([local,remote]),before);
  }
});

test('shared identical updates, sparse metadata, invalid duplicates and unsupported exports are handled explicitly', async () => {
  const {mergeCountyLogs} = await api;
  const base=empty(), local=empty(), remote=empty();
  drive(local,'FV17',2);drive(remote,'FV17',2);
  local.roadComments.FV17={text:'test',ts:42};remote.roadComments.FV17={ts:42,text:'test'};
  local.roadComments.FV17.extra=undefined;
  const merged=mergeCountyLogs(base,local,remote);
  assert.deepEqual(merged.state.oneWay,['FV17']);
  assert.equal(merged.routeLog.FV17.fwd.length,2);
  assert.throws(()=>mergeCountyLogs({...base,version:12},local,remote),formatError);
  assert.throws(()=>mergeCountyLogs(base,{...local,features:[{type:'Feature'}]},remote),formatError);
  assert.throws(()=>mergeCountyLogs(base,{...local,asphaltPlan:[{id:'x'},{id:'x'}]},remote),formatError);
  assert.throws(()=>mergeCountyLogs(base,{...local,localStorage:{old:'{"data":1}'}},remote),formatError);
  assert.throws(()=>mergeCountyLogs(base,{...local,asphaltPlan:[{id:'__proto__'}]},remote),formatError);
});

test('samme Tiltaks-ID med ulike radnøkler krever avklaring',async () => {
  const {mergeCountyLogs} = await api;
  const base=empty(),a=empty(),b=empty();
  a.asphaltPlan=[{id:'file-A:7',tiltakId:'15-101',manualStatus:'PLANNED'}];
  b.asphaltPlan=[{id:'file-A:8',tiltakId:'15-101',surveyRuns:[1]}];
  assert.throws(()=>mergeCountyLogs(base,a,b),isConflict);
});
test('nedlasting av delte loggfiler kontrollerer rekkefølge, størrelse og ufullstendige deler',async () => {
  const {countyPartStream} = await api;
  const m={id:'a0000000-0000-0000-0000-000000000000',size:1048586,chunkBytes:1048576};
  const bytes=Buffer.alloc(m.size,0x31);bytes[1048576]=0x71;
  const calls=[];
  const read=async (id,n)=>{calls.push([id,n]);return new Response(bytes.subarray(n*m.chunkBytes,(n+1)*m.chunkBytes).toString('base64'))};
  const data=await new Response(countyPartStream(m,32*1048576,read)).arrayBuffer();
  assert.deepEqual(Buffer.from(data),bytes);
  assert.deepEqual(calls,[[m.id,0],[m.id,1]]);
  assert.throws(()=>countyPartStream({...m,id:'wrong'},32*1048576,read),/Ugyldig/);
  assert.throws(()=>countyPartStream(m,100,read),/Ugyldig/);
  await assert.rejects(new Response(countyPartStream(m,32*1048576,async()=>new Response('AAAA'))).arrayBuffer(),/ufullstendig/);
});

test('avledet ferryOnly etter henting er uendret, reell endring av ferjestatus er fortsatt en konflikt',async()=>{
  const {mergeCountyLogs}=await api;
  const base=empty();drive(base,'Fv64',42);
  const local=structuredClone(base), remote=structuredClone(base);
  remote.roadComments.Fv64={text:'ny kommentar'};
  local.geomCache.Fv64.ferryOnly=false;
  local.roadComments.Fv70={text:'annen veg'};
  const out=mergeCountyLogs(base,local,remote);
  assert.equal(out.roadComments.Fv64.text,'ny kommentar');
  assert.equal(out.roadComments.Fv70.text,'annen veg');
  local.geomCache.Fv64.ferryOnly=true;
  assert.throws(()=>mergeCountyLogs(base,local,remote),isConflict);
});
