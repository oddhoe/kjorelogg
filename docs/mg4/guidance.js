'use strict';

const Guidance = (() => {
  const core = typeof module !== 'undefined' && module.exports ? require('./core.js') : Lade;
  const rad = Math.PI / 180, metresPerDegree = 6371000 * rad;
  const gpsAge = 15000, obdAge = 45000;
  const within = (value,min,max) => Number.isFinite(value) && value >= min && value <= max;
  const clampPercent = value => Math.max(0, Math.min(100, value));
  const longitudeDelta = (a,b) => ((a-b+540) % 360)-180;

  function fixStatus(fix, now = Date.now()) {
    if (!fix || !fix.coords) return 'waiting';
    if (!within(now - fix.timestamp, 0, gpsAge)) return 'stale';
    const c = fix.coords;
    if (!within(c.latitude,-90,90) || !within(c.longitude,-180,180) || !within(c.accuracy,0,60)) return 'poor';
    return 'onroute'; // Fix is usable. Only update() checks it against the route.
  }

  // Anchors have strictly increasing distances and nondecreasing values.
  function interpolate(anchors, distance) {
    let low = 0, high = anchors.length - 1;
    if (high < 0) return null;
    if (distance <= anchors[0][0]) return anchors[0][1];
    if (distance >= anchors[high][0]) return anchors[high][1];
    while (high-low > 1) {
      const mid = Math.floor((low+high)/2);
      if (anchors[mid][0] < distance) low = mid; else high = mid;
    }
    const [start, a] = anchors[low], [end, b] = anchors[high];
    return a + (b-a) * (distance-start) / (end-start);
  }

  function curve(pairs, distance, total) {
    if (!(distance > 0) || !Number.isFinite(total) || total < 0) return [];
    const result = [[0,0]];
    for (const [x,y] of pairs.sort((a,b) => a[0]-b[0])) {
      const [lastX,lastY] = result[result.length-1];
      if (within(x,lastX,distance) && x > lastX && x < distance && within(y,lastY,total)) result.push([x,y]);
    }
    result.push([distance,total]);
    return result;
  }

  function isArrival(instruction){
    const turn=(instruction.maneuver||'').toUpperCase(), type=(instruction.instructionType||'').toUpperCase();
    const message=(instruction.message||'').trim().toLowerCase();
    return turn.startsWith('ARRIVE') || type==='LOCATION_ARRIVAL' ||
      /^(du har ankommet|du er fremme|you have arrived|fremme ved)/.test(message) || message==='fremme';
  }
  function arrivalHint(remaining, maneuver){
    if(remaining>1000)return 'Følg ruten mot reisemålet';
    if(remaining<=100){
      if(maneuver==='ARRIVE_LEFT')return 'Reisemålet ligger til venstre';
      if(maneuver==='ARRIVE_RIGHT')return 'Reisemålet ligger til høyre';
    }
    return 'Reisemålet nærmer seg';
  }

  function create(route) {
    const points = (route?.legs || []).flatMap(leg => leg.points || [])
      .map(p => ({lat:p.latitude, lon:p.longitude}));
    const chain = [0], segments = [];
    // Preserve point indices for speed limits, including repeated junction points.
    for (let i=1; i<points.length; i++) {
      const a = points[i-1], b = points[i];
      const length = core.distance(a,b);
      chain.push(chain[i-1]+length);
      if (!(length>0)) continue;
      const lonScale = metresPerDegree*Math.cos((a.lat+b.lat)*rad/2);
      const x = longitudeDelta(b.lon,a.lon)*lonScale, y = (b.lat-a.lat)*metresPerDegree;
      segments.push({a,i:i-1,length,lonScale,x,y,square:x*x+y*y,bearing:Math.atan2(x,y)/rad});
    }
    const geometricM = chain[chain.length-1];
    const lengthM = route?.summary?.lengthInMeters ?? geometricM;
    const timeS = route?.summary?.travelTimeInSeconds;
    const progress = route?.progress || [];
    const distances = curve(progress.map(p => [chain[p.pointIndex],p.distanceInMeters]),geometricM,lengthM);
    const instructions = (route?.guidance?.instructions || [])
      .filter(x => within(x.routeOffsetInMeters,0,lengthM))
      .slice().sort((a,b) => a.routeOffsetInMeters-b.routeOffsetInMeters);
    const times = curve([
      ...progress.map(p => [interpolate(distances,chain[p.pointIndex]),p.travelTimeInSeconds]),
      ...instructions.map(i => [i.routeOffsetInMeters,i.travelTimeInSeconds])
    ],lengthM,timeS);
    const turns = instructions.filter(i => !i.maneuver?.startsWith('WAYPOINT_') && i.maneuver !== 'DEPART' && i.instructionType !== 'LOCATION_DEPARTURE'
      && (i.message || i.maneuver));
    const speedSections = (route?.sections || []).filter(s => s.sectionType === 'SPEED_LIMIT'
      && s.startPointIndex >= 0 && s.endPointIndex < points.length && s.endPointIndex > s.startPointIndex
      && within(s.maxSpeedLimitInKmh,1,200));
    // Both screens use metres along the current leg. Only a matched leg
    // may supply a foreign limit or a look-ahead corridor.
    const spans = (sections) => sections.map(s => ({
      start:interpolate(distances,chain[s.startPointIndex]),
      end:interpolate(distances,chain[s.endPointIndex]),section:s
    }));
    const countries = spans((route?.sections || []).filter(s => s.sectionType === 'COUNTRY'
      && /^[A-Z]{2,3}$/.test(s.countryCode) && Number.isInteger(s.startPointIndex)
      && Number.isInteger(s.endPointIndex) && s.startPointIndex >= 0 && s.endPointIndex < points.length
      && s.startPointIndex < s.endPointIndex));
    const speeds = spans(speedSections);
    const latitudes = points.map((p,i)=>[chain[i],p.lat]);
    const longitudes = points.map((p,i)=>[chain[i],p.lon]);
    const reverseDistances = distances.map(([x,y])=>[y,x]);
    function speedContext(offset) {
      if (!within(offset,0,lengthM) || !distances.length) return {};
      const at = s => s.start <= offset && offset < s.end;
      const country = countries.find(at)?.section.countryCode;
      const limit = speeds.find(at)?.section.maxSpeedLimitInKmh;
      const ahead = [];
      const start = interpolate(reverseDistances,offset);
      for (let m=start+600; m<=Math.min(geometricM,start+5400); m+=600) {
        const next = interpolate(distances,m);
        if (countries.some(s=>s.start<=next && next<s.end && !['NO','NOR'].includes(s.section.countryCode))) break;
        ahead.push({lat:interpolate(latitudes,m),lon:interpolate(longitudes,m)});
      }
      return {country,limit,ahead};
    }
    let previous = null;

    function match(fix) {
      const c = fix.coords, threshold = Math.max(18,Math.min(65,c.accuracy*1.5));
      const dt = previous ? (fix.timestamp-previous.timestamp)/1000 : Infinity;
      if (dt < 0) return null;
      const withHistory = dt <= 60;
      const maxShift = 75+dt*60+c.accuracy;
      const withHeading = Number.isFinite(c.speed) && c.speed >= 3 && within(c.heading,0,360);
      let best = null, bestScore = Infinity;
      for (const s of segments) {
        // Continuity disambiguates out-and-back sections and grade-separated crossings.
        if (withHistory && (chain[s.i] > previous.chain+maxShift || chain[s.i+1] < previous.chain-maxShift)) continue;
        const x = longitudeDelta(c.longitude,s.a.lon)*s.lonScale, y = (c.latitude-s.a.lat)*metresPerDegree;
        const t = Math.max(0,Math.min(1,(x*s.x+y*s.y)/s.square));
        const lateral = Math.hypot(x-t*s.x, y-t*s.y);
        if (lateral > threshold) continue;
        const along = chain[s.i]+t*s.length;
        if (withHistory && Math.abs(along-previous.chain)>maxShift) continue;
        const angle = withHeading ? Math.abs(longitudeDelta(c.heading,s.bearing)) : 0;
        if (angle > 115) continue;
        const drift = withHistory ? Math.min(12,Math.abs(along-previous.chain)*.025) : 0;
        const score = lateral+angle*.11+drift;
        if (score < bestScore) {
          bestScore = score;
          best = {chain:along,index:t>=1 && s.i+1<points.length-1 ? s.i+1 : s.i,lateral,timestamp:fix.timestamp};
        }
      }
      if (best) previous = best;
      return best;
    }

    function update({fix=null,obd=null,startSoc,capacityKWh,useKWhPer100,energyCurve=[],now=Date.now()}={}) {
      const freshObd = !!obd && within(obd.soc,0,100) && within(now-obd.timestamp,0,obdAge);
      const status = fixStatus(fix,now);
      const result = {
        status, remainingM:null, remainingS:null, etaMs:null, currentSoc:freshObd ? obd.soc : null,
        source:freshObd ? 'obd' : obd ? 'stale' : 'unknown', arrivalSoc:null, shortfallKWh:null,
        speedKmh:status === 'onroute' ? core.speed(fix.coords.speed) : null, speedLimitKmh:null,turn:null,offsetM:null
      };
      const manual = !obd && within(startSoc,0,100);
      if (status !== 'onroute') {
        if (status === 'waiting' && !previous && manual) { result.source='manual'; result.currentSoc=startSoc; }
        return result;
      }
      const hit = match(fix);
      if (!hit || !distances.length) { result.status='offroute'; return result; }
      const offsetM = interpolate(distances,hit.chain);
      const remainingM = Math.max(0,lengthM-offsetM);
      result.offsetM = offsetM;
      result.remainingM = remainingM;
      const elapsed = interpolate(times,offsetM);
      if (elapsed !== null) {
        result.remainingS = Math.max(0,timeS-elapsed);
        result.etaMs = now + result.remainingS*1000;
      }
      if (capacityKWh > 0 && Number.isFinite(capacityKWh) && useKWhPer100 >= 0 && Number.isFinite(useKWhPer100)) {
        const percentPerMetre = useKWhPer100/(1000*capacityKWh);
        const usedKwh=interpolate(energyCurve,offsetM);
        result.modeledKwhUsed=usedKwh;
        const usedSoc=usedKwh===null?offsetM*percentPerMetre:usedKwh/capacityKWh*100;
        const remainingSoc=usedKwh===null?remainingM*percentPerMetre:(energyCurve.at(-1)[1]-usedKwh)/capacityKWh*100;
        if (manual) {
          result.currentSoc = clampPercent(startSoc-usedSoc);
          result.source = offsetM>1 ? 'estimated' : 'manual';
        }
        if (result.currentSoc !== null) {
          const arrival = (manual ? startSoc-usedSoc : result.currentSoc) - remainingSoc;
          result.arrivalSoc = clampPercent(arrival);
          result.shortfallKWh = Math.max(0,-arrival/100*capacityKWh);
        }
      }
      if (remainingM<=15 && hit.lateral<=20 && fix.coords.accuracy<=25 &&
          core.distance({lat:fix.coords.latitude,lon:fix.coords.longitude},points.at(-1))<=30) {
        result.status='arrived'; return result;
      }
      if (fix.coords.accuracy <= 25 && hit.lateral <= 25) {
        const limit = speedSections.find(s => s.startPointIndex<=hit.index && hit.index<s.endPointIndex);
        result.speedLimitKmh = limit?.maxSpeedLimitInKmh ?? null;
      }
      const next = turns.find(i => !isArrival(i) && i.routeOffsetInMeters >= offsetM)
        || turns.slice().reverse().find(i=>isArrival(i) && Math.abs(i.routeOffsetInMeters-lengthM)<=100);
      if (next) {
        const arrival=isArrival(next);
        result.turn = {
          message:arrival?arrivalHint(remainingM,next.maneuver):next.message || '',
          street:arrival?'':next.street || next.roadNumbers?.join(' / ') || '',
          maneuver:arrival?'ARRIVE':next.maneuver || '',offsetM:arrival?lengthM:next.routeOffsetInMeters,
          distanceM:arrival?remainingM:Math.max(0,next.routeOffsetInMeters-offsetM),
          exitNumber:arrival?null:next.roundaboutExitNumber ?? next.exitNumber ?? null
        };
      }
      return result;
    }
    return {
      update,speedContext,
      instructions:turns.map(i => ({
        routeOffsetInMeters:i.routeOffsetInMeters, message:i.message || '',
        street:i.street || i.roadNumbers?.join(' / ') || '', maneuver:i.maneuver || '', instructionType:i.instructionType || '',
        roundaboutExitNumber:i.roundaboutExitNumber ?? i.exitNumber ?? null
      })),
      speedSections:speedSections.map(s => ({
        startMetres:interpolate(distances,chain[s.startPointIndex]),
        endMetres:interpolate(distances,chain[s.endPointIndex]),kmh:s.maxSpeedLimitInKmh
      }))
    };
  }
  return {create,fixStatus};
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Guidance;
