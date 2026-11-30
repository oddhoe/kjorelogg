'use strict';
const el = id=>document.getElementById(id);
function node(tag,value){ const n=document.createElement(tag); n.textContent=value; return n; }
for(const name of Lade.operators){
  const box=document.createElement('input'); box.type='checkbox'; box.checked=true; box.value=name;
  const label=node('label',' '+name); label.prepend(box); el('operators').append(label);
}
let current, selected, timer, generation=0, busy=false;
const api=async(path,params={},body)=>{
  const url=new URL('https://api.tomtom.com/'+path);
  for(const [name,value] of Object.entries(params)){
    for(const item of (Array.isArray(value)?value:[value])) url.searchParams.append(name,String(item));
  }
  url.searchParams.set('key',el('key').value.trim());
  const res=await fetch(url,{method:body?'POST':'GET',body:body && JSON.stringify(body),headers:body?{'Content-Type':'application/json'}:{},signal:AbortSignal.timeout(20000),cache:'no-store'});
  if(!res.ok) throw Error('TomTom svarte '+res.status+(res.status===403?' · sjekk tilgang til valgt API.':'.'));
  return res.json();
};
function position(){
  if(!navigator.geolocation) return Promise.reject(Error('GPS er utilgjengelig på denne enheten.'));
  return new Promise((resolve,reject)=>navigator.geolocation.getCurrentPosition(p=>resolve({lat:p.coords.latitude,lon:p.coords.longitude}),()=>reject(Error('GPS-posisjon mangler. Sjekk stedstilgang.')),{enableHighAccuracy:true,timeout:15000,maximumAge:10000}));
}
el('gps').onclick=async()=>{
  try {
    const p=await position();
    selectPlace('from',{...p,label:p.lat.toFixed(6)+','+p.lon.toFixed(6)});
    Cockpit.setPosition(p,true);
  } catch(e) { Cockpit.notice(e.message); }
};
const chosen = new Map();
let searchRevision=0;
function addressChanged(){
  searchRevision++;RouteOptions.reset();
  if(!current && el('trip').hidden) return;
  current=null;
  Cockpit.setOverview([]);
  Journey.detach();
  Cockpit.setStations(null);
  stopSpeed();
  el('result').hidden=true;
  el('message').textContent='';
}
function selectPlace(id,place){
  const field=el(id);
  if(field.value!==place.label || chosen.get(id)!==place) addressChanged();
  field.value=place.label;
  chosen.set(id,place);
  showOptions(id,[]);
  if(id==='to' && !el('from').value) el('originDetails').open=true;
}
function coordinates(value) {
  const match=value.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if(match && Math.abs(+match[1])<=90 && Math.abs(+match[2])<=180) return {lat:+match[1],lon:+match[2],label:value};
}
async function tomtomSuggestions(value) {
  const data=await api('search/2/search/'+encodeURIComponent(value)+'.json',{
    countrySet:'NO,SE,DK',typeahead:true,idxSet:'Geo,PAD,Addr,Str',limit:6
  });
  return data.results.filter(r=>r.position && r.address).map(r=>({
    ...r.position,label:[r.address.freeformAddress || r.address.municipality,r.address.country].filter(Boolean).join(', ')
  })).filter(r=>r.label);
}
const addressCache=new Map();
async function suggestions(value) {
  const cacheKey=value.trim().toLowerCase();
  if(addressCache.has(cacheKey)) return addressCache.get(cacheKey);
  const url=new URL('https://photon.komoot.io/api/');
  url.search=new URLSearchParams({q:value,bbox:'4,54,32,72',limit:12});
  let options=[];
  try {
    const response=await fetch(url,{signal:AbortSignal.timeout(6500),referrerPolicy:'no-referrer'});
    if(!response.ok) throw Error('Adresseoppslaget svarte '+response.status);
    options=Lade.photonPlaces(await response.json(),value);
  } catch(error) {
    if(!el('key').value.trim()) throw error;
  }
  if(!options.length && el('key').value.trim()) options=await tomtomSuggestions(value);
  if(options.length) {
    if(addressCache.size>=50) addressCache.delete(addressCache.keys().next().value);
    addressCache.set(cacheKey,options);
  }
  return options;
}
function showOptions(id,options) {
  const list=el(id+'List');
  list.replaceChildren();
  for(const option of options) {
    const button=node('button',option.label);
    button.type='button';
    button.onclick=()=>{selectPlace(id,option);el(id).blur();};
    list.append(button);
  }
}
for(const id of ['from','to']) {
  const field=el(id); let pending;
  field.addEventListener('input',()=>{
    const query=field.value.trim();
    addressChanged();
    chosen.delete(id);clearTimeout(pending);showOptions(id,[]);
    if(query.length<2 || coordinates(query)) return;
    el(id+'List').textContent='Søker …';
    pending=setTimeout(async()=>{
      try {
        const options=await suggestions(query);
        if(field.value.trim()===query && !chosen.has(id)){
          showOptions(id,options);
          if(!options.length) el(id+'List').textContent='Ingen treff. Prøv sted, adresse eller postnummer.';
        }
      } catch { if(field.value.trim()===query && !chosen.has(id)) el(id+'List').textContent='Adresseforslag utilgjengelige.'; }
    },450);
  });
}
async function locate(id){
  const value=el(id).value.trim(), coords=coordinates(value), selection=chosen.get(id);
  if(coords) return coords;
  if(selection?.label===value) return selection;
  const options=await suggestions(value);
  if(el(id).value.trim()!==value) throw Error('Adressen ble endret. Beregn ruten på nytt.');
  if(!options.length) throw Error('Fant ingen adresse for '+value);
  showOptions(id,options);el(id).focus();
  throw Error('Velg adressen i trefflisten og beregn ruten på nytt.');
}
const storageKey='mg4-ladeplan.tomtom-key';
const keyInput=el('key');
function hideKey() {
  if(!keyInput.value.trim()) return;
  el('keyBox').hidden=true;
  el('keyEdit').hidden=false;
}
function saveKey() {
  const value=keyInput.value.trim();
  if(!value) return;
  keyInput.value=value;
  try {
    localStorage.setItem(storageKey,value);
    el('keyStatus').textContent='Nøkkel lagret på denne enheten.';
  } catch {
    el('keyStatus').textContent='Nøkkelen brukes i denne fanen. Nettleseren tillot ikke lagring.';
  }
  hideKey();
  Cockpit.setKey(value);Driving.setKey(value);
}
try {
  const saved=localStorage.getItem(storageKey);
  if(saved){keyInput.value=saved;hideKey();el('keyStatus').textContent='Nøkkel lagret på denne enheten.';}
} catch {}
el('keyDone').onclick=saveKey;
keyInput.addEventListener('change',saveKey);
keyInput.addEventListener('paste',()=>setTimeout(saveKey,0));
keyInput.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();saveKey();}});
el('keyEdit').onclick=()=>{el('keyBox').hidden=false;el('keyEdit').hidden=true;keyInput.focus();};
el('keyRemove').onclick=()=>{
  try {localStorage.removeItem(storageKey);} catch {el('keyStatus').textContent='Kunne ikke fjerne lagret nøkkel.';return;}
  keyInput.value='';Cockpit.setKey('');Driving.setKey('');el('keyStatus').textContent='Lagret nøkkel fjernet.';keyInput.focus();
};
let routeReference=null;
function setRouteReference(reference){routeReference=reference;}
async function routeChoices(a,b,details,alternatives=0,reference=routeReference){
  const avoidOptions={avoidTolls:'tollRoads',avoidMotorways:'motorways',avoidFerries:'ferries',avoidBorders:'borderCrossings'};
  const avoid=Object.keys(avoidOptions).filter(id=>el(id).checked).map(id=>avoidOptions[id]);
  const base={traffic:true,travelMode:'car',routeRepresentation:details?'polyline':'summaryOnly',avoid};
  if(alternatives)base.maxAlternatives=alternatives;
  if(details)Object.assign(base,{instructionsType:'text',language:'nb-NO'});
  const via=details && !alternatives && reference?RouteOptions.via(reference,a,b):[];
  const path='routing/1/calculateRoute/'+[a,...via,b].map(p=>p.lat+','+p.lon).join(':')+'/json';
  let data;
  if(details){
    try{
      data=await api(path,{...base,sectionType:['speedLimit','ferry','tollRoad'],extendedRouteRepresentation:['distance','travelTime']});
    }catch(error){
      // Some subscriptions have routing but do not grant every enrichment.
      if(!/ (400|403)\b/.test(error.message))throw error;
      data=await api(path,base);
    }
  }else data=await api(path,base);
  if(!data.routes?.length)throw Error('Fant ingen kjørbar rute.');
  return data.routes;
}
async function route(a,b,details=true,reference=routeReference){return (await routeChoices(a,b,details,0,reference))[0];}
function stopWatch(){selected=null; generation++; clearInterval(timer); el('follow').hidden=true;}
el('end').onclick=stopWatch;
function watch(p,scroll=true){
  stopWatch(); selected=p; const version=generation;
  el('follow').hidden=false; el('watchName').textContent=p.poi.name; if(scroll)el('follow').scrollIntoView();
  let running=false;
  async function tick(){
    if(running || version!==generation || document.hidden) return;
    running=true;
    try{
      const here=await position();
      if(version!==generation) return;
      Cockpit.setPosition(here);
      const r=await route(here,p.position,false);
      if(version!==generation) return;
      const seconds=r.summary.travelTimeInSeconds;
      let msg='Ankomst om ca. '+Math.ceil(seconds/60)+' min. ';
      if(Lade.due(seconds)){
        const status=await LegStatus.check(api,p);
        if(version!==generation)return;
        msg+=status.state==='unknown'?status.reason:status.count+' CCS-punkt rapportert ledig.';
        msg+=' Oppslag kl. '+new Date(status.checkedAt).toLocaleTimeString('nb-NO');
        Journey.arrivalStatus(p,status);
      }else msg+='Ledighet sjekkes fra fem minutter før ankomst.';
      if(version===generation) el('watchState').textContent=msg;
    }catch(e){if(version===generation) el('watchState').textContent='Ledighet ukjent. '+e.message;}
    finally{running=false;}
  }
  el('watchState').textContent='Henter GPS og kjøretid …'; tick(); timer=setInterval(tick,30000);
}
function navigation(position){
  return TomTomNav.controls(position);
}
let speedWatch=null,expireSpeed;
function stopSpeed(){
  if(speedWatch!==null) navigator.geolocation.clearWatch(speedWatch);
  clearTimeout(expireSpeed);speedWatch=null;el('speed').textContent='';
  el('speedToggle').textContent='Vis GPS-fart på telefonen';
}
el('speedToggle').onclick=()=>{
  if(speedWatch!==null){stopSpeed();return;}
  if(!navigator.geolocation){el('speed').textContent='GPS utilgjengelig';return;}
  el('speedToggle').textContent='Stopp fartsmåling';el('speed').textContent='Venter på GPS …';
  speedWatch=navigator.geolocation.watchPosition(p=>{
    if(Date.now()-p.timestamp<=10000) Cockpit.setPosition({lat:p.coords.latitude,lon:p.coords.longitude});
    const kmh=Lade.speed(p.coords.speed);
    el('speed').textContent=kmh===null || Date.now()-p.timestamp>10000?'Fart ukjent':kmh+' km/t';
    clearTimeout(expireSpeed);expireSpeed=setTimeout(()=>{el('speed').textContent='Fart ukjent';},10000);
  },()=>{stopSpeed();el('speed').textContent='GPS utilgjengelig';},{enableHighAccuracy:true,maximumAge:0,timeout:10000});
};
document.addEventListener('visibilitychange',()=>{if(document.hidden)stopSpeed();});
function article(name,info,position){
  const a=node('article','');a.append(node('strong',name),node('p',info));
  a.append(navigation(position));return a;
}
function stationArticle(p){
  const hold=Lade.payment(p,el('ionityCard').checked);
  const payment=hold===null?'Ukjent reservasjon':hold===0?'IONITYs eget RFID-kort · 0 kr':'Mer Connect · 300 kr';
  const distance=Number.isFinite(p.detourOffset)?'Ca. '+Math.round(p.detourOffset/1000)+' km fra start til avkjøring · ':'';
  const a=article(Lade.stationName(p),distance+payment,p.position);
  const b=node('button','Følg ledighet til dette stoppet');
  b.className='light';b.onclick=()=>watch(p);
  a.append(document.createElement('br'),b);return a;
}
function hotelArticle({hotel,station,distance,onsite}){
  const a=article(hotel.poi.name,onsite?.text || '',hotel.position);
  if(onsite){
    const link=node('a','Kilde til hotellading');link.href=onsite.source;
    link.target='_blank';link.rel='noopener noreferrer';a.append(link);
  }
  if(station){
    const types=[...new Set(Lade.hotelSockets(station).map(c=>(c.connectorType===Lade.ccs?'CCS DC':'Type 2 AC')+' '+c.ratedPowerKW+' kW'))];
    a.append(node('p',station.poi.name+' · '+types.join(', ')+' · '+Math.round(distance)+' m i luftlinje fra hotellet.'));
  }
  return a;
}
function updateEnergy(){
  if(!current) return;
  const r=current.r;
  const cap=el('capacity').valueAsNumber, use=el('use').valueAsNumber, soc=el('soc').valueAsNumber;
  const kwh=r.summary.lengthInMeters/100000*use;
  el('energy').textContent=cap>0 && use>0 && Number.isFinite(soc)?'Anslått forbruk '+kwh.toFixed(1)+' kWh · '+(soc*cap/100>=kwh?'anslått '+Math.round(soc-100*kwh/cap)+' % ved mål uten lading.':'trenger minst '+(kwh-soc*cap/100).toFixed(1)+' kWh ekstra uten reserve.'):'Fyll inn bilverdier for energianslag.';
}
function render(){
  if(!current) return;
  const {stations,hotels,chargers,r}=current;
  const networks=[...el('operators').querySelectorAll('input:checked')].map(e=>e.value);
  const stops=stations.filter(p=>Lade.eligible(p,networks,el('strict').checked,el('ionityCard').checked)).sort((a,b)=>a.detourOffset-b.detourOffset);
  const unknownNetworks=el('strict').checked?[]:stations.filter(p=>!Lade.network(p));
  if(current.markerStations!==stations) {
    Cockpit.setStations(stations);
    current.markerStations=stations;
  }
  updateEnergy();
  el('stops').replaceChildren();
  for(const p of stops) el('stops').append(stationArticle(p));
  if(!stops.length){
    const empty=current.loading?'Søker langs ruten …':current.stationError?'Søket etter ladestasjoner mislyktes. '+current.stationError:
      stations.length?'Ingen av de hentede CCS-stasjonene passer valgte avtaler og filter.':'Søket returnerte ingen CCS-stasjoner langs ruten.';
    el('stops').textContent=empty;
  }
  if(!el('strict').checked){
    const others=unknownNetworks;
    if(others.length){
      const group=document.createElement('details');
      group.append(node('summary','Øvrige CCS-stasjoner ('+others.length+')'));
      for(const p of others) group.append(stationArticle(p));
      el('stops').append(group);
    }
  }
  el('hotels').replaceChildren();
  for(const match of HotelSearch.matches(hotels,chargers)) el('hotels').append(hotelArticle(match));
  if(!el('hotels').children.length) el('hotels').textContent=current.loading?'Søker etter hotellading …':
    current.hotelErrors?.length?'Hotellsøket er ufullstendig. Ingen bekreftede treff i dataene som ble hentet.':
    'Ingen hotelltreff med dokumentert lading eller registrert 11/22 kW-lader innen 1 km.';

}
for(const id of ['operators','strict','ionityCard','soc','capacity','use','departureSoc','arrivalSoc','stopPreference','chargePower']) {
  el(id).addEventListener('input',()=>{
    if(selected)stopWatch();
    render();
    if(current && !current.loading)Journey.reconfigure(current.r,current.a,current.b,current.stations);
    else if(!current)Journey.reconfigureStored();
  });
}
for(const id of ['avoidTolls','avoidMotorways','avoidFerries','avoidBorders']){
  el(id).addEventListener('change',()=>{
    if(!current && el('trip').hidden && !busy)return;
    const origin=Journey.current()?.origin;
    addressChanged();
    if(origin) selectPlace('from',{...origin,label:origin.label || origin.lat+', '+origin.lon});
    el('message').textContent='Rutevalgene er endret. Beregn ruten med de nye valgene.';
    Cockpit.reveal(el('submit'));
  });
}
async function planRoute(selection=null){
  if(busy)return;
  if(!selection)RouteOptions.reset();
  const revision=++searchRevision;
  busy=true;current=null;Cockpit.setOverview([]);Cockpit.setStations(null);Journey.detach();stopSpeed();
  el('result').hidden=true;el('submit').disabled=true;
  try{
    el('message').textContent='Henter kjørerute …';
    const [a,b]=selection?[selection.a,selection.b]:await Promise.all([locate('from'),locate('to')]);
    if(revision!==searchRevision)return;
    const r=selection?.road || await route(a,b), pts=r.legs.flatMap(l=>l.points);
    if(revision!==searchRevision)return;
    document.activeElement?.blur();hideKey();
    Places.planned(a,b,el('roundTrip').checked);Cockpit.setOverview(pts);
    el('map').replaceChildren(Cockpit.mapButton('Vis hele ruten på kartet',false));
    el('routeHeading').textContent=el('roundTrip').checked?'Utreisen':'Hele ruten';
    el('nav').replaceChildren();el('summary').textContent=a.label+' → '+b.label+' · '+Math.round(r.summary.lengthInMeters/1000)+' km · '+Math.ceil(r.summary.travelTimeInSeconds/60)+' min';
    current={r,a,b,stations:[],hotels:[],chargers:[],loading:true};render();el('result').hidden=false;
    el('message').textContent='Søker etter ladere og hoteller …';
    const step=Math.max(1,Math.ceil(pts.length/1000)), points=pts.filter((_,i)=>i%step===0 || i===pts.length-1).map(p=>({lat:p.latitude,lon:p.longitude}));
    const along=params=>Corridor.search(api,{maxDetourTime:600,limit:20,spreadingMode:'plan',...params},{route:{points}}).then(d=>d.results);
    const networks=[...el('operators').querySelectorAll('input:checked')].map(box=>box.value);
    const strict=el('strict').checked, ionity=el('ionityCard').checked;
    const jobs=await Promise.allSettled([
      Corridor.stations(api,pts,p=>Lade.eligible(p,networks,strict,ionity)),
      along({categorySet:7314}),
      along({categorySet:7309,connectorSet:[...Lade.ac,Lade.ccs].join(','),minPowerKW:11,maxPowerKW:22}),
      HotelSearch.destination(api,b)
    ]);
    if(!current || current.r!==r)return;
    const [stops,hotels,chargers,area]=jobs;
    current.loading=false;
    const errors=[];
    if(stops.status==='fulfilled'){
      current.stations=stops.value.stations;
      if(stops.value.failedSections){
        current.stationWarning='Ufullstendige ladedata for '+stops.value.failedSections+' av '+stops.value.totalSections+' rutedeler.';
        errors.push(current.stationWarning);
      }
    }else{
      current.stationError=stops.reason.message;
      errors.push('Ladestasjoner: '+current.stationError);
    }
    const hotelErrors=[];
    if(hotels.status==='fulfilled')current.hotels=hotels.value;else hotelErrors.push('Hoteller langs ruten: '+hotels.reason.message);
    if(chargers.status==='fulfilled')current.chargers=chargers.value;else hotelErrors.push('Hotelladere langs ruten: '+chargers.reason.message);
    if(area.status==='fulfilled'){
      current.hotels.push(...area.value.hotels);
      current.chargers.push(...area.value.chargers);
      hotelErrors.push(...area.value.errors);
    }else hotelErrors.push('Hoteller ved reisemålet: '+area.reason.message);
    current.hotelErrors=hotelErrors;
    const journey=Journey.begin(r,a,b,current.stations,selection?.reference || null,current.stationError || current.stationWarning || '');
    Cockpit.showTrip();
    errors.push(...hotelErrors);
    render();el('message').textContent=errors.length?'Ufullstendig søk. '+errors.join(' '):'Viser treff langs ruten og ved reisemålet. Kartdata © TomTom';

    await journey;
  }catch(e){if(revision===searchRevision){el('message').textContent=e.message;Cockpit.notice(e.message);}}finally{busy=false;el('submit').disabled=false;}
}
el('roundTrip').addEventListener('change',addressChanged);
el('plan').onsubmit=e=>{e.preventDefault();planRoute();};
el('obd').onclick=()=>{
  if(window.webkit?.messageHandlers?.obd) window.webkit.messageHandlers.obd.postMessage('connect');
  else el('battery').textContent='Direkte Bluetooth krever iPhone-utgaven. Oppgi batteriprosent manuelt her.';
};
let obdAvailable=false;
function freshObdSoc(){return Driving.freshSoc();}
window.obdFrame=frame=>{
  const soc=Lade.parseSoc(frame);
  if(soc===null){el('battery').textContent='Ingen gyldig SOC i siste OBD-svar.';return;}
  el('soc').value=soc;Cockpit.updateSoc();obdAvailable=true;
  el('battery').textContent='OBD-II · '+soc.toLocaleString('nb-NO')+' % · '+new Date().toLocaleTimeString('nb-NO');
  Driving.setSoc(soc);Journey.obdSample();updateEnergy();
};
window.obdStatus=message=>{
  el('battery').textContent=message;
  if(obdAvailable){Driving.staleSoc();obdAvailable=false;Journey.obdSample();}
};
setInterval(()=>{
  if(obdAvailable && freshObdSoc()===null){
    obdAvailable=false;Journey.obdSample();el('battery').textContent='OBD-data er utløpt. Kontroller sist viste verdi før planlegging.';
  }
},5000);
function manualSoc(){
  obdAvailable=false;Driving.setSoc(el('soc').valueAsNumber,'manual');
  el('battery').textContent='Manuell batteriprosent';
}
el('soc').addEventListener('input',manualSoc);
Cockpit.mount({
  key:keyInput.value.trim(),position,changedSoc:manualSoc,
  nearby:async center=>{
    const data=await api('search/2/nearbySearch/.json',{...center,radius:15000,limit:50,categorySet:7309,connectorSet:Lade.ccs});
    return (data.results || []).filter(p=>p.position && p.poi);
  }
});
Places.mount({
  usePlaces(points){
    if(points.from && el('roundTrip').checked!==Boolean(points.roundTrip)){
      el('roundTrip').checked=Boolean(points.roundTrip);addressChanged();
    }
    for(const id of ['from','to'])if(points[id])selectPlace(id,points[id]);
    el('originDetails').open=true;
    Cockpit.reveal(el('originDetails'));
  },
  currentPlace(id){return chosen.get(id) || coordinates(el(id).value);},
  position
});
RouteOptions.mount(el('routeOptions'),{
  load(){
    if(!current || current.loading || busy)throw Error('Vent til ruten er ferdig beregnet.');
    return routeChoices(current.a,current.b,true,2);
  },
  async select(road,reference){
    if(!current || busy)throw Error('Vent til beregningen er ferdig.');
    await planRoute({road,reference,a:current.a,b:current.b});
    if(!Journey.current())throw Error('Veivalget kunne ikke brukes med denne ladeplanen.');
  }
});
Driving.mount();
Driving.setKey(keyInput.value.trim());
Journey.resume();
