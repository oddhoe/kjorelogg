'use strict';
// Deterministic regression tests of the actual inline speedometer script.
// No real GPS, network, or IndexedDB is used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(process.env.SPEED_HTML || path.join(__dirname, '../docs/speed.html'), 'utf8');
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
  .map(m => m[1]).find(s => s.includes('function startGPS('));
assert.ok(script, 'Missing speedometer script');

const BASE = 1800000000000, MIN = 60000, HOUR = 3600000;
const loc = [63, 7.7], abroad = [16.05, 103.65];
const road = {linkId:'101', start:0, end:1, label:'Rv 70', lanes:['1','2'],
  parts:[[[7.698,63],[7.702,63]]]};
const limits = [{linkId:'101', start:0, end:1, speed:80, lanes:[]}];
const fail = async () => {throw Error('simulated HTTP 503');};
const eq = (actual, expected, message) => assert.equal(actual, expected, message);

function makeApp() {
  const elems = new Map(), handlers = {}, clock = {now:BASE,tick:null};
  function element() {
    const classes = new Set(), attrs = {}, styles = {};
    return {
      attrs, styles, textContent:'',
      classList:{
        add(...v){v.forEach(x=>classes.add(x));},
        remove(...v){v.forEach(x=>classes.delete(x));},
        toggle(v,b){if(b)classes.add(v);else classes.delete(v);},
        contains(v){return classes.has(v);}
      },
      addEventListener(){}, setAttribute(k,v){attrs[k]=v;},
      style:{setProperty(k,v){styles[k]=v;}}
    };
  }
  const document = {
    getElementById(k){if(!elems.has(k))elems.set(k,element());return elems.get(k);},
    querySelectorAll(){return [];}, addEventListener(k,v){handlers[k]=v;}
  };
  const context = vm.createContext({
    document, window:{addEventListener(){}},
    navigator:{geolocation:{watchPosition(){return 1;},clearWatch(){}}},
    localStorage:{getItem(){return null;},setItem(){}},
    Date:class extends Date{static now(){return clock.now;}},
    console:{warn(){},error(){}}, URL, AbortController,
    setInterval(fn){clock.tick=fn;return 1;},clearInterval(){},
    setTimeout(){return 1;},clearTimeout(){},
    fetch(){throw Error('Unexpected live fetch');}
  });
  vm.runInContext(script, context, {filename:'speed.html'});
  const app = vm.runInContext(`({
    state(){return {roadSource,roadSnapshotTime,roadFromCache,roadFallbackUncertain,lastRoadFailure,speedLimitRefreshInFlight,currentSpeedLimit}},
    stamp(source,time){roadSource=source;roadSnapshotTime=time},
    expired:()=>roadSnapshotExpired(),render:renderDashboard,install:installRoadArea,
    normalizeOsmRoad,update:updateRoadAt,refresh:refreshSpeedLimitsLight,
    pos(lat,lon,heading=90,speed=25){gps.watching=true;gps.lastPos=[lat,lon];gps.heading=heading;gps.courseSpeed=speed;gps.acc=3;gps.speed=speed;gps._lastFixTs=Date.now();updateRoadAt(lat,lon);renderDashboard()},
    startWatch:startGpsHealthWatchdog,
    providers(p){pointInNorway=p.country;loadRoadRefsAround=p.roads;loadSpeedLimitsAround=p.limits;fetchPostpassRoads=p.post;loadOsmSpeedLimitsAround=p.raw;fetchRegionalRoads=p.region},
    readCache:readOsmArea,writeCache:writeOsmArea,setDisplayUnit
  })`,context);
  return {...app,clock,dom:document.getElementById,handlers};
}
function providers(app,o={}) {
  const calls={nvdb:0,post:0,raw:0,region:0};
  app.providers({
    country:async()=>o.country??true,
    roads:async()=>{calls.nvdb++;if(o.fail)throw Error('NVDB HTTP 503');return o.roads??[road];},
    limits:async()=>{if(o.limitFail)throw Error('NVDB timeout');return o.limits??limits;},
    post:async()=>{calls.post++;return o.post?o.post():fail();},
    raw:async()=>{calls.raw++;return o.raw?o.raw():fail();},
    region:async()=>{calls.region++;return o.region?o.region():fail();}
  });
  return calls;
}
function osm(app,where=loc,tags={maxspeed:'50'}) {
  const [lat,lon]=where;
  return app.normalizeOsmRoad('1',{highway:'primary',name:'Synthetic',...tags},[[[lon-.002,lat],[lon+.002,lat]]]);
}
const sign=a=>a.dom('speedSign').textContent;
const msg=a=>a.dom('messageMain').textContent;
const cls=(a,id,c)=>a.dom(id).classList.contains(c);
function neutral(a) {
  eq(cls(a,'speedSign','blink'),false);
  eq(cls(a,'speed','danger'),false);
  eq(a.dom('speedometer').styles['--arcColor'],'var(--muted)');
}

