const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {createAppContext} = require('./app-vm.cjs');

function pilotBoot(preferences, profile = {id: '18', name: 'Nordland', center: [67, 15]}) {
  const elements = new Map();
  const document = {
    addEventListener() {}, querySelector() {return null;}, querySelectorAll() {return [];},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {value: id === 'dl-fylke' ? '15' : '', dataset: {}, addEventListener() {}});
      return elements.get(id);
    }
  };
  const context = createAppContext({document, KJORELOGG_PILOT: profile,
    localStorage: {getItem: () => JSON.stringify(preferences)}});
  vm.runInContext("loadPersistentAppState=async()=>{throw Error('before hydration')}",context);
  return {document, context};
}

test('Nordland starts in county 18 and keeps subsequent GPS and progress settings', async () => {
  for (const [saved,county,progress] of [
    [{},'18','18'], [{manualRoadCounty:'',progressFylke:''},'',''], [{manualRoadCounty:'55',progressFylke:'55'},'55','55']
  ]) {
    const {document,context} = pilotBoot(saved);
    await assert.rejects(vm.runInContext('bootApp()',context), /before hydration/);
    assert.equal(document.title, 'Kjørelogg · Nordland');
    assert.equal(document.getElementById('dl-fylke').value,'18');
    assert.equal(document.getElementById('fylke').value,county);
    assert.equal(document.getElementById('fylke').dataset.manual,county?'1':'');
    assert.equal(vm.runInContext('getProgressFylkeId()',context),progress);
    vm.runInContext('updateHeaderTitle()',context);
    assert.match(document.getElementById('hdr-label').textContent,/Nordland/);
  }
});

test('existing MR and standalone defaults leave the main county on GPS and progress on all counties', async () => {
  const {document,context} = pilotBoot({},null);
  await assert.rejects(vm.runInContext('bootApp()',context),/before hydration/);
  assert.equal(document.getElementById('dl-fylke').value,'15');
  assert.equal(document.getElementById('fylke').value,'');
  assert.equal(vm.runInContext('getProgressFylkeId()',context),'');
  vm.runInContext('updateHeaderTitle()',context);
  assert.doesNotMatch(document.getElementById('hdr-label').textContent,/Nordland/);
});
