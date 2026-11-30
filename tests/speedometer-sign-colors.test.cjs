const test = require('node:test');
const assert = require('node:assert/strict');
const {createSpeedometer} = require('./speedometer-vm.cjs');

test('speed sign face follows each GPS fix even while road data are pending', async () => {
  const app = await createSpeedometer(() => new Promise(() => {}));
  for (const [place, latitude, longitude, yellow] of [
    ['Magnor', 59.95, 12.20, false], ['Charlottenberg', 59.884, 12.302, true],
    ['Magnor again', 59.95, 12.20, false], ['Malmö', 55.605, 13.004, true],
    ['København', 55.68, 12.57, false], ['Helsinki', 60.17, 24.94, true],
    ['Mariehamn', 60.098, 19.935, true], ['Reykjavík', 64.14, -21.92, true],
    ['Roi Et', 16.05, 103.63, false]
  ]) {
    app.fix({latitude, longitude});
    assert.equal(app.hasClass('speedSign', 'yellow-face'), yellow, place);
  }
});
