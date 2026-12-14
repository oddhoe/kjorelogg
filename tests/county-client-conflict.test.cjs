const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {resolve} = require('node:path');
const vm = require('node:vm');
const {gzipSync,gunzipSync} = require('node:zlib');

const worker = readFileSync(resolve(__dirname,'../cloudflare/mr/worker.mjs'),'utf8');
const client = import('data:text/javascript;base64,'+Buffer.from(worker+'\nexport {countyClientScript};').toString('base64'));

function log(notes) {
  return {type:'FeatureCollection',features:[],app:'mr-veg-gps',version:13,format:'kjorelogg-progress-backup',
    state:{},roadComments:notes};
}

// Invoke the actual menu actions with in-memory HTTP fixtures. The completed snapshot list
// is immutable; a second driver's save can be injected when an upload reaches completion.
async function openClient({local,versions,base=0,beforeComplete,shared=true,downloading=false}) {
  const actions = new Map(), alerts = [], baseUpdates = [], uploads = [], imports = [], reads = [];
  const api = '/api/logg';
  const ok = value => Response.json(value);
  const versionKey='kjorelogg_mr_base_version';
  const storage=new Map([[versionKey,String(base)]]);
  let activeUpload;
  async function fetch(path, init) {
    const url = new URL(path,'https://county.example');
    const method = init.method || 'GET';
    const headers=new Headers(init.headers);
    if (shared && method!=='GET' && headers.get('X-County-Save-Protocol')!=='2') {
      return new Response(null,{status:428});
    }
    if (method === 'GET' && url.pathname === api) {
      const asked = url.searchParams.get('version');
      const version = asked ? Number(asked) : versions.length;
      reads.push(asked || 'latest');
      if (!version || !versions[version-1]) return new Response(null,{status:asked?404:204});
      return new Response(gzipSync(JSON.stringify(versions[version-1])),{headers:{'X-Version':String(version)}});
    }
    if (method === 'POST' && url.pathname === api+'/upload') {
      const expected = Number(headers.get('X-Base-Version'));
      uploads.push(expected);
      if (expected !== versions.length) return new Response(null,{status:409});
      activeUpload = {expected,parts:[]};
      return ok({id:'upload',chunkBytes:1024*1024});
    }
    if (method === 'PUT' && url.pathname.startsWith(api+'/upload/upload/')) {
      activeUpload.parts.push(Buffer.from(init.body,'base64'));
      return new Response(null,{status:204});
    }
    if (method === 'POST' && url.pathname === api+'/upload/upload/complete') {
      beforeComplete?.(versions);
      if (activeUpload.expected !== versions.length) return new Response(null,{status:409});
      versions.push(JSON.parse(gunzipSync(Buffer.concat(activeUpload.parts)).toString()));
      return ok({version:versions.length});
    }
    throw Error('Unexpected HTTP call '+method+' '+path);
  }
  const parentNode = {insertBefore(button){actions.set(button.textContent,button)}};
  class FileReader {
    async readAsDataURL(blob) {
      this.result='data:application/octet-stream;base64,'+Buffer.from(await blob.arrayBuffer()).toString('base64');
      this.onload();
    }
  }
  const sandbox = vm.createContext({
    document:{getElementById:id=>id==='btn-export'?{parentNode}:null,createElement:()=>({})},
    _appReady:true, _downloadInProgress:downloading, gps:{watching:false},
    _dataGeneration:0, async resetAll(ok){if(ok)this._dataGeneration++}, async restoreFromIdbSnapshot(ok){return ok},
    confirm:()=>true, alert:message=>alerts.push(message), fetch,
    localStorage:{
      getItem:key=>storage.get(key)??null,
      setItem(key,value){storage.set(key,value);if (key===versionKey) baseUpdates.push(value);}
    },
    async flushPendingIdbWrites(){}, async exportAppData(){return local;},
    async importAppDataFromFile(blob){imports.push(JSON.parse(await blob.text()));},
    FileReader,Response,Headers,Blob,CompressionStream,DecompressionStream,ReadableStream,atob
  });
  const script = (await client).countyClientScript(shared);
  vm.runInContext(script,sandbox);
  const name = 'MR';
  return {alerts,uploads,baseUpdates,imports,reads,sandbox,storage,
    save:()=>actions.get('Lagre fylkeslogg i '+name).onclick(),
    load:()=>actions.get('Hent fylkeslogg fra '+name).onclick()};
}

