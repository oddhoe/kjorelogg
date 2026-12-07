// Saved MR snapshots can be inspected without installing them into the local driving log.
// Each published part has its own GET. Browser backpressure keeps compressed data bounded.
export function countyPartStream(manifest, maxBytes, readPart, progress = () => {}) {
  const {id, size, chunkBytes} = manifest;
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
      !Number.isSafeInteger(size) || size < 18 || size > maxBytes || chunkBytes !== 1048576) {
    throw Error('Ugyldig innholdsoversikt for fylkesloggen.');
  }
  const count = Math.ceil(size / chunkBytes);
  let index = 0;
  return new ReadableStream({async pull(controller) {
    progress('Henter del ' + (index + 1) + ' av ' + count + ' …');
    const response = await readPart(id, index);
    if (!response.ok) throw Error('Kunne ikke hente en del av fylkesloggen (HTTP ' + response.status + ').');
    const expected = Math.min(chunkBytes, size - index * chunkBytes);
    const encoded = await response.text();
    if (encoded.length !== 4 * Math.ceil(expected / 3)) throw Error('Nedlastingen av fylkesloggen er ufullstendig.');
    const bytes = typeof Uint8Array.fromBase64 === 'function'
      ? Uint8Array.fromBase64(encoded) : Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    if (bytes.length !== expected) throw Error('Nedlastingen av fylkesloggen er ufullstendig.');
    controller.enqueue(bytes);
    if (++index === count) controller.close();
  }}, {highWaterMark:0});
}

export function countyViewRows(data) {
  if (data?.app !== 'mr-veg-gps' && data?.properties?.app !== 'mr-veg-gps') {
    throw new Error('Fylkesloggen har et ukjent format.');
  }
  const state = data.state || {};
  const completed = new Set(state.driven || []);
  const partial = new Set(state.oneWay || []);
  const skipped = new Set(state.skip || []);
  const removed = new Set([...(data.deletedGeomKeys || []), ...(state.deletedGeom || [])]);
  const roads = data.geomCache || {};
  const directions = data.directionState || {};
  const tracks = data.routeLog || {};
  const notes = data.roadComments || {};
  const keys = new Set([...completed, ...partial, ...skipped, ...Object.keys(roads),
    ...Object.keys(directions), ...Object.keys(tracks), ...Object.keys(notes)]);
  const rows = [];
  const collator = new Intl.Collator('nb', {numeric: true});
  for (const key of keys) {
    if (removed.has(key)) continue;
    const road = roads[key];
    const title = road?.kortform || [road?.veg, road?.seg].filter(Boolean).join(' ') || key;
    const note = typeof notes[key] === 'string' ? notes[key] : String(notes[key]?.text || '');
    const forward = tracks[key]?.fwd || [];
    const reverse = tracks[key]?.rev || [];
    const lastPoint = points => {
      const point = points[points.length - 1];
      return Number(Array.isArray(point) ? point[0] : point?.ts) || 0;
    };
    const points = forward.length + reverse.length;
    let status = 'Ingen kjøring registrert';
    if (skipped.has(key)) status = 'Kjøres ikke';
    else if (completed.has(key)) status = 'Ferdig';
    else if (partial.has(key)) status = 'Delvis kjørt';
    else if (points || directions[key]?.fwd || directions[key]?.rev) status = 'Kjøring registrert';
    const registered = status !== 'Ingen kjøring registrert' || !!note;
    rows.push({key, title, note, status, registered, points, last: Math.max(lastPoint(forward), lastPoint(reverse))});
  }
  return rows.sort((a, b) => Number(b.registered) - Number(a.registered) || collator.compare(a.title, b.title) || collator.compare(a.key, b.key));
}