test('TTL boundaries and 48h for all sources',()=>{
  const a=makeApp();
  for(const [s,ttl] of [['nvdb',15*MIN],['osm',12*HOUR],['general',2*HOUR]]){
    for(const [age,expired] of [[0,false],[ttl-1,false],[ttl,true],[48*HOUR,true]]){
      a.stamp(s,BASE-age);eq(a.expired(),expired,s+' age '+age);
    }
  }
});
test('Missing, invalid, future and unknown timestamps fail closed',()=>{
  const a=makeApp();
  for(const x of [0,null,undefined,NaN,Infinity,'1800000000000',BASE+1]){
    a.stamp('nvdb',x);eq(a.expired(),true,String(x));
  }
  a.stamp('',BASE);eq(a.expired(),true);
  a.stamp('unknown',BASE);eq(a.expired(),true);
});
test('Expired sign clears without new matching',()=>{
  const a=makeApp();a.pos(...loc);a.install(loc,[road],limits,'nvdb',BASE,false);
  eq(sign(a),'80');eq(cls(a,'speedSign','blink'),true);
  a.clock.now+=15*MIN;a.render();
  eq(sign(a),'--');eq(msg(a),'Vegdata utløpt');eq(a.dom('roadText').textContent,'Veg ukjent');
  neutral(a);eq(cls(a,'dataCredit','road-expired'),true);
});
test('Expired NVDB retries at same position and refreshes timestamp',async()=>{
  const a=makeApp();a.pos(...loc);a.install(loc,[road],limits,'nvdb',BASE,false);
  const c=providers(a,{limits:[{...limits[0],speed:60}]});a.clock.now+=15*MIN;
  eq(await a.refresh(...loc),true);eq(c.nvdb,1);eq(sign(a),'60');
  eq(a.state().roadSnapshotTime,a.clock.now);eq(cls(a,'dataCredit','road-expired'),false);
});
test('Partial NVDB failure hides old sign, debounces then recovers',async()=>{
  const a=makeApp();a.pos(...loc);a.install(loc,[road],limits,'nvdb',BASE,false);
  const c=providers(a,{limitFail:true});eq(await a.refresh(...loc,true),false);
  eq(sign(a),'--');eq(msg(a),'Vegdata usikre · oppslag feilet');neutral(a);
  eq(a.state().roadSnapshotTime,BASE);eq(await a.refresh(...loc),false);eq(c.nvdb,1);
  a.clock.now+=15000;const d=providers(a);eq(await a.refresh(...loc),true);eq(d.nvdb,1);
  eq(sign(a),'80');eq(a.state().lastRoadFailure,null);
});
test('Expired NVDB + all providers unavailable preserves timestamp, neutral sign',async()=>{
  const a=makeApp();a.pos(...loc);a.install(loc,[road],limits,'nvdb',BASE,false);
  a.clock.now+=15*MIN;const c=providers(a,{fail:true});eq(await a.refresh(...loc),false);
  eq(c.post,1);eq(c.raw,1);eq(c.region,1);eq(sign(a),'--');eq(msg(a),'Vegdata utløpt');
  eq(a.state().roadSnapshotTime,BASE);neutral(a);
});
test('Expired NVDB falls back to marked OSM, retries NVDB at 60s',async()=>{
  const a=makeApp();a.pos(...loc);a.install(loc,[road],limits,'nvdb',BASE,false);
  a.clock.now+=15*MIN;const c=providers(a,{fail:true,post:()=>[osm(a)]});
  eq(await a.refresh(...loc),true);eq(c.post,1);eq(sign(a),'50');
  eq(msg(a),'Kartverdi · NVDB usikker');eq(cls(a,'speedSign','general-limit'),true);neutral(a);
  a.clock.now+=60000;providers(a);eq(await a.refresh(...loc),true);eq(sign(a),'80');
  eq(a.state().roadFallbackUncertain,false);
});
test('Foreign OSM retains warning; cache preserves timestamp',async()=>{
  const a=makeApp();a.pos(...abroad);
  const c=providers(a,{country:false,post:()=>[osm(a,abroad,{maxspeed:'60'})]});
  eq(await a.refresh(...abroad),true);eq(c.nvdb,0);eq(sign(a),'60');
  eq(cls(a,'speedSign','blink'),true);eq(a.state().roadFallbackUncertain,false);
  const stamp=a.state().roadSnapshotTime;a.clock.now+=MIN;
  await a.refresh(...abroad,true);eq(a.state().roadSnapshotTime,stamp);eq(a.state().roadFromCache,true);
  a.clock.now=stamp+12*HOUR;a.render();eq(sign(a),'--');neutral(a);
});
test('Foreign Esri remains general and expires after 2h',async()=>{
  const a=makeApp();a.pos(...abroad);providers(a,{country:false,region:()=>[osm(a,abroad)]});
  eq(await a.refresh(...abroad),true);eq(a.state().roadSource,'general');
  eq(msg(a),'Kartverdi · vilkår ukjent');eq(sign(a),'50');neutral(a);
  a.clock.now+=2*HOUR;a.render();eq(sign(a),'--');eq(msg(a),'Vegdata utløpt');neutral(a);
});
test('Separate road links and lane direction retained',()=>{
  const a=makeApp();const side={...road,linkId:'102',parts:[[[7.698,63.00012],[7.702,63.00012]]]};
  const laneLimits=[{...limits[0],lanes:['1'],speed:80},{...limits[0],lanes:['2'],speed:60},{...limits[0],linkId:'102',speed:30}];
  a.pos(...loc,90);a.install(loc,[road,side],laneLimits,'nvdb',BASE,false);eq(sign(a),'80');
  a.pos(...loc,270);eq(sign(a),'60');a.pos(...loc,null);eq(sign(a),'--');
  a.pos(63.00012,7.7,90);eq(sign(a),'30');
});
test('Foreign directional and conditional tags retained',()=>{
  const a=makeApp();a.pos(...abroad,90);
  a.install(abroad,[osm(a,abroad,{maxspeed:'80','maxspeed:forward':'50','maxspeed:backward':'60'})],[],'osm',BASE,false);
  eq(sign(a),'50');a.pos(...abroad,270);eq(sign(a),'60');
  a.install(abroad,[osm(a,abroad,{maxspeed:'80','maxspeed:conditional':'40 @ (wet)'})],[],'osm',BASE,false);eq(sign(a),'--');
});
test('Watchdog invalidates expired sign with no GPS callback',async()=>{
  const a=makeApp();a.pos(...loc);a.install(loc,[road],limits,'nvdb',BASE,false);a.startWatch();
  a.clock.now+=15*MIN;await a.clock.tick();eq(sign(a),'--');
  eq(cls(a,'dataCredit','road-expired'),true);neutral(a);
});
