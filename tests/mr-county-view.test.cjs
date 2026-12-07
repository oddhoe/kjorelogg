const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname,'../docs/mr-county-view.js'),'utf8');
const modulePromise = import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

test('county read-only rows preserve original progress and show track times and notes',async () => {
  const {countyViewRows} = await modulePromise;
  const log = {
    app:'mr-veg-gps',state:{driven:['done'],oneWay:['some'],skip:['skipped'],deletedGeom:['removed']},
    geomCache:{done:{kortform:'FV70 S1D1'},some:{veg:'FV70',seg:'S2D1'},empty:{veg:'FV1'},removed:{veg:'FV9'}},
    roadComments:{done:{text:'<kontroll>'},some:'Eldre kommentar'},
    routeLog:{some:{fwd:[[100,62.1,7.2],[200,62.2,7.3]],rev:[{ts:300,lat:62.2,lon:7.3}]}},
  };
  const before = structuredClone(log);
  const rows = countyViewRows(log);
  assert.deepEqual(log,before);
  assert.equal(rows.length,4);
  assert.equal(rows.at(-1).key,'empty');
  const byKey = new Map(rows.map(row=>[row.key,row]));
  assert.equal(byKey.get('done').note,'<kontroll>');
  assert.equal(byKey.get('some').note,'Eldre kommentar');
  assert.equal(byKey.get('some').status,'Delvis kjørt');
  assert.equal(byKey.get('some').title,'FV70 S2D1');
  assert.equal(byKey.get('some').points,3);
  assert.equal(byKey.get('some').last,300);
  assert.equal(byKey.get('skipped').status,'Kjøres ikke');
  assert.equal(byKey.has('removed'),false);
});

test('county read-only rows reject unfamiliar formats and accept an empty saved county log',async () => {
  const {countyViewRows} = await modulePromise;
  assert.throws(()=>countyViewRows({}),/ukjent format/);
  assert.deepEqual(countyViewRows({properties:{app:'mr-veg-gps'},state:{}}),[]);
});
