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
el('gps').onclick=async()=>{try{const p=await position();el('from').value=p.lat.toFixed(6)+','+p.lon.toFixed(6);}catch(e){el('message').textContent=e.message;}};
async function locate(value){
  const coords=value.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if(coords && Math.abs(+coords[1])<=90 && Math.abs(+coords[2])<=180) return {lat:+coords[1],lon:+coords[2],label:value};
  const data=await api('search/2/geocode/'+encodeURIComponent(value.trim())+'.json',{countrySet:'NO',limit:1});
  const r=data.results[0]; if(!r) throw Error('Fant ikke '+value);
  return {...r.position,label:r.address.freeformAddress};
}
async function route(a,b,details=true){
  const data=await api('routing/1/calculateRoute/'+[a,b].map(p=>p.lat+','+p.lon).join(':')+'/json',{traffic:true,routeRepresentation:details?'polyline':'summaryOnly'});
  if(!data.routes?.length) throw Error('Fant ingen kjørbar rute.');
  return data.routes[0];
}
function stopWatch(){selected=null; generation++; clearInterval(timer); el('follow').hidden=true;}
el('end').onclick=stopWatch;
function watch(p){
  stopWatch(); selected=p; const version=generation;
  el('follow').hidden=false; el('watchName').textContent=p.poi.name; el('follow').scrollIntoView();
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
        const id=p.dataSources?.chargingAvailability?.id;
        if(id){
          const live=await api('search/2/chargingAvailability.json',{chargingAvailability:id,connectorSet:Lade.ccs});
          const count=Lade.available(live,Lade.ccs);
          msg+=count===null?'Ledighet ukjent.':count+' CCS-ladepunkt rapportert ledig.';
          msg+=' Oppslag kl. '+new Date().toLocaleTimeString('nb-NO');
        }else msg+='Operatørstatus mangler.';
      }else msg+='Ledighet sjekkes fra fem minutter før ankomst.';
      if(version===generation) el('watchState').textContent=msg;
    }catch(e){if(version===generation) el('watchState').textContent='Ledighet ukjent. '+e.message;}
    finally{running=false;}
  }
  el('watchState').textContent='Henter GPS og kjøretid …'; tick(); timer=setInterval(tick,30000);
}
function draw(points){
  const xs=points.map(p=>p.longitude*Math.cos(points[0].latitude*Math.PI/180)), ys=points.map(p=>-p.latitude);
  const bounds=a=>a.reduce(([lo,hi],n)=>[Math.min(lo,n),Math.max(hi,n)],[Infinity,-Infinity]);
  const [x,X]=bounds(xs),[y,Y]=bounds(ys),s=Math.min(560/(X-x||.00001),155/(Y-y||.00001));
  const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
  svg.setAttribute('viewBox','0 0 600 200'); svg.setAttribute('aria-label','Ruteskisse fra start til mål');
  const xy=i=>[300+(xs[i]-(x+X)/2)*s,100+(ys[i]-(y+Y)/2)*s];
  const line=document.createElementNS(ns,'polyline'); line.setAttribute('points',points.map((_,i)=>xy(i).join(',')).join(' '));
  for(const [k,v] of Object.entries({fill:'none',stroke:'#16745e','stroke-width':4})) line.setAttribute(k,v);
  svg.append(line); for(const i of [0,points.length-1]){const [cx,cy]=xy(i),c=document.createElementNS(ns,'circle'); c.setAttribute('cx',cx);c.setAttribute('cy',cy);c.setAttribute('r',6);c.setAttribute('fill',i?'#243942':'#ed803e');svg.append(c);}
  el('map').replaceChildren(svg);
}
function article(name,info,position){
  const a=node('article','');a.append(node('strong',name),node('p',info));
  const link=node('a','Kjør hit med Apple Kart · CarPlay'); link.href=Lade.directions(position);
  link.target='_blank'; link.rel='noopener noreferrer'; a.append(link);return a;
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
  for(const p of stops){
    const hold=Lade.payment(p,el('ionityCard').checked);
    const a=article(p.poi.name,'Ca. '+Math.round(p.detourOffset/1000)+' km fra start til avkjøring · '+(hold===null?'Ukjent reservasjon':hold===0?'IONITYs eget RFID-kort · 0 kr':'Mer Connect · 300 kr'),p.position);
    const b=node('button','Følg ledighet til dette stoppet'); b.className='light';b.onclick=()=>watch(p);a.append(document.createElement('br'),b);el('stops').append(a);
  }
  if(!stops.length) el('stops').textContent='Ingen treff med valgte avtaler og betalingsfilter.';
  el('hotels').replaceChildren();
  for(const h of hotels){
    const nearby=chargers.map(p=>({p,d:Lade.distance(h.position,p.position)})).filter(x=>x.d<=250 && Lade.hotelSockets(x.p).length).sort((a,b)=>a.d-b.d);
    if(!nearby.length) continue;
    const {p,d}=nearby[0], types=[...new Set(Lade.hotelSockets(p).map(c=>(c.connectorType===Lade.ccs?'CCS DC':'Type 2 AC')+' '+c.ratedPowerKW+' kW'))];
    el('hotels').append(article(h.poi.name,p.poi.name+' · '+types.join(', ')+' · '+Math.round(d)+' m i luftlinje. Gjestetilgang og betalingsvilkår må bekreftes.',h.position));
  }
  if(!el('hotels').children.length) el('hotels').textContent='Ingen hotelltreff innen 250 m fra registrert 11/22 kW-lader i søkeresultatet.';
}
for(const id of ['operators','strict','ionityCard','soc','capacity','use']) el(id).addEventListener('input',()=>{if(selected)stopWatch(); render();});
el('plan').onsubmit=async e=>{
  e.preventDefault(); if(busy)return; busy=true;stopWatch();current=null;el('result').hidden=true;el('submit').disabled=true;
  try{
    el('message').textContent='Henter kjørerute …';
    const [a,b]=await Promise.all([locate(el('from').value),locate(el('to').value)]);
    const r=await route(a,b), pts=r.legs.flatMap(l=>l.points);
    draw(pts);el('summary').textContent=a.label+' → '+b.label+' · '+Math.round(r.summary.lengthInMeters/1000)+' km · '+Math.ceil(r.summary.travelTimeInSeconds/60)+' min';
    current={r,stations:[],hotels:[],chargers:[]};render();el('result').hidden=false;
    el('message').textContent='Søker etter ladere og hoteller …';
    const step=Math.max(1,Math.ceil(pts.length/1000)), points=pts.filter((_,i)=>i%step===0 || i===pts.length-1).map(p=>({lat:p.latitude,lon:p.longitude}));
    const along=(q,params)=>api('search/2/searchAlongRoute/'+q+'.json',{maxDetourTime:600,limit:20,detourOffset:true,...params},{route:{points}}).then(d=>d.results);
    const jobs=await Promise.allSettled([along('charging%20station',{categorySet:7309,connectorSet:Lade.ccs}),along('hotel',{categorySet:7314}),along('charging%20station',{categorySet:7309,connectorSet:[...Lade.ac,Lade.ccs].join(','),minPowerKW:11,maxPowerKW:22})]);
    const fields=['stations','hotels','chargers'];jobs.forEach((job,i)=>{if(job.status==='fulfilled')current[fields[i]]=job.value;});
    render();el('message').textContent=jobs.some(j=>j.status==='rejected')?'Ufullstendig søk. '+jobs.filter(j=>j.status==='rejected').map(j=>j.reason.message).join(' '):'Viser treff i rutekorridoren. © TomTom';
  }catch(e){el('message').textContent=e.message;}finally{busy=false;el('submit').disabled=false;}
};
el('obd').onclick=()=>{
  if(window.webkit?.messageHandlers?.obd) window.webkit.messageHandlers.obd.postMessage('connect');
  else el('battery').textContent='Direkte Bluetooth krever iPhone-utgaven. Oppgi batteriprosent manuelt her.';
};
window.obdFrame=frame=>{const soc=Lade.parseSoc(frame);if(soc===null){el('battery').textContent='Ingen gyldig SOC i siste OBD-svar.';return;}lastSample=Date.now();el('soc').value=soc;el('battery').textContent='OBD-II · rå batteriprosent '+soc+' % · '+new Date().toLocaleTimeString('nb-NO');render();};
window.obdStatus=s=>{el('battery').textContent=s;};
setInterval(()=>{if(lastSample && Date.now()-lastSample>45000){lastSample=0;el('battery').textContent='OBD-data er utløpt. Kontroller sist viste verdi før planlegging.';}},5000);
