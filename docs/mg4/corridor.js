const Corridor = (() => {
  // The along-route service returns at most 20 POIs per request.
  const sectionLength = 90000;
  const maxSections = 12;
  const maxPoints = 1000;

  function sections(routePoints, distance) {
    const points = routePoints.map(p => ({lat: p.latitude, lon: p.longitude}));
    if (points.length < 2) throw Error('Ruten mangler punkter for ladesøk.');
    const offsets = [0];
    for (let i = 1; i < points.length; i++) {
      offsets.push(offsets[i - 1] + distance(points[i - 1], points[i]));
    }
    const total = offsets[offsets.length - 1];
    const target = Math.max(sectionLength, total / maxSections);
    const parts = [];
    let start = 0;
    for (let i = 1; i < points.length; i++) {
      if (i < points.length - 1 && offsets[i] - offsets[start] < target) continue;
      const part = points.slice(start, i + 1);
      const stride = Math.ceil((part.length - 1) / (maxPoints - 1));
      parts.push({
        offset: offsets[start],
        points: part.filter((_, index) => index % stride === 0 || index === part.length - 1)
      });
      // Adjacent requests share the boundary point.
      start = i;
    }
    return parts;
  }

  async function search(api,params,body) {
    try {
      return await api('search/2/searchAlongRoute/.json',params,body);
    } catch(error) {
      if(!/\b(400|404)\b/.test(error.message)) throw error;
      const query=params.categorySet===7314?'hotel':'charging%20station';
      return api('search/2/searchAlongRoute/'+query+'.json',params,body);
    }
  }

  async function stations(api, routePoints) {
    const core = typeof Lade === 'undefined' ? require('./core.js') : Lade;
    const parts = sections(routePoints, core.distance);
    const byId = new Map();
    let failedSections = 0, firstError;
    const params = {
      categorySet: 7309, connectorSet: core.ccs, detourOffset: true,
      spreadingMode: 'plan', maxDetourTime: 600, limit: 20
    };
    // Sequential requests avoid a burst of searches with the driver's personal key.
    for (const part of parts) {
      try {
        const body = {route: {points: part.points}};
        const response = await search(api,params,body);
        if (!Array.isArray(response.results)) throw Error('TomTom returnerte et ukjent svar for ladestopp.');
        for (const poi of response.results) {
          if (!poi.poi?.name || !Number.isFinite(poi.position?.lat) || !Number.isFinite(poi.position?.lon)) continue;
          const key = poi.id || [poi.position.lat, poi.position.lon, poi.poi.name].join('/');
          const offset = Number.isFinite(poi.detourOffset) ? part.offset + poi.detourOffset : null;
          const priorOffset = byId.get(key)?.detourOffset;
          if (!byId.has(key) || (offset !== null && (priorOffset == null || offset < priorOffset))) {
            byId.set(key, {...poi, detourOffset: offset});
          }
        }
      } catch (error) {
        if (!firstError) firstError = error;
        failedSections++;
        if (/\b(401|403|429)\b/.test(error.message)) {
          failedSections += parts.length - parts.indexOf(part) - 1;
          break;
        }
      }
    }
    if (failedSections === parts.length) throw firstError;
    return {stations: [...byId.values()], failedSections, totalSections: parts.length};
  }
  return {stations,search};
})();
if (typeof module !== 'undefined') module.exports = Corridor;
