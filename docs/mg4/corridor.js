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
        offset: offsets[start], track: part, chain: offsets.slice(start, i + 1),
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

  const corridorWidth = 6000;
  const limitStatus = error => Number(error?.status ?? error?.message?.match(/\b(401|403|429)\b/)?.[1]);
  const limitError = error => [401,403,429].includes(limitStatus(error));
  const validStation = p => p?.poi?.name && Number.isFinite(p.position?.lat) && Number.isFinite(p.position?.lon);

  function interpolate(a, b, fraction) {
    return {lat:a.lat + fraction * (b.lat-a.lat), lon:a.lon + fraction * (b.lon-a.lon)};
  }

  // Use the original road geometry, including points omitted from the POST body.
  function project(part, location, distance) {
    const scale = Math.cos(location.lat * Math.PI / 180);
    let nearest = {distance:Infinity};
    const closePasses=[];
    for (let i=1; i<part.track.length; i++) {
      const a=part.track[i-1], b=part.track[i];
      const dx=(b.lon-a.lon)*scale, dy=b.lat-a.lat;
      const t=Math.max(0,Math.min(1,((location.lon-a.lon)*scale*dx + (location.lat-a.lat)*dy)/(dx*dx+dy*dy || 1)));
      const separation=distance(location,interpolate(a,b,t));
      const offset=part.chain[i-1]+t*(part.chain[i]-part.chain[i-1]);
      if(separation<nearest.distance)nearest={distance:separation,offset};
      if(separation<=1000)closePasses.push({distance:separation,offset});
    }
    nearest.ambiguous=closePasses.some(pass=>pass.distance<=nearest.distance+150 && Math.abs(pass.offset-nearest.offset)>3000);
    return nearest;
  }

  // Search around points spaced along a section if the along-route service lacks
  // selected-network results. Keep only close candidates for exact road validation.
  function circles(part) {
    const length=part.chain.at(-1)-part.offset;
    const count=Math.min(3,Math.max(1,Math.ceil(length/50000))), span=length/count;
    const result=[];
    let i=1;
    for(let n=0;n<count;n++){
      const target=part.offset+(n+.5)*span;
      while(i<part.chain.length-1 && part.chain[i]<target)i++;
      const fraction=(target-part.chain[i-1])/(part.chain[i]-part.chain[i-1] || 1);
      result.push({...interpolate(part.track[i-1],part.track[i],fraction),radius:Math.ceil(span/2+corridorWidth)});
    }
    return result;
  }

  async function stations(api, routePoints, preferred) {
    const core = typeof Lade === 'undefined' ? require('./core.js') : Lade;
    const parts = sections(routePoints, core.distance);
    const byId = new Map();
    const accepts=preferred || (station=>Boolean(core.network(station)));
    let failedSections = 0, firstError, limit;
    const filters={categorySet:7309,connectorSet:core.ccs};
    const params={...filters,detourOffset:true,spreadingMode:'plan',maxDetourTime:600,limit:20};

    function record(poi, part, alongRoute) {
      if(!validStation(poi))return false;
      let reported=alongRoute && Number.isFinite(poi.detourOffset) && poi.detourOffset>=0;
      let offset=reported ? part.offset+poi.detourOffset : null;
      // TomTom may shorten a detour by skipping parts of the supplied road.
      // Its divergence point can then be far beyond a station physically on the road.
      if(!reported || offset>part.chain.at(-1)+1000 || poi.detourDistance < -1000){
        const hit=project(part,poi.position,core.distance);
        if(!reported){
          if(hit.distance>corridorWidth)return false;
          offset=hit.offset;
        }else if(hit.distance<=1000 && !hit.ambiguous && Math.abs(offset-hit.offset)>3000){
          reported=false;offset=hit.offset;
        }
      }
      const key=poi.id || [poi.position.lat,poi.position.lon,poi.poi.name].join('/');
      const old=byId.get(key);
      const projectedOffset=!reported;
      // Prefer a reported detour over an estimate when neighboring sections share a POI.
      const useReported=reported && old?.projectedOffset;
      const earlier=old?.projectedOffset===projectedOffset && offset<old.detourOffset;
      if(!old || useReported || earlier)byId.set(key,{...poi,detourOffset:offset,projectedOffset});
      return accepts(poi);
    }

    for (let i=0;i<parts.length;i++) {
      const part=parts[i];
      let sectionError,matched=false,alongSucceeded=false;
      try {
        const response=await search(api,params,{route:{points:part.points}});
        if(!Array.isArray(response.results))throw Error('TomTom returnerte et ukjent svar for ladestopp.');
        alongSucceeded=true;
        for(const poi of response.results)if(record(poi,part,true))matched=true;
      }catch(error){sectionError=error;}
      if(!matched && !(sectionError && limitError(sectionError))){
        let nearbyComplete=true;
        for(const center of circles(part)){
          try{
            const response=await api('search/2/nearbySearch/.json',{...filters,...center,limit:100});
            if(!Array.isArray(response.results))throw Error('TomTom returnerte et ukjent svar for nærsøk.');
            for(const poi of response.results)if(record(poi,part,false))matched=true;
          }catch(error){
            nearbyComplete=false;sectionError=error;
            if(limitError(error))break;
          }
        }
        if(nearbyComplete)sectionError=null;
        if(!matched && alongSucceeded && !(sectionError && limitError(sectionError))){
          try{
            const alternate=await search(api,{...params,spreadingMode:'auto'},{route:{points:part.points}});
            if(!Array.isArray(alternate.results))throw Error('TomTom returnerte et ukjent svar for ladestopp.');
            for(const poi of alternate.results)record(poi,part,true);
          }catch(error){sectionError=error;}
        }
      }
      if(sectionError){
        firstError ||= sectionError;
        failedSections++;
        if(limitError(sectionError)){limit=sectionError;failedSections+=parts.length-i-1;break;}
      }
    }
    if(failedSections===parts.length && !byId.size)throw limit || firstError;
    return {stations:[...byId.values()],failedSections,totalSections:parts.length,
      ...(limit && {limitStatus:limitStatus(limit),retryAt:limit.retryAt,stationError:limit.message})};
  }
  return {stations,search};
})();
if (typeof module !== 'undefined') module.exports = Corridor;