test('concurrent saves on different roads are merged atop the exact latest version; local state advances only on explicit fetch', async () => {
  const base=log({A:'base'}), local=log({A:'base',B:'from this device'});
  const versions=[base,log({A:'base',C:'another driver'})];
  const ui=await openClient({local,base:1,versions,beforeComplete(current){
    if (current.length===2) current.push(log({A:'base',C:'another driver',D:'a concurrent correction'}));
  }});
  await ui.save();
  assert.deepEqual(ui.uploads,[1,2,3]);
  assert.deepEqual(ui.reads,['1','latest','latest']);
  assert.equal(versions.length,4);
  assert.deepEqual(versions[3].roadComments,{A:'base',B:'from this device',C:'another driver',D:'a concurrent correction'});
  assert.deepEqual(local.roadComments,{A:'base',B:'from this device'});
  assert.deepEqual(ui.baseUpdates,[]);
  assert.deepEqual(ui.imports,[]);
  assert.match(ui.alerts.at(-1),/versjon 4/);
  await ui.load();
  assert.deepEqual(ui.baseUpdates,['4']);
  assert.deepEqual(ui.imports,[versions[3]]);
});

test('overlapping edits keep both driver copies; the single-driver fallback keeps its ordinary stale-write result', async () => {
  const versions=[log({A:'base'}),log({A:'remote note'})];
  const local=log({A:'local note'});
  const ui=await openClient({local,versions,base:1});
  await ui.save();
  assert.deepEqual(ui.uploads,[1]);
  assert.deepEqual(ui.baseUpdates,[]);
  assert.equal(versions.length,2);
  assert.match(ui.alerts.at(-1),/endret A/);
  const mr=await openClient({local,versions,base:1,shared:false});
  await mr.save();
  assert.deepEqual(mr.reads,[]);
  assert.deepEqual(mr.baseUpdates,[]);
  assert.match(mr.alerts.at(-1),/Nyere fylkeslogg/);
});

test('two initial MR logs merge without requesting version zero, and a continuing race never overwrites another save', async () => {
  const versions=[log({A:'first driver'})];
  const local=log({B:'second driver'});
  const ui=await openClient({local,versions,beforeComplete(current){
    current.push(log({A:'first driver',C:String(current.length)}));
  }});
  await ui.save();
  assert.deepEqual(ui.reads,['latest','latest']);
  assert.deepEqual(ui.uploads,[0,1,2]);
  assert.deepEqual(ui.baseUpdates,[]);
  assert.match(ui.alerts.at(-1),/Prøv å lagre igjen/);
  assert.deepEqual(versions.at(-1).roadComments,{A:'first driver',C:'2'});
  const retry=await openClient({local,versions});
  await retry.save();
  assert.deepEqual(versions.at(-1).roadComments,{A:'first driver',C:'2',B:'second driver'});
  assert.deepEqual(retry.reads,['latest']);
});

function countyNetwork() {
  const key='Fv64_S1D1';
  return {...log({}),geomCache:{[key]:{
    key,veg:'Fv64',seg:'S1D1',fylke:'15',parts:[[[7.4,62.7],[7.41,62.7]]]
  }}};
}

test('a fresh empty log cannot create a misleading first MR version', async () => {
  const versions=[];
  const ui=await openClient({local:log({}),versions});
  await ui.save();
  assert.equal(versions.length,0);
  assert.deepEqual(ui.baseUpdates,[]);
  assert.match(ui.alerts.at(-1),/vegnett|strekning|fylkeslogg.*tom/i);
});

for (const base of [0,1,2]) {
  test('an empty local log never hides a saved MR network with device base '+base, async () => {
    const versions=[countyNetwork(),countyNetwork()];
    const originalGeometry=structuredClone(versions[1].geomCache);
    const ui=await openClient({local:log({}),versions,base});
    await ui.save();
    assert.deepEqual(versions.at(-1).geomCache,originalGeometry);
    if (versions.length===2) {
      assert.deepEqual(ui.baseUpdates,[]);
      assert.match(ui.alerts.at(-1),/vegnett|strekning|fylkeslogg.*tom/i);
    }
  });
}

test('an asphalt change made on a device missing the network cannot remove shared roads', async () => {
  const local={...log({}),asphaltPlan:[{id:'mr-26',veg:'FV64'}]};
  for (const base of [1,2]) {
    const versions=[countyNetwork(),countyNetwork()];
    const originalGeometry=structuredClone(versions[1].geomCache);
    const ui=await openClient({local,versions,base});
    await ui.save();
    assert.deepEqual(versions.at(-1).geomCache,originalGeometry);
    if (versions.length>2) assert.deepEqual(versions.at(-1).asphaltPlan,local.asphaltPlan);
    else {
      assert.deepEqual(ui.baseUpdates,[]);
      assert.match(ui.alerts.at(-1),/vegnett|strekning|hent|eksporter/i);
    }
  }
});

