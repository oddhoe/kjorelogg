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

  function mount(container, {key = '', stationActions} = {}) {
    const map = L.map(container, {
      zoomControl: false, attributionControl: false, minZoom: 2, maxZoom: 19,
      worldCopyJump: true, zoomSnap: 0.5
    });
    container.classList.add('drive-map');
    const futureLayer = L.layerGroup().addTo(map);
    const routeLayer = L.layerGroup().addTo(map);
    const stationsLayer = L.layerGroup().addTo(map);
    const endpointsLayer = L.layerGroup().addTo(map);
    const alternativesLayer = L.layerGroup();
    let showingOptions = false, stationsVisible = true, optionsBounds;
    let destination = null;
    let routeLine, positionMarker, activeBase, fallback = false, theme = 'night';
    let framed = null, fitting = false, driving = false, following = false;
    let resumeTimer = null, driveFixTime = null, driveZoom = 16;
    let futureBounds = L.latLngBounds([]), fullFrame = true;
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
      if (driving) {
        const panels = ['driveInstruction','driveReadings','driveArrival']
          .map(id => document.getElementById(id)?.getBoundingClientRect()).filter(r => r?.width && r.height);
        if (rect.width > rect.height && panels.length) {
          const right = Math.max(...panels.map(r => r.right));
          return {paddingTopLeft: [Math.min(rect.width * .58, right - rect.left + 12), 44],
            paddingBottomRight: [42, 36]};
        }
        const top = Math.max(30, ...panels.filter(r => r.top < rect.top + rect.height * .5)
          .map(r => r.bottom - rect.top + 10));
        const bottom = Math.max(40, ...panels.filter(r => r.top >= rect.top + rect.height * .5)
          .map(r => rect.bottom - r.top + 10));
        return {paddingTopLeft: [24, Math.min(top, rect.height * .37)],
          paddingBottomRight: [34, Math.min(bottom, rect.height * .4)]};
      }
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
      fitting = true;
      try { map.setView(map.unproject(center, zoom), zoom, {animate: false}); }
      finally { fitting = false; }
    }

    function getCenter() {
      const {paddingTopLeft: a, paddingBottomRight: b} = padding();
      const offset = [(a[0] - b[0]) / 2, (a[1] - b[1]) / 2];
      const point = map.containerPointToLatLng(map.getSize().divideBy(2).add(offset));
      return {lat: point.lat, lon: point.wrap().lng};
    }

    function fit(whole = fullFrame) {
      fullFrame = whole;
      if (!routeLine) return;
      const bounds = L.latLngBounds(routeLine.getLatLngs());
      if (whole && futureBounds.isValid()) bounds.extend(futureBounds);
      fitting = true;
      try { map.fitBounds(bounds, {...padding(), maxZoom: 16, animate: false}); }
      finally { fitting = false; }
      framed = 'route';
    }
    function setFuturePaths(paths) {
      futureLayer.clearLayers();
      futureBounds = L.latLngBounds([]);
      for (const points of paths) {
        const path = points.map(coordinates).filter(Boolean);
        if (path.length < 2) continue;
        const line = L.polyline(path, {className: 'future-road', color: '#aeb5bd',
          weight: 5, opacity: .88, interactive: false}).addTo(futureLayer);
        line.bringToBack();
        futureBounds.extend(line.getBounds());
      }
      if (framed === 'route' && fullFrame && !driving) fit(true);
    }
    function drawEndpoints() {
      endpointsLayer.clearLayers();
      if (!routeLine) return;
      const path = routeLine.getLatLngs();
      function add(coord, name, type, caption) {
        const icon = L.divIcon({className: 'drive-route-marker ' + type, iconSize: [18,18]});
        const marker = L.marker(coord, {icon, title:name, alt:name, interactive:false, keyboard:false})
          .addTo(endpointsLayer);
        if (caption) marker.bindTooltip(caption, {permanent:true,direction:'top',offset:[0,-10],className:'route-soc'});
      }
      const percent = soc => Number.isFinite(soc) && soc >= 0 && soc <= 100 ? Math.round(soc) + ' %' : '';
      if(!destination?.turn || map.distance(path[0],coordinates(destination.position))>50)
        add(path[0], 'Start', 'start', percent(destination?.originSoc));
      const last = path[path.length - 1];
      const displayed=new Set();
      for(const visit of destination?.visits || []){
        const coord=coordinates(visit), key=coord?.join(',');
        if(!coord || displayed.has(key))continue;
        displayed.add(key);
        const marker=L.marker(coord,{title:'Besøksstopp · '+visit.label,alt:visit.label,keyboard:false,
          icon:L.divIcon({className:'drive-route-marker visit',iconSize:[18,18]})}).addTo(endpointsLayer);
        const caption=document.createElement('span');caption.textContent=visit.label;
        marker.bindTooltip(caption,{direction:'top'});
      }
      const turn = coordinates(destination?.turn);
      if(turn)add(turn,'Vendepunkt · '+destination.turn.label,'goal','Vendepunkt · '+percent(destination.turn.soc));
      const goal = coordinates(destination?.position);
      if (goal) {
        add(goal, destination.name || 'Reisemål', 'destination', percent(destination.arrivalSoc));
        if (map.distance(goal, last) > 50 && (!turn || map.distance(turn,last)>50)) add(last,'Etappemål','goal');
      } else add(last,'Etappemål','goal');
    }
    function setDestination(end) {
      destination = end || null;
      drawEndpoints();
    }
    function setRoute(points, {fit: shouldFit = true, whole = true} = {}) {
      if (framed === 'route') framed = null;
      routeLayer.clearLayers();
      endpointsLayer.clearLayers();
      routeLine = null;
      const path = (points || []).map(coordinates).filter(Boolean);
      if (path.length < 2) return;
      L.polyline(path, {className:'active-road-border', color: '#afdcff',
        weight: 9, opacity: .94, interactive: false}).addTo(routeLayer);
      routeLine = L.polyline(path, {className:'active-road', color: '#2079ef',
        weight: 5, opacity: 1, interactive: false}).addTo(routeLayer);
      drawEndpoints();
      if (shouldFit) fit(whole);
    }
    function setStations(stations, plannedStops = []) {
      stationsLayer.clearLayers();
      const seen = new Set();
      function add(station, leg) {
        const coord = coordinates(station?.position);
        if (!coord) return;
        const id = station.id || coord.join(',');
        if (seen.has(id)) return;
        seen.add(id);
        const name = station.poi?.name || 'Ladestasjon';
        const popup = document.createElement('div');
        const heading = document.createElement('strong');
        heading.textContent = name;
        popup.append(heading);
        const notes = [];
        let minutes = '';
        if (leg) {
          notes.push('Planlagt ladestopp');
          if (Number.isFinite(leg.arrivalSoc)) notes.push(Math.round(leg.arrivalSoc) + ' % ved ankomst');
          if (Number.isFinite(leg.chargeMinutes) && leg.chargeMinutes > 0) {
            minutes = 'ca. ' + Math.ceil(leg.chargeMinutes) + ' min';
            notes.push('Anslått ladetid ' + minutes);
          }
        }
        if (station.address?.freeformAddress) notes.push(station.address.freeformAddress);
        for (const note of notes) {
          const text = document.createElement('div');
          text.textContent = note;
          popup.append(text);
        }
        const label = leg ? 'Planlagt ladestopp · ' + name : name;
        const icon = L.divIcon({className: 'drive-charger-marker ' + (leg ? 'planned' : 'optional'),
          html: bolt, iconSize: leg ? [32,32] : [24,24]});
        const marker = L.marker(coord, {icon, title: label, alt: label, zIndexOffset: leg ? 400 : 0})
          .bindPopup(source=>{
            const {paddingTopLeft,paddingBottomRight}=padding();
            Object.assign(source.getPopup().options,{autoPanPaddingTopLeft:paddingTopLeft,autoPanPaddingBottomRight:paddingBottomRight});
            // Construct buttons on opening so they belong to the selected station.
            if(!popup.querySelector('.station-actions'))popup.append(stationActions(station));
            return popup;
          }, {maxWidth: 255}).addTo(stationsLayer);
        if (minutes) marker.bindTooltip(minutes, {permanent: true, direction:'right', offset:[11,0], className:'charge-duration'});
      }
      for (const leg of plannedStops) add(leg.station, leg);
      for (const station of stations || []) add(station, null);
    }
    function fitAlternatives() {
      if(!optionsBounds?.isValid()) return;
      fitting=true;
      try {map.fitBounds(optionsBounds,{...padding(),maxZoom:16,animate:false});}
      finally{fitting=false;}
      framed='alternatives';
    }
    function previewAlternatives(routes, selected = 0) {
      const primaryLayers=[futureLayer,routeLayer,endpointsLayer];
      alternativesLayer.clearLayers();
      if(!routes.length){
        if(showingOptions){
          showingOptions=false;optionsBounds=null;
          map.removeLayer(alternativesLayer);
          primaryLayers.forEach(layer=>layer.addTo(map));
          if(stationsVisible)stationsLayer.addTo(map);
          if(!driving)fit();
        }
        return;
      }
      showingOptions=true;
      [...primaryLayers,stationsLayer].forEach(layer=>map.removeLayer(layer));
      alternativesLayer.addTo(map);
      const bounds=L.latLngBounds([]);
      const order=routes.map((_,i)=>i).filter(i=>i!==selected).concat(selected);
      for(const i of order){
        const path=routes[i].legs.flatMap(l=>l.points).map(coordinates).filter(Boolean);
        if(path.length<2)continue;
        const active=i===selected;
        const line=L.polyline(path,{color:active?'#1887ff':'#dc96fa',weight:active?6:4,
          dashArray:active?null:'9 6',opacity:active?1:.85,interactive:false,
          className:active?'selected-alternative':'other-alternative'}).addTo(alternativesLayer);
        bounds.extend(line.getBounds());
        const point=path[Math.round((path.length-1)*(.36 + (i%3)*.13))];
        const delta=Math.round((routes[i].summary.travelTimeInSeconds-routes[0].summary.travelTimeInSeconds)/60);
        const title=i?'Alt. '+i+(delta?' · '+(delta>0?'+':'')+delta+' min':''):'Hovedrute';
        L.tooltip({permanent:true,direction:'top',className:'route-option-caption'})
          .setLatLng(point).setContent(title).addTo(alternativesLayer);
      }
      optionsBounds=bounds;
      fitAlternatives();
    }
    function followCar() {
      if (!driving) return;
      clearTimeout(resumeTimer);
      following = true;
      const age = Date.now() - driveFixTime;
      if (!positionMarker || driveFixTime === null || age < 0 || age > 15000 || document.hidden) return;
      centerOn(positionMarker.getLatLng(), driveZoom);
      framed = 'position';
    }
    function setDriving(on) {
      if (driving === Boolean(on)) return;
      clearTimeout(resumeTimer);
      driving = Boolean(on);
      following = driving;
      driveFixTime = null;
      driveZoom = 16;
      framed = null;
      if (driving) requestAnimationFrame(placeDriveCredits);
      else fit(true);
    }
    function setPosition(location, {center = false} = {}) {
      const coord = coordinates(location);
      if (!coord || (driving && !Number.isFinite(location.timestamp))) return;
      if (driving) driveFixTime = location.timestamp;
      if (positionMarker) positionMarker.setLatLng(coord);
      else {
        const icon = L.divIcon({className: 'drive-location-marker', iconSize: [22,22], html: '<i></i>'});
        positionMarker = L.marker(coord, {icon, title: 'Din posisjon', alt: 'Din posisjon', zIndexOffset: 900,
          keyboard: false, interactive: false}).addTo(map);
      }
      const marker = positionMarker.getElement();
      marker.title = typeof location.source === 'string' && location.source.trim()
        ? 'Posisjon · ' + location.source : 'Din posisjon';
      const heading = Number.isFinite(location.heading) && location.heading >= 0 && location.heading < 360;
      marker.classList.toggle('oriented', heading);
      if (heading) marker.style.setProperty('--bearing', location.heading + 'deg');
      if (driving) {
        if (following || center) followCar();
      } else if (center) {
        centerOn(coord, 15);
        framed = 'position';
      }
    }

    function setStationsVisible(visible) {
      stationsVisible = Boolean(visible);
      if (visible && !showingOptions) stationsLayer.addTo(map);
      else map.removeLayer(stationsLayer);
      return map.hasLayer(stationsLayer);
    }

    function placeDriveCredits() {
      if (!driving) return;
      const rect = container.getBoundingClientRect();
      const readings = document.getElementById('driveReadings')?.getBoundingClientRect();
      const landscape = rect.width > rect.height && rect.width >= 550;
      const top = landscape ? 16 : Math.max(24, (readings?.bottom || 0) - rect.top + 5);
      container.style.setProperty('--drive-credit-top', top + 'px');
    }
    if (typeof ResizeObserver !== 'undefined') {
      const readings = document.querySelector('.drive-top');
      if (readings) new ResizeObserver(placeDriveCredits).observe(readings);
    }
    // Let the driver inspect the map briefly. Programmatic camera updates also emit
    // Leaflet movement events and must never be mistaken for a gesture.
    map.on('movestart', () => {
      if (fitting) return;
      framed = null;
      if (driving) {
        following = false;
        clearTimeout(resumeTimer);
      }
    });
    map.on('moveend', () => {
      if (!driving || fitting || following) return;
      driveZoom = map.getZoom();
      clearTimeout(resumeTimer);
      resumeTimer = setTimeout(followCar, 5000);
    });
    // Fit the new exposed area once after rotation. Keep manual pan/zoom intact.
    map.on('resize', ({oldSize, newSize}) => {
      if ((oldSize.x > oldSize.y) === (newSize.x > newSize.y)) return;
      requestAnimationFrame(() => {
        if (driving) { if (following) followCar(); return; }
        if (framed === 'route') fit();
        else if (framed === 'alternatives') fitAlternatives();
        else if (framed === 'position' || framed === 'initial') {
          centerOn(framed === 'position' ? positionMarker.getLatLng() : initialCenter, map.getZoom());
        }
      });
    });

    centerOn(initialCenter, 14);
    framed = 'initial';
    loadTiles();
    return {
      setRoute, setFuturePaths, setDestination, setStations, setStationsVisible, setPosition, setDriving, followCar, previewAlternatives, fit, getCenter,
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
