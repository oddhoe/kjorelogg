// Colours describe the saved status for a road section.
export const readerMapColors = {
  done: '#177647', partial: '#a24b07', skipped: '#695285', recorded: '#1467aa', none: '#596570'
};

function indexRoad(row) {
  const lines = [], points = [];
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  for (const line of row.lines) {
    if (!line.length) continue;
    if (line.length === 1) points.push(line[0]);
    else lines.push(line);
    for (const [lon, lat] of line) {
      west = Math.min(west, lon);
      east = Math.max(east, lon);
      south = Math.min(south, lat);
      north = Math.max(north, lat);
    }
  }
  return { row, lines, points, west, south, east, north };
}

// Work in roughly half-pixel steps. The stored coordinates and ends of every part stay intact.
function displayLines(road, zoom) {
  const lonStep = 180 / (256 * 2 ** zoom);
  const latStep = lonStep * Math.cos(Math.max(Math.abs(road.north), Math.abs(road.south)) * Math.PI / 180);
  return road.lines.map(line => {
    let prev = line[0];
    const result = [[prev[1], prev[0]]];
    for (let i = 1; i < line.length - 1; i++) {
      const point = line[i];
      if (Math.abs(point[0] - prev[0]) < lonStep && Math.abs(point[1] - prev[1]) < latStep) continue;
      result.push([point[1], point[0]]);
      prev = point;
    }
    const end = line[line.length - 1];
    result.push([end[1], end[0]]);
    return result;
  });
}

