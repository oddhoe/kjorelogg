// Energy estimates use the driver's consumption, usable capacity and the route distances.
const Trip = (() => {
  const reserveSoc = 10;
  const fallbackAccessM = 5000;
  const tolerance = 1e-8;

  function plan({distanceM, capacityKWh, useKWhPer100, soc, departureSoc = 80}, stations) {
    const result = {status: 'invalid', legs: [], reserveSoc, unknownOffsets: 0};
    if (![distanceM, capacityKWh, useKWhPer100, soc, departureSoc].every(Number.isFinite)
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
        continue;
      }
      // TomTom reports the extra distance for the whole detour. The split before
      // and after charging is unknown; budget that amount on each adjacent leg.
      const accessM = Number.isFinite(station.detourDistance) && station.detourDistance >= 0
        ? station.detourDistance : fallbackAccessM;
      stops.push({station, offsetM, accessM});
    }
    stops.sort((a, b) => a.offsetM - b.offsetM);

    // Every possible charging stop leaves at the same configured SOC. Keep
    // the path to each stop with fewest charges, then shortest driving distance.
    const reached = [{place: start, soc, stops: 0, travelledM: 0, previous: null}];
    for (const place of [...stops, goal]) {
      let best = null;
      for (const prior of reached) {
        const distance = place.offsetM - prior.place.offsetM + prior.place.accessM + place.accessM;
        const energyKWh = distance * kWhPerMetre;
        const arrivalSoc = prior.soc - energyKWh / capacityKWh * 100;
        if (arrivalSoc + tolerance < reserveSoc) continue;
        if (place.station && arrivalSoc >= departureSoc - tolerance) continue;
        const stopCount = prior.stops + (place.station ? 1 : 0);
        const travelledM = prior.travelledM + distance;
        if (best && (best.stops < stopCount || (best.stops === stopCount && best.travelledM <= travelledM))) continue;
        const leg = {station: place.station, offsetM: place.offsetM, distanceM: distance,
          energyKWh, departureSoc: prior.soc, arrivalSoc,
          chargeKWh: place.station ? (departureSoc - arrivalSoc) / 100 * capacityKWh : 0};
        best = {place, soc: place.station ? departureSoc : arrivalSoc,
          stops: stopCount, travelledM, previous: prior, leg};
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
    const rangeEnd = node => node.place.offsetM - node.place.accessM
      + (node.soc - reserveSoc) / 100 * capacityKWh / kWhPerMetre;
    const furthest = reached.reduce((a,b) => rangeEnd(b) > rangeEnd(a) ? b : a);
    const reachableToM = Math.min(distanceM, Math.max(0, rangeEnd(furthest)));
    const next = [...stops,goal].filter(p => p === goal || p.offsetM > furthest.place.offsetM);
    const requiredToM = Math.min(...next.map(p => p.offsetM + p.accessM));
    return {...result, status:'gap', legs:trace(furthest), reachableToM,
      missingKWh: Math.max(0,(requiredToM - rangeEnd(furthest)) * kWhPerMetre)};
  }

  return {plan, fallbackAccessM};
})();
if (typeof module !== 'undefined') module.exports = Trip;
