// Calculated geometry lives in memory. A restored trip refetches the roads and availability.
const Journey = (() => {
  const storage='mg4-ladeplan.journey.v1';
  let state=null, revision=0, live=null, snapshot=null, preparing=false;
  let obdTimer, lastPlanAt=0, externalNavigator=false;
  const reserve=10;
  const avoidFields=['avoidTolls','avoidMotorways','avoidFerries','avoidBorders'];
  function persist(){
    try { if(state) sessionStorage.setItem(storage,JSON.stringify(state)); else sessionStorage.removeItem(storage); } catch {}
  }
  function clearRoute(){
    live=null;snapshot=null;
    Cockpit.setPlan([],[]);Cockpit.setLeg([]);
    Driving.setLeg(null);DriveView.summary(null);
  }
  function reset(){
    clearTimeout(obdTimer);externalNavigator=false;stopWatch();revision++;state=null;preparing=false;persist();Driving.end();clearRoute();
    setRouteReference(null);el('trip').hidden=true;el('trip').replaceChildren();Cockpit.trip(false);
  }
  function button(text,fn){
    const b=node('button',text);b.type='button';b.onclick=fn;return b;
  }
  function matches(station){return Lade.eligible(station,state.networks,state.strict,state.ionity);}
  function stationKey(p){return p.id || p.position.lat+','+p.position.lon;}
  function edgeKey(a,b){return JSON.stringify([a && stationKey(a),b && stationKey(b)]);}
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
    box.append(node('p',message),button('Søk etter etappe på nytt',()=>prepare(true)),button('Avslutt tur',reset));
    Cockpit.showTrip();
  }
  function publishStatus(){
    if(!snapshot)return;
    snapshot.availability=live;
    snapshot.availabilityText=statusText(live);
    snapshot.started=state.started;
    Driving.setLeg(snapshot);
  }
  function paint(){
    if(!snapshot)return;
    const {station,target,name,arrivalSoc,activePoints}=snapshot;
    const box=panel('Etappe '+state.number+' · '+name);
    box.append(node('p',(station?'Neste ladestopp':'Reisemål')+' · '+Math.round(state.leg.metres/1000)+' km · anslått '+Math.round(arrivalSoc)+' % ved ankomst.'));
    if(station)box.append(node('p',statusText(live) || 'Ledighet må oppdateres.'));
    if(!station || live?.state==='available'){
      const start=button('Start kjøring',()=>Driving.start());start.id='startDrive';start.className='drive-start';
      box.append(start);
    }
    box.append(Cockpit.mapButton('Vis etappen på kartet',true));
    if(!station || (live?.state==='available' && LegStatus.fresh(live))){
      const nav=TomTomNav.controls(target,activePoints,name);
      nav.addEventListener('click',e=>{
        if(!station || !e.target.closest('a,button'))return;
        if(!LegStatus.fresh(live)){e.preventDefault();e.stopPropagation();refresh();return;}
        state.started=true;state.hasDriven=true;externalNavigator=true;persist();watch(station,false);
      },true);
      box.append(nav);
    }
    if(station){
      box.append(button('Sjekk ledighet nå',refresh));
      if(live && live.state!=='available'){
        const label=node('label','Batteri nå før søk etter alternativ (%)');
        const now=document.createElement('input');now.type='number';now.min=0;now.max=100;now.step='0.1';
        const measured=freshObdSoc();if(measured!==null)now.value=measured;
        label.append(now);
        box.append(label,button('Finn ledig alternativ fra min posisjon',async()=>{
          const v=revision;
          try {const here=await position();if(v===revision)await rerouteFrom(here,freshObdSoc() ?? now.valueAsNumber);}
          catch(error){if(v===revision)Cockpit.notice(error.message);}
        }));
      }
      const label=node('label','Batteri etter lading (%)');
      const input=document.createElement('input');input.type='number';input.id='chargeDeparture';
      input.min=0;input.max=100;input.step='0.1';input.value=freshObdSoc() ?? state.departureSoc;
      label.append(input);
      const source=node('small','');source.id='chargeDepartureSource';
      box.append(label,source,button('Ferdig ladet · fortsett til neste etappe',()=>continueCharging(input.valueAsNumber)));
      obdSample();
    }
    if(snapshot.stops.length){
      const future=node('details','');future.append(node('summary','Videre på turen'));
      const list=document.createElement('ol');
      for(const row of snapshot.stops){
        list.append(node('li',row.station.poi.name+' · '+Math.round(row.arrivalSoc)+' % ved ankomst · ca. '+Math.ceil(row.chargeMinutes)+' min lading'));
      }
      list.append(node('li',state.destination.label+' · anslått '+Math.round(snapshot.finalSoc)+' % ved mål.'));
      future.append(list,node('small','Ledighet sjekkes når hver etappe velges.'));box.append(future);
    }
    box.append(button(station?'Avslutt tur':'Fullfør tur',reset));
  }
  function atDeparture(){
    return state && state.number===1 && !state.hasDriven && !state.started && !state.relocated;
  }
  function obdSample(){
    const input=el('chargeDeparture'), measured=freshObdSoc();
    if(input){
      input.readOnly=measured!==null;
      if(measured!==null)input.value=measured;
      el('chargeDepartureSource').textContent=measured===null?'Oppgi faktisk nivå før avreise.':'Avreisen bruker siste batteriprosent fra OBD.';
    }
    if(!atDeparture() || preparing || measured===null || Math.abs(state.soc-measured)<1)return;
    clearTimeout(obdTimer);
    obdTimer=setTimeout(()=>{
      const current=freshObdSoc();
      if(atDeparture() && !preparing && current!==null && Math.abs(state.soc-current)>=1){
        state.soc=current;persist();prepare();
      }
    },Math.max(0,lastPlanAt+30000-Date.now()));
  }
  async function refresh(){
    if(!snapshot?.station || preparing)return false;
    const active=snapshot, status=await LegStatus.check(api,active.station);
    if(active!==snapshot)return false;
    live=status;publishStatus();paint();return live.state==='available';
  }
  async function startDriving(){
    if(!snapshot || preparing)return false;
    const active=snapshot;
    const invalid=invalidSetting();
    if(invalid){Cockpit.reveal(invalid);invalid.reportValidity();return false;}
    if(active.station && (!LegStatus.fresh(live) || live.state!=='available') && !await refresh())return false;
    if(snapshot!==active)return false;
    state.started=true;state.hasDriven=true;externalNavigator=false;stopWatch();persist();
    return true;
  }
  function pauseDriving(){
    if(!state)return;
    state.started=false;persist();
  }
  async function rerouteFrom(here,soc){
    if(!state || !Number.isFinite(here?.lat) || !Number.isFinite(here?.lon))return false;
    if(!Number.isFinite(soc)||soc<0||soc>100){Cockpit.notice('Oppgi aktuell batteriprosent før ny beregning.');return false;}
    if(state.reference){
      try{RouteOptions.via(state.reference,here,state.destination);}
      catch{clearReference();Cockpit.notice('Veivalget er beregnet på nytt fra din posisjon.');}
    }
    stopWatch();state.relocated=true;state.origin={lat:here.lat,lon:here.lon,label:'Min posisjon'};state.soc=soc;
    state.needsRoute=true;state.leg=null;state.itinerary=null;persist();return prepare(true);
  }
  async function continueCharging(soc){
    const station=snapshot?.station;
    if(!station || preparing)return false;
    const measured=freshObdSoc(), departure=measured ?? soc;
    if(!Number.isFinite(departure)||departure<=reserve||departure>100){Cockpit.notice('Oppgi faktisk ladenivå over etappereserven på 10 %.');return false;}
    stopWatch();state.visited.push(stationKey(station));
    state.origin={...station.position,label:station.poi.name};state.soc=departure;
    el('soc').value=departure;if(measured===null)manualSoc();Cockpit.updateSoc();
    state.number++;state.leg=null;state.itinerary=null;state.needsRoute=true;
    persist();return prepare(true);
  }
  function invalidSetting(){
    return ['capacity','use','soc','departureSoc','arrivalSoc','chargePower'].map(el).find(input=>!input.validity.valid);
  }
  function settings(){
    return {
      capacityKWh:el('capacity').valueAsNumber,useKWhPer100:el('use').valueAsNumber,
      departureSoc:el('departureSoc').valueAsNumber,arrivalTarget:el('arrivalSoc').valueAsNumber,
      stopPreference:el('stopPreference').value,chargePower:el('chargePower').valueAsNumber,
      networks:[...el('operators').querySelectorAll('input:checked')].map(e=>e.value),
      strict:el('strict').checked,ionity:el('ionityCard').checked,
      avoid:Object.fromEntries(avoidFields.map(key=>[key,el(key).checked]))
    };
  }
  function describe(routes){
    let startSoc=state.soc,from=null;
    const legs=[];
    for(const {station,road} of routes){
      const metres=road.summary.lengthInMeters,seconds=road.summary.travelTimeInSeconds;
      const points=road.legs.flatMap(l=>l.points);
      if(!Number.isFinite(metres)||metres<0||!Number.isFinite(seconds)||seconds<0||points.length<2)throw Error('Rutetjenesten returnerte en ufullstendig etappe.');
      const energyKwh=metres*state.useKWhPer100/100000,arrivalSoc=startSoc-energyKwh/state.capacityKWh*100;
      const required=station?reserve:state.arrivalTarget;
      if(arrivalSoc<required-1e-7)return {blocked:edgeKey(from,station)};
      const departureSoc=station?Math.max(arrivalSoc,state.departureSoc):arrivalSoc;
      const chargeMinutes=(departureSoc-arrivalSoc)*state.capacityKWh/100/Trip.chargingPower(station,state.chargePower)*60;
      legs.push({station,road,points,metres,seconds,energyKwh,arrivalSoc,departureSoc,chargeMinutes});
      startSoc=departureSoc;from=station;
    }
    return {legs};
  }
  function activate(legs,v){
    const [first,...rest]=legs;
    const target=first.station?.position || state.destination;
    const name=first.station?.poi.name || state.destination.label;
    const stops=legs.filter(l=>l.station).map(({station,chargeMinutes,arrivalSoc,departureSoc})=>({station,chargeMinutes,arrivalSoc,departureSoc}));
    const sum=field=>legs.reduce((n,l)=>n+l[field],0);
    const driveSeconds=sum('seconds'),chargeSeconds=sum('chargeMinutes')*60;
    const finalSoc=legs.at(-1).arrivalSoc;
    const ferries=legs.map(l=>Trip.ferrySeconds(l.road));
    const ferrySeconds=ferries.every(Number.isFinite)?ferries.reduce((a,b)=>a+b,0):null;
    const hasTolls=legs.some(l=>l.road.sections?.some(s=>s.sectionType==='TOLL_ROAD'));
    const chargeKwh=stops.reduce((kwh,s)=>kwh+(s.departureSoc-s.arrivalSoc)*state.capacityKWh/100,0);
    const summary={hasTolls,chargeKwh,metres:sum('metres'),driveSeconds,chargeSeconds,ferrySeconds,energyKwh:sum('energyKwh'),
      stopCount:stops.length,arrivalSoc:finalSoc,totalSeconds:driveSeconds+chargeSeconds,finalName:state.destination.label};
    state.leg={station:first.station,metres:first.metres,arrival:first.arrivalSoc};
    state.itinerary=stops.map(s=>stationKey(s.station));persist();
    snapshot={id:String(v),route:first.road,activePoints:first.points,
      origin:state.origin,target,name,station:first.station,number:state.number,startSoc:state.soc,
      capacityKWh:state.capacityKWh,useKWhPer100:state.useKWhPer100,arrivalSoc:first.arrivalSoc,
      finalSoc,chargeMinutes:first.chargeMinutes,stops,futurePaths:rest.map(l=>l.points),destination:state.destination,
      reserveSoc:first.station?reserve:state.arrivalTarget,arrivalTarget:state.arrivalTarget,summary};
    Cockpit.setPlan(snapshot.futurePaths,stops,{position:state.destination,arrivalSoc:finalSoc,name:state.destination.label,
      origin:state.origin,originSoc:state.soc});Cockpit.setLeg(first.points);
    publishStatus();paint();DriveView.summary(summary);Cockpit.showTrip();
    if(externalNavigator && first.station)watch(first.station,false);
  }
  async function prepare(updateRoute=false,restore=false,directRoad=null){
    if(!state)return false;
    const v=++revision;preparing=true;lastPlanAt=Date.now();clearTimeout(obdTimer);clearRoute();
    if(atDeparture())state.soc=freshObdSoc() ?? state.soc;
    panel('Etappe '+state.number).append(node('p','Beregner ladestopp og kjøreruter …'),button('Avbryt etappeplan',reset));
    try{
      const routeCache=new Map();
      if(directRoad)routeCache.set(edgeKey(null,null),directRoad);
      let directCorridor=null;
      if(updateRoute || state.needsRoute){
        const road=await route(state.origin,state.destination);
        if(v!==revision)return false;
        const metres=road.summary.lengthInMeters;
        const direct=metres*state.useKWhPer100/100000<=state.capacityKWh*(state.soc-state.arrivalTarget)/100;
        // Keep the corridor available as an optional map layer even on a direct leg.
        const fullPath=road.legs.flatMap(l=>l.points);
        if(direct)directCorridor=fullPath;
        const found=direct?null:await Corridor.stations(api,fullPath);
        if(v!==revision)return false;
        state.distanceM=metres;state.stations=found?.stations || [];
        state.needsRoute=false;persist();Cockpit.setStations(state.stations);
        routeCache.set(edgeKey(null,null),road);
      }
      let pool=state.stations.filter(s=>matches(s)&&!state.visited.includes(stationKey(s)));
      const blocked=new Set(),checks=new Map();
      let unavailable=0,unknown=0;
      while(v===revision){
        const chosen=Trip.plan(state,pool,(from,to)=>!blocked.has(edgeKey(from,to)));
        let selected=chosen.status==='complete'?chosen.legs.map(l=>l.station):null;
        if(restore && Array.isArray(state.itinerary)){
          const byId=new Map(pool.map(s=>[stationKey(s),s]));
          const restored=state.itinerary.map(key=>byId.get(key));
          if(restored.every(Boolean))selected=[...restored,null];
        }
        if(!selected){
          retry('Fant ingen gjennomførbar etappeplan med de valgte ladeavtalene og batterimålene.'+
            (unavailable || unknown?' Opptatte stopp: '+unavailable+' · ukjent ledighet: '+unknown+'.':''));
          return false;
        }
        const station=selected[0];
        if(station){
          const key=stationKey(station);
          if(!LegStatus.fresh(checks.get(key)))checks.set(key,await LegStatus.check(api,station));
          if(v!==revision)return false;
          live=checks.get(key);
          if(live.state!=='available' && !restore){
            pool=pool.filter(s=>stationKey(s)!==key);
            if(live.state==='none')unavailable++;else unknown++;
            continue;
          }
        }else live=null;
        const routes=[];let from=null;
        for(const to of selected){
          const key=edgeKey(from,to);
          if(!routeCache.has(key))routeCache.set(key,await route(from?.position || state.origin,to?.position || state.destination));
          if(v!==revision)return false;
          routes.push({station:to,road:routeCache.get(key)});from=to;
        }
        const measured=atDeparture()?freshObdSoc():null;
        if(measured!==null && Math.abs(measured-state.soc)>=1){
          state.soc=measured;blocked.clear();restore=false;continue;
        }
        const verified=describe(routes);
        if(verified.blocked){blocked.add(verified.blocked);restore=false;continue;}
        // A long chain of future road lookups can outlive the first availability check.
        if(station && !restore && !LegStatus.fresh(live))continue;
        activate(verified.legs,v);
        if(directCorridor)loadOptionalStations(directCorridor,v);
        return true;
      }
    }catch(error){if(v===revision)retry('Kunne ikke beregne etappen. '+error.message);}
    finally{if(v===revision)preparing=false;}
    return false;
  }
  async function loadOptionalStations(path,version){
    try{
      const found=await Corridor.stations(api,path);
      if(revision!==version)return;
      state.stations=found.stations;persist();Cockpit.setStations(state.stations);
    }catch{if(revision===version)Cockpit.notice('Ladestasjonene langs resten av ruten kunne ikke hentes.');}
  }
  function clearReference(){
    if(state){state.reference=null;persist();}setRouteReference(null);
  }
  function begin(r,a,b,stations,reference=null){
    reset();
    state={...settings(),number:1,origin:a,destination:b,distanceM:r.summary.lengthInMeters,stations,reference,
      soc:freshObdSoc() ?? el('soc').valueAsNumber,visited:[],started:false};
    setRouteReference(reference);persist();return prepare(false,false,r);
  }
  function reconfigureStored(){
    if(!state || invalidSetting())return;
    const driving=state.started, opts=settings();
    const reroute=JSON.stringify(opts.avoid)!==JSON.stringify(state.avoid);
    if(reroute)clearReference();
    Object.assign(state,opts);
    if(!driving && atDeparture())state.soc=freshObdSoc() ?? el('soc').valueAsNumber;
    state.leg=null;state.itinerary=null;persist();return prepare(reroute);
  }
  function reconfigure(r,a,b,stations){
    if(!state)return begin(r,a,b,stations);
    return reconfigureStored();
  }
  function arrivalStatus(station,status){
    if(!snapshot?.station || stationKey(snapshot.station)!==stationKey(station))return;
    live=status;publishStatus();
    if(!el('trip').contains(document.activeElement))paint();
  }
  async function resume(){
    try{state=JSON.parse(sessionStorage.getItem(storage));}catch{}
    if(!state?.destination || !Array.isArray(state.stations) || !Array.isArray(state.networks)){reset();return;}
    setRouteReference(state.reference || null);
    state.hasDriven??=Boolean(state.started);state.started=false;externalNavigator=false;
    state.arrivalTarget??=reserve;state.chargePower??=75;state.stopPreference??='optimal';
    for(const [id,p] of [['from',state.origin],['to',state.destination]]){
      const place={...p,label:p.label || p.lat+', '+p.lon};el(id).value=place.label;chosen.set(id,place);
    }
    for(const input of el('operators').querySelectorAll('input'))input.checked=state.networks.includes(input.value);
    el('strict').checked=state.strict;el('ionityCard').checked=state.ionity;
    for(const id of avoidFields)el(id).checked=Boolean(state.avoid?.[id]);
    for(const [id,key] of Object.entries({soc:'soc',capacity:'capacityKWh',use:'useKWhPer100',departureSoc:'departureSoc',
      arrivalSoc:'arrivalTarget',chargePower:'chargePower',stopPreference:'stopPreference'}))el(id).value=state[key];
    Cockpit.updateSoc();Cockpit.setStations(state.stations);Places.planned(state.origin,state.destination);
    if(!el('key').value.trim()){retry('Legg inn TomTom-nøkkelen for å gjenoppta turen.');return;}
    return prepare(Boolean(state.needsRoute),Boolean(state.leg));
  }
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden && snapshot?.station && !LegStatus.fresh(live))refresh();
  });
  return {begin,reconfigure,reconfigureStored,reset,resume,arrivalStatus,startDriving,pauseDriving,rerouteFrom,continueCharging,obdSample,current:()=>snapshot,reference:()=>state?.reference || null,clearReference};
})();
