// Energy estimates use the driver's consumption, usable capacity and the route distances.
const Trip = (() => {
  const reserveSoc = 10;
  const fallbackAccessM = 5000;
  const tolerance = 1e-8;

  function ferrySeconds(road) {
    if (!Array.isArray(road.sections)) return null;
    const anchors = (road.progress || []).filter(p => Number.isInteger(p.pointIndex) && p.pointIndex >= 0
      && Number.isFinite(p.travelTimeInSeconds) && p.travelTimeInSeconds >= 0).sort((a,b)=>a.pointIndex-b.pointIndex);
    const points = (road.legs || []).flatMap(l => l.points || []);
    const distance = typeof Lade === 'undefined' ? require('./core.js').distance : Lade.distance;
    function timeAt(index) {
      const next = anchors.findIndex(p => p.pointIndex >= index);
      if (next < 0) return null;
      const after = anchors[next];
      if (after.pointIndex === index) return after.travelTimeInSeconds;
      if (next === 0 || after.pointIndex >= points.length) return null;
      const before = anchors[next-1], duration = after.travelTimeInSeconds - before.travelTimeInSeconds;
      // Interpolate only close to a measured time. A single end-to-end ETA is
      // insufficient to divide time between ferry travel, roads and waiting.
      if (duration < 0 || duration > 120) return null;
      let totalM = 0, toIndexM = 0;
      for (let i = before.pointIndex + 1; i <= after.pointIndex; i++) {
        const a = points[i-1], b = points[i];
        totalM += distance({lat:a.latitude,lon:a.longitude},{lat:b.latitude,lon:b.longitude});
        if (i === index) toIndexM = totalM;
      }
      return totalM > 0 ? before.travelTimeInSeconds + duration * toIndexM / totalM : null;
    }
    let total = 0;
    for (const section of road.sections.filter(s => s.sectionType === 'FERRY')) {
      const start = timeAt(section.startPointIndex), end = timeAt(section.endPointIndex);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
      total += end - start;
    }
    return total;
  }

  function chargingPower(station, averagePower) {
    const connectors = station?.chargingPark?.connectors || [];
    const powers = connectors.filter(c => c.connectorType === 'IEC62196Type2CCS')
      .map(c => c.ratedPowerKW).filter(p => Number.isFinite(p) && p > 0);
    return powers.length ? Math.min(averagePower, Math.max(...powers)) : averagePower;
  }

  function plan({distanceM, energyBetween, capacityKWh, useKWhPer100, soc, departureSoc = 80,
      arrivalTarget = reserveSoc, chargePower = 75, stopPreference = 'optimal'}, stations, allowEdge = () => true) {
    const result = {status: 'invalid', legs: [], reserveSoc, unknownOffsets: 0};
    if (![distanceM, capacityKWh, useKWhPer100, soc, departureSoc, arrivalTarget, chargePower].every(Number.isFinite)
        || arrivalTarget < 0 || arrivalTarget > 100 || chargePower <= 0 || chargePower > 350
        || !['optimal','fewer','fewest'].includes(stopPreference)
        || distanceM < 0 || capacityKWh <= 0 || useKWhPer100 <= 0
        || soc < 0 || soc > 100 || departureSoc <= reserveSoc || departureSoc > 100) return result;

    const kWhPerMetre = useKWhPer100 / 100000;
    const start = {offsetM: 0, accessM: 0, station: null};
    const goal = {offsetM: distanceM, accessM: 0, station: null};
    const stops = [];
    for (const station of stations) {
      const offsetM = station.detourOffset;
      if (!Number.isFinite(offsetM) || offsetM < 0 || offsetM > distanceM) {
        result.unknownOffsets++;
        if(station.requiredStop)return result;
        continue;
      }
      // TomTom reports the extra distance for the whole detour. The split before
      // and after charging is unknown; budget that amount on each adjacent leg.
      const accessM = Number.isFinite(station.detourDistance) && station.detourDistance >= 0
        ? station.detourDistance : fallbackAccessM;
      stops.push({station, offsetM, accessM});
    }
    stops.sort((a, b) => a.offsetM - b.offsetM);

    // A common departure target makes the best path to a stop sufficient for the next step.
    // Minimise estimated charging and detour time. An explicit stop preference adds a
    // planning penalty, or makes stop count the primary objective. Penalties aren't ETA.
    const stopPenalty = stopPreference === 'fewer' ? 15 : 4;
    const reached = [{place: start, soc, stops: 0, minutes: 0, travelledM: 0, previous: null}];
    function better(candidate, best) {
      if (!best) return true;
      if (stopPreference === 'fewest' && candidate.stops !== best.stops) return candidate.stops < best.stops;
      if (Math.abs(candidate.minutes - best.minutes) > tolerance) return candidate.minutes < best.minutes;
      if (candidate.stops !== best.stops) return candidate.stops < best.stops;
      return candidate.travelledM < best.travelledM;
    }
    let missingStop=null;
    for (const place of [...stops, goal]) {
      let best = null;
      for (const prior of reached) {
        if (!allowEdge(prior.place.station, place.station)) continue;
        const distance = place.offsetM - prior.place.offsetM + prior.place.accessM + place.accessM;
        const energyKWh = energyBetween ? energyBetween(prior.place.offsetM,place.offsetM)
          +(prior.place.accessM+place.accessM)*kWhPerMetre : distance*kWhPerMetre;
        const arrivalSoc = prior.soc - energyKWh / capacityKWh * 100;
        const minimum = place.station && !place.station.finalStop ? reserveSoc : arrivalTarget;
        if (arrivalSoc + tolerance < minimum) continue;
        if (place.station && !place.station.requiredStop && arrivalSoc >= departureSoc - tolerance) continue;
        const leaveSoc=place.station && !place.station.finalStop ? Math.max(departureSoc,arrivalSoc) : arrivalSoc;
        const chargeKWh=(leaveSoc-arrivalSoc)/100*capacityKWh;
        const chargeMinutes = chargeKWh / chargingPower(place.station, chargePower) * 60;
        const detourMinutes = Number.isFinite(place.station?.detourTime) ? Math.max(0, place.station.detourTime) / 60
          : place.accessM / 1000; // comparison estimate at 60 km/h
        const leg = {station: place.station, offsetM: place.offsetM, distanceM: distance,
          energyKWh, departureSoc: prior.soc, arrivalSoc, chargeKWh, chargeMinutes};
        const candidate = {place, soc: leaveSoc,
          stops: prior.stops + (place.station ? 1 : 0), travelledM: prior.travelledM + distance,
          minutes: prior.minutes + chargeMinutes + detourMinutes + (place.station ? stopPenalty : 0), previous: prior, leg};
        if (better(candidate, best)) best = candidate;
      }
      if(place.station?.requiredStop){
        if(!best){missingStop=place;break;}
        // Every later path must descend from this stop, including on a return trip.
        reached.length=0;
      }
      if (best) reached.push(best);
    }

    function trace(node) {
      const legs = [];
      for (let current = node; current.previous; current = current.previous) legs.push(current.leg);
      return legs.reverse();
    }
    const last = reached[reached.length - 1];
    if (last.place === goal) return {...result, status: 'complete', legs: trace(last)};

    // A partial plan must never imply that the remaining drive is reachable.
    function rangeEnd(node){
      const budget=(node.soc-reserveSoc)/100*capacityKWh-node.place.accessM*kWhPerMetre;
      if(!energyBetween)return node.place.offsetM+budget/kWhPerMetre;
      let low=node.place.offsetM,high=distanceM;
      while(high-low>1){
        const mid=(high+low)/2;
        if(energyBetween(node.place.offsetM,mid)<=budget)low=mid;else high=mid;
      }
      return low;
    }
    const furthest = reached.reduce((a,b) => rangeEnd(b) > rangeEnd(a) ? b : a);
    const reachableToM = Math.min(distanceM, Math.max(0, rangeEnd(furthest)));
    const next = missingStop ? [missingStop] : [...stops,goal].filter(p => p === goal || p.offsetM > furthest.place.offsetM);
    const missingKWh = Math.min(...next.map(p => {
      const metres = p.offsetM - furthest.place.offsetM + furthest.place.accessM + p.accessM;
      const requiredSoc = p.station && !p.station.finalStop ? reserveSoc : arrivalTarget;
      const energy=energyBetween?energyBetween(furthest.place.offsetM,p.offsetM)+(furthest.place.accessM+p.accessM)*kWhPerMetre:metres*kWhPerMetre;
      return energy + (requiredSoc - furthest.soc) / 100 * capacityKWh;
    }));
    return {...result, status:'gap', legs:trace(furthest), reachableToM, missingKWh: Math.max(0,missingKWh)};
  }

  return {plan, fallbackAccessM, chargingPower, ferrySeconds};
})();
if (typeof module !== 'undefined') module.exports = Trip;
