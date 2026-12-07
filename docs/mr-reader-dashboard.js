import {buildReaderOverview, readerStatusLabels} from './mr-reader-data.js';
import {createReaderMap, readerMapColors} from './mr-reader-map.js';
import {renderReaderAsphalt} from './mr-reader-asphalt.js';
import {countyPartStream} from './mr-county-view.js';

const number = new Intl.NumberFormat('nb-NO');
const distance = new Intl.NumberFormat('nb-NO', {maximumFractionDigits: 2});
const date = new Intl.DateTimeFormat('nb-NO', {dateStyle:'short', timeStyle:'short', timeZone:'Europe/Oslo'});

function displayDate(value) {
  if (!value) return '';
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) ? date.format(instant) : '';
}

function searchText(value) {
  return String(value).toLocaleLowerCase('nb').replace(/\s+/g, '');
}

export function connectCountySource(button, status, showSnapshot) {
  let savedVersion = null;
  let sourceDescription = '';
  async function refresh() {
    if (button.disabled) return;
    button.disabled = true;
    delete status.dataset.error;
    status.textContent = 'Henter sist lagrede fylkeslogg …';
    try {
      const nordland = globalThis.KJORELOGG_PILOT?.id === '18';
      const options = {cache:'no-store', redirect:'error'};
      const response = await fetch(nordland ? '/api/logg?parts=1' : '/api/logg', options)
        .catch(() => { throw new Error('Sjekk nettet og last siden på nytt for å kontrollere innloggingen.'); });
      if (response.status === 204) {
        status.textContent = savedVersion
          ? 'Det finnes ingen lagring på serveren. Viser tidligere hentet versjon ' + savedVersion + '.'
          : 'Det er ennå ingen lagret fylkeslogg for ' + (globalThis.KJORELOGG_PILOT?.name || 'Møre og Romsdal') + '.';
        return;
      }
      if (!response.ok) throw new Error('Cloudflare svarte med HTTP ' + response.status + '.');
      const version = response.headers.get('X-Version');
      if (!version || !response.body) throw new Error('Svaret mangler en lagret fylkeslogg.');
      if (version === savedVersion) {
        await response.body.cancel();
      } else {
        let compressed = response.body;
        if (nordland && response.headers.get('Content-Type')?.startsWith('application/json')) {
          compressed = countyPartStream(await response.json(), 64 * 1048576,
            (id,i) => fetch('/api/logg/upload/' + id + '/' + i, options));
        }
        const log = await new Response(compressed.pipeThrough(new DecompressionStream('gzip'))).json();
        const exportedAt = showSnapshot(log);
        savedVersion = version;
        sourceDescription = 'Lagret fylkeslogg · Versjon ' + version + (exportedAt ? ' · Eksportert ' + exportedAt : '');
      }
      status.textContent = sourceDescription;
    } catch (error) {
      status.dataset.error = '';
      status.textContent = (savedVersion ? 'Viser fortsatt versjon ' + savedVersion + '. Oppdatering mislyktes. ' : 'Fylkesloggen kunne ikke åpnes. ') + error.message;
    } finally {
      button.disabled = false;
    }
  }
  button.addEventListener('click', refresh);
  return refresh();
}

