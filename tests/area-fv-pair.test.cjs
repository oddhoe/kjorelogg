const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const {createAppContext} = require('./app-vm.cjs');

function run(scenario, fetch) {
  const context = createAppContext({assert, URL, fetch});
  return vm.runInContext(`(async()=>{
    document.getElementById=()=>({value:'5',dataset:{},classList:{contains:()=>false}});
    gps.watching=true;gps.detectedFylke='18';
    currentFetchCenter=()=>({lat:67.28,lon:14.40});
    renderAllViews=saveGeomCache=saveState=saveSettings=applySettingsToUI=()=>{};
    updateOfflineCacheInfo=async()=>{};
    const messages=[],tiles=new Map();
    setMessage=message=>messages.push(message);
    loadTile=async key=>tiles.get(key)??null;
    saveTile=async(key,data)=>tiles.set(key,data);
    const keyFor=keys=>roadTileForArea(67.28,14.40,5,'18',keys).key;
    ${scenario}
  })()`,context);
}

function nvdbRoad(group) {
  return {
    fylke:18,geometri:{wkt:'LINESTRING(14.40 67.28,14.41 67.28)'},
    vegsystemreferanse:{vegsystem:{vegkategori:'F',fase:'V',nummer:80},
      strekning:{strekning:1,delstrekning:1,trafikantgruppe:group}}
  };
}

for (const first of ['F','FGSV']) {
  test('An area fetched with '+first+' keeps both groups and applies the current view online and offline',async()=>{
    const requests=[];
    const fetch=async url=>{
      requests.push(new URL(url).searchParams.get('vegsystemreferanse'));
      return {ok:true,json:async()=>({objekter:[nvdbRoad('K'),nvdbRoad('G')]})};
    };
    await run(`
      const first='${first}',second=first==='F'?'FGSV':'F';
      settings.categoryFilter={[first]:true};
      const checkVisible=category=>{
        assert.deepEqual(roads.map(roadFilterKey),[category]);
        assert.deepEqual(visibleRoadsList().map(roadFilterKey),[category]);
        assert.deepEqual(sortedRoadCandidates(67.28,14.40).map(({r})=>roadFilterKey(r)),[category]);
      };
      await updateFromCenter(true);
      checkVisible(first);
      assert.deepEqual([...tiles.keys()],[keyFor(['F','FGSV'])]);
      assert.deepEqual(tiles.get(keyFor(['F','FGSV'])).map(roadFilterKey),['F','FGSV']);
      assert.deepEqual(Object.values(geomCache).map(roadFilterKey),['F','FGSV']);
      const update=updateFromCenter;
      let done;
      updateFromCenter=(...args)=>done=update(...args);
      for(const [category,offline] of [[second,false],[first,true],[second,true]]){
        settings.categoryFilter={[category]:true};
        offlineMode=offline;
        refreshAfterCategoryChange();
        await done;
        checkVisible(category);
      }
    `,fetch);
    assert.deepEqual(requests,['FV']);
  });
}

test('An older FV-only tile remains usable on failure or offline without impersonating the paired tile',async()=>{
  const fetch=async()=>({ok:false,status:400});
  await run(`
    const legacy=keyFor(['F']),paired=keyFor(['F','FGSV']);
    tiles.set(legacy,[{key:'Fv80_S1D1',kat:'F',trafikantgruppe:'K',parts:[[[14.40,67.28],[14.41,67.28]]]}]);
    for(const offline of [false,true]){
      offlineMode=offline;
      await updateFromCenter(true);
      assert.deepEqual(roads.map(r=>r.key),['Fv80_S1D1']);
      assert.deepEqual([...tiles.keys()],[legacy]);
    }
    settings.categoryFilter={FGSV:true};
    await updateFromCenter(true);
    assert.deepEqual(roads,[]);
    assert.equal(tiles.has(paired),false);
    assert.match(messages.at(-1),/Ingen lokal cache/);
  `,fetch);
});
