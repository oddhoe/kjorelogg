const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../docs/index.html'), 'utf8');
const source = html.slice(html.indexOf('function packProgressTracks('), html.indexOf('function roadTileForArea('));
const {pack, unpack} = new Function(source + '\nreturn {pack:packProgressTracks, unpack:unpackProgressTracks}')();

const track = [
  {ts:1700000000000, lat:-7.0000001, lon:179.9999999},
  {ts:1700000000000, lat:0, lon:-180, dr:1},
  {ts:1699999999999, lat:90, lon:180, syn:1},
  {ts:1700000002000, lat:-90, lon:0, syn:1, dr:1}
];
const backup = route => ({snap:{routeLog:{'Fv100_S1D1':route}, roadComments:{demo:{text:'målt'}}}, extras:[{key:'import-test',value:['Æ','Ø','Å']}]});

test('private recovery delta encoding round-trips both directions, signed coordinates, timestamps and flags', () => {
  const original = backup({fwd:track, rev:track.toReversed(), label:'veg'});
  const pristine = structuredClone(original);
  const stored = pack(original);
  assert.equal(stored.tracks.length,2);
  assert.deepEqual(stored.value.snap.routeLog.Fv100_S1D1,{label:'veg'});
  assert.deepEqual(unpack(JSON.parse(JSON.stringify(stored))),pristine);
  assert.deepEqual(original,pristine);
});

test('legacy, high precision, annotated and partially decoded routes keep every original field', () => {
  for (const point of [
    {...track[0], accuracy:8}, {...track[0], ts:0.5}, {...track[0], lat:62.00000002},
    {...track[0], syn:false}, {...track[0], dr:0}, [1,2,3]
  ]) {
    const data = backup({fwd:[track[0], point], rev:track});
    const stored = pack(data);
    assert.deepEqual(stored.tracks.map(t => t[1]), ['rev']);
    assert.deepEqual(unpack(JSON.parse(JSON.stringify(stored))),data);
  }
});

test('truncated or incompatible GPS delta columns and flag indexes are rejected before restore', () => {
  const encoded = () => structuredClone(pack(backup({fwd:track})));
  for (const breakTrack of [
    t => t[2].push(5), t => t[2].splice(1,1,'x'), t => t[5].push(99,2), t => t[5][1]=8,
    t => t[1]='metadata', t => t[0]='unknown'
  ]) {
    const corrupt = encoded();
    breakTrack(corrupt.tracks[0]);
    assert.throws(() => unpack(corrupt), /ugyldige GPS-spor/);
  }
});
