// The main map follows the active leg until the driver chooses another view.
const Cockpit = (() => {
  let map, overview = [], leg = [], displayed = null, routeStations = null;
  let nearbyRequest = 0, showChargers = true, nearbyShown = false, noticeTimer;
  const get = id => document.getElementById(id);

  function expand(open = true) {
    const sheet = get('plannerSheet');
    sheet.classList.toggle('expanded', open);
    const handle = get('sheetHandle');
    handle.setAttribute('aria-expanded', String(open));
    handle.setAttribute('aria-label', open ? 'Trekk panelet ned' : 'Utvid turpanelet');
    if (!open) sheet.scrollTop = 0;
  }
  function reveal(element) {
    expand();
    for (let parent = element; parent; parent = parent.parentElement) {
      if (parent.tagName === 'DETAILS') parent.open = true;
    }
    requestAnimationFrame(() => element.scrollIntoView({block: 'nearest'}));
  }
  function notice(message) {
    const target = get('mapNotice');
    clearTimeout(noticeTimer);
    target.textContent = message;
    noticeTimer = setTimeout(() => { target.textContent = ''; }, 6500);
  }
  function draw(points, force = false) {
    if (!force && points === displayed) return;
    displayed = points;
    map.setRoute(points, {fit: true});
  }
  function setOverview(points) {
    overview = points;
    draw(overview);
  }
  function setLeg(points) {
    if (leg === points) return;
    leg = points;
    draw(leg.length ? leg : overview);
  }
  function showTrip() {
    expand(false);
    requestAnimationFrame(() => {
      if (get('trip').hidden) return;
      get('trip').scrollIntoView({block: 'start'});
      map.fit();
    });
  }
  function trip(active, title = '') {
    const button = get('activeLeg');
    button.hidden = !active;
    if (active) button.textContent = title.split(' · ')[0];
  }
  function setStations(stations) {
    nearbyRequest++;
    routeStations = stations;
    nearbyShown = false;
    map.setStations(stations || []);
    if (stations !== null) map.setStationsVisible(showChargers);
    get('mapChargers').setAttribute('aria-pressed', String(stations !== null && showChargers));
  }
  function showRoute(points) {
    document.activeElement?.blur();
    expand(false);
    requestAnimationFrame(() => draw(points, true));
  }
  function mapButton(label, forLeg) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'light map-action';
    b.textContent = label;
    b.onclick = () => showRoute(forLeg ? leg : overview);
    return b;
  }
  function updateSoc() {
    const field = get('soc'), slider = get('socSlider'), value = field.valueAsNumber;
    const valid = Number.isFinite(value) && value >= 0 && value <= 100;
    slider.value = valid ? String(value) : '0';
    slider.style.setProperty('--soc-level', (valid ? value : 0) + '%');
    slider.setAttribute('aria-valuetext', valid ? value.toLocaleString('nb-NO') + ' prosent' : 'Batterinivå mangler');
  }
  function mount({key, position, nearby, changedSoc}) {
    map = DriveMap.mount(get('driveMap'), {key});
    const sheet = get('plannerSheet'), handle = get('sheetHandle');
    handle.onclick = () => expand(!sheet.classList.contains('expanded'));
    let startY = null;
    handle.addEventListener('touchstart', e => { startY = e.touches[0].clientY; }, {passive: true});
    handle.addEventListener('touchend', e => {
      if (startY === null) return;
      const dy = e.changedTouches[0].clientY - startY;
      startY = null;
      if (Math.abs(dy) > 20) { e.preventDefault(); expand(dy < 0); }
    }, {passive: false});
    get('to').addEventListener('focus', () => expand());
    get('plan').addEventListener('invalid', e => {
      const first = get('plan').querySelector('input:invalid');
      if (e.target === first) reveal(first);
    }, true);
    get('savedPlans').addEventListener('click', () => expand());
    get('homePlace').addEventListener('click', () => expand());
    get('activeLeg').onclick = () => {
      if (leg.length) draw(leg);
      showTrip();
    };
    get('mapMenu').onclick = () => { expand(); sheet.scrollTop = 0; };
    get('panelSettings').onclick = () => reveal(get('settings').querySelector('summary'));
    get('vehicleSettings').onclick = () => reveal(get('capacity'));
    get('mapChargers').setAttribute('aria-pressed','false');
    get('mapStyle').setAttribute('aria-pressed',String(get('driveMap').dataset.mapTheme === 'day'));
    get('mapLocate').onclick = async () => {
      const b = get('mapLocate');
      b.disabled = true;
      try {
        const here = await position();
        setPosition(here, true);
        notice('Kartet er sentrert på din posisjon.');
      } catch (error) { notice(error.message); }
      finally { b.disabled = false; }
    };
    get('mapStyle').onclick = () => {
      const day = map.toggleTheme() === 'day';
      get('mapStyle').setAttribute('aria-pressed', String(day));
      notice(day ? 'Dagkart' : 'Nattkart');
    };
    get('mapChargers').onclick = async () => {
      const b = get('mapChargers');
      if (routeStations !== null) {
        showChargers = !showChargers;
        map.setStationsVisible(showChargers);
        b.setAttribute('aria-pressed', String(showChargers));
        notice(showChargers ? routeStations.length + ' ladestasjoner langs ruten.' : 'Ladestasjoner skjult.');
        return;
      }
      if (nearbyShown) {
        nearbyShown = false;
        map.setStations([]);
        b.setAttribute('aria-pressed', 'false');
        notice('Ladestasjoner skjult.');
        return;
      }
      if (!get('key').value.trim()) {
        reveal(get('key'));
        get('key').focus();
        notice('Legg inn TomTom-nøkkelen for å hente ladestasjoner.');
        return;
      }
      const version = ++nearbyRequest;
      b.disabled = true;
      notice('Søker etter CCS-ladere i kartområdet …');
      try {
        const stations = await nearby(map.getCenter());
        if (version !== nearbyRequest) return;
        map.setStations(stations);
        map.setStationsVisible(true);
        nearbyShown = stations.length > 0;
        b.setAttribute('aria-pressed', String(nearbyShown));
        notice(stations.length + ' CCS-stasjoner innen 15 km fra kartets sentrum.');
      } catch (error) { if (version === nearbyRequest) notice(error.message); }
      finally { b.disabled = false; }
    };
    get('soc').addEventListener('input', updateSoc);
    const slider = get('socSlider');
    slider.addEventListener('input', () => {
      get('soc').value = slider.value;
      updateSoc();
      changedSoc();
    });
    slider.addEventListener('change', () => get('soc').dispatchEvent(new Event('input', {bubbles: true})));
    updateSoc();
  }
  function setPosition(point, center = false) { map.setPosition(point, {center}); }
  function setKey(key) { map.setKey(key); }
  return {mount, reveal, expand, notice, setKey, setPosition, setOverview, setLeg, trip, showTrip,
    setStations, mapButton, updateSoc};
})();
