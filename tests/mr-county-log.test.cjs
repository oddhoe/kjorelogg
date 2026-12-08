// Run against the packaged Worker or set MR_WORKER_PATH to a generated one.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {gzipSync, gunzipSync} = require('node:zlib');
const {DatabaseSync} = require('node:sqlite');
const worker = fs.readFileSync(process.env.MR_WORKER_PATH || path.join(__dirname, '../cloudflare/mr/worker.mjs'), 'utf8');
const api = import('data:text/javascript;base64,' + Buffer.from(worker + '\nexport {countyApi};').toString('base64')).then(x => x.countyApi);
const origin = 'https://county.example', MiB = 1024 * 1024;
const nordlandSaveHeaders = {'X-County-Save-Protocol':'2'};

function sqliteBinding() {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys=ON');
  // D1 returns BLOBs as byte arrays; BLOB bind accepts an ArrayBuffer.
  function statement(query, args = []) {
    const stmt = sql.prepare(query);
    return {
      bind(...values) { return statement(query, values.map(v => v instanceof ArrayBuffer ? new Uint8Array(v) : v)); },
      first(column) { const row = stmt.get(...args); return column ? row?.[column] ?? null : row ?? null; },
      all() { return {results:stmt.all(...args)}; },
      run() { return {meta: {changes: stmt.run(...args).changes}}; }
    };
  }
  return {sql, prepare: statement, batch(statements) {
    sql.exec('BEGIN IMMEDIATE');
    try {
      const rows = statements.map(s => s.run());
      sql.exec('COMMIT');
      return rows;
    } catch (error) {
      sql.exec('ROLLBACK');
      throw error;
    }
  }};
}
function app(nordland = false) {
  const db = sqliteBinding();
  const saveHeaders = nordland ? nordlandSaveHeaders : {};
  async function req(suffix, method = 'GET', headers = {}, body) {
    const url = new URL('/api/logg' + suffix, origin);
    const request = new Request(url, {method, headers: {Origin: origin, ...headers}, body});
    return (await api)(request, db, url, 'driver', nordland);
  }
  async function start(base, length) {
    const res = await req('/upload','POST',{...saveHeaders,'X-Base-Version':String(base),'X-Compressed-Bytes':String(length)});
    assert.equal(res.status, 201);
    return res.json();
  }
  async function part(id,i,buffer) {
    return req('/upload/'+id+'/'+i, 'PUT', saveHeaders, buffer.toString('base64'));
  }
  const finish = id => req('/upload/'+id+'/complete','POST',saveHeaders);
  return {db, req, start, part, finish};
}
test('legacy rows and legacy clients can read and save; empty and stale versions are handled', async () => {
  const {req} = app(), zipped = gzipSync('tidligere logg');
  assert.equal((await req('')).status,204);
  const first = await req('', 'POST', {'X-Base-Version':'0'}, zipped);
  assert.deepEqual(await first.json(), {version:1});
  for (const endpoint of ['', '?parts=1']) {
    const res = await req(endpoint);
    assert.equal(res.headers.get('X-Version'),'1');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()),zipped);
  }
  assert.equal((await req('', 'POST', {'X-Base-Version':'0'}, zipped)).status,409);
  assert.equal((await req('/upload', 'POST', {'X-Base-Version':'0','X-Compressed-Bytes':'100'})).status,409);
});
test('Nordland rejects older save requests at each write step while keeping published logs readable', async () => {
  const {db,req,start,part,finish} = app(true);
  const data = gzipSync('første fylkeslogg');
  const base = {'X-Base-Version':'0','X-Compressed-Bytes':String(data.length)};
  for (const headers of [base,{...base,'X-County-Save-Protocol':'1'}]) {
    assert.equal((await req('/upload','POST',headers)).status,428);
  }
  for (const headers of [base,{...base,...nordlandSaveHeaders}]) {
    assert.equal((await req('','POST',headers,data)).status,428);
  }
  assert.equal((await req('/upload','POST',{...base,Origin:'https://wrong.test'})).status,403);
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get().n,0);

  const {id} = await start(0,data.length);
  const path = '/upload/'+id;
  assert.equal((await req(path+'/0','PUT',{},data.toString('base64'))).status,428);
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM county_part').get().n,0);
  assert.equal((await part(id,0,data)).status,204);
  assert.equal((await req(path+'/complete','POST')).status,428);
  assert.equal((await req('')).status,204);
  assert.equal((await finish(id)).status,200);
  assert.deepEqual(Buffer.from(await (await req('')).arrayBuffer()),data);
});
test('staging stays private, partial, conflicting and interrupted writes never replace the committed version', async () => {
  const {db,req,start,part,finish} = app();
  const legacy = gzipSync('før'), a = gzipSync(crypto.randomBytes(MiB+20)), b = gzipSync(crypto.randomBytes(MiB+20));
  await req('','POST',{'X-Base-Version':'0'},legacy);
  const x=await start(1,a.length),y=await start(1,b.length);
  assert.equal((await part(x.id,0,a.subarray(0,MiB))).status,204);
  assert.equal((await part(x.id,0,a.subarray(0,MiB))).status,204);
  assert.equal((await part(x.id,0,b.subarray(0,MiB))).status,422);
  assert.equal((await req('/upload/'+x.id+'/0')).status,404);
  assert.equal((await finish(x.id)).status,422);
  assert.deepEqual(Buffer.from(await (await req('')).arrayBuffer()),legacy);
  for (let i=0;i<2;i++) assert.equal((await part(y.id,i,b.subarray(i*MiB,(i+1)*MiB))).status,204);
  assert.equal((await part(x.id,1,a.subarray(MiB))).status,204);
  db.sql.exec("CREATE TRIGGER stop_publish BEFORE UPDATE OF published ON county_upload BEGIN SELECT RAISE(ABORT,'test interruption'); END");
  await assert.rejects(finish(x.id),/interruption/);
  assert.equal((await req('')).headers.get('X-Version'),'1');
  db.sql.exec('DROP TRIGGER stop_publish');
  const results = await Promise.all([finish(x.id),finish(y.id)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  const [winner,bytes] = results[0].status===200 ? [x,a] : [y,b];
  assert.deepEqual(await (await finish(winner.id)).json(),{version:2});
  assert.deepEqual(Buffer.from(await (await req('')).arrayBuffer()),bytes);
  assert.equal((await part(winner.id,1,Buffer.from('other'))).status,410);
});
test('30 MiB of incompressible bytes round-trip through bounded uploads, manifest reads and legacy binary download', async () => {
  const {db,req,start,part,finish} = app();
  const full = crypto.randomBytes(30*MiB), gzip = gzipSync(full,{level:1});
  const {id,chunkBytes}=await start(0,gzip.length);
  assert.ok(gzip.length>30*MiB);
  for(let off=0,i=0;off<gzip.length;off+=chunkBytes,i++)
    assert.equal((await part(id,i,gzip.subarray(off,off+chunkBytes))).status,204);
  assert.equal((await finish(id)).status,200);
  const result = await req('?parts=1'), manifest = await result.json();
  assert.deepEqual(manifest,{id,size:gzip.length,chunkBytes:MiB});
  const digest=crypto.createHash('sha256');
  for(let i=0;i<Math.ceil(gzip.length/chunkBytes);i++){
    const chunk=await req('/upload/'+id+'/'+i);
    assert.equal(chunk.status,200);
    digest.update(Buffer.from(await chunk.text(),'base64'));
  }
  assert.equal(digest.digest('hex'),crypto.createHash('sha256').update(gzip).digest('hex'));
  const legacy = await (await req('')).arrayBuffer();
  assert.deepEqual(gunzipSync(Buffer.from(legacy)), full);
  assert.ok(db.sql.prepare('SELECT max(length(data)) AS n FROM county_part').get().n<2000000);
});
test('reject size, invalid part, missing origin and excess payload; discard expired staged rows only', async () => {
  const {db,req,start,part,finish} = app(), zip = gzipSync('test');
  assert.equal((await req('/upload','POST',{'X-Base-Version':'0','X-Compressed-Bytes':String(32*MiB+1)})).status,413);
  assert.equal((await req('/upload','POST',{'Origin':'https://different.example'})).status,403);
  const x=await start(0,zip.length), expired=await start(0,zip.length);
  assert.equal((await req('/upload/'+x.id+'/0','PUT',{},'X'.repeat(4*Math.ceil(zip.length/3)))).status,400);
  assert.equal((await req('/upload/'+x.id+'/0','PUT',{},'X'.repeat(1000))).status,413);
  assert.equal((await part(x.id,1,zip)).status,400);
  assert.equal((await part(expired.id,0,zip)).status,204);
  assert.equal((await part(x.id,0,zip)).status,204);
  await finish(x.id);
  db.sql.exec('UPDATE county_upload SET created=0');
  await start(1,zip.length);
  assert.equal(db.sql.prepare('SELECT count(*) AS n FROM county_part').get().n,1);
  assert.deepEqual(Buffer.from(await (await req('')).arrayBuffer()),zip);
});

function testIdentityProvider() {
  const keys = crypto.generateKeyPairSync('rsa', {modulusLength:2048});
  const kid = 'test-county';
  function sign(env, email, overrides = {}) {
    const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const payload = {iss:env.ACCESS_ISSUER, aud:[env.ACCESS_AUDIENCE], exp:Math.floor(Date.now()/1000)+300,
      type:'app', sub:'test-user-id', email, ...overrides};
    const data = encode({alg:'RS256',kid}) + '.' + encode(payload);
    return data + '.' + crypto.sign('sha256', Buffer.from(data), keys.privateKey).toString('base64url');
  }
  return {sign, certs: {keys:[{...keys.publicKey.export({format:'jwk'}),kid}]}};
}

test('each verified reader sees only the reader page and committed records, and cannot change the database', async t => {
  const {default: workerHandler} = await import('../cloudflare/mr/worker.mjs');
  const {db, start, part, finish} = app();
  const env = {
    PILOT_HOST: 'county.example', ACCESS_ISSUER: 'https://access.example', ACCESS_AUDIENCE: 'mr',
    DRIVER_EMAIL: 'driver@example.test', READER_EMAIL: 'reader@example.test', APP_REVISION: 'pinned', DB: db
  };
  const identity = testIdentityProvider();
  const assertion = (email, overrides) => identity.sign(env,email,overrides);
  const reader = assertion('READER@example.test'), secondReader = assertion('second@example.test'), driver = assertion(env.DRIVER_EMAIL);
  const source = 'https://raw.githubusercontent.com/oddhoe/kjorelogg/pinned/docs/';
  const viewerAssets = ['mr-county-view.js','mr-reader-dashboard.js','mr-reader-data.js','mr-reader-map.js','mr-reader-asphalt.js','vendor/leaflet.js','vendor/leaflet.css'];
  const docs = path.join(__dirname,'../docs');
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === env.ACCESS_ISSUER + '/cdn-cgi/access/certs')
      return Response.json(identity.certs);
    const file = url.startsWith(source) && url.slice(source.length);
    if (['mr-reader.html','index.html',...viewerAssets].includes(file)) return new Response(fs.readFileSync(path.join(docs,file)));
    throw new Error('Unexpected outbound request to '+url);
  });
  function visit(token, pathname, method = 'GET', other = {}) {
    const headers = {Origin:origin, ...other.headers};
    if (token) headers['Cf-Access-Jwt-Assertion'] = token;
    return workerHandler.fetch(new Request(origin + pathname,{method,headers,body:other.body}),env);
  }

  assert.equal((await visit(reader,'/')).status,200,'legacy single reader');
  assert.equal((await visit(secondReader,'/')).status,403);
  env.READER_EMAILS = ['reader@example.test',' Second@Example.Test '];
  delete env.READER_EMAIL;
  for (const token of [reader,secondReader]) {
    for (const pathname of ['/','/index.html','/mr-reader.html']) {
      const res = await visit(token,pathname);
      assert.equal(res.status,200);
      assert.equal(res.headers.get('Cache-Control'),'no-store');
      assert.equal(await res.text(),fs.readFileSync(path.join(docs,'mr-reader.html'),'utf8'));
    }
    for (const asset of viewerAssets) {
      const res = await visit(token,'/'+asset);
      assert.equal(res.status,200,asset);
      assert.equal(res.headers.get('Content-Type'),asset.endsWith('.css')?'text/css':'text/javascript',asset);
    }
  }
  assert.match(await (await visit(driver,'/')).text(),/Lagre fylkeslogg i MR/);
  assert.equal(await (await visit(driver,'/mr-reader.html')).text(),fs.readFileSync(path.join(docs,'mr-reader.html'),'utf8'));
  assert.equal((await visit(reader,'/api/logg?parts=1')).status,204);
  assert.equal(db.sql.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get().n,0);

  const gzip = gzipSync('delt MR-logg');
  const write = await visit(driver,'/api/logg','POST',{headers:{'X-Base-Version':'0'},body:gzip});
  assert.equal(write.status,200);
  for (const token of [reader,secondReader])
    assert.deepEqual(Buffer.from(await (await visit(token,'/api/logg?parts=1')).arrayBuffer()),gzip);
  const upload = await start(1,gzip.length);
  assert.equal((await part(upload.id,0,gzip)).status,204);
  const base = '/api/logg/upload/' + upload.id;
  for (const token of [reader,secondReader])
    assert.equal((await visit(token,base+'/0')).status,404);
  assert.equal((await finish(upload.id)).status,200);
  for (const token of [reader,secondReader]) {
    const manifest = await visit(token,'/api/logg?parts=1');
    assert.equal(manifest.headers.get('X-Version'),'2');
    assert.equal((await manifest.json()).id,upload.id);
    assert.equal(await (await visit(token,base+'/0')).text(),gzip.toString('base64'));
  }

  // Denials must happen before a D1 statement is prepared; query-only readers never run schema initialization.
  env.DB = {prepare(){assert.fail('Unexpected database access')},batch(){assert.fail('Unexpected database access')}};
  for (const token of [reader,secondReader]) {
    for (const [method,pathname] of [['POST','/api/logg'],['POST','/api/logg/upload'],['PUT',base+'/0'],['POST',base+'/complete'],['DELETE','/api/logg'],['POST','/']])
      assert.equal((await visit(token,pathname,method)).status,403,method+' '+pathname);
    for (const pathname of ['/api/logg/upload',base+'/complete','/api/logg/unknown','/vendor/asset.js','/nsm-zones.geojson'])
      assert.equal((await visit(token,pathname)).status,404,pathname);
  }
  const badAudience = assertion(env.READER_EMAILS[0],{aud:['other']});
  const expired = assertion(env.READER_EMAILS[0],{exp:0});
  for (const token of [null,assertion('another@example.test'),badAudience,expired,'invalid'])
    assert.equal((await visit(token,'/api/logg')).status,403);
  assert.equal(db.sql.prepare('SELECT MAX(version) AS n FROM county_log').get().n,2);
});

