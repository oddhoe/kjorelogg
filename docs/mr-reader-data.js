import {countyViewRows} from './mr-county-view.js';

export const readerStatusLabels = {
  done: 'Ferdig', partial: 'Delvis kjørt', skipped: 'Kjøres ikke',
  recorded: 'Kjøring registrert', none: 'Ingen kjøring registrert'
};
const statusByLabel = new Map(Object.entries(readerStatusLabels).map(([code, text]) => [text, code]));

function deletedKeys(snapshot) {
  const removed = new Set();
  const state = snapshot?.state;
  for (const value of [snapshot?.deletedGeomKeys, snapshot?.deletedGeom, snapshot?.deletions?.geom,
    snapshot?.deletions?.geomCache, state?.deletedGeom, state?.deletedGeomKeys]) {
    const entries = Array.isArray(value) ? value : Object.keys(value || {}).filter(key => value[key]);
    for (const key of entries) if (typeof key === 'string') removed.add(key);
  }
  return removed;
}

function validPosition(lon, lat) {
  // Same coordinate envelope as the driver's NVDB geometry validation (isVLL).
  return Number.isFinite(lon) && lon >= 3 && lon <= 32 && Number.isFinite(lat) && lat >= 57 && lat <= 72;
}

function savedRoadLines(road) {
  const parts = Array.isArray(road) ? road : road?.parts;
  const lines = [];
  if (!Array.isArray(parts)) return lines;
  for (const part of parts) {
    if (!Array.isArray(part)) continue;
    let start = 0;
    for (let i = 0; i <= part.length; i++) {
      const point = part[i];
      if (Array.isArray(point) && validPosition(point[0], point[1])) continue;
      if (i - start >= 2) lines.push(start === 0 && i === part.length ? part : part.slice(start, i));
      start = i + 1;
    }
  }
  return lines;
}

function trackDetails(track, sampleFixes) {
  let first = 0, last = 0;
  const fixes = [];
  for (const dir of ['fwd', 'rev']) {
    const samples = track?.[dir];
    if (!Array.isArray(samples)) continue;
    // Reserve an extra place for the last genuine fix. Never draw a connection across a GPS gap.
    const bucketSize = Math.max(1, Math.ceil(samples.length / 63));
    let lastBucket = -1, lastLon, lastLat, lastKept = -1, lastValid = -1;
    for (let i = 0; i < samples.length; i++) {
      const point = samples[i], compact = Array.isArray(point);
      const ts = compact ? point[0] : point?.ts;
      if (!Number.isFinite(ts) || ts <= 0 || ts > 8.64e15) continue;
      if (first === 0 || ts < first) first = ts;
      if (ts > last) last = ts;
      if (!sampleFixes || (compact ? point[3] & 3 : point?.syn || point?.dr)) continue;
      const lat = compact ? point[1] : point.lat, lon = compact ? point[2] : point.lon;
      if (!validPosition(lon, lat)) continue;
      lastValid = i; lastLon = lon; lastLat = lat;
      const bucket = Math.floor(i / bucketSize);
      if (bucket === lastBucket) continue;
      fixes.push([[lon, lat]]);
      lastBucket = bucket; lastKept = i;
    }
    if (lastValid !== lastKept) fixes.push([[lastLon, lastLat]]);
  }
  return {first, last, fixes};
}

export function buildReaderOverview(snapshot) {
  const removed = deletedKeys(snapshot);
  // Older exports used several tombstone fields and sometimes stored the set as an object.
  const source = {...snapshot, deletedGeomKeys: [...removed], state: {...snapshot?.state, deletedGeom: []}};
  const rows = [], counts = {done: 0, partial: 0, skipped: 0, recorded: 0, none: 0};
  let mapped = 0, points = 0;
  for (const row of countyViewRows(source)) {
    const road = snapshot.geomCache?.[row.key];
    if (row.key.startsWith('ASPHALT::') || (road?.retiredFromNetwork && !row.registered)) continue;
    const lines = savedRoadLines(road);
    const details = trackDetails(snapshot.routeLog?.[row.key], lines.length === 0);
    row.geometrySource = lines.length ? 'road' : details.fixes.length ? 'gps' : null;
    row.lines = lines.length ? lines : details.fixes;
    row.lengthKm = Number.isFinite(road?.len) && road.len > 0 ? road.len : null;
    row.statusCode = statusByLabel.get(row.status);
    const direction = snapshot.directionState?.[row.key];
    row.directions = [direction?.fwd && 'R1', direction?.rev && 'R2'].filter(Boolean).join(' og ');
    row.first = details.first;
    row.last = details.last;
    points += row.points;
    if (row.geometrySource) mapped++;
    counts[row.statusCode]++;
    rows.push(row);
  }
  const date = snapshot.exportedAt;
  const exportedAt = typeof date === 'string' && Number.isFinite(Date.parse(date)) ? date : null;
  return {rows, counts, mapped, points, exportedAt};
}
