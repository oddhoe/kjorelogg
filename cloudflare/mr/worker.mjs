const chunkBytes=1024*1024,legacyMax=1800000;
const chunkLimit=nordland=>nordland?64:32;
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
 // Older clients expect one gzip stream. Group large-log reads to stay below D1's 50-query limit.
 let index=0;
 const stream=new ReadableStream({async pull(controller){
  if(upload.parts>32){
   const count=Math.min(2,upload.parts-index);
   const {results}=await db.prepare('SELECT part,data FROM county_part WHERE id=? AND part>=? ORDER BY part LIMIT ?').bind(id,index,count).all();
   if(results.length!==count)throw Error('Mangler en del av fylkesloggen.');
   for(const row of results){
    if(row.part!==index++)throw Error('Feil rekkefølge på delene av fylkesloggen.');
    controller.enqueue(decodePart(row.data));
   }
  }else{
   const data=await getPart(db,id,index++);
   if(!data)throw Error('Mangler en del av fylkesloggen.');
   controller.enqueue(decodePart(data));
  }
  if(index===upload.parts)controller.close();
 }});
 return new Response(stream,{headers});
}
async function beginUpload(req,db,sharedDrivers){
 const size=integerHeader(req,'X-Compressed-Bytes'),base=integerHeader(req,'X-Base-Version');
 if(base===null||size===null||size<18)return empty(400);
 if(size>chunkLimit(sharedDrivers)*chunkBytes)return empty(413);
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
 if(url.pathname==='/api/logg/upload')return req.method==='POST'?beginUpload(req,db,sharedDrivers):empty(405);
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
async function requestRole(req,env){
 const {ACCESS_ISSUER:issuer,ACCESS_AUDIENCE:audience}=env;
 const drivers=env.DRIVER_EMAILS??[env.DRIVER_EMAIL];
 if(!issuer||!audience||!Array.isArray(drivers)||!drivers.some(address=>typeof address==='string'&&address.trim()))return null;
 try{
  const token=req.headers.get('Cf-Access-Jwt-Assertion')||'';
  const [header,payload,sig]=token.split('.');
  const unpack=x=>JSON.parse(new TextDecoder().decode(bytes(x)));
  const h=unpack(header),p=unpack(payload),now=Date.now()/1000;
  if(h.alg!=='RS256'||p.iss!==issuer||!Array.isArray(p.aud)||!p.aud.includes(audience)||!(p.exp>now)||p.nbf>now)return null;
  const email=typeof p.email==='string'&&p.email.trim().toLowerCase();
  if(!email)return null;
  const readers=env.READER_EMAILS??[env.READER_EMAIL];
  const isListed=addresses=>Array.isArray(addresses)&&addresses.some(address=>typeof address==='string'&&address.trim().toLowerCase()===email);
  // Nordland delegates reader admission to its county-specific Cloudflare Access email policy.
  const accessManagesReaders=env.COUNTY_ID==='18';
  if(accessManagesReaders&&(p.type!=='app'||typeof p.sub!=='string'||!p.sub.trim()||'common_name' in p))return null;
  let role=accessManagesReaders?'reader':null;
  if(isListed(drivers))role='driver';
  if(isListed(readers))role='reader';
  if(!role)return null;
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
const nordlandPilot={id:'18',name:'Nordland',center:[67,15]};
function applyPilotProfile(html,pilot){
 if(!pilot)return html;
 // Only this code-owned profile is embedded, never the deployment environment.
 return html.replace('<head>','<head><script>globalThis.KJORELOGG_PILOT='+JSON.stringify(pilot)+'</script>');
}
function countyClientScript(pilot){
 const county=pilot?.name||'MR';
 const limitMiB=chunkLimit(pilot?.id==='18');
 const versionKey=pilot?'kjorelogg_'+pilot.id+'_base_version':'kjorelogg_mr_base_version';
 return String.raw`(function client(){
 const exportButton=document.getElementById('btn-export');
 const versionKey='${versionKey}',maxBytes=${limitMiB}*1024*1024;
 const isNordland=globalThis.KJORELOGG_PILOT?.id==='18';
 let busy=false,baseVersion='0',baseRoads=null;
 try{baseVersion=localStorage.getItem(versionKey)||'0'}catch(e){}
 function remember(version,roads=null){
  baseVersion=String(version);
  baseRoads=roads;
  try{localStorage.setItem(versionKey,baseVersion)}catch(e){}
 }
 function action(label,fn){
  const el=document.createElement('button');el.className=exportButton.className;el.textContent=label;
  exportButton.parentNode.insertBefore(el,exportButton);
  el.onclick=async()=>{
   if(busy||!_appReady||document.getElementById('mr-county-view'))return;
   busy=true;
   try{await fn(message=>{el.textContent=message})}catch(e){alert(e.message)}finally{busy=false;el.textContent=label}
  };
 }
 async function request(path,init={}){
  if(isNordland&&init.method&&init.method!=='GET'){
   init={...init,headers:{...init.headers,'X-County-Save-Protocol':'2'}};
  }
  const res=await fetch('/api/logg'+path,{...init,redirect:'error',cache:'no-store'});
  if(res.status===409){
   const error=Error('Nyere fylkeslogg finnes. Eksporter lokale endringer før du henter fylkesloggen.');
   error.status=409;throw error;
  }
  if(res.status===413)throw Error('Loggen overskrider pilotens grense på ${limitMiB} MiB komprimert. Eksporter GeoJSON lokalt.');
  if(res.status===507)throw Error('Fylkesdatabasen har ikke plass til lagringen. Eksporter lokale endringer før du henter fylkesloggen.');
  if(res.status===428)throw Error('Lagringsfunksjonen er oppdatert. Eksporter lokale endringer, last inn Nordland-piloten på nytt og prøv igjen.');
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
  const {countyPartStream}=await import('./mr-county-view.js');
  return countyPartStream(await res.json(),maxBytes,(id,i)=>request('/upload/'+id+'/'+i),progress);
 }
 function compressLog(data){
  return new Response(new Blob([JSON.stringify(data)]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
 }
 function parseLog(stream){
  return new Response(stream.pipeThrough(new DecompressionStream('gzip'))).json();
 }
 async function publish(body,expectedVersion,progress){
  if(body.size>maxBytes)throw Error('Fylkesloggen er større enn ${limitMiB} MiB komprimert. Eksporter GeoJSON lokalt.');
  const start=await request('/upload',{method:'POST',headers:{'X-Base-Version':expectedVersion,'X-Compressed-Bytes':String(body.size)}});
  const {id,chunkBytes}=await start.json(),path='/upload/'+id;
  const parts=Math.ceil(body.size/chunkBytes);
  for(let i=0;i<parts;i++){
   progress('Lagrer del '+(i+1)+' av '+parts+' …');
   const part=await encode(body.slice(i*chunkBytes,(i+1)*chunkBytes));
   await request(path+'/'+i,{method:'PUT',headers:{'Content-Type':'text/plain'},body:part});
  }
  const result=await request(path+'/complete',{method:'POST'});
  return (await result.json()).version;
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
  if(isNordland&&(_downloadInProgress||(typeof _countyPackageRecoveryInProgress!=='undefined'&&_countyPackageRecoveryInProgress))){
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
 action('Lagre fylkeslogg i ${county}',async progress=>{
  checkReadyToSave();
  progress('Forbereder fylkesloggen …');
  const originalVersion=baseVersion;
  const checks=isNordland?await import('./county-log-merge.js'):null;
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
   alert('Fylkesloggen er lagret i ${county}.'+(inventory?' Versjon '+stored+' · '+inventoryText(inventory):''));return;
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
    alert('Begge sjåførenes endringer er lagret i versjon '+stored+'. '+inventoryText(mergedInventory)+' Velg «Hent fylkeslogg fra ${county}» før neste kjøring for å få den samlede loggen på denne enheten.');return;
   }catch(error){if(error.status!==409)throw error}
  }
  throw Error('En annen sjåfør lagret på nytt under sammenslåingen. Dine lokale endringer er beholdt. Prøv å lagre igjen.');
 });
 async function loadCountyLog(progress,readOnly){
  if(gps.watching)throw Error('Stopp GPS før du henter fylkesloggen.');
  const res=await request('?parts=1');
  if(res.status===204){alert('Det er ennå ingen lagret fylkeslogg i ${county}.');return}
  if(!readOnly&&!confirm('Hente lagret fylkeslogg til denne enheten? Eksporter først lokale kjøringer du vil beholde.'))return;
  const compressed=await compressedStream(res,progress);
  const blob=await new Response(compressed.pipeThrough(new DecompressionStream('gzip'))).blob();
  const version=res.headers.get('X-Version');
  if(!readOnly){
   try{
    await importAppDataFromFile(blob);
    remember(version);alert('Fylkesloggen er hentet.');return;
   }catch(error){if(error.code!=='IMPORT_STORAGE_UNAVAILABLE')throw error}
  }
  const {openCountyView}=await import('./mr-county-view.js');
  openCountyView(JSON.parse(await blob.text()),version,!readOnly);
 }
 action('Hent fylkeslogg fra ${county}',progress=>loadCountyLog(progress,false));
 action('Vis fylkeslogg fra ${county}',progress=>loadCountyLog(progress,true));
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
  try{return await countyApi(req,env.DB,url,role,env.COUNTY_ID==='18')}catch(error){
   console.error('D1 request failed',error.name);
   if(env.COUNTY_ID==='18'&&/SQLITE_FULL|database or disk is full/i.test([error.message,error.cause?.message].join(' ')))return empty(507);
   return empty(503);
  }
 }
 if(req.method!=='GET')return new Response(null,{status:405});
 let path=url.pathname==='/'?'index.html':url.pathname.slice(1);
 if(role==='reader'&&path==='index.html')path='mr-reader.html';
 const driverAsset=role==='driver'&&(path==='index.html'||path==='nsm-zones.geojson'||(env.COUNTY_ID==='18'&&path==='county-log-merge.js')||/^vendor\/[a-zA-Z0-9_.\/-]+$/.test(path));
 if(!readerAssets.has(path)&&!driverAsset)return empty(404);
 // Sonefilen fornyes av den daglige, validerte kildekontrollen på main.
 const source='https://raw.githubusercontent.com/oddhoe/kjorelogg/'+env.APP_REVISION+'/docs/';
 const assetUrl=path==='nsm-zones.geojson'?'https://raw.githubusercontent.com/oddhoe/kjorelogg/main/docs/nsm-zones.geojson':source+path;
 const res=await fetch(assetUrl);
 if(!res.ok)return new Response('Kilde utilgjengelig',{status:res.status});
 const pilot=env.COUNTY_ID==='18'?nordlandPilot:null;
 if(path==='mr-reader.html')return new Response(pilot?applyPilotProfile(await res.text(),pilot):res.body,{headers:{...noStore,'Content-Type':'text/html;charset=utf-8'}});
 const mime={js:'text/javascript',css:'text/css',png:'image/png',geojson:'application/geo+json'};
 if(path!=='index.html')return new Response(res.body,{headers:{...(path==='nsm-zones.geojson'||readerAssets.has(path)?{'Cache-Control':'no-cache'}:{}),'Content-Type':mime[path.split('.').pop()]||'application/octet-stream'}});
 let html=applyPilotProfile(await res.text(),pilot);
 const markers=['async function exportAppData(){',' const ts=new Date(),fileName=`kjorelogg-fremdrift-backup-','bootApp().then('];
 if(!markers.every(m=>html.split(m).length===2))return new Response('Ukjent appversjon',{status:503});
 html=html.replace(markers[0],'async function exportAppData(forCloud=false){').replace(markers[1],' if(forCloud)return payload;\n'+markers[1]).replace(markers[2],()=> countyClientScript(pilot)+'\n'+markers[2]);
 return new Response(html,{headers:{...headers,'Content-Type':'text/html;charset=utf-8'}});
}};