test('two Nordland drivers save the same versioned county log while the MR pilot remains isolated', async t => {
  const {default: handler} = await import('../cloudflare/mr/worker.mjs?county-isolation');
  const identity = testIdentityProvider();
  const issuer = 'https://access.example';
  const nord = {PILOT_HOST:'nord.example', COUNTY_ID:'18', ACCESS_AUDIENCE:'nord-pilot', ACCESS_ISSUER:issuer,
    DRIVER_EMAILS:['one@example.test','TWO@example.test'], DB:sqliteBinding()};
  const mr = {PILOT_HOST:'mr.example', ACCESS_AUDIENCE:'mr-pilot', ACCESS_ISSUER:issuer,
    DRIVER_EMAIL:'other@example.test', DB:sqliteBinding()};
  t.mock.method(globalThis,'fetch',async url => {
    assert.equal(url,issuer + '/cdn-cgi/access/certs');
    return Response.json(identity.certs);
  });
  const first = identity.sign(nord,'one@example.test'), second = identity.sign(nord,'two@example.test');
  const solo = identity.sign(mr,mr.DRIVER_EMAIL);
  async function request(county, token, method = 'GET', path = '', headers = {}, body) {
    const site = 'https://' + county.PILOT_HOST;
    return handler.fetch(new Request(site + '/api/logg' + path, {method,
      headers:{Origin:site,'Cf-Access-Jwt-Assertion':token,...headers},body}), county);
  }
  async function stage(token, content, base) {
    const zip = gzipSync(content);
    const start = await request(nord,token,'POST','/upload',{...nordlandSaveHeaders,'X-Base-Version':String(base),'X-Compressed-Bytes':String(zip.length)});
    assert.equal(start.status,201);
    const {id} = await start.json();
    const staged = await request(nord,token,'PUT','/upload/'+id+'/0',nordlandSaveHeaders,zip.toString('base64'));
    assert.equal(staged.status,204);
    return '/upload/'+id+'/complete';
  }
  async function read(county, token) {
    const response = await request(county,token);
    assert.equal(response.status,200);
    return {version:response.headers.get('X-Version'),body:gunzipSync(Buffer.from(await response.arrayBuffer())).toString()};
  }

  const mrRecord = gzipSync('MR original');
  assert.equal((await request(mr,solo,'POST','',{'X-Base-Version':'0'},mrRecord)).status,200);
  assert.equal((await request(nord,first)).status,204);
  assert.equal((await request(nord,second)).status,204);
  const inputs = [{token:first,content:'Nordland from first driver'},{token:second,content:'Nordland from second driver'}];
  const uploads = await Promise.all(inputs.map(({token,content})=>stage(token,content,0)));
  const commits = await Promise.all(inputs.map(({token},i)=>request(nord,token,'POST',uploads[i],nordlandSaveHeaders)));
  assert.deepEqual(commits.map(r=>r.status).sort(),[200,409]);
  const winner = commits.findIndex(r=>r.status===200), other = inputs[1-winner];
  for (const token of [first,second]) {
    assert.deepEqual(await read(nord,token),{version:'1',body:inputs[winner].content});
  }
  const followup = await stage(other.token,'Nordland updated from shared version 1',1);
  assert.deepEqual(await (await request(nord,other.token,'POST',followup,nordlandSaveHeaders)).json(),{version:2});
  assert.deepEqual(await read(nord,inputs[winner].token),{version:'2',body:'Nordland updated from shared version 1'});
  assert.deepEqual(await read(mr,solo),{version:'1',body:'MR original'});

  const original = await request(nord,inputs[winner].token,'GET','?version=1');
  assert.equal(original.headers.get('X-Version'),'1');
  assert.equal(gunzipSync(Buffer.from(await original.arrayBuffer())).toString(),inputs[winner].content);
  const manifest = await request(nord,other.token,'GET','?parts=1&version=1');
  assert.equal(manifest.headers.get('X-Version'),'1');
  assert.equal((await manifest.json()).id,uploads[winner].split('/')[2]);
  assert.equal((await request(nord,first,'GET','?version=3')).status,404);
  for (const suffix of ['?version=0','?version=-1','?version=1&version=2'])
    assert.equal((await request(nord,second,'GET',suffix)).status,400);
  assert.equal((await request(mr,solo,'GET','?version=1')).status,403);

  for (const token of [first,second]) assert.equal((await request(mr,token)).status,403);
  assert.equal((await request(nord,solo)).status,403);
  // The MR driver can also be admitted to Nordland as a reader, using a separate Nordland token.
  const admittedToNord = identity.sign(nord,mr.DRIVER_EMAIL);
  assert.deepEqual(await read(nord,admittedToNord),{version:'2',body:'Nordland updated from shared version 1'});
  assert.equal((await request(nord,admittedToNord,'POST','',{'X-Base-Version':'2'},mrRecord)).status,403);
  assert.equal((await request(mr,identity.sign(mr,nord.DRIVER_EMAILS[0]))).status,403);
  assert.equal((await request({...nord,DRIVER_EMAILS:[],DRIVER_EMAIL:nord.DRIVER_EMAILS[0]},first)).status,403);
  const readOnlyFirst = {...nord,READER_EMAILS:[nord.DRIVER_EMAILS[0]]};
  assert.equal((await request(readOnlyFirst,first,'GET','?version=1')).status,403);
  assert.equal((await request(readOnlyFirst,first,'POST','',{'X-Base-Version':'2'},mrRecord)).status,403);
  assert.deepEqual(await read(readOnlyFirst,first),{version:'2',body:'Nordland updated from shared version 1'});
  nord.DB.sql.exec("CREATE TRIGGER at_capacity BEFORE INSERT ON county_log BEGIN SELECT RAISE(ABORT,'SQLITE_FULL'); END");
  t.mock.method(console,'error',()=>{});
  const full = await stage(first,'Lagring ved full database',2);
  assert.equal((await request(nord,first,'POST',full,nordlandSaveHeaders)).status,507);
  assert.deepEqual(await read(nord,second),{version:'2',body:'Nordland updated from shared version 1'});
});