export function openCountyView(snapshot, version, localSaveFailed) {
  const rows = countyViewRows(snapshot);
  const dialog = document.createElement('dialog');
  dialog.id = 'mr-county-view';
  dialog.setAttribute('aria-labelledby', 'mr-view-title');
  // Only static interface markup is parsed. Values from the driver's file use textContent below.
  dialog.innerHTML = `<style>
    #mr-county-view{margin:auto;width:min(34rem,94vw);max-height:88vh;max-height:88dvh;padding:1rem;border:1px solid #66778a;border-radius:.85rem;background:#1d222a;color:#f8fafc;overflow:auto}
    #mr-county-view::backdrop{background:rgba(0,0,0,.7)}
    #mr-county-view h2{font-size:1.2rem;margin:0} #mr-county-view p{font-size:.94rem;margin:.65rem 0;line-height:1.45}
    #mr-county-view a{color:#a6cbff}
    #mr-county-view button,#mr-county-view input{font:inherit;padding:.6rem .75rem;border:1px solid #758498;border-radius:.45rem;background:#303a48;color:inherit;min-height:44px}
    #mr-county-view input{width:100%;box-sizing:border-box}
    #mr-county-view ol{padding:0;list-style:none} #mr-county-view li{border-top:1px solid #58616e;padding:.6rem 0;overflow-wrap:anywhere}
    #mr-county-view li p{margin:.2rem 0} #mr-county-view li small{color:#c6d1de} #mr-county-view nav,#mr-county-view header{display:flex;align-items:center;justify-content:space-between;gap:.5rem}
    #mr-county-view button:disabled{opacity:.5} #mr-county-view [hidden]{display:none}
  </style>
  <header><h2 id="mr-view-title">MR-fylkeslogg · lesevisning</h2><button type="button" data-close autofocus>Lukk</button></header>
  <p data-source></p><p data-storage hidden></p>
  <p><a href="./mr-reader.html" target="_blank" rel="noopener">Åpne kart og fremdrift i ny fane</a></p>
  <input type="search" aria-label="Søk etter veg eller kommentar" placeholder="Søk etter veg eller kommentar">
  <p data-count role="status"></p><ol></ol>
  <nav aria-label="Bla i fylkesloggen"><button type="button" data-prev>Forrige</button><button type="button" data-next>Neste</button></nav>`;
  const county = globalThis.KJORELOGG_PILOT?.name || 'MR';
  if (globalThis.KJORELOGG_PILOT) dialog.querySelector('h2').textContent = 'Fylkeslogg · ' + county + ' · lesevisning';
  dialog.querySelector('[data-source]').textContent = 'Lagret fylkeslogg fra ' + county + ', versjon ' + version + '.';
  if (localSaveFailed) {
    const warning = dialog.querySelector('[data-storage]');
    warning.hidden = false;
    warning.textContent = 'Telefonen fikk ikke lagret fylkesloggen lokalt. Du kan lese registreringene her. Lukk for å gå tilbake til din lokale logg.';
  }
  const list = dialog.querySelector('ol');
  const search = dialog.querySelector('input');
  const prev = dialog.querySelector('[data-prev]');
  const next = dialog.querySelector('[data-next]');
  const date = new Intl.DateTimeFormat('nb-NO', {dateStyle:'short', timeStyle:'short', timeZone:'Europe/Oslo'});
  let start = 0, matches = rows;
  const pageSize = 30;
  function render() {
    const end = Math.min(start + pageSize, matches.length);
    list.replaceChildren();
    for (const item of matches.slice(start, end)) {
      const li = document.createElement('li'), title = document.createElement('strong');
      title.textContent = item.title;
      const status = document.createElement('p');
      status.textContent = item.status + (item.points ? ' · ' + item.points.toLocaleString('nb-NO') + ' sporpunkter' : '');
      li.append(title, status);
      if (item.last && Number.isFinite(new Date(item.last).getTime())) {
        const detail = document.createElement('small');
        detail.textContent = 'Siste sporpunkt ' + date.format(item.last);
        li.append(detail);
      }
      if (item.note) {
        const note = document.createElement('p');
        note.textContent = item.note;
        li.append(note);
      }
      list.append(li);
    }
    dialog.querySelector('[data-count]').textContent = matches.length
      ? (start + 1) + '–' + end + ' av ' + matches.length + ' strekninger'
      : (rows.length ? 'Ingen treff.' : 'Fylkesloggen har ingen registrerte strekninger.');
    prev.disabled = start === 0;
    next.disabled = end === matches.length;
    dialog.querySelector('nav').hidden = matches.length <= pageSize;
  }
  search.oninput = () => {
    const q = search.value.trim().toLocaleLowerCase('nb');
    matches = q ? rows.filter(row => [row.title, row.key, row.note].some(value => String(value).toLocaleLowerCase('nb').includes(q))) : rows;
    start = 0;
    render();
  };
  prev.onclick = () => { start -= pageSize; render(); dialog.scrollTop = 0; };
  next.onclick = () => { start += pageSize; render(); dialog.scrollTop = 0; };
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove(), {once: true});
  render();
  document.body.append(dialog);
  try { dialog.showModal(); } catch (error) { dialog.remove(); throw error; }
}
