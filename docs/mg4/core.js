const Lade = (() => {
  const ccs = 'IEC62196Type2CCS', ac = ['IEC62196Type2Outlet','IEC62196Type2CableAttached'];
  const networkNames = {
    'Circle K': /\bcircle[ -]?k\b/i,
    'Eviny': /\b(?:eviny|bilkraft|bkk)\b/i,
    'IONITY': /\bionity\b/i,
    'Mer': /\b(?:mer|grønn kontakt|grön kontakt|bee charging solutions)\b/i
  };
  const operators = Object.keys(networkNames);
  function network(p) {
    // The POI name can include the host petrol station as well as the charger.
    const brands=(p.poi?.brands || []).map(b=>b.name?.trim()).filter(Boolean);
    const names=brands.length ? brands.join(' ') : (p.poi?.name || '').split(/\s+(?:ved|hos|på|at)\s+/i,1)[0];
    const matches=operators.filter(operator=>networkNames[operator].test(names));
    return matches.length===1 ? matches[0] : undefined;
  }
  function stationName(station){
    const name=station.poi.name;
    const place=station.address?.localName || station.address?.municipalitySubdivision || station.address?.municipality;
    return place && !name.toLocaleLowerCase().includes(place.toLocaleLowerCase())?name+' · '+place:name;
  }
  function payment(p, ionityCard=false) {
    if(network(p)==='IONITY' && ionityCard) return 0;
    return network(p)==='Mer' && p.address?.countryCode==='NO' ? 300 : null;
  }
  function lowReservation(p,ionityCard){
    const hold=payment(p,ionityCard);
    return hold!==null && hold<400;
  }
  function eligible(p, networks, strict, ionityCard=false) {
    return networks.includes(network(p)) && (!strict || lowReservation(p,ionityCard));
  }
  function hotelSockets(p) {
    return (p.chargingPark?.connectors || []).filter(c=>[...ac,ccs].includes(c.connectorType) && [11,22].includes(c.ratedPowerKW));
  }
  function available(data,type) {
    const c = data.connectors?.find(c=>c.type===type)?.availability?.current;
    if(!Number.isInteger(c?.available) || c.available<0 || (c.available===0 && c.unknown>0)) return null;
    return c.available;
  }
  function distance(a,b) {
    const rad=Math.PI/180, dlat=(b.lat-a.lat)*rad, dlon=(b.lon-a.lon)*rad;
    return 12742000*Math.asin(Math.min(1,Math.sqrt(Math.sin(dlat/2)**2+Math.cos(a.lat*rad)*Math.cos(b.lat*rad)*Math.sin(dlon/2)**2)));
  }
  function parseSoc(frame) {
    for(const line of frame.toUpperCase().split(/[\r\n>]/)){
      const m=line.replace(/\s+/g,'').match(/^7ED03415B([0-9A-F]{2})(?:[0-9A-F]{2}){0,4}$/);
      if(m) return Math.round(parseInt(m[1],16)*100/255);
    }
    return null;
  }
  function due(seconds) { return Number.isFinite(seconds) && seconds>=0 && seconds<=300; }
  function directions(p) { return 'https://maps.apple.com/?'+new URLSearchParams({daddr:p.lat+','+p.lon,dirflg:'d'}); }
  function mercator(lat,lon){
    const rad=Math.max(-85.0511,Math.min(85.0511,lat))*Math.PI/180;
    return {x:(lon+180)/360,y:(1-Math.asinh(Math.tan(rad))/Math.PI)/2};
  }
  function tomtom(p){return 'tomtomgo://x-callback-url/navigate?destination='+p.lat+','+p.lon;}
  function speed(mps){return Number.isFinite(mps) && mps>=0 ? Math.round(mps*3.6) : null;}
  function photonPlaces(data, query='', typed=false) {
    const countries={SE:'Sverige',NO:'Norge',DK:'Danmark'};
    const results=[],labels=new Set();
    const exactPlace=f=>f.properties?.osm_key==='place' && f.properties.name?.toLowerCase()===query.toLowerCase();
    const features=[...(data.features || [])].sort((a,b)=>Number(exactPlace(b))-Number(exactPlace(a)));
    for(const feature of features) {
      const p=feature.properties || {}, country=countries[p.countrycode?.toUpperCase()];
      const [lon,lat]=feature.geometry?.coordinates || [];
      if(!country || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const street=[p.street,p.housenumber].filter(Boolean).join(' ');
      const namedPOI=p.name && p.osm_key && !['place','highway','boundary','building','addr:housenumber'].includes(p.osm_key);
      const name=namedPOI && street && street!==p.name ? p.name+' · '+street : street || p.name;
      if(!name) continue;
      const label=[...new Set([name,p.city || p.district,p.county || p.state,country].filter(Boolean))].join(', ');
      if(labels.has(label)) continue;
      labels.add(label);
      const type=namedPOI?'Firma/sted':street || p.osm_key==='highway'?'Adresse':'Sted';
      results.push(typed?{lat,lon,label,type}:{lat,lon,label});
      if(results.length===6) break;
    }
    return results;
  }
  return {photonPlaces,speed,tomtom,mercator,directions,due,ccs,ac,operators,network,stationName,payment,lowReservation,eligible,hotelSockets,available,distance,parseSoc};
})();
if(typeof module !== 'undefined') module.exports=Lade;
