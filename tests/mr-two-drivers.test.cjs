const {test} = require('node:test');
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const {generateKeyPairSync, sign} = require('node:crypto');
const {gzipSync, gunzipSync} = require('node:zlib');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');

// Exercise the Worker entry point, including role selection, with a local issuer and database.
const issuer = 'https://access.example.test', site = 'https://mr.example.test';
const drivers = ['first@example.test', 'second@example.test'];
const reader = 'new-reader@example.test';
const key = generateKeyPairSync('rsa', {modulusLength:2048});
const kid = 'local-mr-key';
const protocol = {'X-County-Save-Protocol':'2'};
const MiB = 1024 * 1024;

function identity(email, claims = {}) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const payload = {iss:issuer, aud:['mr'], sub:'test-' + email, email, type:'app',
    exp:Math.floor(Date.now()/1000) + 300, ...claims};
  const data = encode({alg:'RS256',kid}) + '.' + encode(payload);
  return data + '.' + sign('sha256', Buffer.from(data), key.privateKey).toString('base64url');
}

function database(t) {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys=ON');
  t.after(() => sql.close());
  function prepare(query, args = []) {
    const statement = sql.prepare(query);
    return {
      bind(...values) {return prepare(query, values.map(v => v instanceof ArrayBuffer ? new Uint8Array(v) : v));},
      first(field) {const row = statement.get(...args); return field ? row?.[field] ?? null : row ?? null;},
      run() {return {meta:{changes:statement.run(...args).changes}};}
    };
  }
  return {sql,prepare,batch(statements) {
    sql.exec('BEGIN IMMEDIATE');
    try {
      const result = statements.map(statement => statement.run());
      sql.exec('COMMIT');
      return result;
    } catch (error) {
      sql.exec('ROLLBACK');
      throw error;
    }
  }};
}

async function fixture(t) {
  const {default: worker} = await import('../cloudflare/mr/worker.mjs');
  const env = {ACCESS_ISSUER:issuer, ACCESS_AUDIENCE:'mr', PILOT_HOST:new URL(site).hostname,
    DRIVER_EMAILS:[drivers[0], ' SECOND@EXAMPLE.TEST '], APP_REVISION:'pinned', DB:database(t)};
  t.mock.method(globalThis,'fetch',async url => {
    if (url === issuer+'/cdn-cgi/access/certs')
      return Response.json({keys:[{...key.publicKey.export({format:'jwk'}),kid}]});
    for (const name of ['index.html','mr-reader.html']) {
      if (url === 'https://raw.githubusercontent.com/oddhoe/kjorelogg/pinned/docs/'+name)
        return new Response(readFileSync(join(__dirname,'../docs',name)));
    }
    assert.fail('Unexpected network access: '+url);
  });
  function visit(email, path, method='GET', headers={}, body) {
    const request = new Request(site + path, {method,body,
      headers:{Origin:site,'Cf-Access-Jwt-Assertion':identity(email),...headers}});
    return worker.fetch(request,env);
  }
  function start(email, base, bytes) {
    return visit(email,'/api/logg/upload','POST',{...protocol,
      'X-Base-Version':String(base),'X-Compressed-Bytes':String(bytes)});
  }
  async function stage(email, base, data) {
    const zip = gzipSync(JSON.stringify(data));
    const response = await start(email,base,zip.length);
    assert.equal(response.status,201);
    const {id,chunkBytes} = await response.json();
    assert.equal(chunkBytes,MiB);
    const path = '/api/logg/upload/'+id;
    const part = await visit(email,path+'/0','PUT',protocol,zip.toString('base64'));
    assert.equal(part.status,204);
    return path;
  }
  const finish = (email,path) => visit(email,path+'/complete','POST',protocol);
  async function read(email, suffix='') {
    const response = await visit(email,'/api/logg'+suffix);
    assert.equal(response.status,200);
    return {version:response.headers.get('X-Version'),
      data:JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString())};
  }
  return {env,visit,start,stage,finish,read};
}

