const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {createAppContext}=require('./app-vm.cjs');

function run(scenario,globals={}){
  const elements=new Map();
  function element(id){
    if(!elements.has(id))elements.set(id,{
      value:id==='dl-fylke'?'18':'',disabled:false,
      addEventListener(name,handler){this[name]=handler}
    });
    return elements.get(id);
  }
  const context=createAppContext({
    KJORELOGG_PILOT:{id:'18',name:'Nordland'},assert,indexedDB:{},...globals,
    document:{getElementById:element,querySelector(){return null},querySelectorAll(){return []},addEventListener(){}},
    fetch(){throw Error('Denne operasjonen skal bare lese lokale data')}
  });
  return vm.runInContext(`(async()=>{
    const click=()=>document.getElementById('dl-reuse').click();
    const status=()=>document.getElementById('dl-status').textContent;
    settings.categoryFilter={F:true};
    const road=(key,extras={})=>({
      key,kat:'F',kommune:'1804',fylke:'18',trafikantgruppe:'K',roadModel:ROAD_MODEL_VERSION,
      parts:[[[14.4,67.2],[14.42,67.23]]],...extras
    });
    const cache={
      ts:Date.now(),meta:{count:1,complete:true,roadModel:ROAD_MODEL_VERSION,cat:'F-FGSV',categoryCounts:{F:1,FGSV:0}},
      data:[road('Fv834_S1D1')]
    };
    let persisted=0;
    saveGeomCache=()=>{persisted++};
    saveState=()=>{};
    flushPendingIdbWrites=async()=>true;
    loadCountyCache=async(f,options)=>{assert.equal(f,'18');assert.equal(options.allowStale,false);return cache};
    ${scenario}
  })()`,context);
}

test('Reusing a Nordland package fills only missing roads and keeps all previously recorded work',()=>run(`
  const existing=road('Fv834_S1D2');
  const retired=road('Fv834_S1D3',{retiredFromNetwork:true});
  geomCache[existing.key]=existing;
  geomCache[retired.key]=retired;
  const track={fwd:[{lat:67.23,lon:14.43,ts:2}]};
  routeLog[existing.key]=track;drivenKeys.add(existing.key);
  roadComments.Fv834_S1D1='Arbeid her';
  asphaltPlan=[{id:'1',note:'behold'}];
  deletedGeomKeys.add('Fv834_S1D4');
  cache.data.push(road(existing.key),road(retired.key),road('Fv834_S1D4'),road('Fv834_S1D5',{fylke:'15'}),
    road('ASPHALT::1'),road('Fv834_S1D6',{retiredFromNetwork:true}),road('Fv834_S1D7',{typeVeg:'Bilferje'}));
  cache.meta.count=cache.meta.categoryCounts.F=cache.data.length;
  await click();
  assert.match(status(),/2 strekninger lagt til/);
  assert.match(status(),/Lagre fylkeslogg i Nordland/);
  assert.deepEqual(Object.keys(geomCache).sort(),['Fv834_S1D1','Fv834_S1D2','Fv834_S1D3','Fv834_S1D7']);
  assert.equal(geomCache[existing.key],existing);assert.equal(geomCache[retired.key],retired);
  assert.equal(routeLog[existing.key],track);assert.equal(drivenKeys.size,1);assert.equal(drivenKeys.has(existing.key),true);
  assert.equal(roadComments.Fv834_S1D1,'Arbeid her');assert.equal(asphaltPlan[0].note,'behold');
  assert.equal(skipKeys.has('Fv834_S1D7'),true);assert.equal(deletedGeomKeys.has('Fv834_S1D4'),true);
  await click();
  assert.match(status(),/Ingen manglende/);assert.equal(persisted,1);
`));

test('FV recovers both groups into the snapshot used by readers while the driving filter stays on FV',async()=>{
  const {buildReaderOverview}=await import('../docs/mr-reader-data.js');
  await run(`
    cache.data.push(road('Fv834_S1D1_G',{trafikantgruppe:'G',gsv:true}));
    cache.meta.count++;cache.meta.categoryCounts.FGSV++;
    await click();assert.match(status(),/2 strekninger lagt til/);
    assert.equal(roadPassesCategoryFilter(geomCache.Fv834_S1D1_G),false);
    // The Worker and file export serialize the same payload. Capture it before any file I/O.
    let snapshot;
    isNativeApp=()=>true;exportAppDataStore=async()=>[];
    saveGeoJsonNativeIfPossible=async json=>{snapshot=JSON.parse(json);return {relPath:'test',label:'test'}};
    await exportAppData();
    const view=buildReaderOverview(snapshot);
    assert.deepEqual(Object.keys(snapshot.geomCache).sort(),['Fv834_S1D1','Fv834_S1D1_G']);
    assert.equal(view.rows.length,2);assert.equal(view.mapped,2);
    assert.equal(view.rows.some(row=>row.key==='Fv834_S1D1_G'),true);
  `,{buildReaderOverview});
});

