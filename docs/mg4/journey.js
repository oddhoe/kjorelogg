// Calculated geometry lives in memory. A restored trip refetches the roads and availability.
const Journey = (() => {
  let draft=false, checkpointSavedAt=0, roads=null;
  let state=null, revision=0, live=null, snapshot=null, preparing=false;
  let plannedLegs=[], legSequence=0, retryDeparture=null, planningFailure='';
  let routeProblemId=null;
  let obdTimer, lastPlanAt=0, externalNavigator=false;
  const reserve=10;
  const stationIndexVersion=3;
  const avoidFields=['avoidTolls','avoidMotorways','avoidFerries','avoidBorders'];
  function persist(){
    if(state && !draft)TripMemory.write(state);
  }
  function clearRoute(){
    routeProblemId=null;
    live=null;snapshot=null;plannedLegs=[];retryDeparture=null;planningFailure='';
    Cockpit.setPlan([],[]);Cockpit.setLeg([]);
    Driving.setLeg(null);DriveView.summary(null);
  }
  function detach(){
    if(state?.timing && !draft){
      if(state.timing.mode==='driving')TripTiming.idle(state.timing,Date.now());
      persist();
    }
    clearTimeout(obdTimer);externalNavigator=false;stopWatch();revision++;state=null;roads=null;draft=false;preparing=false;checkpointSavedAt=0;Driving.end();clearRoute();
    setRouteReference(null);el('trip').hidden=true;el('trip').replaceChildren();Cockpit.trip(false);
  }
  function reset(){
    if(state && !draft)TripMemory.write(null);
    state=null;
    detach();clearOverview();
  }
  function endTrip(reason,name){
    if(!state)return false;
    if(draft){
      reset();clearTripDestination();return true;
    }
    const report=TripTiming.report(state.timing,reason,name || finalPlace().label,Date.now());
    const completed=TripMemory.complete(report);
    // Detach without saving the route again after exchanging it for the report.
    state=null;detach();clearOverview();clearTripDestination();
    if(completed)showTripReport(report);
    else Cockpit.notice('Turen er endret i et annet vindu.');
    return completed;
  }
  function finish(){return endTrip('ended');}
  function saveProgress(){
    if(Date.now()-checkpointSavedAt>=10000){persist();checkpointSavedAt=Date.now();}
  }
  function observeDrive(id,timestamp=Date.now()){
    if(snapshot?.id!==id || !state || state.timing.mode!=='driving')return;
    if(!Number.isFinite(timestamp) || timestamp>Date.now()+1000)return;
    TripTiming.observe(state.timing,Math.min(timestamp,Date.now()));saveProgress();
  }
  function isCharging(){return state?.timing?.charging===true;}
  function toggleCharging(timestamp){
    if(!state?.parked || !TripTiming.toggleCharging(state.timing,arrivalTime(timestamp)))return false;
    persist();Driving.setCharging?.(isCharging());
    if(snapshot)paint();else showParked();
    Driving.refreshTiming();return true;
  }
  function isOutbound(){return state?.phase==='out';}
  function finalPlace(){return isOutbound()?state.home:state.destination;}
  function validSoc(value){return Number.isFinite(value) && value>=0 && value<=100;}
  function progress(id,position,soc,timestamp){
    if(!snapshot || snapshot.id!==id || !Number.isFinite(timestamp) || !validSoc(soc)
        || !Number.isFinite(position?.lat) || !Number.isFinite(position?.lon)
        || (state.checkpoint?.timestamp ?? 0)>=timestamp)return;
    state.detour=null;state.checkpoint={position:{lat:position.lat,lon:position.lon},soc,timestamp};
    if(state.timing.mode==='driving')TripTiming.observe(state.timing,Math.min(timestamp,Date.now()));
    saveProgress();
  }
  function displayEndpoints(){
    for(const [id,p] of [['from',state.start || state.home || state.origin],['to',state.via || state.destination]]){
      const place={...p,label:p.label || p.lat+', '+p.lon};el(id).value=place.label;chosen.set(id,place);
    }
  }
  function clearOverview(){
    current=null;el('result').hidden=true;el('message').textContent='';Cockpit.setOverview([]);Cockpit.setStations(null);
  }
  function remainingTargets(){return RoadPlan.targets(state).slice(state.nextPoint);}
  function leaveBoundary(boundary){
    state.nextPoint++;
    if(boundary.kind==='turn'){state.phase='back';state.destination=state.home;}
  }
  function arrivalTime(timestamp){
    const now=Date.now();
    const start=state.timing.driveSpans[0]?.[0] ?? state.timing.stopSince ?? 0;
    return Math.min(now, Math.max(start, Number.isFinite(timestamp)?timestamp:now));
  }
  function arrived(id,soc,timestamp){
    if(!snapshot || snapshot.id!==id || snapshot.station)return false;
    const name=snapshot.name, boundary=state.leg.boundary;
    if(state.timing.mode!=='driving')state.timing.partialDriving=true;
    TripTiming.idle(state.timing,arrivalTime(timestamp));
    if(boundary && boundary.kind!=='final'){
      state.pause={id:'visit-'+id,boundary,soc:freshObdSoc() ?? (validSoc(soc)?soc:snapshot.arrivalSoc)};
      if(boundary.kind==='turn')state.phase='turn';
      state.hasDriven=true;state.started=false;state.leg=null;state.checkpoint=null;persist();
      revision++;roads=null;preparing=false;Driving.end();stopWatch();clearRoute();clearOverview();showPause();
    }else{
      endTrip('arrived',name);
    }
    return true;
  }
  function reachedCharger(id,timestamp){
    if(!snapshot?.station || snapshot.id!==id || state.parked)return false;
    if(state.timing.mode!=='driving')state.timing.partialDriving=true;
    const now=arrivalTime(timestamp);
    if(snapshot.station.finalStop){
      TripTiming.idle(state.timing,now);
      endTrip('arrived',snapshot.name);return true;
    }
    TripTiming.park(state.timing,now);
    state.parked=snapshot.station;state.parkedId='charge-'+id;snapshot.parked=true;persist();Driving.setCharging?.(false);paint();
  }
  function addVisitEditor(box){
    if(!state.hasDriven && state.number<=1 && !state.relocated)return;
    const editor=Waypoints.visitEditor(insertVisit);
    editor.classList?.add('ontrip-visit');
    const shownAt=live?.checkedAt;
    editor.addEventListener('toggle',()=>{
      if(!editor.open && editor.isConnected && snapshot?.station && live?.checkedAt!==shownAt)paint();
    });
    box.append(editor);
  }
  async function insertVisit(place){
    const prior=state, leg=snapshot, paused=state.pause || state.parked;
    const skipsBoundary=state.pause || (state.parked && state.leg?.boundary);
    const index=state.nextPoint+(skipsBoundary?1:0);
    const schedule=[...RoadPlan.targets(state)], next=schedule[index];
    if(!next)throw Error('Denne turen er ved siste reisemål.');
    const here=state.checkpoint?.position || state.detour?.position || state.origin;
    if(place.chargeStation && next.to.chargeStation && Lade.distance(place,next.to)<10)
      throw Error('Denne ladestasjonen ligger allerede på ruten som neste stopp.');
    if(Lade.distance(place,next.to)<10 || Lade.distance(place,paused?(state.pause?.boundary.to || state.parked.position):here)<10)
      throw Error('Stoppet ligger på samme sted som et nabostopp.');
    const key='ekstra-'+Date.now()+'-'+Math.random().toString(36).slice(2,8);
    schedule.splice(index,0,{to:place,key,kind:'via',returnStop:next.returnStop});
    if(paused){
      state.schedule=schedule;persist();Cockpit.notice('Stopp lagt til · '+place.label);
      if(state.pause)showPause();else showParked();
      return true;
    }
    if(preparing)throw Error('Vent til ruteberegningen er ferdig.');
    if(!leg && !place.chargeStation)return false;
    // Only use a position with a battery estimate for that position. A driver returning
    // from another navigator may be far from the last location the planner observed.
    let origin=here, soc=state.detour ? state.detour.soc : state.checkpoint?.soc ?? state.soc;
    if(!validSoc(freshObdSoc() ?? soc))throw Error('Oppgi dagens batterinivå i ruteplanleggeren for å planlegge besøket.');
    if(!state.checkpoint && externalNavigator){
      origin=await position();
      if(state!==prior || leg!==snapshot)return false;
      if(Lade.distance(origin,here)>250 && freshObdSoc()===null)
        throw Error('Oppgi dagens posisjon og batteriprosent i ruteplanleggeren for å legge inn besøket.');
    }
    const segmentRefs={...state.segmentRefs}, segmentReasons={...state.segmentReasons};
    delete segmentRefs[next.key];delete segmentReasons[next.key];
    const candidate={...state,schedule,segmentRefs,segmentReasons,reference:null,relocated:true,started:false,
      origin:{...origin,label:state.checkpoint?'Sist kjente posisjon':origin.label || 'Min posisjon'},
      soc:freshObdSoc() ?? soc,checkpoint:null,detour:null,leg:null,itinerary:null,needsRoute:true};
    if(!state.hasDriven && state.number===1 && place.chargeStation){
      candidate.waypoints=[place,...(state.waypoints || [])];
    }
    const wasDriving=state.started;
    if(!await replacePlan(candidate))return false;
    if(place.chargeStation && !candidate.hasDriven){
      Waypoints.restore(candidate.waypoints);
      Places.planned(candidate.start || candidate.origin,candidate.via || candidate.destination,Boolean(candidate.phase),candidate.waypoints);
    }
    if(place.chargeStation && wasDriving)await Driving.start();
    return true;
  }
  async function replacePlan(candidate){
    const previous={state,roads,legs:plannedLegs,snapshot,live,draft};
    if(state?.timing?.mode==='driving')TripTiming.idle(state.timing,Date.now());
    Driving.end();stopWatch();externalNavigator=false;clearOverview();
    state=candidate;draft=true;roads=null;
    if(await prepare(true))return state===candidate;
    if(state!==candidate)return false;
    const reason=el('trip').querySelector('p')?.textContent || 'Ruten kunne ikke beregnes.';
    detach();
    if(previous.state){
      state=previous.state;roads=previous.roads;draft=previous.draft;live=previous.live;
      const wasDriving=state.started;
      state.started=false;setRouteReference(state.reference || null);
      if(state.pause)showPause();
      else if(state.parked)showParked();
      else if(previous.snapshot){
        Cockpit.setStations(Itinerary.combine(roads).stations);
        activate(previous.legs,revision,previous.snapshot.origin,previous.snapshot.startSoc);
        if(wasDriving)await Driving.start();
      }else retry(reason);
    }
    el('message').textContent=reason;Cockpit.notice(reason);return false;
  }
  function batteryAt(here){
    const cp=state?.checkpoint, measured=freshObdSoc();
    if(measured!==null)return measured;
    return cp && Date.now()-cp.timestamp<120000 && Lade.distance(cp.position,here)<250 ? cp.soc : null;
  }
  async function directToStation(place,here,soc){
    if(preparing)throw Error('Vent til ruteberegningen er ferdig.');
    const origin={lat:here.lat,lon:here.lon,label:'Min posisjon'};
    if(Lade.distance(origin,place)<10)throw Error('Du er allerede ved den valgte ladestasjonen.');
    const candidate={...settings(),start:origin,origin,destination:place,soc,waypoints:[],nextPoint:0,
      segmentRefs:{},segmentReasons:{},number:1,stations:[],visited:[],started:false,timing:TripTiming.create(),stationIndexVersion};
    if(!await replacePlan(candidate))return false;
    el('roundTrip').checked=false;Waypoints.restore([]);displayEndpoints();Places.planned(origin,place,false);
    el('soc').value=+soc.toFixed(1);Cockpit.updateSoc();
    if(snapshot.station && live?.state!=='available'){Cockpit.notice(snapshot.availabilityText);return false;}
    return Driving.start();
  }
  function chargeTimerButton(){
    return button(isCharging()?'Stopp lading':'Start lading',toggleCharging);
  }
  function showParked(){
    const station=state.parked;
    if(!state.parkedId){state.parkedId='charge-'+Date.now()+'-'+Math.random().toString(36).slice(2);persist();}
    if(!snapshot)Driving.showChargePause?.(Lade.stationName(station),state.parkedId,station.position);
    const box=panel('Ved ladestopp · '+Lade.stationName(station));
    const input=document.createElement('input');input.type='number';input.id='chargeDeparture';
    input.min=0;input.max=100;input.step='0.1';input.value=freshObdSoc() ?? state.departureSoc;
    const label=node('label','Batteri etter lading (%)');label.append(input);
    const source=node('small','');source.id='chargeDepartureSource';
    Driving.setCharging?.(isCharging());
    box.append(node('p','Neste reisemål · '+state.destination.label),chargeTimerButton(),label,source,
      button('Ferdig ladet · fortsett til neste etappe',()=>continueCharging(input.valueAsNumber)),
      button('Avslutt tur',finish));
    addVisitEditor(box);obdSample();Cockpit.showTrip();
  }
  function leaveVisit(id,soc){
    const pause=state?.pause;
    if(!pause || pause.id!==id || preparing || !validSoc(soc))return false;
    const boundary=pause.boundary;
    leaveBoundary(boundary);state.detour=null;state.origin=boundary.to;state.number++;state.pause=null;
    // A failed plan can be retried for this departure without advancing the visit a second time.
    state.departureAction={kind:'visit',id,name:boundary.to.label};
    state.soc=soc;state.itinerary=null;state.checkpoint=null;state.needsRoute=true;
    state.stations=[];state.reference=null;setRouteReference(null);displayEndpoints();
    el('soc').value=+soc.toFixed(1);Cockpit.updateSoc();persist();return prepare(true);
  }
  function continueVisitFromCar(data){
    const id=data?.id;
    if(typeof id!=='string' || !id || preparing)return false;
    if(state?.pause?.id===id)return leaveVisit(id,freshObdSoc() ?? data.soc ?? state.pause.soc);
    if(state?.departureAction?.kind==='visit' && state.departureAction.id===id && retryDeparture)return retryDeparture();
    return false;
  }
  function endInterruptedFromCar(id){
    if(typeof id!=='string' || id!==routeProblemId || !state || draft || preparing || snapshot)return false;
    return finish();
  }
  function endVisitFromCar(id){
    if(typeof id!=='string' || !id || preparing)return false;
    if(state?.pause?.id!==id && !(state?.departureAction?.kind==='visit' && state.departureAction.id===id))return false;
    return finish();
  }
  function showPause(){
    const pause=state.pause;
    // Saved visits from older builds predate the CarPlay pause identifier.
    if(!pause.id){pause.id=Date.now()+'-visit-'+Math.random().toString(36).slice(2);persist();}
    const {id,boundary,soc}=pause, turn=boundary.kind==='turn';
    const box=panel('Fremme ved '+boundary.to.label);
    Driving.showVisitPause?.(boundary.to.label,id);
    const field=document.createElement('input');field.type='number';field.required=true;field.min=0;field.max=100;field.step='any';
    field.value=freshObdSoc() ?? (validSoc(soc)?+soc.toFixed(1):'');
    const label=node('label',turn?'Batteri før retur (%)':'Batteri etter besøket (%)');label.append(field);
    const following=remainingTargets()[1]?.to || finalPlace();
    box.append(node('p',(turn?'Retur til ':'Videre til ')+following.label),label,button(turn?'Start returen':'Fortsett etter besøket',()=>{
      const level=freshObdSoc() ?? field.valueAsNumber;
      if(!validSoc(level)){field.focus();field.reportValidity();return;}
      return leaveVisit(id,level);
    }),button('Avslutt tur',finish));
    addVisitEditor(box);Cockpit.showTrip();
  }
  function button(text,fn){
    const b=node('button',text);b.type='button';b.onclick=fn;return b;
  }
  function networkFilter({networks,strict,ionity}){return station=>Lade.eligible(station,networks,strict,ionity);}
  function stationKey(p){return Itinerary.stationKey(p);}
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
  function retry(message,{reuseRoads=false,completeSegments=[],retryAt=0}={}){
    const title=isOutbound()?'Tur/retur via '+state.destination.label:(state.phase==='back'?'Retur':'Etappe '+state.number)+' · '+state.destination.label;
    const box=panel(title);
    const waitText=Date.now()<retryAt?'Nytt forsøk tidligst kl. '+new Date(retryAt).toLocaleTimeString('nb-NO')+'.':'';
    const retryPlan=()=>{
      if(Date.now()<retryAt){Cockpit.notice(waitText);return false;}
      return prepare(!reuseRoads,false,completeSegments);
    };
    planningFailure=[message,waitText].filter(Boolean).join(' ');
    box.append(node('p',planningFailure),button('Søk etter etappe på nytt',retryPlan),button('Avslutt tur',finish));
    if(state.departureAction){
      retryDeparture=retryPlan;
      const {kind,name,id,point}=state.departureAction;
      if(kind==='charge')Driving.showChargePause?.(name,id,point,true);
      else Driving.showVisitPause?.(name,id);
    }else if(!draft && !snapshot){
      // A saved trip can fail to restore before it publishes a leg to CarPlay.
      routeProblemId='interrupted-'+Date.now()+'-'+Math.random().toString(36).slice(2);
      Driving.setLeg(null);
      Driving.showRouteProblem?.(routeProblemId,planningFailure);
    }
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
    box.append(node('p',(station?'Neste ladestopp':snapshot.turnaround?'Vendepunkt':snapshot.visit?'Neste besøksstopp':'Reisemål')+' · '+Math.round(state.leg.metres/1000)+' km · '+(validSoc(arrivalSoc)?'anslått '+Math.round(arrivalSoc)+' % ved ankomst.':'batterinivå ved ankomst er ukjent.')));
    if(snapshot.energyRisk)box.append(node('p','Omkjøringen gir for lite batteri til det planlagte lademålet. Ladeplanen må beregnes på nytt.'));
    if(snapshot.roadReason)box.append(node('p',snapshot.roadReason));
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
        if(!e.target.closest('.navlinks a'))return;
        if(station && (!LegStatus.fresh(live) || live.state!=='available')){e.preventDefault();e.stopPropagation();refresh();return;}
        // Guidance handed off to another app cannot measure its driving time.
        if(state.timing.mode==='driving')TripTiming.idle(state.timing,Date.now());
        state.timing.partialDriving=true;
        state.started=true;state.hasDriven=true;externalNavigator=true;persist();if(station)watch(station,false);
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
      if(!station.finalStop){
        if(state.parked)box.append(chargeTimerButton());
        else box.append(button('Jeg er ved ladestasjonen',()=>reachedCharger(snapshot.id)));
        const label=node('label','Batteri etter lading (%)');
        const input=document.createElement('input');input.type='number';input.id='chargeDeparture';
        input.min=0;input.max=100;input.step='0.1';input.value=freshObdSoc() ?? state.departureSoc;
        label.append(input);
        const source=node('small','');source.id='chargeDepartureSource';
        box.append(label,source,button('Ferdig ladet · fortsett til neste etappe',()=>continueCharging(input.valueAsNumber)));
        obdSample();
      }
    }
    if(snapshot.timeline.length>1){
      const future=node('details','');future.append(node('summary','Videre på turen'));
      const list=document.createElement('ol');
      for(const row of snapshot.timeline){
        const title=row.station?Lade.stationName(row.station):row.target.label;
        const kind=row.station?'Ladestopp':row.kind==='turn'?'Vendepunkt':row.kind==='via'?'Besøk':'Mål';
        list.append(node('li',kind+' · '+title+(validSoc(row.arrivalSoc)?' · '+Math.round(row.arrivalSoc)+' % ved ankomst':'')+
          (row.station && Number.isFinite(row.chargeMinutes)?' · ca. '+Math.ceil(row.chargeMinutes)+' min lading':'')));
      }
      future.append(list,node('small','Ledighet sjekkes når hver etappe velges.'));box.append(future);
    }
    if(!station && (snapshot.visit || snapshot.turnaround))box.append(button(snapshot.turnaround?'Jeg er ved vendepunktet':'Jeg er ved besøksstoppet',()=>arrived(snapshot.id,null)));
    addVisitEditor(box);
    box.append(button(station || snapshot.turnaround || snapshot.visit?'Avslutt tur':'Fullfør tur',finish));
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
    live=status;publishStatus();if(!el('trip').querySelector?.('.ontrip-visit[open]'))paint();return live.state==='available';
  }
  async function startDriving(stillWanted=()=>true,fromCar=false){
    if(!snapshot || preparing || !stillWanted())return false;
    const active=snapshot;
    const invalid=invalidSetting();
    if(invalid){
      if(!fromCar){Cockpit.reveal(invalid);invalid.reportValidity();}
      return false;
    }
    if(active.station && (!LegStatus.fresh(live) || live.state!=='available') && !await refresh())return false;
    if(snapshot!==active || !stillWanted())return false;
    if(!state.parked)TripTiming.drive(state.timing,Date.now());
    state.started=true;state.hasDriven=true;externalNavigator=false;stopWatch();persist();
    return true;
  }
  // A CarPlay scene disconnect is not an explicit end or a new route calculation.
  function suspendCarPlayDriving(id){
    if(!state || snapshot?.id!==id || !state.started || state.parked || state.pause)return false;
    if(state.timing.mode==='driving'){
      TripTiming.idle(state.timing,state.timing.lastAt);
      state.timing.partialDriving=true;state.timing.partialDistance=true;
    }
    persist();return true;
  }
  function resumeCarPlayDriving(id){
    if(!state || snapshot?.id!==id || !state.started || !state.hasDriven || preparing || state.parked || state.pause)return false;
    TripTiming.drive(state.timing,Date.now());
    persist();return true;
  }
  function pauseDriving(){
    if(!state)return;
    if(state.timing.mode==='driving')TripTiming.idle(state.timing,Date.now());
    state.started=false;persist();if(snapshot)paint();
  }
  async function rerouteLeg(here,soc,id,stillWanted=()=>true){
    const prior=snapshot, v=revision;
    if(!prior || prior.id!==id || !plannedLegs.length || !Number.isFinite(here?.lat) ||
        !Number.isFinite(here.lon) || Math.abs(here.lat)>85.05 || Math.abs(here.lon)>180)return false;
    const origin={lat:here.lat,lon:here.lon,label:'Min posisjon'};
    let reference=state.reference;
    try{RouteOptions.via(reference,origin,prior.target);}catch{reference=null;}
    // Route from the current fix. Do not persist a transient heading in the saved trip.
    const heading=Number.isFinite(here.heading) && here.heading>=0 && here.heading<=360 ?
      Math.round(here.heading)%360 : undefined;
    const road=await route(origin,prior.target,true,reference,heading);
    if(snapshot!==prior || v!==revision || !stillWanted())return false;
    // Do not replace the session with a road snapped back to a distant point.
    const firstPoint=road?.legs?.[0]?.points?.[0];
    if(!firstPoint || !(Lade.distance(origin,{lat:firstPoint.latitude,lon:firstPoint.longitude})<=150))
      throw Error('Ny kjørerute starter for langt fra bilen.');
    const startSoc=validSoc(soc)?soc:null;
    const [first,...rest]=plannedLegs;
    // Update road guidance even while energy is unknown or a longer detour needs new charging stops.
    // activate exposes under-reserve legs so Driving can request a full energy plan separately.
    let rate=state.useKWhPer100,energyCurve=[],learningFactor=null;
    if(state.useEnvironment){
      const [rows]=await RouteEnergy.load([{road}]);
      if(snapshot!==prior || v!==revision || !stillWanted())return false;
      const model=RouteEnergy.model(rows,rate,modelOptions(state));
      if(model.automatic && model.weatherComplete && model.terrainComplete)learningFactor=model.factor;
      if(model.metres){rate=model.total*100000/model.metres;energyCurve=model.portion(0,model.metres,model.metres);}
    }
    const {legs}=describe([{...first,road,rate,energyCurve,learningFactor},...rest],startSoc,false);
    if(legs[0].metres<=0 || !legs[0].points.some(p=>
      p.latitude!==legs[0].points[0].latitude || p.longitude!==legs[0].points[0].longitude))
      throw Error('Rutetjenesten returnerte en tom kjørerute.');
    state.checkpoint=null;
    state.detour={position:origin,soc:startSoc,target:{lat:prior.target.lat,lon:prior.target.lon}};
    activate(legs,v,origin,startSoc,id);
    return true;
  }
  async function rerouteFrom(here,soc){
    if(!state || !Number.isFinite(here?.lat) || !Number.isFinite(here?.lon))return false;
    if(!Number.isFinite(soc)||soc<0||soc>100){Cockpit.notice('Oppgi aktuell batteriprosent før ny beregning.');return false;}
    if(state.reference){
      try{RouteOptions.via(state.reference,here,remainingTargets()[0].to);}
      catch{clearReference();Cockpit.notice('Veivalget er beregnet på nytt fra din posisjon.');}
    }
    if(state.parked){delete state.parkedId;TripTiming.idle(state.timing,Date.now());Driving.setCharging?.(false);}
    stopWatch();state.checkpoint=null;state.detour=null;state.parked=null;state.relocated=true;state.origin={lat:here.lat,lon:here.lon,label:'Min posisjon'};state.soc=soc;
    state.needsRoute=true;state.leg=null;state.itinerary=null;persist();return prepare(true);
  }
  async function continueCharging(soc){
    const station=snapshot?.station || state?.parked;
    if(!station || station.finalStop || preparing)return false;
    const measured=freshObdSoc(), departure=measured ?? soc;
    if(!Number.isFinite(departure)||departure<=reserve||departure>100){Cockpit.notice('Oppgi faktisk ladenivå over etappereserven på 10 %.');return false;}
    if(!state.parked){
      // The driver can complete a stop manually, including after using external navigation.
      // Without an arrival time the duration of this stop cannot be reconstructed.
      state.timing.stopCount++;state.timing.partialStops=true;state.timing.partialCharging=true;
      state.timing.partialDriving=true;
    }
    TripTiming.idle(state.timing,Date.now());Driving.setCharging?.(false);
    // Share one departure across all retry attempts, including a reopened planner.
    state.departureAction={kind:'charge',id:state.parkedId || 'charge-'+snapshot.id,
      name:Lade.stationName(station),point:station.position};
    delete state.parkedId;
    stopWatch();state.checkpoint=null;state.detour=null;state.parked=null;state.visited.push(stationKey(station));
    const boundary=state.leg?.boundary;
    if(boundary && boundary.kind!=='final')leaveBoundary(boundary);
    state.origin={...station.position,label:Lade.stationName(station)};state.soc=departure;
    el('soc').value=+departure.toFixed(1);if(measured===null)manualSoc();Cockpit.updateSoc();
    state.number++;state.leg=null;state.itinerary=null;state.needsRoute=true;
    persist();return prepare(true);
  }
  function isParkedAction(id){
    return typeof id==='string' && id.length>0 && !preparing && state?.parked && state.parkedId===id;
  }
  function isChargeRetry(id){
    const action=state?.departureAction;
    return typeof id==='string' && !preparing && action?.kind==='charge' && action.id===id;
  }
  function continueParkedFromCar(data){
    const id=data?.id;
    if(isParkedAction(id))return continueCharging(data.soc);
    return isChargeRetry(id) && retryDeparture ? retryDeparture() : false;
  }
  function endParkedFromCar(id){
    return isParkedAction(id) || isChargeRetry(id) ? finish() : false;
  }
  function toggleParkedFromCar(data){
    if(!isParkedAction(data?.id) || typeof data.charging!=='boolean')return false;
    if(isCharging()!==data.charging)toggleCharging(data.timestamp);
    return isCharging()===data.charging;
  }
  function invalidSetting(){
    return ['capacity','use','soc','departureSoc','arrivalSoc','chargePower'].map(el).find(input=>!input.validity.valid);
  }
  function modelOptions(trip){
    return {automatic:trip.automaticConsumption===true,factor:trip.calibration?.factor ?? 1,vehicleId:trip.vehicleId};
  }
  function refreshCalibration(trip){
    if(!trip.automaticConsumption)return;
    trip.calibration=Driving.consumptionCalibration();
    trip.useKWhPer100=RouteEnergy.automaticRate(null,trip.calibration.factor,trip.vehicleId);
  }
  function settings(){
    const vehicleId=VehicleProfiles.get(el('vehicle').value).id;
    const automaticConsumption=el('automaticConsumption').checked===true;
    const calibration=automaticConsumption?Driving.consumptionCalibration():null;
    return {
      vehicleId,automaticConsumption,calibration,
      useEnvironment:el('environment').checked===true,
      soc:freshObdSoc() ?? el('soc').valueAsNumber,capacityKWh:el('capacity').valueAsNumber,useKWhPer100:automaticConsumption?RouteEnergy.automaticRate(null,calibration.factor,vehicleId):el('use').valueAsNumber,
      departureSoc:el('departureSoc').valueAsNumber,arrivalTarget:el('arrivalSoc').valueAsNumber,
      stopPreference:el('stopPreference').value,chargePower:el('chargePower').valueAsNumber,
      networks:[...el('operators').querySelectorAll('input:checked')].map(e=>e.value),
      strict:el('strict').checked,ionity:el('ionityCard').checked,
      avoid:Object.fromEntries(avoidFields.map(key=>[key,el(key).checked]))
    };
  }
  function describe(routes,startSoc=state.soc,checkReserve=true){
    const legs=[];
    for(const {station,road,turnaround,edge,visit,boundary,segment,energyCurve,learningFactor,rate=state.useKWhPer100} of routes){
      const metres=road.summary.lengthInMeters,seconds=road.summary.travelTimeInSeconds;
      const points=road.legs.flatMap(l=>l.points);
      if(!Number.isFinite(metres)||metres<0||!Number.isFinite(seconds)||seconds<0||points.length<2 ||
          points.some(p=>!Number.isFinite(p?.latitude)||!Number.isFinite(p.longitude)||Math.abs(p.latitude)>85.05||Math.abs(p.longitude)>180))throw Error('Rutetjenesten returnerte en ufullstendig etappe.');
      const energyKwh=metres*rate/100000,remaining=validSoc(startSoc)?startSoc-energyKwh/state.capacityKWh*100:null;
      const required=boundary?.kind==='final'?state.arrivalTarget:station?reserve:0;
      const underReserve=remaining!==null && remaining<required-1e-7;
      if(checkReserve && (remaining===null || underReserve))return {blocked:edge};
      const arrivalSoc=remaining===null?null:Math.max(0,remaining);
      const departureSoc=station && !station.finalStop?Math.max(arrivalSoc ?? 0,state.departureSoc):arrivalSoc;
      const chargeMinutes=!station?0:arrivalSoc===null?null:(departureSoc-arrivalSoc)*state.capacityKWh/100/Trip.chargingPower(station,state.chargePower)*60;
      legs.push({station,turnaround,visit,boundary,segment,road,rate,energyCurve,learningFactor,points,metres,seconds,energyKwh,arrivalSoc,departureSoc,chargeMinutes,underReserve});
      startSoc=departureSoc;
    }
    return {legs};
  }
  function activate(legs,v,origin=state.origin,startSoc=state.soc,replaces=null){
    plannedLegs=legs;
    const [first,...rest]=legs;
    const target=first.station?.position || first.visit;
    const name=first.station?Lade.stationName(first.station):target.label;
    const stops=legs.filter(l=>l.station).map(({station,chargeMinutes,arrivalSoc,departureSoc})=>({station,chargeMinutes,arrivalSoc,departureSoc}));
    const sum=field=>legs.reduce((n,l)=>n+l[field],0);
    const driveSeconds=sum('seconds'),chargeSeconds=legs.every(l=>Number.isFinite(l.chargeMinutes))?sum('chargeMinutes')*60:null;
    const finalSoc=legs.at(-1).arrivalSoc;
    const ferries=legs.map(l=>Trip.ferrySeconds(l.road));
    const ferrySeconds=ferries.every(Number.isFinite)?ferries.reduce((a,b)=>a+b,0):null;
    const hasTolls=legs.some(l=>l.road.sections?.some(s=>s.sectionType==='TOLL_ROAD'));
    const chargeKwh=chargeSeconds===null?null:stops.reduce((kwh,s)=>kwh+(s.departureSoc-s.arrivalSoc)*state.capacityKWh/100,0);
    const summary={hasTolls,chargeKwh,metres:sum('metres'),driveSeconds,chargeSeconds,ferrySeconds,energyKwh:sum('energyKwh'),
      stopCount:stops.length,arrivalSoc:finalSoc,totalSeconds:chargeSeconds===null?null:driveSeconds+chargeSeconds,finalName:isOutbound()?'Tur/retur via '+state.destination.label:finalPlace().label};
    if(state.useEnvironment && roads?.every(s=>s.energyModel))summary.environment=RouteEnergy.label(roads.map(s=>s.energyModel));
    if(state.automaticConsumption){
      const km=state.calibration?.kilometres || 0;
      const profile=VehicleProfiles.get(state.vehicleId);
      summary.consumptionBasis='Automatisk · '+profile.automaticBasis;
      if(profile.obdSupported && km>0)summary.consumptionBasis+=' tilpasset med '+Math.round(km)+' km OBD-data';
      if(!state.useEnvironment)summary.consumptionBasis+=' · uten vær og terreng';
    }
    const timeline=legs.map(l=>({station:l.station,target:l.visit,kind:l.station?'charge':l.boundary?.kind,arrivalSoc:l.arrivalSoc,chargeMinutes:l.chargeMinutes}));
    delete state.departureAction;
    state.leg={station:first.station,metres:first.metres,arrival:first.arrivalSoc,boundary:first.boundary};
    state.itinerary=stops.map(s=>stationKey(s.station));
    if(state.started && !state.parked && !externalNavigator)TripTiming.drive(state.timing,Date.now());
    if(draft){draft=false;TripMemory.write(state,true);dismissTripReport();}else persist();
    snapshot={id:Date.now()+'-'+v+'-'+(++legSequence),replaces,turnaround:first.turnaround,visit:!first.station && first.boundary?.kind==='via',roadReason:first.segment.reason,timeline,route:first.road,activePoints:first.points,
      vehicleId:state.vehicleId,origin,target,name,station:first.station,number:state.number,startSoc,
      capacityKWh:state.capacityKWh,useKWhPer100:first.rate,learningFactor:first.learningFactor,energyCurve:first.energyCurve,arrivalSoc:first.arrivalSoc,
      energyRisk:legs.some(l=>l.underReserve),
      finalSoc,chargeMinutes:first.chargeMinutes,stops,futurePaths:rest.map(l=>l.points),destination:finalPlace(),
      reserveSoc:first.boundary?.kind==='final'?state.arrivalTarget:first.station?reserve:0,arrivalTarget:state.arrivalTarget,summary};
    Cockpit.setPlan(snapshot.futurePaths,stops,{position:finalPlace(),arrivalSoc:finalSoc,name:finalPlace().label,
      turn:isOutbound()?{...state.destination,soc:legs.find(l=>l.turnaround)?.arrivalSoc}:null,
      visits:timeline.filter(row=>row.kind==='via').map(row=>({...row.target,soc:row.arrivalSoc})),
      origin,originSoc:startSoc});Cockpit.setLeg(first.points);
    publishStatus();paint();DriveView.summary(summary);Cockpit.showTrip();
    if(externalNavigator && first.station)watch(first.station,false);
  }
  async function prepare(updateRoute=false,restore=false,completeSegments=[]){
    if(!state)return false;
    const v=++revision;preparing=true;lastPlanAt=Date.now();clearTimeout(obdTimer);clearRoute();
    if(atDeparture())state.soc=freshObdSoc() ?? state.soc;
    const progressText=node('p','Beregner ladestopp og kjøreruter …');
    panel('Etappe '+state.number).append(progressText,button('Avbryt etappeplan',()=>{if(draft){reset();clearTripDestination();}else finish();}));
    let checkingLegs=false;
    try{
      refreshCalibration(state);
      const targets=remainingTargets(), matches=networkFilter(state);
      if(!roads || updateRoute || state.needsRoute){
        const built=await RoadPlan.build(state,targets,{existing:completeSegments,isCurrent:()=>v===revision});
        if(v!==revision)return false;
        roads=built;
      }
      if(!roads?.length || roads.length!==targets.length)throw Error('Ruten mangler en etappe til et reisepunkt.');
      state.segmentRefs??={};state.segmentReasons??={};
      for(const segment of roads){
        state.segmentRefs[segment.key]=segment.reference || null;
        state.segmentReasons[segment.key]=segment.reason || '';
      }
      state.reference=roads[0].reference || null;setRouteReference(state.reference);
      let energyBetween;
      if(state.useEnvironment){
        progressText.textContent='Henter temperatur, vind og terreng langs ruten …';
        const profiles=await RouteEnergy.load(roads);
        if(v!==revision)return false;
        const models=profiles.map(rows=>RouteEnergy.model(rows,state.useKWhPer100,modelOptions(state)));
        roads.forEach((segment,i)=>{segment.energyModel=models[i];segment.energyRows=profiles[i];});
        if(models.every(m=>m.metres>0))energyBetween=(a,b)=>RouteEnergy.range(models,a,b);
      }else roads.forEach(segment=>{delete segment.energyModel;});
      const {distanceM,stations:candidates}=Itinerary.combine(roads);
      if(state.strict && candidates.some(s=>s.requiredStop && !Lade.lowReservation(s,state.ionity)))
        throw Error('Valgt ladestasjon mangler en kjent reservasjon under 400 kr med valgt avtale.');
      const searchWarning=[...new Set(roads.map(s=>s.stationError || (s.failedSections?'Ufullstendige ladedata langs ruten.':'')).filter(Boolean))].join(' ');
      state.distanceM=distanceM;state.stations=roads[0].stations;state.stationWarning=searchWarning;
      state.needsRoute=false;state.stationIndexVersion=stationIndexVersion;persist();
      Cockpit.setStations(candidates);
      const routeCache=new Map();
      const pool=candidates.filter(s=>s.requiredStop || (matches(s)&&!state.visited.includes(stationKey(s))));
      const blocked=new Set(),checks=new Map(),unconfirmedFirst=new Set();
      // Prefer a confirmed first stop. If every reachable option is occupied or unknown,
      // keep the energy-verified itinerary available for planning and later status checks.
      let preview=false, serviceFailure=null;
      while(v===revision){
        const chosen=Trip.plan({...state,distanceM,energyBetween},pool,(from,to)=>!blocked.has(edgeKey(from,to)) &&
          (from || !to || preview || !unconfirmedFirst.has(stationKey(to))));
        let selected=chosen.status==='complete'?chosen.legs.map(l=>l.station):null;
        if(restore && Array.isArray(state.itinerary)){
          const byId=new Map(pool.map(s=>[stationKey(s),s]));
          const restored=state.itinerary.map(key=>byId.get(key));
          if(restored.every(Boolean) && pool.every(s=>!s.requiredStop || restored.includes(s)))selected=[...restored,null];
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
          const limited=roads.find(segment=>segment.limitStatus===429);
          if(limited){
            const lookup=limited.limitService==='routing'?'sammenligningen av veivalg':'ladesøket';
            retry('TomTom har begrenset '+lookup+' (429). Det mangler data for å bekrefte en ladeplan.',{
              completeSegments:roads.filter(segment=>!segment.failedSections && !segment.stationError && !segment.limitStatus),
              retryAt:limited.retryAt});
          }else retry([reason,searchWarning].filter(Boolean).join(' '));
          return false;
        }
        const physical=Itinerary.expand(roads,selected);
        const station=physical[0].station;
        if(station){
          const key=stationKey(station);
          if(!serviceFailure && !LegStatus.fresh(checks.get(key)))checks.set(key,await LegStatus.check(api,station));
          if(v!==revision)return false;
          live=checks.get(key) || serviceFailure;
          if(live.serviceError){serviceFailure=live;preview=true;}
          if(station.requiredStop && live.state!=='available')preview=true;
          if(live.state!=='available' && !restore && !preview){
            unconfirmedFirst.add(key);continue;
          }
        }else live=null;
        const routes=[];
        checkingLegs=true;
        for(const part of physical){
          const {from,to,segment}=part;
          const cacheKey=JSON.stringify([segment.key,from.lat,from.lon,to.lat,to.lon,from.detourOffset,to.detourOffset]);
          let road=part.road || routeCache.get(cacheKey);
          if(!road){
            progressText.textContent='Beregner kjørevei for etappe '+(routes.length+1)+' av '+physical.length+' …';
            road=await route(from,to,true,segment.reference || null);
            if(v!==revision)return false;
            routeCache.set(cacheKey,road);
          }
          const boundary=part.visitSegment?{key:part.visitSegment.key,to:part.visitSegment.to,kind:part.visitSegment.kind}:null;
          const a=part.from.detourOffset ?? 0,b=part.station?.segmentOffset ?? segment.road.summary.lengthInMeters;
          const model=segment.energyModel;
          const rate=model && b>a?(model.cumulative(b)-model.cumulative(a))*100000/(b-a):state.useKWhPer100;
          const energyCurve=model?.portion(a,b,road.summary.lengthInMeters);
          const learningFactor=model?.automatic && model.weatherComplete && model.terrainComplete && energyCurve?.length>1 ? model.factor : null;
          routes.push({...part,road,boundary,rate,energyCurve,learningFactor,edge:edgeKey(part.edgeFrom,part.edgeTo)});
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
        return true;
      }
    }catch(error){
      if(v===revision){
        if(checkingLegs && error.status===429){
          retry('TomTom begrenser ruteoppslagene (429). Hovedruten og ladestasjonene er beholdt.',
            {reuseRoads:true,retryAt:error.retryAt});
        }else retry('Kunne ikke beregne etappen. '+error.message);
      }
    }
    finally{if(v===revision)preparing=false;}
    return false;
  }
  function clearReference(all=false){
    if(state){
      const key=remainingTargets()[0]?.key;
      if(all){state.segmentRefs={};state.segmentReasons={};}
      else if(key && state.segmentRefs){delete state.segmentRefs[key];delete state.segmentReasons[key];}
      state.reference=null;persist();
    }
    setRouteReference(null);
  }
  function begin(r,a,b,stations,reference=null,stationWarning='',waypoints=[],segments=null){
    detach();draft=true;
    const round=el('roundTrip').checked;
    state={...settings(),waypoints,nextPoint:0,segmentRefs:{},segmentReasons:{},start:a,home:round?a:null,via:round?b:null,phase:round?'out':null,number:1,origin:a,destination:b,distanceM:r.summary.lengthInMeters,stations,reference,stationWarning,stationIndexVersion,
      soc:freshObdSoc() ?? el('soc').valueAsNumber,visited:[],started:false,timing:TripTiming.create()};
    roads=segments;
    if(reference)state.segmentRefs[remainingTargets()[0].key]=reference;
    setRouteReference(reference);persist();return prepare();

  }
  function reconfigureStored(){
    if(!state || invalidSetting())return;
    const driving=state.started, opts=settings();
    if(state.pause || state.parked){
      for(const key of ['useEnvironment','automaticConsumption','calibration','useKWhPer100'])state[key]=opts[key];
      persist();return;
    }
    const roadChanged=JSON.stringify(opts.avoid)!==JSON.stringify(state.avoid);
    const reroute=roadChanged || state.capacityKWh!==opts.capacityKWh || state.useKWhPer100!==opts.useKWhPer100 ||
      state.arrivalTarget!==opts.arrivalTarget || state.departureSoc!==opts.departureSoc || opts.strict!==state.strict || opts.ionity!==state.ionity || JSON.stringify(opts.networks)!==JSON.stringify(state.networks);
    if(roadChanged)clearReference(true);
    else if(reroute){
      for(const key of Object.keys(state.segmentRefs || {})){
        if(state.segmentReasons[key]==='Manuelt veivalg')continue;
        delete state.segmentRefs[key];delete state.segmentReasons[key];
      }
    }
    const startSoc=state.soc;Object.assign(state,opts);state.soc=startSoc;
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
    if(!el('trip').contains(document.activeElement) && !el('trip').querySelector?.('.ontrip-visit[open]'))paint();
  }
  async function resume(){
    const restored=TripMemory.read();
    if(restored && (restored.vehicleId ?? 'mg4')!==VehicleProfiles.get(el('vehicle').value).id){detach();return;}
    state=restored;
    if(!state?.destination || !Array.isArray(state.stations) || !Array.isArray(state.networks)){detach();return;}
    state.timing=TripTiming.restore(state,Date.now());
    state.vehicleId??='mg4';
    if(state.automaticConsumption==null){
      state.automaticConsumption=el('automaticConsumption').checked===true;
      if(state.automaticConsumption && !state.hasDriven && !state.started && !state.parked && !state.pause){state.itinerary=null;state.leg=null;}
    }
    el('automaticConsumption').checked=state.automaticConsumption;
    refreshCalibration(state);
    state.useEnvironment??=el('environment').checked===true;el('environment').checked=state.useEnvironment;
    el('roundTrip').checked=Boolean(state.phase);
    state.waypoints??=[];state.segmentRefs??={};state.segmentReasons??={};
    const targets=RoadPlan.targets(state);
    state.nextPoint??=state.phase==='back'?targets.findIndex(t=>t.kind==='turn')+1:0;
    if(state.phase==='turn' && !state.pause)state.pause={boundary:targets[state.nextPoint],soc:state.turnSoc};
    // Keep explicitly chosen legacy roads. The new planner evaluates other restored routes afresh.
    if(state.reference && state.stationIndexVersion!==stationIndexVersion)state.segmentRefs[targets[state.nextPoint].key]=state.reference;
    Waypoints.restore(state.waypoints);
    const cp=state.checkpoint;
    if(cp && validSoc(cp.soc) && Lade.distance(state.origin,cp.position)>50
        && !state.parked && !state.pause){
      state.origin={...cp.position,label:'Sist kjente posisjon'};state.soc=cp.soc;state.relocated=true;
      state.itinerary=null;state.leg=null;state.needsRoute=true;
      if(state.reference){try{RouteOptions.via(state.reference,state.origin,remainingTargets()[0].to);}catch{clearReference();}}
      state.checkpoint=null;
    }
    setRouteReference(state.reference || null);
    state.hasDriven??=Boolean(state.started);state.started=false;externalNavigator=false;
    state.arrivalTarget??=reserve;state.chargePower??=VehicleProfiles.get(state.vehicleId).chargePower;state.stopPreference??='optimal';
    displayEndpoints();
    for(const input of el('operators').querySelectorAll('input'))input.checked=state.networks.includes(input.value);
    el('strict').checked=state.strict;el('ionityCard').checked=state.ionity;
    for(const id of avoidFields)el(id).checked=Boolean(state.avoid?.[id]);
    if(!state.automaticConsumption)el('use').value=state.useKWhPer100;
    for(const [id,key] of Object.entries({soc:'soc',capacity:'capacityKWh',departureSoc:'departureSoc',
      arrivalSoc:'arrivalTarget',chargePower:'chargePower',stopPreference:'stopPreference'}))el(id).value=id==='soc'?+state.soc.toFixed(1):state[key];
    Cockpit.updateSoc();Cockpit.setStations(state.stations);Places.planned(state.start || state.home || state.origin,state.via || state.destination,Boolean(state.phase),state.waypoints);
    persist();if(state.pause){showPause();return;}
    if(state.parked){showParked();return;}
    if(!el('key').value.trim()){retry('Legg inn TomTom-nøkkelen for å gjenoppta turen.');return;}
    const detour=state.detour;
    const ready=await prepare(Boolean(state.needsRoute) || state.stationIndexVersion!==stationIndexVersion,Boolean(state.leg));
    if(ready && detour && state?.detour===detour && snapshot &&
        snapshot.target.lat===detour.target?.lat && snapshot.target.lon===detour.target?.lon){
      try{await rerouteLeg(detour.position,detour.soc,snapshot.id);}
      catch{Cockpit.notice('Kunne ikke hente forrige omkjøring. Ruten oppdateres fra GPS under kjøring.');}
    }
    return ready;
  }
  function checkpointBeforeLeaving(){
    if(!state || draft)return;
    TripTiming.observe(state.timing,Date.now());persist();
  }
  window.addEventListener('pagehide',checkpointBeforeLeaving);
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden)checkpointBeforeLeaving();
    if(!document.hidden && snapshot?.station && !LegStatus.fresh(live))refresh();
  });
  function distance(id,lat,lon,time,accuracy){
    if(state && snapshot?.id===id) TripTiming.distance(state.timing,lat,lon,time,accuracy);
  }
  return {distance,hasTrip:()=>Boolean(state),failedDraft:()=>draft && !preparing ? planningFailure : '',insertVisit,directToStation,batteryAt,settings,begin,reconfigure,reconfigureStored,reset,finish,detach,resume,observeDrive,isCharging,toggleCharging,progress,arrived,reachedCharger,arrivalStatus,startDriving,pauseDriving,suspendCarPlayDriving,resumeCarPlayDriving,rerouteLeg,rerouteFrom,continueCharging,continueVisitFromCar,endVisitFromCar,endInterruptedFromCar,continueParkedFromCar,endParkedFromCar,toggleParkedFromCar,obdSample,current:()=>snapshot,reference:()=>state?.reference || null,clearReference};
})();
