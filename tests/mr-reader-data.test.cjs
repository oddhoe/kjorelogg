const {test} = require('node:test');
const assert = require('node:assert/strict');
const readerData = import('../docs/mr-reader-data.js');

test('reader counts saved road registrations and uses exact saved road parts without changing the export', async () => {
  const {buildReaderOverview, readerStatusLabels} = await readerData;
  const firstLine = [[7,62],[7.01,62.01]];
  const log = {
    app: 'mr-veg-gps', exportedAt: '2026-11-01T12:30:00Z',
    state: {driven:['r','removed'],skip:['s'],oneWay:['p']},
    routeLog:{r:{fwd:[[200,62,7],[100,62.01,7.01]],rev:[{ts:300,lat:62.02,lon:7.02}]}},
    geomCache: {r:{parts:[firstLine,[[7.2,62],[7.3,62],null,[8,63],[8.1,63]]],len:8.25},
      p:[[[6,62],[6.1,62]]], s:{}, n:{historicalParts:[firstLine]}, retired:{retiredFromNetwork:true}, removed:{}, 'ASPHALT::42':{}},
    roadComments:{r:{text:'Pågår'}, old:{text:'skjult'}},deletions:{geom:{removed:true,old:true}},
    directionState: {r:{fwd:true,rev:true},recorded:{rev:true}}
  };
  const before = structuredClone(log), model = buildReaderOverview(log);
  assert.deepEqual(log,before);
  assert.deepEqual(model.counts,{done:1,partial:1,skipped:1,recorded:1,none:1});
  assert.equal(model.rows.length,5);
  assert.equal(model.mapped,2);
  assert.equal(model.points,3);
  assert.equal(model.exportedAt,log.exportedAt);
  const byKey = Object.fromEntries(model.rows.map(row=>[row.key,row]));
  assert.equal(byKey.r.status,readerStatusLabels.done);
  assert.equal(byKey.r.lines[0],firstLine);
  assert.equal(byKey.r.lines.length,3);
  assert.deepEqual(byKey.r.lines.slice(1),[[[7.2,62],[7.3,62]],[[8,63],[8.1,63]]]);
  assert.equal(byKey.r.geometrySource,'road');
  assert.equal(byKey.r.directions,'R1 og R2');
  assert.equal(byKey.r.first,100);
  assert.equal(byKey.r.last,300);
  assert.equal(byKey.r.lengthKm,8.25);
  assert.equal(byKey.n.geometrySource,null);
  assert.equal(byKey.n.lengthKm,null);
});

test('reader only plots observed GPS fixes when the road lacks valid geometry, preserving gaps', async () => {
  const {buildReaderOverview} = await readerData;
  const fwd = Array.from({length: 2100}, (_,i)=>[i+1,62,7+i/10000]);
  const rev = [
    [99,62.11,7.11,1],{ts:200,lat:62.2,lon:7.2,dr:1},
    {ts:300,lat:62.88,lon:8.88},[420,140,7], [520,62.99,7.99]
  ];
  const model = buildReaderOverview({app:'mr-veg-gps',routeLog:{gps:{fwd,rev},empty:{fwd:[[1,63,8,1]]}}});
  const row = model.rows.find(r=>r.key==='gps');
  assert.equal(model.mapped,1);
  assert.equal(model.points,2106);
  assert.equal(row.geometrySource,'gps');
  assert.equal(row.statusCode,'recorded');
  assert.ok(row.lines.length<=66);
  assert.equal(row.lines.every(line=>line.length===1),true);
  assert.deepEqual(row.lines[0],[[7,62]]);
  assert.deepEqual(row.lines.at(-3),[[fwd.at(-1)[2],62]]);
  assert.deepEqual(row.lines.slice(-2),[[[8.88,62.88]],[[7.99,62.99]]]);
  assert.equal(row.first,1);
  assert.equal(row.last,2100);
  assert.deepEqual(model.rows.find(r=>r.key==='empty').lines,[]);
  assert.throws(()=>buildReaderOverview({}),/ukjent format/);
  assert.deepEqual(buildReaderOverview({properties:{app:'mr-veg-gps'}}).rows,[]);
});
