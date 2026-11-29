// Only route progress is kept for this tab; availability must be queried again.
const Journey = (() => {
  const storage='mg4-ladeplan.journey.v1';
  let state=null, revision=0, live=null, plan=null, points=[], preparing=false;
  function persist(){
    try { if(state) sessionStorage.setItem(storage,JSON.stringify(state)); else sessionStorage.removeItem(storage); } catch {}
  }
  function reset(){
    stopWatch();revision++;state=null;live=null;plan=null;points=[];preparing=false;persist();
    el('trip').hidden=true;el('trip').replaceChildren();Cockpit.setLeg([]);Cockpit.trip(false);
  }
  function button(text,fn){
    const b=node('button',text);b.type='button';b.onclick=fn;return b;
  }
  function matches(station){return Lade.eligible(station,state.networks,state.strict,state.ionity);}
  function stationKey(p){return p.id || p.position.lat+','+p.position.lon;}
  function statusText(status){
    if(!status)return '';
    const time=new Date(status.checkedAt).toLocaleTimeString('nb-NO');
    if(status.state==='available') return status.count+' CCS-punkt rapportert ledig · sjekket kl. '+time;
    return (status.state==='none'?'Ingen CCS-punkt rapportert ledig.':status.reason)+' Sjekket kl. '+time;
  }
  function panel(title){
    el('trip').hidden=false;Cockpit.trip(true,title);
    el('trip').replaceChildren(node('h2',title));return el('trip');
  }
  function retry(message){
    const box=panel('Etappe '+state.number);
    Cockpit.showTrip();
    box.append(node('p',message),button('Søk etter etappe på nytt',()=>prepare(true)),button('Avslutt tur',reset));
  }
  function paint(){
    if(!state?.leg)return;
    const leg=state.leg, station=leg.station, target=station?.position || state.destination;
    const name=station?.poi.name || state.destination.label;
    const box=panel('Etappe '+state.number+' · '+name);
    box.append(node('p',(station?'Neste ladestopp':'Reisemål')+' · '+Math.round(leg.metres/1000)+' km · anslått '+Math.round(leg.arrival)+' % ved ankomst.'));
    if(points.length){Cockpit.setLeg(points);box.append(Cockpit.mapButton('Vis etappen på kartet',true));}
    if(station)box.append(node('p',statusText(live) || 'Ledighet må oppdateres.'));
    const nav=TomTomNav.controls(target,points,name);
    if(!station || (live?.state==='available' && LegStatus.fresh(live))){
      nav.addEventListener('click',e=>{
        if(station && e.target.closest('a,button') && !LegStatus.fresh(live)){
          e.preventDefault();e.stopPropagation();refresh();return;
        }
        if(station && e.target.closest('a,button')) {state.started=true;persist();watch(station,false);}
      },true);
      box.append(nav);
    }
    if(station){
      box.append(button('Sjekk ledighet nå',refresh));
      if(live && live.state!=='available'){
        const prompt=node('label','Batteri nå før søk etter alternativ (%)');
        const now=document.createElement('input');now.type='number';now.min=0;now.max=100;now.step='0.1';prompt.append(now);
        box.append(prompt,button('Finn ledig alternativ fra min posisjon',()=>reroute(now.valueAsNumber)));
      }
      const label=node('label','Batteri etter lading (%)');
      const input=document.createElement('input');input.type='number';input.min=0;input.max=100;input.step='0.1';input.value=state.departureSoc;label.append(input);
      box.append(label,button('Ferdig ladet · fortsett til neste etappe',()=>{
        const soc=input.valueAsNumber;
        if(!Number.isFinite(soc)||soc<=10||soc>100){input.setCustomValidity('Oppgi faktisk ladenivå over reserven på 10 %.');input.reportValidity();input.setCustomValidity('');return;}
        stopWatch();state.visited.push(stationKey(station));state.origin={...target,label:name};
        state.soc=soc;el('soc').value=soc;manualSoc();Cockpit.updateSoc();state.number++;state.leg=null;state.started=false;state.needsRoute=true;
        persist();prepare(true);
      }));
    }
    if(plan?.legs.length>1){
      const future=node('details','');future.append(node('summary','Videre på turen'));
      const list=document.createElement('ol');
      for(const l of plan.legs.slice(1))list.append(node('li',l.station?.poi.name || state.destination.label));
      future.append(list,node('small','Ledighet sjekkes når hver etappe velges.'));box.append(future);
    }
    box.append(button(station?'Avslutt tur':'Fullfør tur',()=>{stopWatch();reset();}));
  }
  async function refresh(){
    if(!state?.leg?.station || preparing)return;
    const v=revision,leg=state.leg;
    const status=await LegStatus.check(api,leg.station);
    if(v!==revision || state?.leg!==leg)return;
    live=status;paint();
  }
  async function reroute(soc){
    const v=revision;
    try {
      const here=await position();
      if(v!==revision)return;

      if(!Number.isFinite(soc)||soc<0||soc>100){el('message').textContent='Oppgi batteriprosenten nå før nytt søk.';return;}
      stopWatch();state.origin=here;state.soc=soc;state.needsRoute=true;state.leg=null;state.started=false;
      persist();await prepare(true);
    }catch(error){if(v===revision)el('message').textContent=error.message;}
  }
  async function prepare(updateRoute=false){
    if(!state)return;
    const v=++revision;preparing=true;live=null;plan=null;points=[];Cockpit.setLeg(points);
    panel('Etappe '+state.number).append(node('p','Beregner rekkevidde og sjekker ledige CCS-punkter …'),button('Avbryt etappeplan',reset));
    try{
      if(updateRoute || state.needsRoute){
        const r=await route(state.origin,state.destination);
        if(v!==revision)return;
        const metres=r.summary.lengthInMeters;
        const direct=metres*state.useKWhPer100/100000<=state.capacityKWh*(state.soc-10)/100;
        const found=direct?[]:(await Corridor.stations(api,r.legs.flatMap(l=>l.points))).stations;
        if(v!==revision)return;
        state.distanceM=metres;state.stations=found;state.needsRoute=false;persist();
      }
      let pool=state.stations.filter(s=>matches(s)&&!state.visited.includes(stationKey(s)));
      let unavailable=0,unknown=0,tooFar=0;
      while(true){
        plan=Trip.plan(state,pool);
        const first=plan.legs[0];
        if(plan.status!=='complete' || !first){
          retry(unavailable+unknown+tooFar?'Fant ingen sammenhengende plan med bekreftet ledig første stopp. Opptatt: '+unavailable+' · ukjent ledighet: '+unknown+' · utenfor rekkevidde: '+tooFar+'.':
            'Fant ingen sammenhengende etappeplan med valgte avtaler, batteriprosent og 10 % ankomstreserve. Kontroller ladeavtalene og forbruket.');
          return;
        }
        const station=first.station;
        if(station){
          pool=pool.filter(s=>s!==station);
          const status=await LegStatus.check(api,station);
          if(v!==revision)return;
          if(status.state!=='available'){if(status.state==='none')unavailable++;else unknown++;continue;}
          live=status;
        }
        const actual=await route(state.origin,station?.position || state.destination);
        if(v!==revision)return;
        const metres=actual.summary.lengthInMeters;
        const arrival=state.soc-metres*state.useKWhPer100/(1000*state.capacityKWh);
        if(arrival<10-1e-7){
          if(station){tooFar++;continue;}
          retry('Ny kjørerute krever mer energi enn anslått. Beregn turen på nytt.');return;
        }
        points=actual.legs.flatMap(l=>l.points);
        state.leg={station,metres,arrival};persist();paint();Cockpit.showTrip();return;
      }
    }catch(error){if(v===revision)retry('Kunne ikke beregne etappen. '+error.message);}
    finally{if(v===revision)preparing=false;}
  }
  function begin(r,a,b,stations){
    reset();
    state={number:1,origin:a,destination:b,distanceM:r.summary.lengthInMeters,stations,
      capacityKWh:el('capacity').valueAsNumber,useKWhPer100:el('use').valueAsNumber,soc:el('soc').valueAsNumber,
      departureSoc:el('departureSoc').valueAsNumber,visited:[],networks:[...el('operators').querySelectorAll('input:checked')].map(e=>e.value),
      strict:el('strict').checked,ionity:el('ionityCard').checked};
    persist();prepare();
  }
  function reconfigure(r,a,b,stations){
    if(!state || (state.number===1 && !state.started)) {begin(r,a,b,stations);return;}
    // After a charge, retain the current origin and the actual departure SOC.
    state.capacityKWh=el('capacity').valueAsNumber;
    state.useKWhPer100=el('use').valueAsNumber;
    state.departureSoc=el('departureSoc').valueAsNumber;
    state.networks=[...el('operators').querySelectorAll('input:checked')].map(e=>e.value);
    state.strict=el('strict').checked;state.ionity=el('ionityCard').checked;
    state.leg=null;state.started=false;persist();prepare(true);
  }
  function arrivalStatus(station,status){
    if(!state?.leg?.station || stationKey(state.leg.station)!==stationKey(station))return;
    live=status;
    // Avoid rebuilding the SOC input while the driver is entering the departure level.
    if(!el('trip').contains(document.activeElement))paint();
  }
  function selectRestoredPlaces(){
    for(const [id,point] of [['from',state.origin],['to',state.destination]]){
      if(!point)continue;
      const place={...point,label:point.label || point.lat+', '+point.lon};
      el(id).value=place.label;chosen.set(id,place);
    }
    for(const input of el('operators').querySelectorAll('input'))input.checked=state.networks.includes(input.value);
    el('strict').checked=state.strict;el('ionityCard').checked=state.ionity;
    Cockpit.setStations(state.stations.filter(matches));
    Places.planned(state.origin,state.destination);
  }
  async function resume(){
    try{state=JSON.parse(sessionStorage.getItem(storage));}catch{}
    if(!state?.destination || !Array.isArray(state.stations)){reset();return;}
    selectRestoredPlaces();
    el('soc').value=state.soc;Cockpit.updateSoc();el('capacity').value=state.capacityKWh;el('use').value=state.useKWhPer100;el('departureSoc').value=state.departureSoc;
    if(!el('key').value.trim()){retry('Legg inn TomTom-nøkkelen for å gjenoppta turen.');return;}
    if(!state.leg){prepare(true);return;}
    paint();Cockpit.showTrip();
    const v=revision;
    try{
      const r=await route(state.origin,state.leg.station?.position || state.destination);
      if(v!==revision)return;
      points=r.legs.flatMap(l=>l.points);paint();
    }catch{}
    if(v===revision && state.leg?.station){await refresh();if(v===revision && state.started)watch(state.leg.station,false);}
  }
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden && state?.leg?.station && !LegStatus.fresh(live))refresh();
  });
  return {begin,reconfigure,reset,resume,arrivalStatus};
})();
