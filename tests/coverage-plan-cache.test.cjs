const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {createAppContext} = require('./app-vm.cjs');
const run = source => vm.runInContext(source, createAppContext({assert}));

test('coverage caching preserves history and rebuilds on live measurements, manual state and geometry replacement', () => run(`
 const key='Fv10_S1D1', points=[[7,62],[7.02,62]], end=20000;
 geomCache[key]={key,kat:'F',parts:[points],historicalParts:[[[8,61],[8.03,61]]],historicalUntil:end};
 const fwd=[{ts:1000,lat:62,lon:7},{ts:2000,lat:62,lon:7.01},{ts:3000,lat:61,lon:8.015}];
 routeLog[key]={fwd};directionState[key]={fwd:true};
 const first=getCoverageDrawPlans(key), historical=[];
 assert.ok(first[0].oneKm>0);
 assert.equal(getCoverageDrawPlans(key,historical),first);
 assert.deepEqual(historical,[fwd[2]]);
 directionState[key].manualFull=true;
 const second=getCoverageDrawPlans(key);
 assert.notEqual(second,first);assert.ok(second[0].bothKm>0);
 directionState[key].manualFull=false;
 const third=getCoverageDrawPlans(key);
 fwd[1]={ts:2000,lat:62,lon:7.012}; scheduleRouteWrites=()=>{};markRouteLogDirty(key);
 assert.ok(getCoverageDrawPlans(key)[0].oneKm>third[0].oneKm);
 // Replacing road data after a new survey must not reuse the old coverage.
 geomCache[key].parts=[[[9,62],[9.02,62]]];
 assert.equal(getCoverageDrawPlans(key)[0].oneKm,0);
 routeLog[key]={fwd:[{ts:2000,lat:62,lon:9},{ts:3000,lat:62,lon:9.012}]};
 assert.ok(getCoverageDrawPlans(key)[0].oneKm>0);
`));

test('bounded projections match exhaustive projection at high latitudes, gaps and chain ends', () => run(`
 for (const lat of [57.01,65,71.98]) {
  const shape=Array.from({length:150},(_,i)=>[18+0.00019*i,lat+0.0004*Math.sin(i*0.021)]);
  const geometry=measuredRoadChains([shape])[0];
  for(let i=-2;i<155;i+=3){
   const lon=18+i*.00019+0.000013;
   for(const offset of [0,.00012,.00029,-.0002]){
    const y=lat+0.0004*Math.sin(i*.021)+offset;
    const expected=projectLatLonToChain(y,lon,geometry.chain,geometry.measures);
    const candidate=nearestChainProjection(y,lon,[geometry],22);
    if(expected.d>22){assert.equal(candidate,null);continue}
    assert.equal(candidate.d,expected.d);assert.equal(candidate.m,expected.m);
    assert.equal(candidate.idx,expected.idx);assert.equal(candidate.t,expected.t);
   }
  }
 }
`));
