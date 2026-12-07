const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createAppContext } = require('./app-vm.cjs');

function tabHarness() {
  const frames = [];
  const stats = { textContent: '' };
  const events = new Map();
  const draws = [];
  let now = 0;
  const context = createAppContext({
    performance: { now: () => (now += 11) },
    requestAnimationFrame: callback => frames.push(callback),
    events, draws, stats
  });
  vm.runInContext(`
    document.getElementById = () => stats;
    ensureLeafletReady = async () => true;
    initProgressMap = () => ({
      on(name, handler) { events.set(name,handler); },
      off(name) { events.delete(name); },
      invalidateSize() {}
    });
    updateProgressMap = opts => draws.push(opts.fit);
    getCoverageDrawPlans = () => [];
    keyPassesProgressFylke = keyHasTimeInRange = keyPassesCategoryFilter = () => true;
    drivenKeys.add('Fv1_S1D1'); drivenKeys.add('Fv2_S1D1');
    settings.progressShowDone = true;
  `,context);
  return { context, frames, stats, events, draws };
}

test('opening Fremdrift yields between roads and respects a zoom made before completion', async () => {
  const { context, frames, stats, events, draws } = tabHarness();
  const opening = vm.runInContext('openProgressTab(progressTabGeneration)', context);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(frames.length, 1);
  frames.shift()();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(stats.textContent, /Beregner/);
  vm.runInContext('progressFitOnShow=true',context);
  events.get('zoomstart dragstart')();
  while(frames.length){frames.shift()();await new Promise(resolve=>setImmediate(resolve));}
  await opening;
  assert.deepEqual(draws, [false]);
  assert.equal(events.size, 0);
});

test('leaving Fremdrift before its frame runs cancels the old draw', async () => {
  const { context, frames, events, draws } = tabHarness();
  const opening = vm.runInContext('openProgressTab(progressTabGeneration)', context);
  await new Promise(resolve=>setImmediate(resolve));
  vm.runInContext('progressTabGeneration++; progressPreparing=false',context);
  frames.shift()();
  await opening;
  assert.deepEqual(draws, []);
  assert.equal(events.size, 0);
});
