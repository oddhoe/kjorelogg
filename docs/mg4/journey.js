// Calculated geometry lives in memory. A restored trip refetches the roads and availability.
const Journey = (() => {
  let draft=false, checkpointSavedAt=0;
  let state=null, revision=0, live=null, snapshot=null, preparing=false;
  let obdTimer, lastPlanAt=0, externalNavigator=false;
  const reserve=10;
  const stationIndexVersion=2;
  const avoidFields=['avoidTolls','avoidMotorways','avoidFerries','avoidBorders'];
  function persist(){
    if(state && !draft)TripMemory.write(state);
  }
  function clearRoute(){
    live=null;snapshot=null;
    Cockpit.setPlan([],[]);Cockpit.setLeg([]);
    Driving.setLeg(null);DriveView.summary(null);
  }
  function detach(){
    if(state?.checkpoint)persist();
    clearTimeout(obdTimer);externalNavigator=false;stopWatch();revision++;state=null;draft=false;preparing=false;checkpointSavedAt=0;Driving.end();clearRoute();
    setRouteReference(null);el('trip').hidden=true;el('trip').replaceChildren();Cockpit.trip(false);
  }
  function reset(){
    if(state && !draft){state.checkpoint=null;TripMemory.write(null);}
    detach();clearOverview();
  }
  function isOutbound(){return state?.phase==='out';}
  function finalPlace(){return isOutbound()?state.home:state.destination;}
  function validSoc(value){return Number.isFinite(value) && value>=0 && value<=100;}
  function progress(id,position,soc,timestamp){
    if(!snapshot || snapshot.id!==id || !Number.isFinite(timestamp) || !validSoc(soc)
        || !Number.isFinite(position?.lat) || !Number.isFinite(position?.lon)
        || (state.checkpoint?.timestamp ?? 0)>=timestamp)return;
    state.checkpoint={position:{lat:position.lat,lon:position.lon},soc,timestamp};
    if(Date.now()-checkpointSavedAt>=10000){persist();checkpointSavedAt=Date.now();}
  }
  function displayEndpoints(){
    for(const [id,p] of [['from',state.start || state.home || state.origin],['to',state.via || state.destination]]){
      const place={...p,label:p.label || p.lat+', '+p.lon};el(id).value=place.label;chosen.set(id,place);
    }
  }
  function clearOverview(){
    current=null;el('result').hidden=true;el('message').textContent='';Cockpit.setOverview([]);Cockpit.setStations(null);
  }
  function arrived(id,soc){
    if(!snapshot || snapshot.id!==id || snapshot.station)return false;
    const name=state.destination.label;
    if(isOutbound()){
      state.turnSoc=freshObdSoc() ?? (validSoc(soc)?soc:snapshot.arrivalSoc);
      state.phase='turn';state.started=false;state.leg=null;state.checkpoint=null;persist();
      revision++;preparing=false;Driving.end();stopWatch();clearRoute();clearOverview();showTurn();
    }else{
      reset();el('message').textContent='Fremme ved '+name+' · Turen er fullført.';
      Cockpit.notice(el('message').textContent);
    }
    return true;
  }
  function reachedCharger(id){
    if(!snapshot?.station || snapshot.id!==id || state.parked)return;
    state.parked=snapshot.station;persist();
  }
  function showParked(){
    const station=state.parked;
    const box=panel('Ved ladestopp · '+Lade.stationName(station));
    const input=document.createElement('input');input.type='number';input.id='chargeDeparture';
    input.min=0;input.max=100;input.step='0.1';input.value=freshObdSoc() ?? state.departureSoc;
    const label=node('label','Batteri etter lading (%)');label.append(input);
    const source=node('small','');source.id='chargeDepartureSource';
    box.append(node('p','Neste reisemål · '+state.destination.label),label,source,
      button('Ferdig ladet · fortsett til neste etappe',()=>continueCharging(input.valueAsNumber)),
      button('Avslutt tur',reset));
    obdSample();Cockpit.showTrip();
  }
  function showTurn(){
    const box=panel('Fremme ved '+state.destination.label);
    const field=document.createElement('input');field.type='number';field.required=true;field.min=0;field.max=100;field.step='any';
    field.value=freshObdSoc() ?? +state.turnSoc.toFixed(1);
    const label=node('label','Batteri før retur (%)');label.append(field);
    box.append(node('p','Retur til '+state.home.label),label,button('Start returen',()=>{
      const level=freshObdSoc() ?? field.valueAsNumber;
      if(!validSoc(level)){field.focus();field.reportValidity();return;}
      state.origin=state.destination;state.destination=state.home;state.phase='back';state.number++;
      state.soc=level;state.itinerary=null;state.checkpoint=null;state.visited=[];state.needsRoute=true;
      state.stations=[];state.reference=null;setRouteReference(null);displayEndpoints();
      el('soc').value=+level.toFixed(1);Cockpit.updateSoc();persist();prepare(true);
    }),button('Avslutt tur',reset));
    Cockpit.showTrip();
  }
  function button(text,fn){
    const b=node('button',text);b.type='button';b.onclick=fn;return b;
  }
  function networkFilter({networks,strict,ionity}){return station=>Lade.eligible(station,networks,strict,ionity);}
  function stationKey(p){return (p.returnStop?'return:':'')+(p.id || p.position.lat+','+p.position.lon);}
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
    const title=isOutbound()?'Tur/retur via '+state.destination.label:(state.phase==='back'?'Retur':'Etappe '+state.number)+' · '+state.destination.label;
    const box=panel(title);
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
    const direction=isOutbound()?'Utreise':state.phase==='back'?'Retur':'Etappe';
    const box=panel(direction+' '+state.number+' · '+name);
    box.append(node('p',(station?'Neste ladestopp':snapshot.turnaround?'Vendepunkt':'Reisemål')+' · '+Math.round(state.leg.metres/1000)+' km · anslått '+Math.round(arrivalSoc)+' % ved ankomst.'));
    if(station){
      box.append(node('p',statusText(live) || 'Ledighet må oppdateres.'));
      if(live && live.state!=='available')box.append(node('p','Ladeplanen vises. Sjekk ledigheten på nytt før du starter kjøringen.'));
    }
    if(!station || live?.state==='available'){
      const start=button('Start kjøring',()=>Driving.start());start.id='startDrive';start.className='drive-start';
      box.append(start);
    }
    box.append(Cockpit.mapButton('Vis etappen på kartet',true));
    if(isOutbound())box.append(Cockpit.mapButton('Vis tur/retur på kartet',false));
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
        list.append(node('li',Lade.stationName(row.station)+' · '+Math.round(row.arrivalSoc)+' % ved ankomst · ca. '+Math.ceil(row.chargeMinutes)+' min lading'));
      }
      list.append(node('li',finalPlace().label+' · anslått '+Math.round(snapshot.finalSoc)+' % ved mål.'));
      future.append(list,node('small','Ledighet sjekkes når hver etappe velges.'));box.append(future);
    }
    if(snapshot.turnaround)box.append(button('Jeg er ved vendepunktet',()=>arrived(snapshot.id,null)));
    box.append(button(station || snapshot.turnaround?'Avslutt tur':'Fullfør tur',reset));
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
    stopWatch();state.checkpoint=null;state.parked=null;state.relocated=true;state.origin={lat:here.lat,lon:here.lon,label:'Min posisjon'};state.soc=soc;
    state.needsRoute=true;state.leg=null;state.itinerary=null;persist();return prepare(true);
  }
  async function continueCharging(soc){
    const station=snapshot?.station || state?.parked;
    if(!station || preparing)return false;
    const measured=freshObdSoc(), departure=measured ?? soc;
    if(!Number.isFinite(departure)||departure<=reserve||departure>100){Cockpit.notice('Oppgi faktisk ladenivå over etappereserven på 10 %.');return false;}
    stopWatch();state.checkpoint=null;state.parked=null;state.visited.push(stationKey(station));
    state.origin={...station.position,label:Lade.stationName(station)};state.soc=departure;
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
    let startSoc=state.soc;
    const legs=[];
    for(const {station,road,turnaround,edge} of routes){
      const metres=road.summary.lengthInMeters,seconds=road.summary.travelTimeInSeconds;
      const points=road.legs.flatMap(l=>l.points);
      if(!Number.isFinite(metres)||metres<0||!Number.isFinite(seconds)||seconds<0||points.length<2)throw Error('Rutetjenesten returnerte en ufullstendig etappe.');
      const energyKwh=metres*state.useKWhPer100/100000,arrivalSoc=startSoc-energyKwh/state.capacityKWh*100;
      const required=station?reserve:turnaround?0:state.arrivalTarget;
      if(arrivalSoc<required-1e-7)return {blocked:edge};
      const departureSoc=station?Math.max(arrivalSoc,state.departureSoc):arrivalSoc;
      const chargeMinutes=(departureSoc-arrivalSoc)*state.capacityKWh/100/Trip.chargingPower(station,state.chargePower)*60;
      legs.push({station,turnaround,road,points,metres,seconds,energyKwh,arrivalSoc,departureSoc,chargeMinutes});
      startSoc=departureSoc;
    }
    return {legs};
  }
  function activate(legs,v){
    const [first,...rest]=legs;
    const target=first.station?.position || state.destination;
    const name=first.station?Lade.stationName(first.station):state.destination.label;
    const stops=legs.filter(l=>l.station).map(({station,chargeMinutes,arrivalSoc,departureSoc})=>({station,chargeMinutes,arrivalSoc,departureSoc}));
    const sum=field=>legs.reduce((n,l)=>n+l[field],0);
    const driveSeconds=sum('seconds'),chargeSeconds=sum('chargeMinutes')*60;
    const finalSoc=legs.at(-1).arrivalSoc;
    const ferries=legs.map(l=>Trip.ferrySeconds(l.road));
    const ferrySeconds=ferries.every(Number.isFinite)?ferries.reduce((a,b)=>a+b,0):null;
    const hasTolls=legs.some(l=>l.road.sections?.some(s=>s.sectionType==='TOLL_ROAD'));
    const chargeKwh=stops.reduce((kwh,s)=>kwh+(s.departureSoc-s.arrivalSoc)*state.capacityKWh/100,0);
    const summary={hasTolls,chargeKwh,metres:sum('metres'),driveSeconds,chargeSeconds,ferrySeconds,energyKwh:sum('energyKwh'),
      stopCount:stops.length,arrivalSoc:finalSoc,totalSeconds:driveSeconds+chargeSeconds,finalName:isOutbound()?'Tur/retur via '+state.destination.label:finalPlace().label};
    state.leg={station:first.station,metres:first.metres,arrival:first.arrivalSoc};
    state.itinerary=stops.map(s=>stationKey(s.station));
    if(draft){draft=false;TripMemory.write(state,true);}else persist();
    snapshot={id:Date.now()+'-'+v,turnaround:first.turnaround,route:first.road,activePoints:first.points,
      origin:state.origin,target,name,station:first.station,number:state.number,startSoc:state.soc,
      capacityKWh:state.capacityKWh,useKWhPer100:state.useKWhPer100,arrivalSoc:first.arrivalSoc,
      finalSoc,chargeMinutes:first.chargeMinutes,stops,futurePaths:rest.map(l=>l.points),destination:finalPlace(),
      reserveSoc:first.station?reserve:first.turnaround?0:state.arrivalTarget,arrivalTarget:state.arrivalTarget,summary};
    Cockpit.setPlan(snapshot.futurePaths,stops,{position:finalPlace(),arrivalSoc:finalSoc,name:finalPlace().label,
      turn:isOutbound()?{...state.destination,soc:legs.find(l=>l.turnaround).arrivalSoc}:null,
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
      const roadKey=(a,b,back)=>JSON.stringify([a.lat,a.lon,b.lat,b.lon,back]);
      const cachedRoad=async(a,b,back)=>{
        const key=roadKey(a,b,back);
        if(!routeCache.has(key))routeCache.set(key,await route(a,b,true,back?null:state.reference));
        return routeCache.get(key);
      };
      if(directRoad)routeCache.set(roadKey(state.origin,state.destination,false),directRoad);
      const matches=networkFilter(state);
      let directCorridor=null, searchWarning=state.stationWarning || '';
      async function corridor(path){
        try{
          const found=await Corridor.stations(api,path,matches);
          if(found.failedSections)searchWarning='Ladedata mangler for deler av ruten.';
          return found.stations;
        }catch(error){
          searchWarning='Ufullstendige ladedata. '+error.message;
          return [];
        }
      }
      if(updateRoute || state.needsRoute){
        searchWarning='';
        const road=await cachedRoad(state.origin,state.destination,false);
        if(v!==revision)return false;
        const metres=road.summary.lengthInMeters;
        const direct=metres*state.useKWhPer100/100000<=state.capacityKWh*(state.soc-state.arrivalTarget)/100;
        // Keep the corridor available as an optional map layer even on a direct leg.
        const fullPath=road.legs.flatMap(l=>l.points);
        if(direct && !isOutbound())directCorridor=fullPath;
        const stations=direct && !isOutbound()?[]:await corridor(fullPath);
        if(v!==revision)return false;
        state.distanceM=metres;state.stations=stations;state.stationWarning=searchWarning;state.stationIndexVersion=stationIndexVersion;
        state.needsRoute=false;persist();Cockpit.setStations(state.stations);
      }
      let distanceM=state.distanceM, candidates=state.stations;
      if(isOutbound()){
        const back=await cachedRoad(state.destination,state.home,true);
        if(v!==revision)return false;
        const returning=await corridor(back.legs.flatMap(l=>l.points));
        if(v!==revision)return false;
        candidates=[...candidates,...returning.map(s=>({...s,returnStop:true,
          detourOffset:Number.isFinite(s.detourOffset)?distanceM+s.detourOffset:null}))];
        distanceM+=back.summary.lengthInMeters;
        Cockpit.setStations(candidates);
      }
      const pool=candidates.filter(s=>matches(s)&&!state.visited.includes(stationKey(s)));
      const blocked=new Set(),checks=new Map(),unconfirmedFirst=new Set();
      // Prefer a confirmed first stop. If every reachable option is occupied or unknown,
      // keep the energy-verified itinerary available for planning and later status checks.
      let preview=false, serviceFailure=null;
      while(v===revision){
        const chosen=Trip.plan({...state,distanceM},pool,(from,to)=>!blocked.has(edgeKey(from,to)) &&
          (from || !to || preview || !unconfirmedFirst.has(stationKey(to))));
        let selected=chosen.status==='complete'?chosen.legs.map(l=>l.station):null;
        if(restore && Array.isArray(state.itinerary)){
          const byId=new Map(pool.map(s=>[stationKey(s),s]));
          const restored=state.itinerary.map(key=>byId.get(key));
          if(restored.every(Boolean))selected=[...restored,null];
        }
        if(!selected){
          if(!preview && unconfirmedFirst.size){preview=true;continue;}
          const km=Math.round(distanceM/1000);
          let reason;
          if(chosen.status==='invalid')reason='Kontroller batterinivå, kapasitet og forbruk i bilinnstillingene.';
          else if(!state.networks.length)reason='Velg minst én ladeavtale for å beregne nødvendige stopp.';
          else if(!candidates.length)reason=searchWarning?'Kunne ikke bekrefte ladestasjonene langs ruten.':'Ladesøket ga ingen CCS-stasjoner langs denne ruten.';
          else if(!pool.length)reason='Ingen av de hentede CCS-stasjonene passer de valgte avtalene og betalingsfilteret.';
          else if(blocked.size)reason='De beregnede kjøreavstandene mellom ladestoppene gir for lite batteri med valgte lademål.';
          else reason='Med valgte ladeavtaler og batterimål rekker den beregnede kjeden av etapper ca. '+
            Math.round(chosen.reachableToM/1000)+' av '+km+' km før den mangler et nåbart ladestopp.';
          retry([reason,searchWarning].filter(Boolean).join(' '));
          return false;
        }
        const station=selected[0]?.returnStop?null:selected[0];
        if(station){
          const key=stationKey(station);
          if(!serviceFailure && !LegStatus.fresh(checks.get(key)))checks.set(key,await LegStatus.check(api,station));
          if(v!==revision)return false;
          live=checks.get(key) || serviceFailure;
          if(live.serviceError){serviceFailure=live;preview=true;}
          if(live.state!=='available' && !restore && !preview){
            unconfirmedFirst.add(key);continue;
          }
        }else live=null;
        const routes=[];let from=null;
        for(const to of selected){
          const edge=edgeKey(from,to);
          let origin=from?.position || state.origin;
          const back=isOutbound() && (!to || to.returnStop);
          if(back && !from?.returnStop){
            const road=await cachedRoad(origin,state.destination,false);
            if(v!==revision)return false;
            routes.push({edge,station:null,turnaround:true,road});origin=state.destination;
          }
          const road=await cachedRoad(origin,to?.position || finalPlace(),Boolean(back));
          if(v!==revision)return false;
          routes.push({edge,station:to,turnaround:false,road});from=to;
        }
        const measured=atDeparture()?freshObdSoc():null;
        if(measured!==null && Math.abs(measured-state.soc)>=1){
          state.soc=measured;blocked.clear();restore=false;continue;
        }
        const verified=describe(routes);
        if(verified.blocked){blocked.add(verified.blocked);restore=false;continue;}
        // A long chain of future road lookups can outlive the first availability check.
        if(station && !restore && !preview && !LegStatus.fresh(live))continue;
        activate(verified.legs,v);
        if(searchWarning)Cockpit.notice(searchWarning);
        if(directCorridor)loadOptionalStations(directCorridor,v);
        return true;
      }
    }catch(error){if(v===revision)retry('Kunne ikke beregne etappen. '+error.message);}
    finally{if(v===revision)preparing=false;}
    return false;
  }
  async function loadOptionalStations(path,version){
    try{
      const found=await Corridor.stations(api,path,networkFilter(state));
      if(revision!==version)return;
      state.stations=found.stations;persist();Cockpit.setStations(state.stations);
    }catch{if(revision===version)Cockpit.notice('Ladestasjonene langs resten av ruten kunne ikke hentes.');}
  }
  function clearReference(){
    if(state){state.reference=null;persist();}setRouteReference(null);
  }
  function begin(r,a,b,stations,reference=null,stationWarning=''){
    detach();draft=true;
    const round=el('roundTrip').checked;
    state={...settings(),start:a,home:round?a:null,via:round?b:null,phase:round?'out':null,number:1,origin:a,destination:b,distanceM:r.summary.lengthInMeters,stations,reference,stationWarning,stationIndexVersion,
      soc:freshObdSoc() ?? el('soc').valueAsNumber,visited:[],started:false};
    setRouteReference(reference);persist();return prepare(false,false,r);
  }
  function reconfigureStored(){
    if(!state || state.phase==='turn' || state.parked || invalidSetting())return;
    const driving=state.started, opts=settings();
    const roadChanged=JSON.stringify(opts.avoid)!==JSON.stringify(state.avoid);
    const reroute=roadChanged || opts.strict!==state.strict || opts.ionity!==state.ionity || JSON.stringify(opts.networks)!==JSON.stringify(state.networks);
    if(roadChanged)clearReference();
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
    state=TripMemory.read();
    if(!state?.destination || !Array.isArray(state.stations) || !Array.isArray(state.networks)){detach();return;}
    el('roundTrip').checked=Boolean(state.phase);
    const cp=state.checkpoint;
    if(cp && validSoc(cp.soc) && Lade.distance(state.origin,cp.position)>50
        && !state.parked && state.phase!=='turn'){
      state.origin={...cp.position,label:'Sist kjente posisjon'};state.soc=cp.soc;state.relocated=true;
      state.itinerary=null;state.leg=null;state.needsRoute=true;
      if(state.reference){try{RouteOptions.via(state.reference,state.origin,state.destination);}catch{state.reference=null;}}
      state.checkpoint=null;
    }
    setRouteReference(state.reference || null);
    state.hasDriven??=Boolean(state.started);state.started=false;externalNavigator=false;
    state.arrivalTarget??=reserve;state.chargePower??=75;state.stopPreference??='optimal';
    displayEndpoints();
    for(const input of el('operators').querySelectorAll('input'))input.checked=state.networks.includes(input.value);
    el('strict').checked=state.strict;el('ionityCard').checked=state.ionity;
    for(const id of avoidFields)el(id).checked=Boolean(state.avoid?.[id]);
    for(const [id,key] of Object.entries({soc:'soc',capacity:'capacityKWh',use:'useKWhPer100',departureSoc:'departureSoc',
      arrivalSoc:'arrivalTarget',chargePower:'chargePower',stopPreference:'stopPreference'}))el(id).value=id==='soc'?+state.soc.toFixed(1):state[key];
    Cockpit.updateSoc();Cockpit.setStations(state.stations);Places.planned(state.start || state.home || state.origin,state.via || state.destination,Boolean(state.phase));
    persist();if(state.phase==='turn'){showTurn();return;}
    if(state.parked){showParked();return;}
    if(!el('key').value.trim()){retry('Legg inn TomTom-nøkkelen for å gjenoppta turen.');return;}
    return prepare(Boolean(state.needsRoute) || state.stationIndexVersion!==stationIndexVersion,Boolean(state.leg));
  }
  window.addEventListener('pagehide',()=>{if(state?.checkpoint)persist();});
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden && state?.checkpoint)persist();
    if(!document.hidden && snapshot?.station && !LegStatus.fresh(live))refresh();
  });
  return {begin,reconfigure,reconfigureStored,reset,detach,resume,progress,arrived,reachedCharger,arrivalStatus,startDriving,pauseDriving,rerouteFrom,continueCharging,obdSample,current:()=>snapshot,reference:()=>state?.reference || null,clearReference};
})();
