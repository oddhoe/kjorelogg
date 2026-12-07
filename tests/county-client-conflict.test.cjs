const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {resolve} = require('node:path');
const vm = require('node:vm');
const {gzipSync,gunzipSync} = require('node:zlib');

const worker = readFileSync(resolve(__dirname,'../cloudflare/mr/worker.mjs'),'utf8');
const client = import('data:text/javascript;base64,'+Buffer.from(worker+'\nexport {countyClientScript};').toString('base64'));
const nordland = {id:'18',name:'Nordland'};
function log(notes) {
  return {type:'FeatureCollection',features:[],app:'mr-veg-gps',version:13,format:'kjorelogg-progress-backup',
    state:{},roadComments:notes};
}

// Invoke the actual menu actions with in-memory HTTP fixtures. The completed snapshot list
// is immutable; a second driver's save can be injected when an upload reaches completion.
async function openClient({local,versions,base=0,beforeComplete,pilot=nordland}) {
  const actions = new Map(), alerts = [], baseUpdates = [], uploads = [], imports = [], reads = [];
  const api = '/api/logg';
  const ok = value => Response.json(value);
  const restored = {version:String(base)};
  let activeUpload;
  async function fetch(path, init) {
    const url = new URL(path,'https://county.example');
    const method = init.method || 'GET';
    if (method === 'GET' && url.pathname === api) {
      const asked = url.searchParams.get('version');
      const version = asked ? Number(asked) : versions.length;
      reads.push(asked || 'latest');
      if (!version || !versions[version-1]) return new Response(null,{status:404});
      return new Response(gzipSync(JSON.stringify(versions[version-1])),{headers:{'X-Version':String(version)}});
    }
    if (method === 'POST' && url.pathname === api+'/upload') {
      const expected = Number(init.headers['X-Base-Version']);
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
    _appReady:true, gps:{watching:false}, confirm:()=>true, alert:message=>alerts.push(message), fetch,
    localStorage:{getItem:()=>restored.version,setItem:(_,value)=>{baseUpdates.push(value);restored.version=value}},
    async flushPendingIdbWrites(){}, async exportAppData(){return local;},
    async importAppDataFromFile(blob){imports.push(JSON.parse(await blob.text()));},
    KJORELOGG_PILOT:pilot, FileReader,Response,Blob,CompressionStream,DecompressionStream,
    mergeModule:await import('../docs/county-log-merge.js')
  });
  const script = (await client).countyClientScript(pilot)
    .replace("await import('./county-log-merge.js')",'mergeModule');
  vm.runInContext(script,sandbox);
  const name = pilot?.name || 'MR';
  return {alerts,uploads,baseUpdates,imports,reads,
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

test('overlapping edits keep both driver copies; MR keeps its ordinary stale-write result', async () => {
  const versions=[log({A:'base'}),log({A:'remote note'})];
  const local=log({A:'local note'});
  const ui=await openClient({local,versions,base:1});
  await ui.save();
  assert.deepEqual(ui.uploads,[1]);
  assert.deepEqual(ui.baseUpdates,[]);
  assert.equal(versions.length,2);
  assert.match(ui.alerts.at(-1),/endret A/);
  const mr=await openClient({local,versions,base:1,pilot:null});
  await mr.save();
  assert.deepEqual(mr.reads,[]);
  assert.deepEqual(mr.baseUpdates,[]);
  assert.match(mr.alerts.at(-1),/Nyere fylkeslogg/);
});

test('two initial Nordland logs merge without requesting version zero, and a continuing race never overwrites another save', async () => {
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