test('Nordland Access admits a new personal identity to the reader page and read-only API', async t => {
  const {default: handler} = await import('../cloudflare/mr/worker.mjs?access-reader');
  const identity = testIdentityProvider();
  const db = sqliteBinding();
  t.after(() => db.sql.close());
  const env = {COUNTY_ID:'18', PILOT_HOST:'nord.example', ACCESS_ISSUER:'https://access.example', ACCESS_AUDIENCE:'nord',
    DRIVER_EMAILS:['driver@example.test'], APP_REVISION:'pinned', DB:db};
  const readerPage = fs.readFileSync(path.join(__dirname,'../docs/mr-reader.html'),'utf8');
  t.mock.method(globalThis,'fetch',async url => {
    if (url === env.ACCESS_ISSUER + '/cdn-cgi/access/certs') return Response.json(identity.certs);
    assert.equal(url,'https://raw.githubusercontent.com/oddhoe/kjorelogg/pinned/docs/mr-reader.html');
    return new Response(readerPage);
  });
  function visit(token, pathname = '/api/logg', method = 'GET', site = 'https://nord.example') {
    const headers = {Origin:site};
    if (token) headers['Cf-Access-Jwt-Assertion'] = token;
    return handler.fetch(new Request(site+pathname,{method,headers}),env);
  }
  const email = 'new-reader@example.test';
  const reader = identity.sign(env,email);
  const page = await visit(reader,'/');
  assert.equal(page.status,200);
  assert.match(await page.text(),/Lesetilgang/);
  assert.equal((await visit(reader)).status,204);
  assert.equal(db.sql.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get().n,0);

  env.DB = {prepare(){assert.fail('Unexpected database access')},batch(){assert.fail('Unexpected database access')}};
  const part = '/api/logg/upload/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  for (const [pathname,method] of [['/api/logg','POST'],['/api/logg/upload','POST'],[part+'/0','PUT'],
                                  [part+'/complete','POST'],['/api/logg','DELETE'],['/api/logg?version=1','GET']]) {
    assert.equal((await visit(reader,pathname,method)).status,403,method+' '+pathname);
  }
  assert.equal((await visit(reader,'/county-log-merge.js')).status,404);
  assert.equal((await visit(reader,'/api/logg','GET','https://mr.example')).status,403);
  assert.equal((await visit(null)).status,403);
  assert.equal((await visit('not-a-token')).status,403);
  assert.equal((await visit(testIdentityProvider().sign(env,email))).status,403,'invalid signature');
  const invalidClaims = [
    {aud:['mr']}, {iss:'https://other.example'}, {exp:0}, {nbf:Math.floor(Date.now()/1000)+600},
    {type:'org'}, {type:undefined}, {sub:''}, {sub:'  '}, {sub:undefined}, {email:undefined}, {email:' '},
    {common_name:'service.access'}
  ];
  for (const claims of invalidClaims) {
    assert.equal((await visit(identity.sign(env,email,claims))).status,403,JSON.stringify(claims));
  }
});

