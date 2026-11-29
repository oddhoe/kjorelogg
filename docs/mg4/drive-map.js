// Keep geographic overlays independent of the tile provider and of the planner form.
const DriveMap = (() => {
  const initialCenter = [63.1106, 7.7294]; // Kristiansund sentrum, before location permission.
  const osm = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  const osmCredit = '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
  const tomtomCredit = '© <a href="https://www.tomtom.com/legal/product-attributions/" target="_blank" rel="noopener">TomTom</a>';
  const bolt = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M14 2 5 14h6l-1 8 9-13h-6z" fill="currentColor"/></svg>';

  function coordinates(value) {
    if (!value) return null;
    const lat = value.lat ?? value.latitude;
    const lon = value.lon ?? value.lng ?? value.longitude;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85.05113 || Math.abs(lon) > 180) return null;
    return [lat, lon];
  }

  function mount(container, {key = ''} = {}) {
    const map = L.map(container, {
      zoomControl: false, attributionControl: false, minZoom: 2, maxZoom: 19,
      worldCopyJump: true, zoomSnap: 0.5
    });
    container.classList.add('drive-map');
    const routeLayer = L.layerGroup().addTo(map);
    const stationsLayer = L.layerGroup().addTo(map);
    let routeLine, positionMarker, activeBase, fallback = false, theme = 'night';
    let framed = null, fitting = false;
    try { if (localStorage.getItem('mg4-ladeplan.map-theme') === 'day') theme = 'day'; } catch {}
    key = String(key || '').trim();

    L.control.attribution({position: 'topright', prefix: false}).addTo(map);
    L.control.zoom({position: 'topright', zoomInTitle: 'Zoom inn', zoomOutTitle: 'Zoom ut'}).addTo(map);
    L.control.scale({position: 'topright', imperial: false, maxWidth: 68}).addTo(map);

    const notice = document.createElement('div');
    notice.className = 'drive-map-notice';
    notice.hidden = true;
    notice.setAttribute('role', 'status');
    const message = document.createElement('span');
    const retry = document.createElement('button');
    retry.textContent = 'Prøv igjen';
    retry.type = 'button';
    retry.onclick = () => { fallback = false; loadTiles(); };
    L.DomEvent.disableClickPropagation(notice);
    notice.append(message, retry);
    container.append(notice);

    function loadTiles() {
      if (activeBase) map.removeLayer(activeBase);
      const useTomTom = Boolean(key) && !fallback;
      const style = theme === 'night' ? 'night' : 'main';
      const url = useTomTom
        ? 'https://api.tomtom.com/map/1/tile/basic/' + style + '/{z}/{x}/{y}.png?key=' + encodeURIComponent(key)
        : osm;
      const base = L.tileLayer(url, {
        attribution: useTomTom ? tomtomCredit : osmCredit, maxZoom: 19,
        // Only the visible map is requested. Normal HTTP caching applies.
        updateWhenIdle: true, keepBuffer: 1
      });
      activeBase = base;
      container.dataset.mapSource = useTomTom ? 'tomtom' : 'osm';
      container.dataset.mapTheme = theme;
      notice.hidden = true;
      let loaded = 0, failed = 0;
      base.on('loading', () => { loaded = 0; failed = 0; });
      base.on('tileload', () => { loaded++; });
      base.on('tileerror', () => { failed++; });
      base.on('load', () => {
        if (activeBase !== base) return;
        if (failed > 0 && !loaded && useTomTom) {
          // Some keys permit routing but lack Map Display access.
          queueMicrotask(() => {
            if (activeBase === base) { fallback = true; loadTiles(); }
          });
          return;
        }
        message.textContent = 'Kartfliser kunne ikke lastes.';
        notice.hidden = !failed;
      });
      base.addTo(map);
    }

    // Fit the line in the exposed map beside/beyond the floating sheet.
    function padding() {
      const rect = container.getBoundingClientRect();
      const panel = document.querySelector('#plannerSheet')?.getBoundingClientRect();
      let left = 24, bottom = 24;
      if (panel?.width && panel.right > rect.left && panel.top < rect.bottom) {
        if (panel.right < rect.left + rect.width * 0.72) left = Math.max(left, panel.right - rect.left + 18);
        else bottom = Math.max(bottom, rect.bottom - panel.top + 18);
      }
      const top = Math.min(88, rect.height * 0.2);
      return {paddingTopLeft: [Math.min(left, rect.width * 0.65), top],
        paddingBottomRight: [34, Math.min(bottom, Math.max(24, rect.height - top - 100))]};
    }
    function centerOn(point, zoom) {
      const {paddingTopLeft: a, paddingBottomRight: b} = padding();
      const center = map.project(point, zoom).subtract([(a[0] - b[0]) / 2, (a[1] - b[1]) / 2]);
      map.setView(map.unproject(center, zoom), zoom, {animate: false});
    }

    function getCenter() {
      const {paddingTopLeft: a, paddingBottomRight: b} = padding();
      const offset = [(a[0] - b[0]) / 2, (a[1] - b[1]) / 2];
      const point = map.containerPointToLatLng(map.getSize().divideBy(2).add(offset));
      return {lat: point.lat, lon: point.wrap().lng};
    }

    function fit() {
      if (!routeLine) return;
      fitting = true;
      try { map.fitBounds(routeLine.getBounds(), {...padding(), maxZoom: 16, animate: false}); }
      finally { fitting = false; }
      framed = 'route';
    }
    function setRoute(points, {fit: shouldFit = true} = {}) {
      if (framed === 'route') framed = null;
      routeLayer.clearLayers();
      routeLine = null;
      const path = (points || []).map(coordinates).filter(Boolean);
      if (path.length < 2) return;
      L.polyline(path, {color: '#073c42', weight: 9, opacity: 0.9, interactive: false}).addTo(routeLayer);
      routeLine = L.polyline(path, {color: '#69f1bd', weight: 5, opacity: 1, interactive: false}).addTo(routeLayer);
      for (const [coord, label, type] of [[path[0], 'Start', 'start'], [path[path.length-1], 'Mål', 'goal']]) {
        const icon = L.divIcon({className: 'drive-route-marker ' + type, iconSize: [18,18]});
        L.marker(coord, {icon, title: label, alt: label, interactive: false, keyboard: false}).addTo(routeLayer);
      }
      if (shouldFit) fit();
    }
    function setStations(stations) {
      stationsLayer.clearLayers();
      const icon = L.divIcon({className: 'drive-charger-marker', html: bolt, iconSize: [30,30]});
      for (const station of stations || []) {
        const coord = coordinates(station.position);
        if (!coord) continue;
        const title = station.poi?.name || 'Ladestasjon';
        const popup = document.createElement('div');
        const name = document.createElement('strong');
        name.textContent = title;
        popup.append(name);
        if (station.address?.freeformAddress) {
          const address = document.createElement('div');
          address.textContent = station.address.freeformAddress;
          popup.append(address);
        }
        L.marker(coord, {icon, title, alt: title}).bindPopup(popup, {maxWidth: 245}).addTo(stationsLayer);
      }
    }
    function setPosition(location, {center = false} = {}) {
      const coord = coordinates(location);
      if (!coord) return;
      if (positionMarker) positionMarker.setLatLng(coord);
      else {
        const icon = L.divIcon({className: 'drive-location-marker', iconSize: [20,20]});
        positionMarker = L.marker(coord, {icon, title: 'Din posisjon', alt: 'Din posisjon', zIndexOffset: 900,
          keyboard: false, interactive: false}).addTo(map);
      }
      if (center) { centerOn(coord, 15); framed = 'position'; }
    }

    function setStationsVisible(visible) {
      if (visible) stationsLayer.addTo(map);
      else map.removeLayer(stationsLayer);
      return map.hasLayer(stationsLayer);
    }

    map.on('dragstart zoomstart', () => { if (!fitting) framed = null; });
    map.on('keydown', e => { if (e.originalEvent.key.startsWith('Arrow')) framed = null; });
    // Fit the new exposed area once after rotation. Keep manual pan/zoom intact.
    map.on('resize', ({oldSize, newSize}) => {
      if ((oldSize.x > oldSize.y) === (newSize.x > newSize.y)) return;
      requestAnimationFrame(() => {
        if (framed === 'route') fit();
        else if (framed === 'position' || framed === 'initial') {
          centerOn(framed === 'position' ? positionMarker.getLatLng() : initialCenter, map.getZoom());
        }
      });
    });

    centerOn(initialCenter, 14);
    framed = 'initial';
    loadTiles();
    return {
      setRoute, setStations, setStationsVisible, setPosition, fit, getCenter,
      zoom(delta) { map.setZoom(map.getZoom() + delta); },
      resize() { map.invalidateSize({pan: false}); },
      setKey(value) {
        const next = String(value || '').trim();
        if (next === key) return;
        key = next; fallback = false; loadTiles();
      },
      toggleStations() {
        return setStationsVisible(!map.hasLayer(stationsLayer));
      },
      toggleTheme() {
        theme = theme === 'night' ? 'day' : 'night';
        container.dataset.mapTheme = theme;
        try { localStorage.setItem('mg4-ladeplan.map-theme', theme); } catch {}
        if (key && !fallback) loadTiles();
        return theme;
      }
    };
  }
  return {mount};
})();
