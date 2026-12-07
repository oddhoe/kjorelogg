const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {gzipSync} = require('node:zlib');

const docs = path.join(__dirname, '../docs');
const html = fs.readFileSync(path.join(docs, 'mr-reader.html'), 'utf8');
const script = fs.readFileSync(path.join(docs,'mr-reader-dashboard.js'),'utf8')
  .replace(/^import .+;$/gm,'').replace(/^export /gm,'');

test('reader automatically requests the shared log, retries, and keeps the last good version on refresh failure', async () => {
  assert.match(html, /import \{startReader\} from '\.\/mr-reader-dashboard.js'/);
  assert.match(html, /\bstartReader\(\);/);
  assert.match(script, /return connectCountySource\(byId\('refresh'\),byId\('status'\),showSnapshot\)/);
  const log = {app:'mr-veg-gps', state:{driven:['FV70-test']}};
  const packed = gzipSync(JSON.stringify(log));
  const response = (body,version) => new Response(body,{headers:{'X-Version':version}});
  const responses = [new Response(null,{status:204}), new Response(null,{status:503}),
    response(packed,'12'), response('same version, no decoding needed','12'), response('broken','13'),
    new Response(null,{status:503}), response(packed,'13')];
  const requests = [], opened = [], status = {dataset:{}};
  const button = {addEventListener(type,fn) {assert.equal(type,'click');this.click=fn;}};
  const sandbox = {button, status, show:log => {opened.push(log);return '';}, Response, DecompressionStream,
    async fetch(url,options) {
      requests.push([url,options.method || 'GET',options.cache,options.redirect]);
      return responses.shift();
    }};
  await vm.runInNewContext(script + '\nconnectCountySource(button,status,show)', sandbox);
  assert.match(status.textContent,/ingen lagret/);
  assert.equal(button.disabled,false);
  await button.click();
  assert.match(status.textContent,/503/);
  assert.equal(button.disabled,false);
  assert.equal(opened.length,0);
  await button.click();
  assert.match(status.textContent,/Versjon 12/);
  assert.deepEqual(opened,[log]);
  await button.click();
  assert.match(status.textContent,/Versjon 12/);
  assert.equal(opened.length,1);
  await button.click();
  assert.match(status.textContent,/Viser fortsatt versjon 12/);
  assert.equal(opened.length,1);
  await button.click();
  assert.match(status.textContent,/Viser fortsatt versjon 12.*503/);
  await button.click();
  assert.match(status.textContent,/Versjon 13/);
  assert.equal(opened.length,2);
  assert.equal(status.dataset.error,undefined);
  assert.deepEqual(requests,Array.from({length:7},()=>['/api/logg','GET','no-store','error']));
});