export function startReader() {
  if (globalThis.KJORELOGG_PILOT) {
    const county = globalThis.KJORELOGG_PILOT.name;
    document.title = 'Fylkeslogg · ' + county + ' · Lesetilgang';
    document.querySelector('h1').textContent = 'Kjørelogg · ' + county;
  }
  const byId = id => document.getElementById(id);
  const overview = byId('overview'), list = byId('road-list'), detail = byId('road-detail');
  const search = byId('search'), filter = byId('status-filter');
  const prev = byId('prev'), next = byId('next'), pageSize = 30;
  let model, matches = [], start = 0, selectedKey = null, map;

  for (const [value,label] of Object.entries(readerStatusLabels)) filter.add(new Option(label,value));

  function renderSummary() {
    byId('total-roads').textContent = number.format(model.rows.length);
    const metrics = document.createDocumentFragment();
    for (const [code,label] of Object.entries(readerStatusLabels)) {
      const box = document.createElement('div');
      box.className = 'metric';
      box.style.borderColor = readerMapColors[code];
      const count = document.createElement('strong'), name = document.createElement('span');
      count.textContent = number.format(model.counts[code] || 0);
      name.textContent = label;
      box.append(count, name);
      metrics.append(box);
    }
    byId('summary').replaceChildren(metrics);
  }

  function renderList() {
    const end = Math.min(start + pageSize, matches.length);
    const fragment = document.createDocumentFragment();
    for (const row of matches.slice(start,end)) {
      const li = document.createElement('li'), button = document.createElement('button');
      button.type = 'button';
      button.className = 'road-row';
      if (row.key === selectedKey) button.setAttribute('aria-current','true');
      const title = document.createElement('strong'), status = document.createElement('span'), dot = document.createElement('span');
      title.textContent = row.title;
      status.className = 'road-status';
      dot.className = 'status-dot';
      dot.style.backgroundColor = readerMapColors[row.statusCode];
      dot.setAttribute('aria-hidden','true');
      status.append(dot, row.status);
      button.append(title, status);
      if (row.note) {
        const note = document.createElement('span');
        note.className = 'row-note';
        note.textContent = row.note;
        button.append(note);
      }
      button.addEventListener('click', () => openDetail(row,button));
      li.append(button);
      fragment.append(li);
    }
    list.replaceChildren(fragment);
    byId('list-count').textContent = matches.length
      ? number.format(start + 1) + '–' + number.format(end) + ' av ' + number.format(matches.length) + ' strekninger'
      : model.rows.length ? 'Ingen treff.' : 'Ingen vegstrekninger i lagringen.';
    byId('pages').hidden = matches.length <= pageSize;
    prev.disabled = start === 0;
    next.disabled = end === matches.length;
  }

  function openDetail(row,button) {
    list.querySelector('[aria-current]')?.removeAttribute('aria-current');
    button.setAttribute('aria-current','true');
    selectedKey = row.key;
    byId('detail-title').textContent = row.title;
    const fields = [['Status',row.status]];
    if (row.directions) fields.push(['Kjøreretning', row.directions]);
    if (Number.isFinite(row.lengthKm)) fields.push(['Strekningslengde', distance.format(row.lengthKm) + ' km']);
    fields.push(['Sporpunkter',number.format(row.points)]);
    if (displayDate(row.first)) fields.push(['Første sporpunkt',displayDate(row.first)]);
    if (displayDate(row.last)) fields.push(['Siste sporpunkt',displayDate(row.last)]);
    if (row.geometrySource) fields.push(['Kartgrunnlag',row.geometrySource === 'road' ? 'Lagret veggeometri' : 'Lagrede GPS-punkter']);
    if (row.note) fields.push(['Kommentar',row.note]);
    const fragment = document.createDocumentFragment();
    for (const [label,value] of fields) {
      const field = document.createElement('div'), name = document.createElement('dt'), result = document.createElement('dd');
      name.textContent = label;
      result.textContent = value;
      if (label === 'Kommentar') result.id = 'detail-note';
      field.append(name,result);
      fragment.append(field);
    }
    byId('detail-data').replaceChildren(fragment);
    byId('locate-road').hidden = !map || !row.geometrySource;
    detail.showModal();
  }

  function selectFromMap(key) {
    const index = matches.findIndex(row => row.key === key);
    if (index === -1) return;
    selectedKey = key;
    start = Math.floor(index / pageSize) * pageSize;
    renderList();
    const selected = list.querySelector('[aria-current]');
    if (selected) {
      const scroll = byId('list-scroll');
      scroll.scrollTop += selected.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    }
  }

  function applyFilters() {
    if (!model) return;
    const term = searchText(search.value);
    matches = model.rows.filter(row => (!filter.value || row.statusCode === filter.value) &&
      (!term || [row.title,row.key,row.note].some(value => searchText(value).includes(term))));
    start = 0;
    if (!matches.some(row => row.key === selectedKey)) selectedKey = null;
    renderList();
    byId('list-scroll').scrollTop = 0;
    const mapped = matches.reduce((count,row) => count + Number(Boolean(row.geometrySource)), 0);
    byId('fit-map').disabled = !map || !mapped;
    byId('map-caption').textContent = number.format(mapped) + ' av ' + number.format(matches.length) + ' strekninger kan vises i kartet. Fargene viser lagret status for hver strekning.';
    map?.setRows(matches);
  }

  function showSnapshot(log) {
    const nextModel = buildReaderOverview(log);
    overview.hidden = false;
    if (!map && typeof window.L?.map === 'function') {
      try {
        map = createReaderMap(byId('road-map'), {
          onSelect:selectFromMap,
          onStatus:message => { byId('map-status').textContent = message; }
        });
      } catch {
        byId('map-status').textContent = 'Kartet kunne ikke åpnes. Vegstrekningene vises i listen.';
      }
    } else if (!map) {
      byId('map-status').textContent = 'Kartbiblioteket er utilgjengelig. Vegstrekningene vises i listen.';
    }
    model = nextModel;
    renderSummary();
    applyFilters();
    renderReaderAsphalt(byId('asphalt'),log);
    return displayDate(model.exportedAt);
  }

  function changePage(direction) {
    start += direction * pageSize;
    renderList();
    byId('list-scroll').scrollTop = 0;
  }
  prev.addEventListener('click', () => changePage(-1));
  next.addEventListener('click', () => changePage(1));
  filter.addEventListener('change', applyFilters);
  search.addEventListener('input', applyFilters);
  byId('fit-map').addEventListener('click', () => map?.fit());
  byId('close-detail').addEventListener('click', () => detail.close());
  byId('locate-road').addEventListener('click', () => {
    detail.close();
    byId('road-map').scrollIntoView({block:'nearest'});
    map?.select(selectedKey);
  });
  return connectCountySource(byId('refresh'),byId('status'),showSnapshot);
}
