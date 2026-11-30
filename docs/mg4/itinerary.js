// Keep mandatory visits in travel order. Route coordinates alone cannot identify a
// visit or charging station when a trip uses the same road several times.
const Itinerary = (() => {
  function stationKey(station) {
    const id = station.id || station.position.lat + ',' + station.position.lon;
    const segment = station.segmentKey;
    if (segment === 'return' || segment === 'back') return 'return:' + id;
    if (segment == null || segment === 0 || segment === 'out' || segment === 'direct')
      return (station.returnStop ? 'return:' : '') + id;
    return JSON.stringify([segment, id]);
  }

  function combine(segments) {
    const stations = [];
    let distanceM = 0, returning = false;
    for (const [index, segment] of segments.entries()) {
      const metres = segment.road?.summary?.lengthInMeters;
      if (!Number.isFinite(metres) || metres < 0) throw Error('Mangler gyldig kjørelengde mellom to reisepunkter.');
      const required=segment.to?.chargeStation;
      const previous=segments[index-1]?.to?.chargeStation;
      const atBoundary=(station,other)=>other && ((station.id && station.id===other.id) || samePoint(station.position,other.position));
      const found=segment.stations || [];
      const choices=found.filter(station=>!atBoundary(station,required) && !atBoundary(station,previous));
      if(required){
        // The driver chose this physical site. Its offset is the end of this road,
        // even when the corridor search omitted it or returned a different offset.
        // Operators can share coordinates while reporting separate availability.
        const match=found.find(station=>required.id && station.id===required.id);
        choices.push({...match,...required,dataSources:required.dataSources ?? match?.dataSources,
          requiredStop:true,finalStop:segment.kind==='final',detourOffset:metres,detourDistance:0,detourTime:0});
      }
      for (const station of choices) {
        const local = station.detourOffset;
        // An offset beyond its own road must never place a POI on the next road.
        const valid = Number.isFinite(local) && local >= 0 && local <= metres;
        stations.push({...station, segmentIndex:index, segmentKey:segment.key ?? index,
          segmentOffset:valid ? local : null, detourOffset:valid ? distanceM + local : null,
          returnStop:returning || segment.returnStop === true});
      }
      distanceM += metres;
      if (segment.kind === 'turn') returning = true;
    }
    return {distanceM, stations};
  }

  function samePoint(a, b) {
    return a.lat === b.lat && a.lon === b.lon;
  }

  // A charger at an already-reached point can be used without asking the road
  // service for directions between identical coordinates.
  function stationaryRoad(point) {
    const fix = {latitude:point.lat, longitude:point.lon};
    return {summary:{lengthInMeters:0, travelTimeInSeconds:0}, legs:[{points:[fix, {...fix}]}], sections:[]};
  }

  function expand(segments, selected) {
    if (!segments.length) return [];
    const rows = [];
    let index = 0, from = segments[0].from, localFrom = 0, atStart = true, edgeFrom = null;

    function append(row) {
      const previous = rows.at(-1);
      // A mandatory visit and a charging stop at the same point both survive,
      // but need only one road. The incoming road owns its logical energy edge.
      if (row.immediate && previous && samePoint(previous.to, row.to)
          && !(previous.station && row.station) && !(previous.visit && row.visit)) {
        if (row.station) previous.station = row.station;
        if (row.visit) {
          previous.visit = row.visit;
          previous.turnaround = row.turnaround;
          previous.visitSegment = row.segment;
        }
      } else rows.push(row);
    }

    const stops = selected.at(-1) === null ? selected : [...selected, null];
    for (const [step, edgeTo] of stops.entries()) {
      const stopIndex = edgeTo ? edgeTo.segmentIndex : segments.length;
      if (!Number.isInteger(stopIndex) || stopIndex < index || (edgeTo && stopIndex >= segments.length)
          || (!edgeTo && step !== stops.length - 1)) throw Error('Ladestoppene passer ikke rekkefølgen på turen.');
      while (index < stopIndex) {
        const segment = segments[index], to = segment.to;
        const metres = segment.road.summary.lengthInMeters;
        const immediate = samePoint(from, to) && (atStart ? metres === 0 : Math.abs(localFrom - metres) < 25);
        const road = atStart ? segment.road : immediate ? stationaryRoad(to) : null;
        append({from, to, segment, segmentIndex:index, station:null, visit:to, visitSegment:segment,
          turnaround:segment.kind === 'turn', edgeFrom, edgeTo, immediate, road});
        index++;
        if (index < segments.length) from = segments[index].from;
        localFrom = 0; atStart = true;
      }
      if (edgeTo) {
        const segment = segments[index], offset = edgeTo.segmentOffset;
        if (!Number.isFinite(offset) || offset < localFrom || offset > segment.road.summary.lengthInMeters)
          throw Error('Ladestoppet mangler en gyldig plassering på etappen.');
        const to = {...edgeTo.position, detourOffset:offset};
        const immediate = samePoint(from, to) && Math.abs(localFrom - offset) < 25;
        const wholeRoad = atStart && samePoint(to, segment.to) && Math.abs(offset - segment.road.summary.lengthInMeters) < 25;
        const road = wholeRoad ? segment.road : immediate ? stationaryRoad(to) : null;
        append({from, to, segment, segmentIndex:index, station:edgeTo, visit:null, visitSegment:null,
          turnaround:false, edgeFrom, edgeTo, immediate, road});
        from = to; localFrom = offset; atStart = immediate && atStart;
        edgeFrom = edgeTo;
      }
    }
    return rows;
  }
  return {combine, expand, stationKey};
})();
if (typeof module !== 'undefined') module.exports = Itinerary;