export function createReaderMap(container, {onSelect = () => {}, onStatus = () => {}} = {}) {
  const L = globalThis.L;
  if (!L?.map) {
    onStatus('Kartbiblioteket kunne ikke lastes. Vegene vises i listen.');
    const noop = () => {};
    return {setRows: noop, fit: noop, select: noop, resize: noop, destroy: noop};
  }
  const pilot = globalThis.KJORELOGG_PILOT;
  const map = L.map(container, {center: pilot?.center || [62.7, 7.35], zoom: pilot ? 5 : 7, maxZoom: 19,
    preferCanvas: true, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false});
  const renderer = L.canvas({padding: .15, tolerance: 7});
  const layers = L.layerGroup().addTo(map);
  const geometryCache = new WeakMap();
  const roads = new Map(), visible = new Map();
  const canvas = L.DomUtil.create('canvas', 'leaflet-layer', map.getPane('overlayPane'));
  canvas.style.pointerEvents = 'none';
  canvas.style.zIndex = 101;
  canvas.setAttribute('aria-hidden', 'true');
  let activeKey = null, frame = 0, pointHits = [], tileError = false, needsFit = false;

  function status() {
    onStatus(!roads.size ? 'Ingen kartfestede strekninger i dette utvalget.' :
      tileError ? 'Bakgrunnskartet kunne ikke lastes fullstendig. Lagrede veger vises fortsatt.' : '');
  }

  const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, detectRetina: false, updateWhenIdle: true, updateWhenZooming: false,
    keepBuffer: 1, referrerPolicy: 'strict-origin',
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  });
  tiles.on('loading', () => { if (tileError) { tileError = false; status(); } });
  tiles.on('tileerror', () => { if (!tileError) { tileError = true; status(); } });
  tiles.addTo(map);

  function style(road) {
    return {color: readerMapColors[road.row.statusCode] || readerMapColors.none,
      weight: road.row.key === activeKey ? 7 : 4, opacity: .95,
      dashArray: road.row.statusCode === 'skipped' ? '6 5' : null};
  }

  function popup(road, position) {
    const content = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = road.row.title;
    const detail = document.createElement('p');
    detail.textContent = road.row.status;
    content.append(title, detail);
    if (road.row.geometrySource === 'gps') {
      const source = document.createElement('small');
      source.textContent = 'Vist fra lagrede GPS-punkter';
      content.append(source);
    }
    L.popup({autoPan: false}).setLatLng(position).setContent(content).openOn(map);
  }

  function setActive(key) {
    const previous = activeKey;
    activeKey = key;
    if (visible.has(previous)) visible.get(previous).layer.setStyle(style(roads.get(previous)));
    if (visible.has(key)) visible.get(key).layer.setStyle(style(roads.get(key))).bringToFront();
    schedule();
  }

  function clicked(road, latlng) {
    setActive(road.row.key);
    popup(road, latlng);
    onSelect(road.row.key);
  }

  function paint() {
    frame = 0;
    if (!container.clientWidth || !container.clientHeight) return;
    const bounds = map.getBounds(), padded = bounds.pad(.15), zoom = map.getZoom(), size = map.getSize();
    const scale = Math.min(globalThis.devicePixelRatio || 1, 2);
    const w = Math.round(size.x * scale), h = Math.round(size.y * scale);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w; canvas.height = h;
      canvas.style.width = size.x + 'px'; canvas.style.height = size.y + 'px';
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, size.x, size.y);
    L.DomUtil.setPosition(canvas, map.containerPointToLayerPoint([0, 0]));
    pointHits = [];
    const occupied = new Set(), columns = Math.ceil(size.x / 4) + 1;
    for (const [key, road] of roads) {
      const inView = road.west <= padded.getEast() && road.east >= padded.getWest() &&
        road.north >= padded.getSouth() && road.south <= padded.getNorth();
      const record = visible.get(key);
      if (!inView) {
        if (record) { layers.removeLayer(record.layer); visible.delete(key); }
        continue;
      }
      if (road.lines.length && (!record || record.zoom !== zoom)) {
        const paths = displayLines(road, zoom);
        if (record) {
          record.layer.setLatLngs(paths);
          record.zoom = zoom;
        } else {
          const layer = L.polyline(paths, {...style(road), renderer, bubblingMouseEvents: false}).addTo(layers);
          layer.on('click', event => clicked(road, event.latlng));
          visible.set(key, {layer, zoom});
        }
      }
      if (!road.points.length) continue;
      // Isolated observations stay points. They share a single canvas even when there are thousands.
      ctx.fillStyle = readerMapColors[road.row.statusCode] || readerMapColors.none;
      ctx.beginPath();
      const radius = key === activeKey ? 5 : 3;
      for (const [lon, lat] of road.points) {
        if (lon < bounds.getWest() || lon > bounds.getEast() || lat < bounds.getSouth() || lat > bounds.getNorth()) continue;
        const {x, y} = map.latLngToContainerPoint([lat, lon]);
        const cell = Math.floor(y / 4) * columns + Math.floor(x / 4);
        if (occupied.has(cell) && key !== activeKey) continue;
        occupied.add(cell);
        ctx.moveTo(x + radius, y);
        ctx.arc(x, y, radius, 0, 2 * Math.PI);
        pointHits.push({x, y, lat, lon, road});
      }
      ctx.fill();
    }
    visible.get(activeKey)?.layer.bringToFront();
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(paint);
  }
  map.on('moveend resize', schedule);
  map.on('click', event => {
    let hit, distance = 11 ** 2;
    for (const p of pointHits) {
      const d = (event.containerPoint.x - p.x) ** 2 + (event.containerPoint.y - p.y) ** 2;
      if (d <= distance) { hit = p; distance = d; }
    }
    if (hit) clicked(hit.road, [hit.lat, hit.lon]);
  });

  function fit() {
    if (!roads.size) return;
    needsFit = !container.clientWidth || !container.clientHeight;
    if (needsFit) return;
    const bounds = L.latLngBounds([]);
    for (const road of roads.values()) {
      bounds.extend([road.south, road.west]);
      bounds.extend([road.north, road.east]);
    }
    map.fitBounds(bounds, {padding: [16, 16], maxZoom: 15, animate: false});
  }

  return {
    setRows(rows) {
      layers.clearLayers(); visible.clear(); roads.clear();
      activeKey = null; pointHits = []; map.closePopup();
      for (const row of rows) {
        if (!row.lines?.length) continue;
        let road = geometryCache.get(row);
        if (!road) { road = indexRoad(row); geometryCache.set(row, road); }
        if (Number.isFinite(road.west)) roads.set(row.key, road);
      }
      fit(); schedule(); status();
    },
    fit,
    select(key) {
      const road = roads.get(key);
      if (!road) return false;
      map.invalidateSize({pan: false});
      map.fitBounds([[road.south, road.west], [road.north, road.east]], {padding: [24, 24], maxZoom: 16, animate: false});
      setActive(key);
      // Anchor the popup to an observed position, including on roads made of disconnected parts.
      const line = road.lines[0];
      const point = line ? line[Math.floor(line.length / 2)] : road.points[0];
      popup(road, [point[1], point[0]]);
      return true;
    },
    resize() { map.invalidateSize({pan: false}); if (needsFit) fit(); schedule(); },
    destroy() { map.remove(); if (frame) cancelAnimationFrame(frame); }
  };
}
