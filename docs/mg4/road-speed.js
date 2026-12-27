'use strict';

// Adapted from oddhoe/kjorelogg docs/speed.html (f61da3e). One in-memory
// resolver for WebKit, CarPlay and the standalone GPS display. No trip log.
const RoadSpeed = (() => {
  const host = 'https://nvdbapiles.atlas.vegvesen.no';
  const roadsPath = '/vegnett/api/v4/veglenkesekvenser/segmentert';
  const limitsPath = '/vegobjekter/api/v4/vegobjekter/105';
  const ttl = 15 * 60000, radius = 1000, scale = 111320;
  const east = lat => scale * Math.cos(lat * Math.PI / 180);
  const distance = (a,b) => Math.hypot((a.lat-b.lat)*scale,(a.lon-b.lon)*east(a.lat));
  const common = values => values.length && values.every(v => v === values[0]) ? values[0] : null;
  const inBounds = ({lat,lon}) => lat >= 57.7 && lat <= 71.4 && lon >= 4 && lon <= 31.5;

  function interval(s) {
    const ref = s?.vegsystemreferanse;
    const traffic = ref?.sideanlegg?.trafikantgruppe ?? ref?.kryssystem?.trafikantgruppe ?? ref?.strekning?.trafikantgruppe;
    if ((traffic && traffic !== 'K') || (ref?.vegsystem?.fase && ref.vegsystem.fase !== 'V')
        || s?.superstedfesting || ['Kjørebane','Kjørefelt'].includes(s?.topologinivå)) return null;
    const id = String(s?.veglenkesekvensid ?? ''), start = s?.startposisjon, end = s?.sluttposisjon;
    return id && Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end <= 1 && start < end
      ? {id,start,end} : null;
  }

  function speedValue(value) {
    if (value && typeof value === 'object') {
      return speedValue(value.verdi ?? value.value ?? value.navn ?? value.kortnavn ?? value.tekst);
    }
    const m = String(value ?? '').trim().match(/^(0?5|[1-9]0|100|110)(?:\s*km\/[ht])?$/i);
    return m ? Number(m[1]) : null;
  }

  function indexLimits(objects) {
    const byLink = new Map();
    for (const object of objects) {
      const prop = object.egenskaper?.find(p => Number(p.id ?? p.egenskapstype?.id) === 2021);
      const kmh = speedValue(prop?.verdi ?? prop?.enum_verdi ?? prop?.enumVerdi ?? prop?.verdi_tekst);
      for (const segment of object.vegsegmenter || []) {
        const span = interval(segment);
        if (!span) continue;
        const locations = (object.lokasjon?.stedfestinger || []).filter(s =>
          String(s.veglenkesekvensid) === span.id && s.startposisjon <= span.start && s.sluttposisjon >= span.end);
        const lanes = segment.kjørefelt?.length ? segment.kjørefelt :
          locations.every(s => s.kjørefelt?.length) ? locations.flatMap(s => s.kjørefelt) : [];
        if (!byLink.has(span.id)) byLink.set(span.id,[]);
        byLink.get(span.id).push({...span,kmh,lanes:lanes.map(String)});
      }
    }
    return byLink;
  }

  function road(segment) {
    const span = interval(segment);
    const wkt = segment.geometri?.wkt;
    if (!span || !wkt) return null;
    if (!/^(?:MULTI)?LINESTRING\s*(?:ZM?|M)?\s*\(/i.test(wkt)) throw Error('Ukjent veggeometri');
    const edges = [];
    let length = 0, west = Infinity, south = Infinity, eastBound = -Infinity, north = -Infinity;
    for (const part of wkt.matchAll(/\(([^()]+)\)/g)) {
      let previous;
      for (const item of part[1].split(',')) {
        const [x,y] = item.trim().split(/\s+/).map(Number);
        const point = x > 50 ? {lat:x,lon:y} : {lat:y,lon:x};
        if (!(point.lat >= 55 && point.lat <= 72 && point.lon >= 3 && point.lon <= 32)) throw Error('Ugyldig koordinat');
        west = Math.min(west,point.lon); eastBound = Math.max(eastBound,point.lon);
        south = Math.min(south,point.lat); north = Math.max(north,point.lat);
        if (previous) {
          const metres = distance(point,previous);
          if (metres) edges.push({a:previous,b:point,start:length,metres});
          length += metres;
        }
        previous = point;
      }
    }
    return length ? {...span,edges,length,west,south,eastBound,north,lanes:(segment.feltoversikt || []).map(String)} : null;
  }

  function match(point,heading,r,range) {
    const k = east(point.lat);
    if ((r.west-point.lon)*k > range || (point.lon-r.eastBound)*k > range ||
        (r.south-point.lat)*scale > range || (point.lat-r.north)*scale > range) return null;
    let best = null;
    for (const {a,b,start,metres} of r.edges) {
      const x = (b.lon-a.lon)*k, y = (b.lat-a.lat)*scale;
      const px = (point.lon-a.lon)*k, py = (point.lat-a.lat)*scale;
      const t = Math.max(0,Math.min(1,(px*x+py*y)/(x*x+y*y)));
      const dist = Math.hypot(px-t*x,py-t*y);
      if (dist > range) continue;
      const bearing = Math.atan2(x,y)*180/Math.PI;
      const delta = heading == null ? null : Math.abs((heading-bearing+540)%360-180);
      const angle = delta == null ? 0 : Math.min(delta,180-delta);
      const score = dist + Math.max(0,angle-15)*0.2;
      if (!best || score < best.score) {
        const position = r.start + (start+t*metres)/r.length*(r.end-r.start);
        best = {r,score,position,delta,angle};
      }
    }
    return best;
  }

  function limitFor({r,position,delta,angle},byLink) {
    if (angle > 45) return null;
    const limits = (byLink.get(r.id) || []).filter(l => l.start-1e-8 <= position && position <= l.end+1e-8);
    // Odd lanes follow the link. GPS cannot separate lanes in the same direction.
    const lanes = r.lanes.filter(code => {
      const m = code.match(/^(\d+)[A-Za-z]*$/);
      return !m || delta == null || Number(m[1])%2 === (delta < 90 ? 1 : 0);
    });
    if (r.lanes.length && !lanes.length) return null;
    if (!limits.some(l => l.lanes.length)) return common(limits.map(l => l.kmh));
    return common(lanes.map(code => common(limits.filter(l => !l.lanes.length || l.lanes.includes(code)).map(l => l.kmh))));
  }

  function resolve(area,point,heading,accuracy) {
    const matches = [];
    let best = Infinity;
    for (const r of area.roads) {
      const m = match(point,heading,r,Math.max(15,accuracy+10));
      if (m) { matches.push(m); best = Math.min(m.score,best); }
    }
    return common(matches.filter(m => m.score <= best+Math.max(3,accuracy)).map(m => limitFor(m,area.limits)));
  }

  async function rows(path,center,send,signal) {
    const x = radius/east(center.lat), y = radius/scale;
    let url = new URL(path,host);
    const query = {srid:4326, kartutsnitt:[center.lon-x,center.lat-y,center.lon+x,center.lat+y].join(','),
      trafikantgruppe:'K',detaljniva:'VT,VTKB',inkluderAntall:false,antall:1000};
    if (path === limitsPath) Object.assign(query,{inkluder:'egenskaper,vegsegmenter,lokasjon',inkludergeometri:'ingen'});
    url.search = new URLSearchParams(query).toString();
    const seen = new Set(), result = [];
    while (url) {
      if (url.origin !== host || url.pathname !== path || seen.has(url.href) || seen.size >= 12) throw Error('Ugyldig NVDB-side');
      seen.add(url.href);
      const response = await send(url.href,{signal,cache:'no-store',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',
        headers:{'X-Client':'oddhoe-mg4-ladeplan',Accept:'application/json'}});
      if (!response.ok) throw Object.assign(Error('NVDB utilgjengelig'),{status:response.status});
      const page = await response.json();
      if (!Array.isArray(page.objekter)) throw Error('Ugyldig NVDB-svar');
      result.push(...page.objekter);
      const next = page.metadata?.neste?.href;
      url = next && page.objekter.length ? new URL(next,url) : null;
    }
    return result;
  }

  function create({now=Date.now,send=(...args)=>fetch(...args)}={}) {
    let areas = [], pending = null, retryAt = 0;
    function find(point,margin) {
      return areas.find(a => distance(point,a.center) <= radius-margin);
    }
    function load(point) {
      // Only send a rounded map extent. Fetch one pair at a time, never a GPS trace.
      const center = {lat:Math.round(point.lat*1000)/1000,lon:Math.round(point.lon*1000)/1000};
      const controller = new AbortController();
      const timer = setTimeout(()=>controller.abort(),12000);
      const request = {center,controller};
      pending = request;
      Promise.all([roadsPath,limitsPath].map(path => rows(path,center,send,controller.signal)))
        .then(([segments,objects])=>{
          if (pending !== request) return;
          const area = {center,time:now(),roads:segments.map(road).filter(Boolean),limits:indexLimits(objects)};
          areas = [area,...areas].slice(0,10);
        }).catch(error=>{
          controller.abort();
          if (pending === request) retryAt = now() + (error.status === 429 ? 60000 : 15000);
        }).finally(()=>{
          clearTimeout(timer);
          if (pending === request) pending = null;
        });
    }
    function read(fix,route={}) {
      const time = now(), c = fix?.coords;
      const empty = {kmh:null,limit:null,source:'',speeding:false};
      if (!c || ![fix.timestamp,c.latitude,c.longitude,c.accuracy].every(Number.isFinite)
          || time < fix.timestamp || time-fix.timestamp >= 10000 || c.accuracy < 0 || c.accuracy > 25
          || Math.abs(c.latitude)>90 || Math.abs(c.longitude)>180) return empty;
      const point = {lat:c.latitude,lon:c.longitude};
      const kmh = Number.isFinite(c.speed) && c.speed >= 0 ? Math.round(c.speed*3.6) : null;
      const heading = c.speed >= 3 && Number.isFinite(c.heading) && c.heading >= 0 && c.heading < 360 ? c.heading : null;
      const country = route.country;
      let limit = null, source = '';
      if (country ? !['NO','NOR'].includes(country) : !inBounds(point)) {
        if (Number.isFinite(route.limit) && route.limit > 0 && route.limit <= 200) {
          limit = route.limit; source = 'TomTom';
        }
      } else if (inBounds(point)) {
        areas = areas.filter(a => time >= a.time && time-a.time < ttl);
        const area = find(point,50);
        if (area) {
          limit = resolve(area,point,heading,c.accuracy);
          if (limit != null) source = 'NVDB';
        }
        if (!area && pending && distance(pending.center,point) > radius-50) {
          pending.controller.abort(); pending = null;
        }
        if (!pending && time >= retryAt) {
          if (!area) load(point);
          else {
            // Recompute the next missing box from the current route on every fix.
            const next = (route.ahead || []).find(p => inBounds(p) && !find(p,400));
            if (next) load(next);
            else if (!find(point,400)) load(point);
          }
        }
      }
      return {kmh,limit,source,speeding:kmh != null && limit != null && kmh > limit+5};
    }
    return {read};
  }
  return {create,...create()};
})();
if (typeof module !== 'undefined' && module.exports) module.exports = RoadSpeed;
if (typeof window !== 'undefined') window.RoadSpeed = RoadSpeed;
