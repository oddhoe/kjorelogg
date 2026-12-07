const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createAppContext } = require('./app-vm.cjs');

function device(state, streams = true) {
  const localStorage = {
    getItem: key => state.items.get(key) ?? null,
    setItem(key, value) {
      const others = Array.from(state.items, ([k,v]) => k === key ? 0 : k.length + v.length).reduce((a,b) => a+b, 0);
      if (2 * (others + key.length + value.length) > state.quota)
        throw new DOMException('site quota', 'QuotaExceededError');
      state.items.set(key, value);
    },
    removeItem: key => state.items.delete(key)
  };
  const ctx = createAppContext({
    Blob, Response, Uint8Array, localStorage,
    CompressionStream: streams ? CompressionStream : undefined,
    DecompressionStream: streams ? DecompressionStream : undefined
  });
  return {ctx, run: script => vm.runInContext(script, ctx)};
}
test('UTF-16 storage codec preserves bytes, padding and chunk boundaries', () => {
  const {ctx} = device({items:new Map(),quota:1e6});
  for (const length of [1,2,3,5,7,8,9,14,15,16,17,16384,23999]) {
    const bytes = Uint8Array.from({length}, (_,i) => (i*53+14)%256);
    const packed = ctx.packStorageBytes(bytes);
    assert.equal(packed.length,Math.ceil(length*8/15));
    assert.deepEqual(ctx.unpackStorageBytes(packed,length),bytes);
  }
  assert.throws(() => ctx.unpackStorageBytes('x', 999_999), /Ufullstendig/);
  assert.throws(() => ctx.unpackStorageBytes(String.fromCharCode(0xd800), 1), /Ugyldig/);
});
test('limited Web Storage restores packed GPS, metadata and extras, and refuses an oversized replacement atomically', async () => {
  const state = {items:new Map(), quota:200_000};
  const first = device(state);
  const data = await first.run(`({
    snap:{state:{driven:['test']},routeLog:{test:{fwd:Array.from({length:10000},(_,i)=>({ts:1700000000000+1000*i,lat:62.18,lon:6.12})),rev:[]}},
      directionState:{},geomCache:{},roadComments:{test:{text:'måling før økta'}},asphaltPlan:[]}, extras:[{key:'foo',value:{ok:true}}]
  })`);
  await first.ctx.writeImportRecovery(data.snap,data.extras,'test-1',true,null);
  const saved = state.items.get('mr_veg_import_recovery_v1');
  assert.match(saved,/^MRGZ1\|test-1\|/);
  const next = device(state);
  assert.equal(await next.ctx.restoreImportRecovery(),true);
  assert.equal(await next.run('routeLog.test.fwd.length'),10000);
  assert.equal(await next.run('routeLog.test.fwd.at(-1).ts'),1700009999000);
  assert.equal(await next.run('roadComments.test.text'),'måling før økta');
  assert.equal(await next.run('_importRecovery.extras[0].key'),'foo');

  state.quota = 100;
  await assert.rejects(next.ctx.writeImportRecovery(data.snap,data.extras,'test-2',true,next.ctx.readImportManifest()),/dette nettstedet/);
  assert.equal(state.items.get('mr_veg_import_recovery_v1'),saved);
});
test('existing JSON recovery format still works without compression APIs', async () => {
  const state = {items:new Map(), quota:10000};
  const app = device(state,false);
  const payload = {state:{driven:['test']},routeLog:{},directionState:{},geomCache:{},roadComments:{},asphaltPlan:[]};
  await app.ctx.writeImportRecovery(payload,[],'old-1',true,null);
  assert.equal(JSON.parse(state.items.get('mr_veg_import_recovery_v1')).generation,'old-1');
  assert.equal(await app.ctx.restoreImportRecovery(),true);
});
