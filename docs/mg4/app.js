'use strict';
const el = id=>document.getElementById(id);
function node(tag,value){ const n=document.createElement(tag); n.textContent=value; return n; }
for(const name of Lade.operators){
  const box=document.createElement('input'); box.type='checkbox'; box.checked=true; box.value=name;
  const label=node('label',' '+name); label.prepend(box); el('operators').append(label);
}
let current, selected, timer, generation=0, busy=false;
const api=TomTomApi.create({getKey:()=>el('key').value.trim()});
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
const pendingSuggestions = new WeakMap();
const contactBridge=window.webkit?.messageHandlers?.destinationContacts;
const contactButton=el('contactSearch');
let contactsOnly=false;
function setContactMode(active) {
  contactsOnly=active;
  contactButton.setAttribute('aria-pressed',String(active));
  el('to').placeholder=active?'Navn eller telefonnummer i Kontakter':'Adresse, sted eller firmanavn';
}
if(contactBridge){
  contactButton.hidden=false;
  contactButton.onclick=async()=>{
    const active=!contactsOnly;
    setContactMode(active);
    const field=el('to');
    field.value='';chosen.delete('to');cancelSuggestions(field);addressChanged();showOptions('to',[]);
    field.focus();
    if(active){
      try { await contactBridge.postMessage({action:'access'}); }
      catch(error){ if(contactsOnly)el('toList').textContent=error.message || String(error); }
    }
  };
}
function isContactQuery(id,value){
  const numeric=/^[+()\p{N}.\s-]+$/u.test(value) && /\p{N}/u.test(value);
  return (id==='to' && contactsOnly) || (numeric && !/^\d{4}$/.test(value));
}
async function mapOptions(value,local){
  let maps;
  try {
    maps=await suggestions(value);
  } catch(error) {
    if(!local.length)throw error;
    maps=[{notice:true,label:'Kartsøket er utilgjengelig. Prøv igjen.'}];
  }
  if(!maps.length && local.length)maps=[{notice:true,label:'Ingen karttreff.'}];
  return [...maps,...local];
}
async function destinationOptions(id,value,waiting=()=>true){
  const required=isContactQuery(id,value);
  if(id!=='to' || !contactBridge){
    if(required)throw Error('Telefonsøk krever Kontakter i iPhone-appen.');
    return suggestions(value);
  }
  let matches;
  try {
    matches=await contactBridge.postMessage({action:required?'search':'suggest',query:value});
  } catch(error) {
    if(required)throw error;
    matches=[];
  }
  if(!waiting())return [];
  const local=matches.map(contact=>({contact,type:'Kontakt',label:[contact.name,contact.detail].filter(Boolean).join(' · ')}));
  if(required)return local;
  // Never turn a person match into a network query without a separate user action.
  if(matches.some(row=>row.allowMap!==true)){
    return [{confirm:value,label:'Søk også etter firma eller adresse · send søketeksten til karttjenesten'},...local];
  }
  return mapOptions(value,local);
}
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
function selectPlace(id,place,changed=addressChanged){
  const field=el(id);
  if(field.value!==place.label || chosen.get(id)!==place) changed();
  cancelSuggestions(field);
  if(id==='to' && contactsOnly)setContactMode(false);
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
    countrySet:'NO,SE,DK',typeahead:true,idxSet:'Geo,PAD,Addr,Str,POI',limit:6
  });
  return data.results.filter(r=>r.position && r.address).map(r=>({
    ...r.position,type:r.poi?'Firma/sted':r.type==='Geography'?'Sted':'Adresse',label:[r.poi?.name,r.address.freeformAddress || r.address.municipality,r.address.country].filter(Boolean).join(', ')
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
    options=Lade.photonPlaces(await response.json(),value,true);
  } catch(error) {
    if(!el('key').value.trim()) throw error;
  }
  const normalized=value.trim().toLowerCase();
  if(el('key').value.trim() && !options.some(o=>o.label.toLowerCase().startsWith(normalized))){
    try {
      const tomtom=await tomtomSuggestions(value);
      const matches=tomtom.filter(o=>o.label.toLowerCase().startsWith(normalized));
      const merged=[...matches,...options,...tomtom];
      options=merged.filter((o,i)=>merged.findIndex(other=>other.label===o.label)===i).slice(0,6);
    } catch(error){if(!options.length)throw error;}
  }
  if(options.length) {
    if(addressCache.size>=50) addressCache.delete(addressCache.keys().next().value);
    addressCache.set(cacheKey,options);
  }
  return options;
}
function showOptions(id,options,changed=addressChanged) {
  const list=el(id+'List');
  list.replaceChildren();
  for(const option of options) {
    const button=node('button',option.type?option.type+' · '+option.label:option.label);
    button.type='button';
    button.disabled=!!option.notice || (!!option.contact && !option.contact.address);
    button.onclick=async()=>{
      if(button.disabled)return;
      if(!option.contact && !option.confirm){selectPlace(id,option,changed);el(id).blur();return;}
      const field=el(id), query=field.value;
      if(option.confirm && (option.confirm!==query.trim() || isContactQuery(id,option.confirm)))return;
      cancelSuggestions(field);
      const request={};
      pendingSuggestions.set(field,request);
      const waiting=()=>pendingSuggestions.get(field)===request && field.value===query && field.isConnected;
      if(option.confirm){
        button.disabled=true;
        const rows=await mapOptions(option.confirm,options.filter(row=>row.contact));
        if(waiting())showOptions(id,rows,changed);
        return;
      }
      try {
        const place=await contactBridge.postMessage({action:'resolve',address:option.contact.address});
        if(waiting()){selectPlace(id,place,changed);field.blur();}
      } catch(error){if(waiting())list.textContent=error.message || String(error);}
    };
    list.append(button);
  }
}
function cancelSuggestions(field) {
  clearTimeout(pendingSuggestions.get(field)?.timer);
  pendingSuggestions.delete(field);
}
function bindAddress(id,changed=addressChanged,field=el(id)) {
  field.addEventListener('input',()=>{
    const query=field.value.trim();
    changed();
    chosen.delete(id);cancelSuggestions(field);showOptions(id,[]);
    if(query.length<2 || coordinates(query)) return;
    el(id+'List').textContent='Søker …';
    const request={};
    pendingSuggestions.set(field,request);
    const waiting=()=>field.isConnected && pendingSuggestions.get(field)===request &&
      field.value.trim()===query && !chosen.has(id);
    request.timer=setTimeout(async()=>{
      if(!waiting())return;
      try {
        const options=await destinationOptions(id,query,waiting);
        if(waiting()){
          showOptions(id,options,changed);
          if(!options.length) el(id+'List').textContent=isContactQuery(id,query)?'Ingen treff i delte kontakter.':'Ingen treff. Prøv firmanavn, sted, adresse eller postnummer.';
        }
      } catch(error) { if(waiting()) el(id+'List').textContent=isContactQuery(id,query)?(error.message || String(error)):'Adresseforslag utilgjengelige.'; }
    },450);
  });
}
for(const id of ['from','to'])bindAddress(id);
async function locate(id,changed=addressChanged){
  const field=el(id);
  const revision=searchRevision;
  const value=field.value.trim(), coords=coordinates(value), selection=chosen.get(id);
  if(coords) return coords;
  if(selection?.label===value) return selection;
  const options=await destinationOptions(id,value,()=>revision===searchRevision && el(id)===field && field.value.trim()===value);
  if(revision!==searchRevision || el(id)!==field || field.value.trim()!==value) throw Error('Adressen ble endret. Beregn ruten på nytt.');
  if(!options.length) throw Error(isContactQuery(id,value)?'Ingen treff i delte kontakter.':'Fant ingen adresse for '+value);
  showOptions(id,options,changed);Cockpit.reveal(field);field.focus();
  throw Error('Velg adressen i trefflisten.');
}
const Waypoints=(()=>{
  const list=el('viaPlaces');
  let serial=0;
  function renumber(){
    [...list.children].forEach((row,i)=>{
      const number=i+1;
      const isCharger=chosen.get(row.querySelector('.via-address').id)?.chargeStation;
      row.querySelector('label').textContent=(isCharger?'Ladestopp ':'Mellomstopp ')+number;
      for(const [action,text,disabled] of [
        ['up','Flytt mellomstopp '+number+' opp',i===0],
        ['down','Flytt mellomstopp '+number+' ned',number===list.children.length],
        ['remove','Fjern mellomstopp '+number,false]
      ]){
        const button=row.querySelector('[data-action="'+action+'"]');
        button.disabled=disabled;button.setAttribute('aria-label',text);button.title=text;
      }
    });
  }
  function add(place){
    const row=node('div',''),id='viaPlace'+(++serial);
    row.className='waypoint';
    const label=node('label','');label.htmlFor=id;
    const field=node('input','');field.id=id;field.autocomplete='off';field.enterKeyHint='search';
    field.placeholder='Adresse eller sted';field.setAttribute('aria-controls',id+'List');
    const options=node('div','');options.className='suggest';options.id=id+'List';
    options.setAttribute('aria-live','polite');
    const actions=node('div','');actions.className='waypoint-actions';
    for(const [action,caption] of [['up','↑'],['down','↓'],['remove','Fjern']]){
      const button=node('button',caption);button.type='button';button.className='light';button.dataset.action=action;
      button.onclick=()=>{
        addressChanged();
        if(action==='up')list.insertBefore(row,row.previousElementSibling);
        else if(action==='down')list.insertBefore(row.nextElementSibling,row);
        else {
          const next=row.nextElementSibling || row.previousElementSibling;
          chosen.delete(id);row.remove();(next?.querySelector('input') || el('addVia')).focus();
        }
        renumber();
      };
      actions.append(button);
    }
    const returnLabel=node('label','Også på returen');returnLabel.className='return-via';
    const include=node('input','');include.type='checkbox';include.checked=place?.alsoReturn===true;
    include.onchange=addressChanged;returnLabel.prepend(include);
    field.className='via-address';row.append(label,actions,field,options,returnLabel);list.append(row);bindAddress(id);field.addEventListener('input',renumber);
    if(place){field.value=place.label;chosen.set(id,place);}
    return field;
  }
  el('addVia').onclick=()=>{
    const field=add();renumber();Cockpit.reveal(field);field.focus();
  };
  function restore(places=[]){
    for(const input of list.querySelectorAll('.via-address'))chosen.delete(input.id);
    list.replaceChildren();for(const place of places)add(place);renumber();
  }
  function resolve(){
    const filled=[...list.querySelectorAll('.via-address')].filter(input=>input.value.trim());
    return Promise.all(filled.map(async input=>{
      const place=await locate(input.id);
      const alsoReturn=el('roundTrip').checked && input.closest('.waypoint')?.querySelector('.return-via input').checked;
      const point={lat:place.lat,lon:place.lon,label:place.label};
      if(place.chargeStation)point.chargeStation=place.chargeStation;
      if(alsoReturn)point.alsoReturn=true;
      return point;
    }));
  }
  function visitEditor(onPick){
    const id='nextVisitPlace',box=node('details',''),heading=node('summary','Legg til et besøk underveis');
    box.className='visit-editor';
    const inner=node('div','');inner.className='details-inner';
    const label=node('label','Besøksadresse');label.htmlFor=id;
    const input=node('input','');input.id=id;input.autocomplete='off';input.enterKeyHint='go';
    input.placeholder='Adresse, sted eller koordinater';input.setAttribute('aria-controls',id+'List');
    const list=node('div','');list.id=id+'List';list.className='suggest';list.setAttribute('aria-live','polite');
    const save=node('button','Legg inn som neste besøk');save.type='button';save.disabled=true;
    const status=node('small','');status.setAttribute('role','status');
    // Edits inside the active trip leave its navigation and endpoints intact.
    chosen.delete(id);
    const edited=()=>{save.disabled=!input.value.trim();status.textContent='';};
    bindAddress(id,edited,input);
    save.onclick=async()=>{
      if(!input.value.trim() || save.disabled)return;
      save.disabled=true;status.textContent='';
      try{
        const place=await locate(id,edited);
        if(!input.isConnected)return;
        input.readOnly=true;list.replaceChildren();
        if(await onPick(place)===false){status.textContent='Besøket kunne ikke legges inn.';return;}
        if(input.isConnected){chosen.delete(id);input.value='';box.open=false;}
      }catch(error){status.textContent=error.message || 'Besøket kunne ikke legges inn.';}
      finally{input.readOnly=false;save.disabled=!input.value.trim();}
    };
    input.onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();save.click();}};
    inner.append(label,input,list,save,status);box.append(heading,inner);
    return box;
  }
  function addStation(place){
    const existing=[...list.querySelectorAll('.via-address')].some(input=>{
      const other=chosen.get(input.id);
      return other?.chargeStation && Lade.distance(other,place)<10;
    });
    if(existing)throw Error('Denne ladestasjonen er allerede lagt inn.');
    addressChanged();add(place);renumber();
  }
  return {resolve,restore,visitEditor,addStation};
})();
function clearTripDestination(){
  ++searchRevision;
  replanRevision=null;busy=false;el('submit').disabled=false;
  const destination=el('to');
  cancelSuggestions(destination);
  destination.value='';
  chosen.delete('to');showOptions('to',[]);
  Waypoints.restore([]);el('roundTrip').checked=false;
  Places.close();RouteOptions.reset();stopSpeed();
}
function recordedDuration(seconds,partial,missing='Ukjent'){
  if(!Number.isFinite(seconds) || seconds<0 || (partial && seconds===0))return missing;
  if(seconds>0 && seconds<1)return partial?'Under 1 sek registrert':'Under 1 sek';
  const minutes=Math.floor(seconds/60),hours=Math.floor(minutes/60);
  let duration;
  if(hours)duration=hours+' t'+(minutes%60?' '+minutes%60+' min':'');
  else if(minutes || !seconds)duration=minutes+' min';
  else duration=Math.floor(seconds)+' sek';
  return partial?'Minst '+duration:duration;
}
function showTripReport(report,sendToCar=true){
  const arrived=report.reason==='arrived';
  const destination=arrived?'Fremme ved '+report.destination:'Tur avsluttet · Planlagt reisemål '+report.destination;
  const driving=recordedDuration(report.drivingSeconds,report.partialDriving);
  const charging=recordedDuration(report.chargingSeconds,report.partialCharging,'Ikke registrert');
  const stops=recordedDuration(report.stopSeconds,report.partialStops);
  el('reportDestination').textContent=destination;
  const distance=Number.isFinite(report.metres)?(report.metres/1000).toLocaleString('nb-NO',{maximumFractionDigits:1})+' km'+(report.partialDistance?' (delvis)':''):'Ikke registrert';
  el('reportDistance').textContent=distance;
  el('reportDriving').textContent=driving;
  el('reportCharging').textContent=charging;
  el('reportStops').textContent=stops;
  const notes=['Kjøretid følger aktiv kjøreveiledning.'];
  if(report.stopCount || report.partialStops){
    notes.push('Ladetid måles fra «Start lading». Tid ved ladestopp inkluderer ventetid.');
  }else notes.push('Ingen registrerte ladestopp.');
  if(report.partialDriving || report.partialStops)notes.push('Tidsregistreringen er ufullstendig.');
  el('reportNote').textContent=notes.join(' ');
  el('tripReport').hidden=false;
  Cockpit.expand();
  el('plannerSheet').scrollTop=0;
  el('reportTitle').focus({preventScroll:true});
  if(sendToCar)Driving.showTripReport?.({title:destination,distance:'Kjørt (GPS) '+distance,driving:'Kjøretid '+driving,
    charging:'Ladetid '+charging,stops:'Tid ved ladestopp '+stops});
}
function dismissTripReport(){
  el('tripReport').hidden=true;
  TripMemory.dismissReport();
}
el('reportDone').onclick=()=>{
  dismissTripReport();
  el('to').focus();
};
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
async function routeChoices(a,b,details,alternatives=0,reference=routeReference,anchors=[],heading){
  const avoidOptions={avoidTolls:'tollRoads',avoidMotorways:'motorways',avoidFerries:'ferries',avoidBorders:'borderCrossings'};
  const avoid=Object.keys(avoidOptions).filter(id=>el(id).checked).map(id=>avoidOptions[id]);
  const base={traffic:true,travelMode:'car',routeRepresentation:details?'polyline':'summaryOnly',avoid};
  if(Number.isInteger(heading) && heading>=0 && heading<360)base.vehicleHeading=heading;
  if(alternatives)base.maxAlternatives=alternatives;
  if(details)Object.assign(base,{instructionsType:'text',language:'nb-NO'});
  const via=anchors.length?anchors:details && !alternatives && reference?RouteOptions.via(reference,a,b):[];
  const path='routing/1/calculateRoute/'+[a,...via,b].map(p=>p.lat+','+p.lon).join(':')+'/json';
  let data;
  if(details){
    try{
      data=await api(path,{...base,sectionType:['speedLimit','country','ferry','tollRoad','tunnel'],extendedRouteRepresentation:['distance','travelTime']});
    }catch(error){
      // Some subscriptions have routing but do not grant every enrichment.
      if(!/ (400|403)\b/.test(error.message))throw error;
      data=await api(path,base);
    }
  }else data=await api(path,base);
  if(!data.routes?.length)throw Error('Fant ingen kjørbar rute.');
  return data.routes;
}
async function route(a,b,details=true,reference=routeReference,heading){return (await routeChoices(a,b,details,0,reference,[],heading))[0];}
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
let speedWatch=null, speedTimer, speedGeneration=0;
function stopSpeed(){
  speedGeneration++;
  if(speedWatch!==null) navigator.geolocation.clearWatch(speedWatch);
  clearInterval(speedTimer);speedWatch=null;el('speed').textContent='';
  el('speed').style.color='';
  el('speedToggle').textContent='Vis fart og fartsgrense';
}
el('speedToggle').onclick=()=>{
  if(speedWatch!==null){stopSpeed();return;}
  if(!navigator.geolocation){el('speed').textContent='GPS utilgjengelig';return;}
  el('speedToggle').textContent='Stopp fartsmåling';el('speed').textContent='Venter på GPS …';
  const generation=++speedGeneration;
  let last;
  function displaySpeed(){
    if(!last || generation!==speedGeneration)return;
    const {kmh,limit,source,speeding}=RoadSpeed.read(last);
    el('speed').textContent=(kmh==null?'Fart ukjent':kmh+' km/t')+' · Grense '+(limit==null?'–':limit+' km/t · '+source);
    el('speed').style.color=speeding?'#ff655e':'';
  }
  speedTimer=setInterval(displaySpeed,1000);
  speedWatch=navigator.geolocation.watchPosition(p=>{
    if(generation!==speedGeneration || (last && last.timestamp>=p.timestamp))return;
    last=p;
    if(Date.now()-p.timestamp<=10000) Cockpit.setPosition({lat:p.coords.latitude,lon:p.coords.longitude});
    displaySpeed();
  },()=>{
    if(generation!==speedGeneration)return;
    stopSpeed();el('speed').textContent='GPS utilgjengelig';
  },{enableHighAccuracy:true,maximumAge:0,timeout:10000});
};
document.addEventListener('visibilitychange',()=>{if(document.hidden)stopSpeed();});
function article(name,info,position){
  const a=node('article','');a.append(node('strong',name),node('p',info));
  a.append(navigation(position));return a;
}
let stationActionPending=false;
function stationActions(station){
  const actions=node('div','');actions.className='station-actions';
  const add=node('button','Legg til på ruten'), drive=node('button','Kjør til ladestasjonen');
  add.type=drive.type='button';add.className='light';
  drive.append(node('small','Ny rute fra min posisjon'));drive.setAttribute('aria-label','Kjør til ladestasjonen');
  actions.append(add,drive);
  async function select(direct){
    if(stationActionPending || busy){Cockpit.notice('Vent til ruteberegningen er ferdig.');return;}
    const {position:point,poi,id,address,dataSources,chargingPark}=station;
    const place={lat:point.lat,lon:point.lon,label:Lade.stationName(station),
      chargeStation:{id,position:{lat:point.lat,lon:point.lon},poi,address,dataSources,chargingPark}};
    stationActionPending=true;add.disabled=drive.disabled=true;
    try{
      if(el('strict').checked && !Lade.lowReservation(station,el('ionityCard').checked))
        throw Error('Stasjonen mangler en kjent reservasjon under 400 kr med valgt avtale.');
      if(!direct){
        if(Journey.hasTrip()){
          if(await Journey.insertVisit(place))Cockpit.notice('Ladestopp lagt til · '+place.label);
        }else{
          Waypoints.addStation(place);
          if(el('plan').checkValidity())await planRoute();
          else{
            const missing=el('plan').querySelector('input:invalid');
            if(missing)Cockpit.reveal(missing);
            Cockpit.notice('Ladestopp lagt til. Fyll ut turen og velg «Beregn rute».');
          }
        }
        return;
      }
      const invalid=[keyInput,...['soc','capacity','use','arrivalSoc','departureSoc','chargePower'].map(el)]
        .find(input=>!input.validity.valid);
      if(invalid){Cockpit.reveal(invalid);invalid.focus();invalid.reportValidity();return;}
      const rev=searchRevision, trip=Journey.current();
      Cockpit.notice('Henter din posisjon …');
      const here=await position();
      if(rev!==searchRevision || trip!==Journey.current() || busy)return;
      const soc=Journey.batteryAt(here) ?? el('soc').valueAsNumber;
      RouteOptions.reset();
      await Journey.directToStation(place,here,soc);
    }catch(error){Cockpit.notice(error.message);}
    finally{stationActionPending=false;add.disabled=drive.disabled=false;}
  }
  add.onclick=()=>select(false);drive.onclick=()=>select(true);
  return actions;
}
function stationArticle(p){
  const hold=Lade.payment(p,el('ionityCard').checked);
  const payment=hold===null?'Ukjent reservasjon':hold===0?'IONITYs eget RFID-kort · 0 kr':'Mer Connect · 300 kr';
  const distance=Number.isFinite(p.detourOffset)?'Ca. '+Math.round(p.detourOffset/1000)+' km fra start til avkjøring · ':'';
  const a=article(Lade.stationName(p),distance+payment,p.position);
  const b=node('button','Følg ledighet til dette stoppet');
  b.className='light';b.onclick=()=>watch(p);
  a.append(stationActions(p),b);return a;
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
const overviewEnergyModels=new WeakMap();
function overviewModel(rows,opts){
  const {useKWhPer100:base,automaticConsumption:automatic,vehicleId}=opts;
  const factor=opts.calibration?.factor ?? 1;
  const cached=overviewEnergyModels.get(rows);
  if(cached && cached.base===base && cached.automatic===automatic && cached.factor===factor && cached.vehicleId===vehicleId)return cached.model;
  const model=RouteEnergy.model(rows,base,{automatic,factor,vehicleId});
  overviewEnergyModels.set(rows,{base,automatic,factor,vehicleId,model});
  return model;
}
function updateEnergy(){
  if(!current) return;
  const r=current.r;
  const opts=Journey.settings(), cap=opts.capacityKWh,use=opts.useKWhPer100,soc=opts.soc;
  const outgoing=current.segments.filter(s=>!s.returnStop);
  const models=el('environment').checked && outgoing.every(s=>s.energyRows) ? outgoing.map(s=>overviewModel(s.energyRows,opts)) : [];
  const kwh=models.length?models.reduce((sum,m)=>sum+m.total,0):r.summary.lengthInMeters/100000*use;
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
const vehicleSelectionKey='mg4-ladeplan.selected-vehicle.v1';
const vehiclePreferences=new Map();
const preferenceFields={automaticConsumption:'automatic',environment:'environment',use:'manual',
  capacity:'capacity',soc:'soc',chargePower:'chargePower',arrivalSoc:'arrivalSoc',departureSoc:'departureSoc'};
let vehicleProfile=VehicleProfiles.get('mg4');
try{vehicleProfile=VehicleProfiles.get(localStorage.getItem(vehicleSelectionKey));}catch{}
function prefsKey(id){
  const key='mg4-ladeplan.consumption-v1';
  return id==='mg4'?key:key+'.'+id;
}
function readVehiclePreferences(id){
  if(!vehiclePreferences.has(id)){
    let stored;
    try{stored=JSON.parse(localStorage.getItem(prefsKey(id)));}catch{}
    vehiclePreferences.set(id,stored && typeof stored==='object'?stored:{});
  }
  return vehiclePreferences.get(id);
}
function saveVehicleField(id){
  const field=el(id);
  const prefs=readVehiclePreferences(vehicleProfile.id);
  if(field.type==='checkbox')prefs[preferenceFields[id]]=field.checked;
  else if(!field.value)delete prefs[preferenceFields[id]];
  else if(field.validity.valid)prefs[preferenceFields[id]]=field.valueAsNumber;
  else return;
  try{localStorage.setItem(prefsKey(vehicleProfile.id),JSON.stringify(prefs));}catch{}
}
function syncConsumptionFields(){
  const auto=el('automaticConsumption').checked;
  el('use').disabled=auto;el('manualUseLabel').hidden=auto;el('manualUseHelp').hidden=auto;
  el('autoUseHelp').hidden=!auto;
}
function batteryPrompt(){
  return vehicleProfile.obdSupported?'Manuell batteriprosent':'Oppgi batteriprosenten fra ID. Buzz manuelt.';
}
function loadVehicle(profile){
  vehicleProfile=profile;
  const id=profile.id, prefs=readVehiclePreferences(id);
  el('vehicle').value=id;
  el('vehicleDetail').textContent=[profile.variant,profile.referenceLabel].filter(Boolean).join(' · ');
  const image=el('vehicleImage');
  image.hidden=false;image.onerror=()=>{image.hidden=true;};
  image.src=id==='idbuzz'?'idbuzz-gtx.webp?v=665431b138e9':'mg4-silver.webp?v=05dfeb89f1bb';
  el('autoUseHelp').textContent=profile.automaticHint;
  el('obd').hidden=!profile.obdSupported;
  el('chooseObd').hidden=!profile.obdSupported || !window.webkit?.messageHandlers?.obd;
  el('battery').textContent=batteryPrompt();
  el('automaticConsumption').checked=typeof prefs.automatic==='boolean'?prefs.automatic:true;
  el('environment').checked=typeof prefs.environment==='boolean'?prefs.environment:true;
  const defaults={capacity:profile.capacityKWh,use:profile.useKWhPer100,soc:'',chargePower:profile.chargePower,
    arrivalSoc:el('arrivalSoc').defaultValue,departureSoc:el('departureSoc').defaultValue};
  for(const [fieldId,fallback] of Object.entries(defaults)){
    const field=el(fieldId),value=prefs[preferenceFields[fieldId]];
    field.value=Number.isFinite(value) && value>=Number(field.min) && value<=Number(field.max)?value:fallback;
  }
  syncConsumptionFields();
  TripMemory.selectVehicle(id);
  window.webkit?.messageHandlers?.obd?.postMessage({type:'vehicle',vehicleId:id});
  obdAvailable=false;
  Driving.selectVehicle(id);
  Driving.setKey(keyInput.value.trim());
  Cockpit.updateSoc();
  el('tripReport').hidden=true;
  Journey.resume();
  const report=TripMemory.readReport();
  if(report && !Journey.hasTrip()){
    clearTripDestination();
    showTripReport(report,false);
  }
  syncConsumptionFields();
  el('arrivalSoc').dispatchEvent(new Event('change'));
}
el('vehicle').addEventListener('change',()=>{
  const profile=VehicleProfiles.get(el('vehicle').value);
  if(profile.id===vehicleProfile.id)return;
  const hadTrip=Journey.hasTrip();
  addressChanged();Journey.detach();stopWatch();
  if(hadTrip){
    for(const id of ['from','to']){el(id).value='';chosen.delete(id);showOptions(id,[]);}
    Waypoints.restore([]);el('roundTrip').checked=false;
  }
  replanRevision=null;busy=false;el('submit').disabled=false;el('message').textContent='';
  try{localStorage.setItem(vehicleSelectionKey,profile.id);}catch{}
  loadVehicle(profile);
});
for(const id of Object.keys(preferenceFields))el(id).addEventListener('input',()=>{
  saveVehicleField(id);
  if(id==='automaticConsumption')syncConsumptionFields();
});
let replanRevision=null;
for(const id of ['automaticConsumption','environment','operators','strict','ionityCard','soc','capacity','use','departureSoc','arrivalSoc','stopPreference','chargePower']) {
  el(id).addEventListener('input',()=>{
    if(busy){
      addressChanged();replanRevision=searchRevision;
      el('message').textContent='Oppdaterer beregningen med de nye innstillingene …';return;
    }
    if(selected)stopWatch();
    render();
    if(current && !current.loading){
      Journey.reconfigure(current.r,current.a,current.b,current.stations)?.then(()=>updateEnergy());
    }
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
async function planRoute(selection=null,onCarPlanReady=null){
  if(busy)return;
  if(!selection)RouteOptions.reset();
  const revision=++searchRevision, isCurrent=()=>revision===searchRevision;
  busy=revision;current=null;Cockpit.setOverview([]);Cockpit.setStations(null);Journey.detach();stopSpeed();
  el('result').hidden=true;el('submit').disabled=true;
  try{
    el('message').textContent='Sammenligner kjøreruter og ladestopp …';
    const [a,b,waypoints]=selection?[selection.a,selection.b,selection.waypoints]:
      await Promise.all([locate('from'),locate('to'),Waypoints.resolve()]);
    if(!isCurrent())return;
    document.activeElement?.blur();hideKey();
    const round=el('roundTrip').checked;
    const state={...Journey.settings(),soc:freshObdSoc() ?? el('soc').valueAsNumber,start:a,origin:a,destination:b,
      home:round?a:null,via:round?b:null,phase:round?'out':null,waypoints};
    const segments=await RoadPlan.build(state,RoadPlan.targets(state),{existing:selection?.segments,overrides:selection?.overrides,isCurrent,
      onSegment:(from,to,i,n)=>{el('message').textContent='Sammenligner veivalg '+i+' av '+n+' · '+from.label+' → '+to.label;}
    });
    if(!isCurrent())return;
    const r=RoadPlan.outward(segments), pts=r.legs.flatMap(l=>l.points);
    const outward=segments.filter(s=>!s.returnStop), stations=Itinerary.combine(outward).stations;
    const errors=[...new Set(segments.map(s=>s.stationError || (s.failedSections?
      'Ufullstendige ladedata mellom '+s.from.label+' og '+s.to.label+'.':'')).filter(Boolean))];
    Places.planned(a,b,round,waypoints);Cockpit.setOverview(pts);
    el('map').replaceChildren(Cockpit.mapButton('Vis hele ruten på kartet',false));
    el('routeHeading').textContent=round?'Utreisen':'Hele ruten';
    el('nav').replaceChildren();
    const viaNames=[...new Set(outward.map(s=>s.reason).filter(Boolean))];
    el('summary').textContent=[a,...waypoints,b].map(p=>p.label).join(' → ')+' · '+
      Math.round(r.summary.lengthInMeters/1000)+' km · '+Math.ceil(r.summary.travelTimeInSeconds/60)+' min'+
      (viaNames.length?' · '+viaNames.join(' · '):'');
    current={r,a,b,segments,waypoints,stations,hotels:[],chargers:[],loading:true,stationError:errors.join(' ')};
    render();el('result').hidden=false;
    const journey=Journey.begin(r,a,b,stations,outward[0].reference,errors.join(' '),waypoints,segments);
    Cockpit.showTrip();el('message').textContent='Beregner ladeetappene …';
    const ready=await journey;
    if(!isCurrent() || current?.r!==r)return;
    if(onCarPlanReady){
      if(!ready){
        const reason=Journey.failedDraft() || 'Ingen kjørbar etappe. Prøv å planlegge ruten på nytt.';
        current.loading=false;current.hotelErrors=[reason];render();
        el('message').textContent=reason;
        return reason;
      }
      onCarPlanReady();
    }
    el('message').textContent='Søker etter hoteller med lading …';
    const step=Math.max(1,Math.ceil(pts.length/999)), points=pts.filter((_,i)=>i%step===0 || i===pts.length-1).map(p=>({lat:p.latitude,lon:p.longitude}));
    const along=params=>Corridor.search(api,{maxDetourTime:600,limit:20,spreadingMode:'plan',...params},{route:{points}}).then(d=>d.results);
    const [hotels,chargers,area]=await Promise.allSettled([
      along({categorySet:7314}),
      along({categorySet:7309,connectorSet:[...Lade.ac,Lade.ccs].join(','),minPowerKW:11,maxPowerKW:22}),
      HotelSearch.destination(api,b)
    ]);
    if(!isCurrent() || current?.r!==r)return;
    current.loading=false;
    const hotelErrors=[];
    if(hotels.status==='fulfilled')current.hotels=[...hotels.value];else hotelErrors.push('Hoteller langs ruten: '+hotels.reason.message);
    if(chargers.status==='fulfilled')current.chargers=[...chargers.value];else hotelErrors.push('Hotelladere langs ruten: '+chargers.reason.message);
    if(area.status==='fulfilled'){
      current.hotels.push(...area.value.hotels);
      current.chargers.push(...area.value.chargers);
      hotelErrors.push(...area.value.errors);
    }else hotelErrors.push('Hoteller ved reisemålet: '+area.reason.message);
    current.hotelErrors=hotelErrors;errors.push(...hotelErrors);render();
    el('message').textContent=errors.length?'Ufullstendig søk. '+errors.join(' '):'Viser treff langs ruten og ved reisemålet. Kartdata © TomTom';
  }catch(e){
    if(isCurrent()){
      el('message').textContent=e.message;Cockpit.notice(e.message);
      if(e.name==='TimeoutError' || e.name==='AbortError')return 'Rutetjenesten svarte ikke i tide. Prøv igjen.';
      if(e.name==='TypeError' && /fetch|network|load failed/i.test(e.message))return 'Fikk ikke kontakt med rutetjenesten. Kontroller nettforbindelsen.';
      return e.message;
    }
  }
  finally{
    if(busy===revision){
      busy=false;el('submit').disabled=false;
      const restart=replanRevision===searchRevision;replanRevision=null;
      if(restart && el('plan').checkValidity())planRoute();
    }
  }
}
window.mg4CarPlayPlan = async destination => {
  if(busy)return 'En ruteberegning pågår. Vent litt og prøv igjen.';
  if(Journey.hasTrip() && !Journey.failedDraft())return 'En annen tur er aktiv eller under klargjøring.';
  const validPoint=p=>Number.isFinite(p?.lat) && Math.abs(p.lat)<=90 && Number.isFinite(p.lon) && Math.abs(p.lon)<=180;
  if(!validPoint(destination))return 'Reisemålet mangler en gyldig posisjon. Velg et nytt treff.';
  if(!validPoint(destination.origin))return 'Mangler en gyldig startposisjon. Prøv igjen når GPS er tilgjengelig.';
  if(!keyInput.value.trim())return 'TomTom-nøkkelen mangler i Ladeplans innstillinger.';
  if(!el('soc').validity.valid && freshObdSoc()===null)return 'Batteriprosenten mangler eller er ugyldig. Vent på OBD eller oppgi batterinivå ved parkering.';
  if(['capacity','use','departureSoc','arrivalSoc','chargePower'].some(id=>!el(id).validity.valid))
    return 'Kontroller batterikapasitet, forbruk og lademål i bilinnstillingene ved parkering.';

  Waypoints.restore([]);
  el('roundTrip').checked=false;
  selectPlace('from',{lat:destination.origin.lat,lon:destination.origin.lon,label:'Min posisjon'});
  selectPlace('to',{lat:destination.lat,lon:destination.lon,label:destination.label?.trim() || 'Reisemål'});
  // The trip preview can open as soon as a drivable leg exists. The phone may
  // continue loading hotel information independently of this acknowledgement.
  return new Promise(resolve=>{
    const interrupted='Ruteberegningen ble avbrutt. Prøv igjen.';
    planRoute(null,()=>resolve('')).then(reason=>resolve(reason || interrupted),()=>resolve(interrupted));
  });
};
el('roundTrip').addEventListener('change',addressChanged);
el('plan').onsubmit=e=>{e.preventDefault();planRoute();};
el('chooseObd').onclick=()=>{
  if(vehicleProfile.obdSupported)window.webkit?.messageHandlers?.obd?.postMessage('chooseAdapter');
};
el('obd').onclick=()=>{
  if(!vehicleProfile.obdSupported)return;
  if(window.webkit?.messageHandlers?.obd) window.webkit.messageHandlers.obd.postMessage('connect');
  else el('battery').textContent='Direkte Bluetooth krever iPhone-utgaven. Oppgi batteriprosent manuelt her.';
};
let obdAvailable=false;
function freshObdSoc(){return vehicleProfile.obdSupported?Driving.freshSoc():null;}
window.obdFrame=(frame,sampledAt=Date.now())=>{
  if(!vehicleProfile.obdSupported)return;
  const soc=Lade.parseSoc(frame);
  if(soc===null || !Driving.setSoc(soc,'obd',sampledAt))return;
  el('soc').value=soc;Cockpit.updateSoc();obdAvailable=true;
  el('battery').textContent='OBD-II · '+soc.toLocaleString('nb-NO')+' % · '+new Date(sampledAt).toLocaleTimeString('nb-NO');
  Journey.obdSample();updateEnergy();
};
window.obdStatus=(message,observedAt=Date.now())=>{
  if(!vehicleProfile.obdSupported || !Driving.staleSoc(observedAt))return;
  el('battery').textContent=message;
  if(obdAvailable){obdAvailable=false;Journey.obdSample();}
};
setInterval(()=>{
  if(obdAvailable && freshObdSoc()===null){
    obdAvailable=false;Journey.obdSample();el('battery').textContent='OBD-data er utløpt. Kontroller sist viste verdi før planlegging.';
  }
},5000);
function manualSoc(){
  obdAvailable=false;Driving.setSoc(el('soc').valueAsNumber,'manual');
  el('battery').textContent=batteryPrompt();
}
el('soc').addEventListener('input',manualSoc);
Cockpit.mount({
  key:keyInput.value.trim(),position,changedSoc:manualSoc,stationActions,
  nearby:async center=>{
    const data=await api('search/2/nearbySearch/.json',{...center,radius:15000,limit:50,categorySet:7309,connectorSet:Lade.ccs});
    return (data.results || []).filter(p=>p.position && p.poi);
  }
});
Places.mount({
  usePlaces(points){
    if(points.from){
      addressChanged();el('roundTrip').checked=Boolean(points.roundTrip);
      Waypoints.restore(points.via || []);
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
    const active=current;
    return RoadPlan.alternatives(active.segments,()=>current===active);
  },
  async select(road){
    if(!current || busy)throw Error('Vent til beregningen er ferdig.');
    const {a,b,waypoints,segments}=current;
    await planRoute({a,b,waypoints,segments,overrides:road.overrides});
    if(!Journey.current())throw Error('Veivalget kunne ikke brukes med denne ladeplanen.');
  }
});
Driving.mount();
loadVehicle(vehicleProfile);