test('substituting a different road with the same total count cannot silently drop an existing reference', async () => {
  const versions=[countyNetwork()];
  const local=countyNetwork();
  const previousKey='Fv64_S1D1',newKey='Fv64_S1D2';
  local.geomCache[newKey]={...local.geomCache[previousKey],key:newKey,seg:'S1D2'};
  delete local.geomCache[previousKey];
  const ui=await openClient({local,versions,base:1});
  await ui.save();
  assert.ok(versions.at(-1).geomCache[previousKey]);
  if (versions.length>1) assert.deepEqual(versions.at(-1).geomCache[newKey],local.geomCache[newKey]);
  else assert.match(ui.alerts.at(-1),/vegnett|strekning|hent|eksporter/i);
});

test('a new MR asphalt plan can be shared before the first road download', async () => {
  const local={...log({}),asphaltPlan:[{id:'mr-26',veg:'FV64'}]};
  const versions=[];
  const ui=await openClient({local,versions});
  await ui.save();
  assert.equal(versions.length,1);
  assert.deepEqual(versions[0].asphaltPlan,local.asphaltPlan);
  assert.match(ui.alerts.at(-1),/0 vegstrekninger med geometri.*1 asfalttiltak/);
});

test('after a confirmed save the next edit reuses the known road references on the device', async () => {
  const versions=[countyNetwork()],local=countyNetwork();
  const ui=await openClient({local,versions,base:1});
  await ui.save();
  assert.deepEqual(ui.reads,['1']);
  assert.match(ui.alerts.at(-1),/Versjon 2.*1 vegstrekning/);
  local.roadComments.Fv64_S1D1='Kjøres senere';
  await ui.save();
  assert.deepEqual(ui.reads,['1']);
  assert.equal(versions.length,3);
  assert.equal(versions[2].roadComments.Fv64_S1D1,'Kjøres senere');
});

test('a driver can share a deliberate removal of the last road with its deletion marker', async () => {
  const key='Fv64_S1D1';
  const local={...log({}),state:{deletedGeom:[key]},deletedGeomKeys:[key],deletions:{geom:[key]}};
  const versions=[countyNetwork()];
  const ui=await openClient({local,versions,base:1});
  await ui.save();
  assert.equal(versions.length,2);
  assert.deepEqual(versions[1].deletedGeomKeys,[key]);
  assert.equal(versions[1].geomCache?.[key],undefined);
});

test('a driver cannot save a partial snapshot during a county download', async () => {
  const versions=[];
  const ui=await openClient({local:countyNetwork(),versions,downloading:true});
  await ui.save();
  assert.equal(versions.length,0);
  assert.deepEqual(ui.uploads,[]);
  assert.match(ui.alerts.at(-1),/nedlasting|lastes ned|vent|fullf.r/i);
});

test('import fra lokal fil, gjenoppretting og nullstilling kan ikke arve den delte grunnversjonen',async()=>{
  for (const mode of ['import','snapshot','reset']) {
    const versions=[log({A:'allerede lagret'})],local=log({B:'lokal kopi'});
    const ui=await openClient({local,base:1,versions});
    if(mode==='import')await ui.sandbox.importAppDataFromFile(new Blob([JSON.stringify(local)]));
    if(mode==='snapshot'){
      await ui.sandbox.restoreFromIdbSnapshot(false);
      assert.deepEqual(ui.baseUpdates,[]);
      await ui.sandbox.restoreFromIdbSnapshot(true);
    }
    if(mode==='reset'){
      await ui.sandbox.resetAll(false);
      assert.deepEqual(ui.baseUpdates,[]);
      await ui.sandbox.resetAll(true);
    }
    assert.deepEqual(ui.baseUpdates,['0']);
    await ui.save();
    assert.deepEqual(ui.uploads,[0,1]);
    assert.deepEqual(versions[1].roadComments,{A:'allerede lagret',B:'lokal kopi'});
  }
});

test('manglende grunnversjon, pågående GPS og mislykket import etterlater lokal versjon urørt',async()=>{
  const versions=[log({A:'bekreftet'})],local=log({B:'lokal'});
  const ui=await openClient({local,base:8,versions});
  await ui.save();
  assert.deepEqual(ui.uploads,[]);
  assert.match(ui.alerts.at(-1),/404/);
  ui.sandbox.gps.watching=true;
  await ui.save();
  assert.match(ui.alerts.at(-1),/Stopp GPS/);
  await assert.rejects(ui.sandbox.importAppDataFromFile(new Blob(['{'])));
  assert.deepEqual(ui.baseUpdates,[]);
  assert.deepEqual(ui.uploads,[]);
});