test('Nordland accepts 64 MiB, serves immutable parts and streams old-format downloads below the free D1 query limit', async () => {
  const {countyPartStream} = await import('../docs/mr-county-view.js');
  const {db,req,start,part,finish} = app(true), total = 64*MiB;
  assert.equal((await req('/upload','POST',{...nordlandSaveHeaders,'X-Base-Version':'0','X-Compressed-Bytes':String(total+1)})).status,413);
  const {id} = await start(0,total);
  // Independently valid concatenated gzip members keep the fixture bounded to one MiB at a time.
  const input = Buffer.alloc(MiB,65), overhead = gzipSync(input,{level:0}).length - MiB;
  const chunk = gzipSync(input.subarray(overhead),{level:0});
  assert.equal(chunk.length,MiB);
  const expected = crypto.createHash('sha256');
  for (let i=0;i<64;i++) {
    assert.equal((await part(id,i,chunk)).status,204);
    expected.update(chunk);
  }
  assert.deepEqual(await (await finish(id)).json(),{version:1});
  const hash = expected.digest('hex');
  async function digest(stream) {
    const result = crypto.createHash('sha256');
    for await (const bytes of stream) result.update(bytes);
    return result.digest('hex');
  }

  const manifest = await (await req('?version=1&parts=1')).json();
  assert.deepEqual(manifest,{id,size:total,chunkBytes:MiB});
  let browserRequests = 0;
  const stream = countyPartStream(manifest,total,(key,i) => {
    browserRequests++;
    return req('/upload/'+key+'/'+i);
  });
  assert.equal(browserRequests,0);
  assert.equal(await digest(stream),hash);
  assert.equal(browserRequests,64);

  const prepare = db.prepare.bind(db);
  let selects = 0;
  db.prepare = query => {
    if (query.startsWith('SELECT')) assert.ok(++selects < 48, 'one worker request exceeded its query budget');
    return prepare(query);
  };
  assert.equal(await digest((await req('')).body),hash);
  assert.equal(selects,34);
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM county_log').get().n,1);
});