test('to MR-sjåfører starter og fullfører samtidig, bare én får publisere på samme grunnversjon', async t => {
  const {env,visit,start,stage,finish,read} = await fixture(t);
  const snapshot = roadComments => ({type:'FeatureCollection',features:[],app:'mr-veg-gps',
    format:'kjorelogg-progress-backup',version:13,state:{},roadComments});
  const logs = [snapshot({Fv64_S1D1:{text:'vest'}}),snapshot({Fv70_S1D1:{text:'øst'}})];
  const paths = await Promise.all(drivers.map((email,i) => stage(email,0,logs[i])));
  assert.notEqual(paths[0],paths[1]);
  assert.equal((await visit(reader,'/api/logg')).status,204);
  const commits = await Promise.all(drivers.map((email,i) => finish(email,paths[i])));
  assert.deepEqual(commits.map(r => r.status).sort(),[200,409]);
  const winner = commits.findIndex(r => r.status===200), other = 1-winner;
  assert.deepEqual(await commits[winner].json(),{version:1});
  assert.equal((await start(drivers[other],0,100)).status,409);
  assert.equal((await visit(reader,paths[other]+'/0')).status,404);
  for (const email of [...drivers,reader]) assert.deepEqual(await read(email),{version:'1',data:logs[winner]});

  // Retry the second driver's combined snapshot on the new base. The original remains immutable.
  const combined = snapshot({...logs[0].roadComments,...logs[1].roadComments});
  const next = await stage(drivers[other],1,combined);
  assert.deepEqual(await (await finish(drivers[other],next)).json(),{version:2});
  assert.deepEqual(await (await finish(drivers[winner],paths[winner])).json(),{version:1});
  for (const email of drivers) {
    assert.deepEqual(await read(email,'?version=1'),{version:'1',data:logs[winner]});
    const historical = await visit(email,'/api/logg?parts=1&version=1');
    assert.equal(historical.headers.get('X-Version'),'1');
    assert.equal('/api/logg/upload/'+(await historical.json()).id,paths[winner]);
  }
  assert.deepEqual(await read(reader),{version:'2',data:combined});
  assert.equal((await visit(reader,'/api/logg?parts=1&version=1')).status,403);
  assert.equal((await visit(drivers[1],'/api/logg?version=3')).status,404);
  for (const version of ['0','-1','1&version=2','1.5','9007199254740992'])
    assert.equal((await visit(drivers[0],'/api/logg?version='+version)).status,400);
  assert.equal(env.DB.sql.prepare('SELECT count(*) AS n FROM county_log').get().n,2);
});

test('begge sjåfører må bruke ny lagring, riktig opprinnelse og MR-grensen på 32 MiB', async t => {
  const {env,visit,start} = await fixture(t);
  const zip = gzipSync('lokal prøve');
  const base = {'X-Base-Version':'0','X-Compressed-Bytes':String(zip.length)};
  for (const email of drivers) {
    assert.equal((await visit(email,'/api/logg','POST',base,zip)).status,428);
    assert.equal((await visit(email,'/api/logg','POST',{...base,...protocol},zip)).status,428);
    assert.equal((await visit(email,'/api/logg/upload','POST',base)).status,428);
    assert.equal((await visit(email,'/api/logg/upload','POST',{...base,...protocol,Origin:'https://other.example.test'})).status,403);
    assert.equal((await start(email,0,32*MiB)).status,201);
    assert.equal((await start(email,0,32*MiB+1)).status,413);
    const response = await start(email,0,zip.length);
    assert.equal(response.status,201);
    const path = '/api/logg/upload/'+(await response.json()).id;
    assert.equal((await visit(email,path+'/0','PUT',{},zip.toString('base64'))).status,428);
    assert.equal((await visit(email,path+'/0','PUT',protocol,zip.toString('base64'))).status,204);
    assert.equal((await visit(email,path+'/complete','POST',{'X-County-Save-Protocol':'1'})).status,428);
  }
  assert.equal(env.DB.sql.prepare('SELECT count(*) AS n FROM county_log').get().n,0);
});

