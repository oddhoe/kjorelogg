const Places = (() => {
  const storageKey = 'mg4-ladeplan.places.v1';
  let lastPlan = null;
  let refreshPlans, closePanel;

  function place(value) {
    if (!value || !Number.isFinite(value.lat) || Math.abs(value.lat) > 90
        || !Number.isFinite(value.lon) || Math.abs(value.lon) > 180) return null;
    const {lat, lon} = value;
    const label = typeof value.label === 'string' && value.label.trim()
      ? value.label.trim() : lat.toFixed(6) + ', ' + lon.toFixed(6);
    const station=value.chargeStation;
    if(station?.poi?.name && station.position?.lat===lat && station.position?.lon===lon)
      return {lat,lon,label,chargeStation:station};
    return {lat, lon, label};
  }

  function plan(from, to, roundTrip=false, via=[]) {
    from = place(from);
    to = place(to);
    if(!from || !to || !Array.isArray(via))return null;
    const points=via.map(raw=>{
      const point=place(raw);
      return point && roundTrip && raw.alsoReturn===true?{...point,alsoReturn:true}:point;
    });
    if(points.some(p=>!p))return null;
    return {from,to,...(roundTrip?{roundTrip:true}:{}),...(points.length?{via:points}:{})};
  }

  function planned(from, to, roundTrip=false, via=[]) {
    lastPlan = plan(from, to, roundTrip, via);
    refreshPlans?.();
  }

  function read() {
    const saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
    const plans = Array.isArray(saved?.plans) ? saved.plans.map(p => plan(p?.from, p?.to, p?.roundTrip===true,p?.via)).filter(Boolean) : [];
    return {home: place(saved?.home), plans};
  }

  function samePlan(left, right) {
    const a=[left.from,...(left.via || []),left.to],b=[right.from,...(right.via || []),right.to];
    return Boolean(left.roundTrip)===Boolean(right.roundTrip) && a.length===b.length &&
      a.every((point,index)=>point.lat===b[index].lat && point.lon===b[index].lon && Boolean(point.chargeStation)===Boolean(b[index].chargeStation) && Boolean(point.alsoReturn)===Boolean(b[index].alsoReturn));
  }

  function mount({usePlaces, currentPlace, position}) {
    const panel = document.getElementById('placesPanel');
    const plansButton = document.getElementById('savedPlans');
    const homeButton = document.getElementById('homePlace');
    let view = '', revision = 0;

    function text(tag, value) {
      const item = document.createElement(tag);
      item.textContent = value;
      return item;
    }
    function button(label, action) {
      const item = text('button', label);
      item.type = 'button';
      item.onclick = action;
      return item;
    }
    function setView(next) {
      revision++;
      view = next;
      panel.replaceChildren();
      panel.hidden = !view;
      plansButton.setAttribute('aria-expanded', String(view === 'plans'));
      homeButton.setAttribute('aria-expanded', String(view === 'home'));
    }
    function open(title, next) {
      setView(next);
      const header = text('div', '');
      header.className = 'places-actions';
      header.append(text('h2', title), button('Lukk', () => {
        const opener = view === 'home' ? homeButton : plansButton;
        setView('');
        opener.focus();
      }));
      panel.append(header);
    }
    function notice(message) {
      const item = text('p', message);
      item.setAttribute('role', 'status');
      panel.append(item);
    }
    function data() {
      try { return read(); }
      catch {
        notice('Kunne ikke lese lagrede steder på denne enheten.');
        return null;
      }
    }
    function save(change) {
      const saved = data();
      if (!saved) return false;
      change(saved);
      try {
        localStorage.setItem(storageKey, JSON.stringify(saved));
        return true;
      } catch {
        notice('Kunne ikke lagre på denne enheten. Sjekk at nettleseren tillater lokal lagring.');
        return false;
      }
    }
    function select(points) {
      setView('');
      usePlaces(points);
    }
    function plans(message) {
      open('Lagrede planer', 'plans');
      const saved = data();
      if (!saved) return;
      if (lastPlan && !saved.plans.some(p => samePlan(p, lastPlan))) {
        const current = lastPlan;
        panel.append(button('Lagre siste rute', () => {
          if (save(state => { if (!state.plans.some(p => samePlan(p, current))) state.plans.unshift(current); })) {
            plans('Ruten er lagret.');
          }
        }));
      }
      if (!saved.plans.length) notice(lastPlan ? 'Ingen lagrede planer ennå.' : 'Beregn en rute for å lagre den her.');
      for (const p of saved.plans) {
        const points=[p.from,...(p.via || []),p.to];
        if(p.roundTrip && p.via?.length)points.push(...p.via.filter(point=>point.alsoReturn).reverse(),p.from);
        const label=points.map(place=>place.label).join(p.roundTrip && !p.via?.length ? ' ⇄ ' : ' → ');
        const row = text('div', '');
        row.className = 'places-item';
        const remove = button('Fjern', () => {
          if (save(state => { state.plans = state.plans.filter(item => !samePlan(item, p)); })) plans('Planen er fjernet.');
        });
        remove.setAttribute('aria-label', 'Fjern ' + label);
        row.append(button(label, () => select(p)), remove);
        panel.append(row);
      }
      if (saved.home) panel.append(button('Endre hjemsted', () => home(true)));
      if (message) notice(message);
    }
    function storeHome(value) {
      const selected = place(value);
      if (!selected) { notice('Posisjonen mangler gyldige koordinater.'); return; }
      if (save(state => { state.home = selected; })) select({to: selected});
    }
    function home(edit = false) {
      open('Hjem', 'home');
      const saved = data();
      if (!saved) return;
      if (!edit && saved.home) { select({to: saved.home}); return; }
      notice(saved.home ? 'Nåværende hjemsted er ' + saved.home.label + '.' : 'Bruk posisjonen din, eller velg en adresse i rutesøket først.');
      const actions = text('div', '');
      actions.className = 'places-actions';
      for (const [id, label] of [['from', 'startsted'], ['to', 'reisemål']]) {
        const point = place(currentPlace(id));
        if (point) actions.append(button('Bruk ' + label + ' · ' + point.label, () => storeHome(point)));
      }
      const gps = button('Bruk min posisjon', async () => {
        const activeRevision = revision;
        gps.disabled = true;
        try {
          const point = await position();
          if (revision === activeRevision) storeHome({...point, label: 'Hjem'});
        } catch {
          if (revision === activeRevision) notice('Kunne ikke hente posisjonen. Sjekk stedstilgangen, eller velg en adresse i rutesøket.');
        } finally { gps.disabled = false; }
      });
      actions.append(gps);
      panel.append(actions);
    }

    plansButton.setAttribute('aria-controls', panel.id);
    homeButton.setAttribute('aria-controls', panel.id);
    plansButton.onclick = () => view === 'plans' ? setView('') : plans();
    homeButton.onclick = () => view === 'home' ? setView('') : home();
    refreshPlans = () => { if (view === 'plans') plans(); };
    closePanel = () => setView('');
    setView('');
  }

  return {mount, planned, home: () => read().home, close: () => closePanel?.()};
})();

if (typeof module !== 'undefined') module.exports = Places;
