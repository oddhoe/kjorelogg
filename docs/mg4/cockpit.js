// The main map follows the active leg until the driver chooses another view.
const Cockpit = (() => {
  let map, overview = [], leg = [], planned = [], future = [], routeStations = null;
  let showAll = false, whole = true, driving = false, lastPosition = null, lastPositionAt = 0;
  let nearbyRequest = 0, nearbyShown = false, noticeTimer;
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
  function drawRoute() {
    map.setRoute(leg.length ? leg : overview, {fit: !driving, whole});
  }
  function setOverview(points) {
    overview = points;
    if (!overview.length) {
      leg = [];
      whole = true;
      setPlan([], []);
    }
    if (!leg.length) drawRoute();
  }
  function setLeg(points) {
    if (leg === points) return;
    leg = points;
    drawRoute();
  }
  function setPlan(futurePaths, plannedStops, destination = null) {
    const differentGeometry = futurePaths.length !== future.length ||
      futurePaths.some((path, index) => path !== future[index]);
    future = futurePaths;
    planned = plannedStops;
    if (differentGeometry) map.setFuturePaths(future);
    map.setDestination(destination);
    renderStations();
  }
  function showTrip() {
    if (driving) return;
    expand(false);
    requestAnimationFrame(() => {
      if (get('trip').hidden || driving) return;
      get('trip').scrollIntoView({block: 'start'});
      map.fit(whole);
    });
  }
  function trip(active, title = '') {
    const button = get('activeLeg');
    button.hidden = !active;
    if (active) button.textContent = title.split(' · ')[0];
  }
  function renderStations() {
    const route = routeStations !== null || planned.length > 0;
    if (typeof Driving !== 'undefined') Driving.setStations?.(routeStations || [], route && showAll);
    const toggle = get('mapChargers');
    const label = route ? 'Vis alle ladestasjoner langs ruten' : 'Vis ladestasjoner i kartområdet';
    toggle.title = label;
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('aria-pressed', String(route ? showAll : nearbyShown));
    const checkbox = get('allRouteChargers');
    if (checkbox) checkbox.checked = showAll;
    if (route) {
      map.setStations(showAll ? routeStations : [], planned);
      map.setStationsVisible(true);
    } else if (!nearbyShown) map.setStations([]);
  }
  function chooseStations(all) {
    showAll = all;
    renderStations();
    if (routeStations !== null) notice(showAll ? 'Viser alle hentede CCS-stasjoner langs ruten.' : 'Viser planlagte ladestopp.');
  }
  function setStations(stations) {
    nearbyRequest++;
    routeStations = stations;
    nearbyShown = false;
    renderStations();
  }
  function mapButton(label, forLeg) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'light map-action';
    b.textContent = label;
    b.onclick = () => {
      document.activeElement?.blur();
      whole = !forLeg;
      expand(false);
      requestAnimationFrame(() => map.fit(whole));
    };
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
      whole = false;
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
        chooseStations(!showAll);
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
    get('allRouteChargers')?.addEventListener('change', e => chooseStations(e.target.checked));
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
  function setPosition(point, center = false) {
    lastPosition = point;
    lastPositionAt = Number.isFinite(point.timestamp) ? point.timestamp : Date.now();
    map.setPosition(point, {center});
  }
  function recenter() {
    if (!lastPosition || Date.now() - lastPositionAt > 20000) return false;
    map.setPosition(lastPosition, {center:true});
    return true;
  }
  function previewAlternatives(routes,index) { map?.previewAlternatives(routes,index); }
  function setDriving(on) {
    driving = Boolean(on);
    if(driving && typeof RouteOptions!=='undefined')RouteOptions.reset();
    map.setDriving(driving);
  }
  function setKey(key) { map.setKey(key); }
  return {mount, reveal, expand, notice, setKey, setPosition, setOverview, setLeg, trip, showTrip,
    setStations, setPlan, setDriving, recenter, previewAlternatives, mapButton, updateSoc};
})();
