const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {gzipSync} = require('node:zlib');

const html = fs.readFileSync(path.join(__dirname, '../docs/mr-reader.html'), 'utf8');
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1]
  .replace("await import('./mr-county-view.js')", 'viewer');

test('reader automatically requests the shared county log, handles an empty log and retries after failure', async () => {
  const log = {app: 'mr-veg-gps', state: {driven: ['FV70-test']}};
  const responses = [
    new Response(null, {status: 204}),
    new Response(null, {status: 503}),
    new Response(gzipSync(JSON.stringify(log)), {headers: {'X-Version': '12'}})
  ];
  const opened = [], requests = [];
  const status = {};
  const button = {addEventListener(event, fn) { assert.equal(event, 'click'); this.click = fn; }};
  const sandbox = {
    document: {getElementById: id => id === 'open-log' ? button : status},
    viewer: {openCountyView: (...args) => opened.push(args)},
    async fetch(url, options) {
      requests.push([url, options.method || 'GET', options.cache, options.redirect]);
      return responses.shift();
    },
    Response, DecompressionStream
  };
  await vm.runInNewContext(script, sandbox);
  assert.match(status.textContent, /ingen lagret/);
  assert.equal(button.disabled, false);
  await button.click();
  assert.match(status.textContent, /503/);
  assert.equal(button.disabled, false);
  assert.equal(opened.length, 0);
  await button.click();
  assert.deepEqual(opened, [[log, '12', false]]);
  assert.match(status.textContent, /versjon 12/);
  assert.deepEqual(requests, Array.from({length: 3}, () => ['/api/logg', 'GET', 'no-store', 'error']));
});