test('MR gir to sjåfører redigering, respekterer lesesperre og kontrollerer rollen på nytt ved fullføring', async t => {
  const {env,visit,start,stage,finish} = await fixture(t);
  const [first,second] = drivers;
  for (const email of drivers) {
    const response = await visit(email,'/');
    assert.equal(response.status,200);
    assert.match(await response.text(),/Lagre fylkeslogg i MR/);
  }
  for (const overrides of [{aud:['nordland']},{type:'org'},{sub:''},{common_name:'service.example.test'}])
    assert.equal((await visit(second,'/api/logg','GET',{'Cf-Access-Jwt-Assertion':identity(second,overrides)})).status,403);
  const pending = await stage(second,0,{roadComments:{Fv70:'prøve'}});
  async function verifyReader(email) {
    const response = await visit(email,'/');
    assert.equal(response.status,200);
    assert.match(await response.text(),/Lesetilgang/);
    assert.equal((await visit(email,'/api/logg')).status,204);
    assert.equal((await visit(email,'/api/logg?version=1')).status,403);
    assert.equal((await start(email,0,100)).status,403);
    assert.equal((await visit(email,pending+'/0','PUT',protocol,'test')).status,403);
    assert.equal((await finish(email,pending)).status,403);
  }
  await verifyReader(reader);
  // Workers can supply a secret as a JSON string instead of a typed array.
  env.DRIVER_EMAILS = JSON.stringify(drivers);
  for (const email of drivers) assert.match(await (await visit(email,'/')).text(),/Lagre fylkeslogg i MR/);
  env.READER_EMAILS = JSON.stringify([second]);
  await verifyReader(second);
  env.DRIVER_EMAILS = [...drivers];
  env.READER_EMAILS = [' SECOND@EXAMPLE.TEST '];
  await verifyReader(second);
  delete env.READER_EMAILS;
  env.READER_EMAIL = second;
  await verifyReader(second);
  delete env.READER_EMAIL;
  env.DRIVER_EMAILS = [first];
  env.DRIVER_EMAIL = second; // A superseded single-driver value cannot restore access.
  await verifyReader(second);
  for (const invalid of [[], null, drivers.join(','), [first,42], [first,second+';'+reader]]) {
    env.DRIVER_EMAILS = invalid;
    for (const email of drivers) assert.equal((await start(email,0,100)).status,403);
  }
  assert.equal(env.DB.sql.prepare('SELECT count(*) AS n FROM county_log').get().n,0);
  delete env.DRIVER_EMAILS;
  assert.match(await (await visit(second,'/')).text(),/Lagre fylkeslogg i MR/);
  await verifyReader(first);
});

test('bytte fra én til to MR-sjåfører bevarer eldre binær fylkeslogg og fungerer uten ny database', async t => {
  const {env,visit,stage,finish,read} = await fixture(t);
  const [first,second] = drivers;
  env.DRIVER_EMAIL = first;
  delete env.DRIVER_EMAILS;
  const original = {type:'FeatureCollection',features:[],app:'mr-veg-gps',
    format:'kjorelogg-progress-backup',version:13,state:{},asphaltPlan:[{id:'a',surveyRuns:[{nr:64}]}]};
  const saved = await visit(first,'/api/logg','POST',{'X-Base-Version':'0'},gzipSync(JSON.stringify(original)));
  assert.equal(saved.status,200);
  assert.equal((await visit(second,'/api/logg/upload','POST',protocol)).status,403);
  env.DRIVER_EMAILS = [...drivers];
  assert.deepEqual(await read(second,'?parts=1&version=1'),{version:'1',data:original});
  const next = {...original,roadComments:{Fv70_S1D1:{text:'ny'}}};
  const path = await stage(second,1,next);
  assert.deepEqual(await (await finish(second,path)).json(),{version:2});
  assert.deepEqual(await read(first),{version:'2',data:next});
  assert.deepEqual(await read(reader),{version:'2',data:next});
  assert.deepEqual(await read(first,'?version=1'),{version:'1',data:original});
});
