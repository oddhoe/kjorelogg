const planStates = new Map([
  ['COMPLETED', 'Ferdig'], ['IN_PROGRESS', 'Påbegynt'], ['DEFERRED', 'Utsatt'], ['PLANNED', 'Planlagt']
]);
const manualStates = new Map([
  ['done', 'Ferdig'], ['oneway', 'Påbegynt / kjørt én retning'], ['deferred', 'Utsatt'],
  ['skip', 'Kjøres ikke'], ['none', 'Ikke startet']
]);

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function field(value) {
  return typeof value === 'string' ? value.trim() : Number.isFinite(value) ? String(value) : '';
}

function dateLabel(value) {
  const date = field(value);
  return date.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3.$2.$1');
}

function pageList(items, label, renderItem) {
  const group = element('div'), list = element('ul'), nav = element('nav');
  const counter = element('span'), prev = element('button', 'Forrige'), next = element('button', 'Neste');
  const pageSize = 12;
  let start = 0;
  nav.setAttribute('aria-label', label);
  counter.setAttribute('role', 'status');
  prev.type = next.type = 'button';
  nav.style.cssText = 'display:flex;align-items:center;gap:.75rem;flex-wrap:wrap';
  list.style.cssText = 'list-style:none;padding:0';
  for (const button of [prev, next]) button.style.minHeight = '44px';
  function render() {
    const end = Math.min(start + pageSize, items.length);
    list.replaceChildren(...items.slice(start, end).map(renderItem));
    prev.disabled = start === 0;
    next.disabled = end >= items.length;
    counter.textContent = (start + 1) + '–' + end + ' av ' + items.length;
  }
  prev.onclick = () => { start -= pageSize; render(); };
  next.onclick = () => { start += pageSize; render(); };
  nav.append(prev, counter, next);
  group.append(list);
  if (items.length > pageSize) group.append(nav);
  render();
  return group;
}

function runItem(run) {
  const interval = [run.s, run.d, run.from, run.to].every(n => field(n) !== '')
    ? 'S' + run.s + 'D' + run.d + ' m' + run.from + '–' + run.to : '';
  const reference = [field(run.nr) && 'FV' + run.nr, interval].filter(Boolean).join(' ');
  return element('li', [dateLabel(run.date), field(run.work), field(run.direction), reference].filter(Boolean).join(' · '));
}

function planItem(plan) {
  const item = element('li');
  item.style.cssText = 'border-top:1px solid var(--border);padding:.75rem 0;overflow-wrap:anywhere';
  const ref = field(plan.vegref) || (field(plan.nr) && 'FV' + plan.nr);
  const title = [ref, field(plan.navn)].filter(Boolean).join(' · ') || field(plan.tiltakId) || 'Asfalttiltak';
  item.append(element('strong', title));
  const manual = manualStates.get(plan.manualStatus);
  const source = field(plan.statusText) || planStates.get(plan.sourcePlanState) || (plan.sourceCompleted === true && 'Ferdig');
  const details = [
    manual && 'Manuell status: ' + manual,
    source && 'Status i regnearket: ' + source,
    field(plan.laidDate) && 'Dekke lagt ' + dateLabel(plan.laidDate),
    field(plan.markedDate) && 'Merking utført ' + dateLabel(plan.markedDate)
  ].filter(Boolean);
  if (details.length) item.append(element('div', details.join(' · ')));
  const runs = Array.isArray(plan.surveyRuns) ? plan.surveyRuns.filter(run => run && typeof run === 'object') : [];
  if (runs.length) {
    const section = element('details');
    section.append(element('summary', 'Registrerte målebilkjøringer (' + runs.length + ')'));
    section.ontoggle = () => {
      if (section.open && section.children.length === 1) section.append(pageList(runs, 'Bla i målebilkjøringene', runItem));
    };
    item.append(section);
  }
  return item;
}

export function renderReaderAsphalt(container, snapshot) {
  const plans = Array.isArray(snapshot?.asphaltPlan)
    ? snapshot.asphaltPlan.filter(plan => plan && typeof plan === 'object' && !Array.isArray(plan)) : [];
  const wasOpen = container.querySelector('details')?.open === true;
  container.replaceChildren();
  container.hidden = plans.length === 0;
  if (!plans.length) return;
  const section = element('details');
  const summary = element('summary', 'Asfaltplan · ' + plans.length + ' tiltak');
  summary.style.cssText = 'font-weight:700;cursor:pointer;min-height:44px;align-content:center';
  section.append(summary);
  function showPlans() {
    if (section.open && section.children.length === 1) section.append(pageList(plans, 'Bla i asfaltplanen', planItem));
  }
  section.ontoggle = showPlans;
  section.open = wasOpen;
  container.append(section);
  showPlans();
}
