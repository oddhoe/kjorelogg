'use strict';
const el = id=>document.getElementById(id);
function node(tag,value){ const n=document.createElement(tag); n.textContent=value; return n; }
for(const name of Lade.operators){
  const box=document.createElement('input'); box.type='checkbox'; box.checked=true; box.value=name;
  const label=node('label',' '+name); label.prepend(box); el('operators').append(label);
}
let current, selected, timer, generation=0, lastSample=0, busy=false;
const api=async(path,params={},body)=>{
  const url=new URL('https://api.tomtom.com/'+path);
  url.search=new URLSearchParams({...params,key:el('key').value.trim()});
  const res=await fetch(url,{method:body?'POST':'GET',body:body && JSON.stringify(body),headers:body?{'Content-Type':'application/json'}:{},signal:AbortSignal.timeout(20000),cache:'no-store'});
  if(!res.ok) throw Error('TomTom svarte '+res.status+(res.status===403?' · sjekk tilgang til valgt API.':'.'));
  return res.json();
};
function position(){
  return new Promise((resolve,reject)=>navigator.geolocation.getCurrentPosition(p=>resolve({lat:p.coords.latitude,lon:p.coords.longitude}),()=>reject(Error('GPS-posisjon mangler. Sjekk stedstilgang.')),{enableHighAccuracy:true,timeout:15000,maximumAge:10000}));
}
el('gps').onclick=async()=>{try{const p=await position();el('from').value=p.lat.toFixed(6)+','+p.lon.toFixed(6);el('from').dispatchEvent(new Event('input'));}catch(e){el('message').textContent=e.message;}};
const chosen = new Map();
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
    button.onclick=()=>{el(id).value=option.label;chosen.set(id,option);list.replaceChildren();};
    list.append(button);
  }
}
for(const id of ['from','to']) {
  const field=el(id); let pending;
  field.addEventListener('input',()=>{
    const query=field.value.trim();
    if(current){Journey.reset();stopWatch();stopSpeed();el('result').hidden=true;current=null;}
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
      } catch { if(field.value.trim()===query) el(id+'List').textContent='Adresseforslag utilgjengelige.'; }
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
  keyInput.value='';el('keyStatus').textContent='Lagret nøkkel fjernet.';keyInput.focus();
};
async function route(a,b,details=true){
  const data=await api('routing/1/calculateRoute/'+[a,b].map(p=>p.lat+','+p.lon).join(':')+'/json',{traffic:true,routeRepresentation:details?'polyline':'summaryOnly'});
  if(!data.routes?.length) throw Error('Fant ingen kjørbar rute.');
  return data.routes[0];
}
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
      const r=await route(await position(),p.position,false);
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
function draw(points,container=el('map')){
  const width=640,height=360;
  const projected=points.map(p=>Lade.mercator(p.latitude,p.longitude));
  const bounds=a=>a.reduce(([lo,hi],n)=>[Math.min(lo,n),Math.max(hi,n)],[Infinity,-Infinity]);
  const [x,X]=bounds(projected.map(p=>p.x)),[y,Y]=bounds(projected.map(p=>p.y));
  const cx=(x+X)/2,cy=(y+Y)/2;
  const zoom=Math.min(20,Math.max(0,Math.floor(Math.log2(Math.min((width-48)/((X-x)||1e-10),(height-48)/((Y-y)||1e-10))/256))));
  const scale=256*2**zoom;
  const xy=i=>[width/2+(projected[i].x-cx)*scale,height/2+(projected[i].y-cy)*scale];
  const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
  svg.setAttribute('viewBox','0 0 '+width+' '+height);svg.setAttribute('aria-label','Veikart med beregnet rute');
  const base=document.createElementNS(ns,'image');
  const params=new URLSearchParams({key:el('key').value.trim(),zoom,width,height,format:'png',layer:'basic',style:'main',center:(cx*360-180)+','+(Math.atan(Math.sinh(Math.PI*(1-2*cy)))*180/Math.PI)});
  base.setAttribute('width',width);base.setAttribute('height',height);
  const caption=node('small','Kart © TomTom');
  base.addEventListener('error',()=>{caption.textContent='Kartbakgrunn utilgjengelig. Sjekk tilgang til Map Display API. Linjen viser beregnet rute.';});
  base.setAttribute('href','https://api.tomtom.com/map/1/staticimage?'+params);
  svg.append(base);
  const line=document.createElementNS(ns,'polyline'); line.setAttribute('points',points.map((_,i)=>xy(i).join(',')).join(' '));
  for(const [k,v] of Object.entries({fill:'none',stroke:'#16745e','stroke-width':4})) line.setAttribute(k,v);
  svg.append(line); for(const i of [0,points.length-1]){const [cx,cy]=xy(i),c=document.createElementNS(ns,'circle'); c.setAttribute('cx',cx);c.setAttribute('cy',cy);c.setAttribute('r',6);c.setAttribute('fill',i?'#243942':'#ed803e');svg.append(c);}
  container.replaceChildren(svg,caption);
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
  const a=article(p.poi.name,distance+payment,p.position);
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
function render(){
  if(!current) return;
  const {stations,hotels,chargers,r}=current;
  const networks=[...el('operators').querySelectorAll('input:checked')].map(e=>e.value);
  const stops=stations.filter(p=>Lade.eligible(p,networks,el('strict').checked,el('ionityCard').checked)).sort((a,b)=>a.detourOffset-b.detourOffset);
  const cap=el('capacity').valueAsNumber, use=el('use').valueAsNumber, soc=el('soc').valueAsNumber;
  const kwh=r.summary.lengthInMeters/100000*use;
  el('energy').textContent=cap>0 && use>0 && Number.isFinite(soc)?'Anslått forbruk '+kwh.toFixed(1)+' kWh · '+(soc*cap/100>=kwh?'anslått '+Math.round(soc-100*kwh/cap)+' % ved mål uten lading.':'trenger minst '+(kwh-soc*cap/100).toFixed(1)+' kWh ekstra uten reserve.'):'Fyll inn bilverdier for energianslag.';
  el('stops').replaceChildren();
  for(const p of stops) el('stops').append(stationArticle(p));
  if(!stops.length){
    const empty=current.loading?'Søker langs ruten …':current.stationError?'Søket etter ladestasjoner mislyktes. '+current.stationError:
      stations.length?'Ingen av de hentede CCS-stasjonene passer valgte avtaler og filter.':'Søket returnerte ingen CCS-stasjoner langs ruten.';
    el('stops').textContent=empty;
  }
  if(!el('strict').checked){
    const others=stations.filter(p=>!Lade.network(p));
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
for(const id of ['operators','strict','ionityCard','soc','capacity','use','departureSoc']) el(id).addEventListener('input',()=>{if(selected)stopWatch(); render();if(current && !current.loading)Journey.reconfigure(current.r,current.a,current.b,current.stations);});
el('plan').onsubmit=async e=>{
  e.preventDefault(); if(busy)return; busy=true;Journey.reset();stopWatch();current=null;el('result').hidden=true;el('submit').disabled=true;
  try{
    el('message').textContent='Henter kjørerute …';
    const [a,b]=await Promise.all([locate('from'),locate('to')]);
    const r=await route(a,b), pts=r.legs.flatMap(l=>l.points);
    document.activeElement?.blur();hideKey();draw(pts);el('nav').replaceChildren();el('summary').textContent=a.label+' → '+b.label+' · '+Math.round(r.summary.lengthInMeters/1000)+' km · '+Math.ceil(r.summary.travelTimeInSeconds/60)+' min';
    current={r,a,b,stations:[],hotels:[],chargers:[],loading:true};render();el('result').hidden=false;
    el('message').textContent='Søker etter ladere og hoteller …';
    const step=Math.max(1,Math.ceil(pts.length/1000)), points=pts.filter((_,i)=>i%step===0 || i===pts.length-1).map(p=>({lat:p.latitude,lon:p.longitude}));
    const along=params=>Corridor.search(api,{maxDetourTime:600,limit:20,spreadingMode:'plan',...params},{route:{points}}).then(d=>d.results);
    const jobs=await Promise.allSettled([
      Corridor.stations(api,pts),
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
      if(stops.value.failedSections) errors.push('Ladestasjoner mangler for '+stops.value.failedSections+' av '+stops.value.totalSections+' rutedeler.');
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
    Journey.begin(r,a,b,current.stations);
    errors.push(...hotelErrors);
    render();el('message').textContent=errors.length?'Ufullstendig søk. '+errors.join(' '):'Viser treff langs ruten og ved reisemålet. Kartdata © TomTom';

  }catch(e){el('message').textContent=e.message;}finally{busy=false;el('submit').disabled=false;}
};
el('obd').onclick=()=>{
  if(window.webkit?.messageHandlers?.obd) window.webkit.messageHandlers.obd.postMessage('connect');
  else el('battery').textContent='Direkte Bluetooth krever iPhone-utgaven. Oppgi batteriprosent manuelt her.';
};
window.obdFrame=frame=>{const soc=Lade.parseSoc(frame);if(soc===null){el('battery').textContent='Ingen gyldig SOC i siste OBD-svar.';return;}lastSample=Date.now();el('soc').value=soc;el('battery').textContent='OBD-II · rå batteriprosent '+soc+' % · '+new Date().toLocaleTimeString('nb-NO');render();};
window.obdStatus=s=>{el('battery').textContent=s;};
setInterval(()=>{if(lastSample && Date.now()-lastSample>45000){lastSample=0;el('battery').textContent='OBD-data er utløpt. Kontroller sist viste verdi før planlegging.';}},5000);

Journey.resume();