test('Either explicit county-road group can reuse a paired package with zero roads in the selected group',()=>run(`
  countTilesByFylke=async()=>1;
  getCountyCacheMeta=async()=>({...cache.meta,ts:cache.ts});
  settings.categoryFilter={FGSV:true};
  cache.meta.cat='F-FGSV-K-KGSV';cache.meta.categoryCounts={F:1,FGSV:0,K:1,KGSV:0};cache.meta.count=2;
  cache.data.push(road('Kv8_S1D1',{kat:'K'}));
  await updateOfflineCacheInfo();assert.equal(document.getElementById('dl-reuse').hidden,false);
  assert.match(document.getElementById('btn-offline').textContent,/Ingen treff i filteret/);
  await click();assert.deepEqual(Object.keys(geomCache),['Fv834_S1D1']);
  settings.categoryFilter={F:true};
  cache.data=[road('Fv834_S1D2_G',{trafikantgruppe:'G'})];
  cache.meta.cat='F-FGSV';cache.meta.categoryCounts={F:0,FGSV:1};cache.meta.count=1;
  await updateOfflineCacheInfo();assert.equal(document.getElementById('dl-reuse').hidden,false);
  assert.match(document.getElementById('dl-cache-info').textContent,/FV: 0, FV-GSV: 1/);
  await click();assert.deepEqual(Object.keys(geomCache).sort(),['Fv834_S1D1','Fv834_S1D2_G']);
`));

test('A legacy single-group package cannot confirm that the other group was downloaded',()=>run(`
  cache.meta.cat='F';cache.meta.categoryCounts={F:1};
  await click();assert.match(status(),/Last ned/);assert.equal(persisted,0);
`));

test('Recovery honors the selected group and never adds routes used only as reference lines',()=>run(`
  settings.categoryFilter={KGSV:true};settings.kvgsvLangsKat='F';
  cache.meta.cat='F-FGSV-K-KGSV';cache.meta.categoryCounts={F:1,FGSV:1,K:0,KGSV:1};cache.meta.count=3;
  cache.data.push(road('Fv834_S1D1_G',{trafikantgruppe:'G'}));
  cache.data.push(road('Kv8_S1D1_G',{kat:'K',trafikantgruppe:'G'}));
  await click();
  assert.deepEqual(Object.keys(geomCache),['Kv8_S1D1_G']);
`));

test('Recovery rejects unsuitable packages and context changes during the local read',()=>run(`
  cache.ts=Date.now()-COUNTY_CACHE_TTL_MS-1;
  await click();assert.equal(persisted,0);
  cache.ts=Date.now();cache.meta.complete=false;
  await click();assert.equal(persisted,0);
  cache.meta.complete=true;
  settings.categoryFilter={F:true,R:true};
  await click();assert.equal(persisted,0);
  settings.categoryFilter={F:true};
  loadCountyCache=async()=>{++_dataGeneration;return cache};
  await click();assert.equal(persisted,0);assert.match(status(),/ble endret/);
  assert.equal(document.getElementById('dl-start').disabled,false);
  loadCountyCache=async()=>{throw Error('unexpected read')};
  _downloadInProgress=true;
  await click();assert.match(status(),/ble endret/);
  _downloadInProgress=false;
  document.getElementById('dl-fylke').value='15';
  await click();assert.match(status(),/ble endret/);
`));

test('Failed persistence gives recovery instructions instead of confirming a durable local copy',()=>run(`
  flushPendingIdbWrites=async()=>false;
  await click();assert.equal(Object.keys(geomCache).length,1);
  assert.match(status(),/Lokal lagring kunne ikke bekreftes/);
`));

test('The recovery button appears only for a current complete matching package in the Nordland pilot',()=>run(`
  countTilesByFylke=async()=>1;
  getCountyCacheMeta=async()=>({...cache.meta,ts:cache.ts});
  const button=document.getElementById('dl-reuse');
  await updateOfflineCacheInfo();assert.equal(button.hidden,false);
  document.getElementById('dl-fylke').value='15';
  await updateOfflineCacheInfo();assert.equal(button.hidden,true);
  document.getElementById('dl-fylke').value='18';cache.ts=Date.now()-COUNTY_CACHE_TTL_MS-1;
  await updateOfflineCacheInfo();assert.equal(button.hidden,true);
  cache.ts=Date.now();cache.meta.complete=false;
  await updateOfflineCacheInfo();assert.equal(button.hidden,true);
  cache.meta.complete=true;settings.categoryFilter={R:true};
  await updateOfflineCacheInfo();assert.equal(button.hidden,true);
`));
