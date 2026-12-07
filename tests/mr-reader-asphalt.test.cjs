const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../docs/mr-reader-asphalt.js'));
const viewer = import('data:text/javascript;base64,' + source.toString('base64'));

class TestElement {
  constructor(tag) { this.tag = tag; this.children = []; this.style = {}; this.textContent = ''; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(name, value) { this[name] = value; }
  nodes() { return [this, ...this.children.flatMap(child => child.nodes())]; }
  querySelector(tag) { return this.nodes().find(node => node.tag === tag); }
  text() { return this.nodes().map(node => node.textContent).join(' '); }
}

test('asphalt reader displays the saved intervals and plan dates, with pagination and no inferred completion', async t => {
  const {renderReaderAsphalt} = await viewer;
  const previous = globalThis.document;
  globalThis.document = {createElement: tag => new TestElement(tag)};
  t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
  const root = new TestElement('section');
  renderReaderAsphalt(root, {asphaltPlan: []});
  assert.equal(root.hidden, true);
  const run = {nr:64,s:8,d:1,from:0,to:10,date:'2026-06-10',work:'Bilder',direction:'Stigende',finished:true};
  const first = {navn:'<Test>',vegref:'FV64 S8D1 m0–110',laidDate:'2026-06-02',markedDate:'2026-06-05',
    sourcePlanState:'PLANNED',surveyRuns:Array.from({length:13}, (_, i) => ({...run,from:i * 2,to:i * 2 + 10}))};
  const snapshot = {asphaltPlan:[first,...Array.from({length:12}, (_, i) => ({navn:'Annen veg ' + i}))]};
  const original = structuredClone(snapshot);
  renderReaderAsphalt(root, snapshot);
  assert.equal(root.hidden, false);
  assert.match(root.text(), /Asfaltplan · 13 tiltak/);
  assert.doesNotMatch(root.text(), /<Test>/);
  const plans = root.querySelector('details');
  plans.open = true;
  plans.ontoggle();
  assert.match(plans.text(), /FV64 S8D1 m0–110 · <Test>/);
  assert.match(plans.text(), /02.06.2026/);
  assert.match(plans.text(), /05.06.2026/);
  assert.match(plans.text(), /Planlagt/);
  const history = plans.nodes().filter(node => node.tag === 'details')[1];
  history.open = true;
  history.ontoggle();
  assert.match(history.text(), /10.06.2026 · Bilder · Stigende · FV64 S8D1 m0–10/);
  assert.doesNotMatch(history.text(), /ferdig|fullført/i);
  const nextButton = subtree => subtree.nodes().find(node => node.tag === 'button' && node.textContent === 'Neste');
  nextButton(history).onclick();
  assert.match(history.text(), /m24–34/);
  const pageNav = plans.nodes().find(node => node['aria-label'] === 'Bla i asfaltplanen');
  nextButton(pageNav).onclick();
  assert.match(plans.text(), /Annen veg 11/);
  assert.deepEqual(snapshot, original);
  renderReaderAsphalt(root, snapshot);
  assert.equal(root.querySelector('details').open, true);
  renderReaderAsphalt(root, {});
  assert.equal(root.hidden, true);
  assert.equal(root.children.length, 0);
});
