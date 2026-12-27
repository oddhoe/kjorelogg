// One location subscription and one guidance tracker for the active leg.
const Driving = (() => {
  let leg = null, tracker = null, fix = null, sample = null, progress = null;
  let active = false, pendingStart = null, watchId = null, clock = null, positionError = '';
  let pendingRoute=null, retryFailed=false, riskSince=null, lastRiskFix=null, lastReroute=null, lastEnergyRoute=null, lastGood=null;
  let riskType=null;
  let availabilityCheck = 0, checking = false, version = 0;
  let previousFuture, previousStops, nativeStatus;
  let locationGeneration=0, interrupted=false, carOwnsLocation=false;
  let lastCarSequence=0, appliedCarSequence=0, suspendedCarLeg=null;
  let vehicleId='mg4';
  let lastObdTimestamp=-Infinity;
  let learning=ConsumptionLearning.create(()=>window.localStorage,vehicleId);
  let learningSource=null,lastNativeSample=0;
  function breakLearning(source){
    if(!source || source===learningSource){learning.reset();learningSource=null;}
    if(source!=='phone')lastNativeSample=0;
  }
  function selectVehicle(id){
    const next=VehicleProfiles.get(id).id;
    if(next===vehicleId)return;
    breakLearning();
    vehicleId=next;sample=null;lastObdTimestamp=Date.now();
    learning=ConsumptionLearning.create(()=>window.localStorage,vehicleId);
  }
  function learn(source,point){
    if(!VehicleProfiles.get(vehicleId).obdSupported)return;
    if(source==='phone' && lastNativeSample && point.now-lastNativeSample<20000)return;
    if(source==='car')lastNativeSample=point.now;
    if(learningSource!==source){learning.reset();learningSource=source;}
    learning.observe(point);
  }
  function native(payload) {
    window.webkit?.messageHandlers?.mg4Drive?.postMessage({...payload,vehicleId});
  }
  function recentObd(timestamp) {
    const age=Date.now()-timestamp;
    return Number.isFinite(timestamp) && age>=0 && age<45000;
  }
  function freshSoc() {
    return sample && recentObd(sample.timestamp) ? sample.soc : null;
  }
  function setSoc(soc, source = 'obd', timestamp = Date.now()) {
    if(source==='obd' && (!VehicleProfiles.get(vehicleId).obdSupported ||
        !recentObd(timestamp) || timestamp<=lastObdTimestamp))return false;
    if(source==='manual')lastObdTimestamp=Date.now();
    if (!Number.isFinite(soc) || soc < 0 || soc > 100) {
      if (source==='manual') { breakLearning('phone'); sample=null; if(active) tick(); }
      return false;
    }
    if(source!=='obd')breakLearning('phone');
    else lastObdTimestamp=timestamp;
    sample = source === 'obd' ? {soc, timestamp} : null;
    native({type:'soc', soc, source, timestamp});
    if (active) tick();
    return true;
  }
  function staleSoc(observedAt=Date.now()) {
    if(!Number.isFinite(observedAt) || observedAt>Date.now() || observedAt<lastObdTimestamp)return false;
    lastObdTimestamp=observedAt;
    breakLearning('phone');
    if (sample) sample = {...sample, timestamp:-Infinity};
    if (active) tick();
    return true;
  }
  function targetKind() {
    if (leg.station) return 'Neste ladestopp';
    if (leg.turnaround) return 'Vendepunkt';
    return leg.visit ? 'Neste besøksstopp' : 'Reisemål';
  }
  function syncNative() {
    native({
      type:'route', id:leg.id, replaces:leg.replaces || '', name:leg.name, isChargeStop:Boolean(leg.station), finalCharger:Boolean(leg.station?.finalStop),
      targetKind:targetKind(), isWaypoint:Boolean(leg.visit || leg.turnaround),
      active:leg.route.legs.flatMap(l => l.points), future:leg.futurePaths || [],
      stops:(leg.stops || []).map(p => ({...p.station.position, name:p.station.poi.name})),
      visits:(leg.timeline || []).filter(row=>row.kind==='via').map(({target})=>({lat:target.lat,lon:target.lon,name:target.label})),
      metres:leg.route.summary.lengthInMeters, seconds:leg.route.summary.travelTimeInSeconds,
      capacityKWh:leg.capacityKWh, useKWhPer100:leg.useKWhPer100,energyCurve:leg.energyCurve || [], soc:leg.startSoc,
      reserveSoc:leg.reserveSoc, instructions:tracker.instructions || [],
      speeds:tracker.speedSections || [], availabilityId:leg.station?.dataSources?.chargingAvailability?.id || '',
      availability:leg.availability || null
    });
  }
  function setLeg(next) {
    if (!next) {
      breakLearning();
      version++; leg=null; tracker=null; lastGood=null; progress=null; suspendedCarLeg=null;
      previousFuture=null; previousStops=null; nativeStatus=null;
      resetRisk(); retryFailed=false; checking=false; availabilityCheck=0;
      native({type:'clear'});
      if (active) {
        Cockpit.setDriving(false);
        DriveView.show(false);
        cancelLocation();
      }
      return;
    }
    const changed = !leg || next.id !== leg.id || next.route !== leg.route;
    const sync = changed || previousFuture !== next.futurePaths || previousStops !== next.stops ||
      nativeStatus !== next.availability?.checkedAt;
    if(leg?.id!==next.id)suspendedCarLeg=null;
    leg = next;
    if (changed) {
      breakLearning();
      version++; tracker = Guidance.create(leg.route);
      lastGood=null; resetRisk(); retryFailed=false; progress=null; availabilityCheck=0; checking=false;
    }
    if (sync) {
      syncNative(); previousFuture=next.futurePaths; previousStops=next.stops;
      nativeStatus=next.availability?.checkedAt;
    }
    if (active) {
      showGuidance();
    }
  }
  function rerouteSoc() {
    if (sample) return freshSoc();
    if (progress?.currentSoc != null && ['onroute','arrived'].includes(progress.status)) return progress.currentSoc;
    // An estimate at a remote point is not a measurement of the battery here.
    if (lastGood && fix && Date.now()-lastGood.timestamp < 120000 &&
        Lade.distance(lastGood.point, {lat:fix.coords.latitude,lon:fix.coords.longitude}) < 2500) {
      return lastGood.soc;
    }
    return null;
  }
  function resetRisk(){
    riskType=null; riskSince=null; lastRiskFix=null;
  }
  // A late route must not block subsequent attempts or replace a newer leg.
  function expireDetour(){
    if(pendingRoute?.offroute && Date.now()>=pendingRoute.deadline){
      pendingRoute=null;
      retryFailed=true;
    }
  }
  function reroute(here,soc,offroute,id=leg?.id,fromCar=false){
    if(!active || !leg || leg.id!==id || !Number.isFinite(here?.lat) || !Number.isFinite(here?.lon) ||
        (!offroute && !Number.isFinite(soc)))return false;
    expireDetour();
    if(pendingRoute?.id===id)return pendingRoute.promise;
    const sentAt=fromCar && Number.isFinite(here.timestamp)?Math.min(here.timestamp,Date.now()):Date.now();
    const request={id,offroute,fromCar,deadline:sentAt+30000};
    pendingRoute=request; retryFailed=false; resetRisk();
    if(offroute)lastReroute=Date.now();else lastEnergyRoute=Date.now();
    // Keep showing the existing leg while TomTom calculates; discard a late result after
    // stopping, changing legs, or returning to the original road during the request.
    const wanted=()=>active && pendingRoute===request && leg?.id===id &&
      (!offroute || Date.now()<request.deadline) && (fromCar || progress?.status==='offroute');
    request.promise=(async()=>{
      try{
        const ok=offroute ? await Journey.rerouteLeg(here,soc,id,wanted) : await Journey.rerouteFrom(here,soc);
        if(!ok && pendingRoute===request)retryFailed=true;
        return ok;
      }catch{
        if(pendingRoute===request)retryFailed=true;
        return false;
      }finally{
        if(pendingRoute===request){pendingRoute=null;tick();}
      }
    })();
    tick();
    return request.promise;
  }
  function requestReroute(){
    if(!validFix(fix))return false;
    const {latitude:lat,longitude:lon,heading,speed}=fix.coords;
    const here={lat,lon};
    if(speed>=3 && Number.isFinite(heading) && heading>=0 && heading<=360)here.heading=heading;
    return reroute(here,rerouteSoc(),progress?.status==='offroute');
  }
  function validFix(p) {
    return Guidance.fixStatus(p,Date.now()) === 'onroute';
  }
  async function checkArrival() {
    if (!leg?.station || checking || Date.now()-availabilityCheck < 30000) return;
    const v=version, station=leg.station;
    checking=true; availabilityCheck=Date.now();
    try {
      const status=await LegStatus.check(api,station);
      if (v===version) Journey.arrivalStatus(station,status);
    } finally { if(v===version) checking=false; }
  }
  function tick(fromFix = false) {
    if (!active || !leg || !tracker || carOwnsLocation) return;
    const now=Date.now();
    expireDetour();
    const p=tracker.update({fix,obd:sample,startSoc:leg.startSoc,capacityKWh:leg.capacityKWh,
      useKWhPer100:leg.useKWhPer100,energyCurve:leg.energyCurve || [],now});
    progress=p;
    const matched=p.status==='onroute' || p.status==='arrived';
    if(fromFix && validFix(fix))Journey.distance(leg.id,fix.coords.latitude,fix.coords.longitude,fix.timestamp,fix.coords.accuracy);
    if(fromFix && matched && sample && p.source==='obd' && leg.learningFactor){
      learn('phone',{id:leg.id,offset:p.offsetM,predicted:p.modeledKwhUsed,capacity:leg.capacityKWh,
        time:fix.timestamp,accuracy:fix.coords.accuracy,soc:sample.soc,sampleTime:sample.timestamp,factor:leg.learningFactor,now});
    }else if(!matched || !sample || p.source!=='obd')breakLearning('phone');
    if(fromFix && matched && pendingRoute?.id===leg.id && pendingRoute.offroute && !pendingRoute.fromCar)pendingRoute=null;
    if (matched && Number.isFinite(p.currentSoc) && validFix(fix)) {
      lastGood={point:{lat:fix.coords.latitude,lon:fix.coords.longitude},soc:p.currentSoc,timestamp:fix.timestamp};
      if(fromFix)Journey.progress(leg.id,lastGood.point,p.currentSoc,fix.timestamp);
    }
    if(fromFix || !document.hidden)Journey.observeDrive?.(leg.id,fromFix?fix.timestamp:now);
    if(fromFix && p.status==='arrived' && validFix(fix)){
      if(leg.station){if(Journey.reachedCharger(leg.id,fix.timestamp))return;}
      else if(Journey.arrived(leg.id,p.currentSoc,fix.timestamp))return;
    }
    const turn=p.turn && {...p.turn,metres:p.turn.distanceM};
    const shortfall=matched && (leg.energyRisk || (freshSoc()!==null && Number.isFinite(p.arrivalSoc) && p.arrivalSoc < leg.reserveSoc-1));
    const unavailable=matched && !leg.station?.requiredStop && leg.availability && leg.availability.state!=='available' && p.remainingS<=300;
    const offroute=p.status==='offroute';
    const reason=leg.parked?null:offroute?'offroute':unavailable || shortfall?'energy':null;
    const canReroute=!!reason && validFix(fix) && (offroute || rerouteSoc()!==null);
    if(matched)retryFailed=false;
    const status=offroute && pendingRoute?.id===leg.id ? 'rerouting' :
      offroute && retryFailed ? 'rerouteFailed' : p.status;
    const context = matched ? tracker.speedContext?.(p.offsetM) : {};
    const speed = window.RoadSpeed?.read(fix,{...context,limit:p.speedLimitKmh});
    DriveView.update({targetName:leg.name,targetKind:targetKind(),remainingMetres:p.remainingM,
      remainingSeconds:p.remainingS,etaMs:p.etaMs,currentSoc:p.currentSoc,socSource:p.source,
      arrivalSoc:p.arrivalSoc,reserveSoc:leg.reserveSoc,speedKmh:speed ? speed.kmh : p.speedKmh,
      speedLimitKmh:speed?.limit ?? null,speedSource:speed?.source || '',speeding:!!speed?.speeding,
      turn,status:positionError || status,canReroute:canReroute && !pendingRoute,shortfallKWh:p.shortfallKWh,
      charging:Journey.isCharging?.()===true,canToggleCharging:!!leg.station && !leg.station.finalStop && !!leg.parked,
      canContinue:!!leg.parked || (p.status==='arrived' && !!leg.station),liveDeparture:freshSoc()!==null,availabilityText:leg.availabilityText || ''});
    if (matched && Number.isFinite(p.remainingS) && p.remainingS<=300) checkArrival();
    if(!canReroute || pendingRoute){resetRisk();return;}
    if(!fromFix)return;
    if(reason!==riskType || lastRiskFix===null || fix.timestamp-lastRiskFix>15000){
      riskType=reason; riskSince=fix.timestamp;
    }
    lastRiskFix=fix.timestamp;
    const confirmationMs=offroute?8000:15000, retryMs=offroute?20000:90000;
    const lastAttempt=offroute?lastReroute:lastEnergyRoute;
    if(fix.timestamp-riskSince>=confirmationMs && (lastAttempt===null || now-lastAttempt>=retryMs))requestReroute();
  }
  function cancelLocation(keepFix=false) {
    locationGeneration++;
    if (watchId!==null) navigator.geolocation?.clearWatch(watchId);
    watchId=null; clearInterval(clock); clock=null;
    if(!keepFix)fix=null;
    positionError='';
  }
  function beginLocation() {
    if (clock!==null) return;
    clock=setInterval(tick,2000);
    if (!navigator.geolocation) {positionError='GPS er utilgjengelig.';return;}
    const generation=locationGeneration;
    watchId=navigator.geolocation.watchPosition(p=>{
      if (generation!==locationGeneration || !active || !leg || (fix && p.timestamp<=fix.timestamp)) return;
      fix=p; positionError='';
      tick(true);
      // Place the marker after the guidance panels have taken their new size.
      if(active && leg && fix===p && validFix(p)){
        Cockpit.setPosition({lat:p.coords.latitude,lon:p.coords.longitude,heading:p.coords.heading,timestamp:p.timestamp});
      }
    },error=>{
      if(generation!==locationGeneration || !active || !leg)return;
      fix=null; resetRisk();
      positionError=error.code===1?'Gi stedstilgang for å følge ruten.':'Venter på GPS-posisjon.';
      tick();
    },{enableHighAccuracy:true,maximumAge:0,timeout:12000});
  }
  function showGuidance() {
    // The CarPlay scene uses Core Location. Leave the web planner available without
    // starting a second location request or presenting WebKit's permission prompt.
    DriveView.show(!carOwnsLocation); Cockpit.setDriving(!carOwnsLocation);
    if (!carOwnsLocation) { beginLocation(); tick(); }
  }
  async function startGuidance(fromCar, id) {
    if (!leg || leg.id!==id) return false;
    if (carOwnsLocation!==fromCar) {
      cancelLocation(); interrupted=false; carOwnsLocation=fromCar;
      progress=null; lastGood=null; resetRisk(); breakLearning();
      if (pendingRoute && pendingRoute.fromCar!==fromCar) pendingRoute=null;
    }
    if (active) { suspendedCarLeg=null; showGuidance(); return true; }
    if (pendingStart?.id===id && pendingStart.fromCar===fromCar) return pendingStart.promise;
    const request={id,fromCar};
    const wanted=()=>pendingStart===request && leg?.id===id;
    pendingStart=request;
    request.promise=(async()=>{
      if (!await Journey.startDriving(wanted,fromCar) || !wanted()) return false;
      active=true; suspendedCarLeg=null; positionError=''; lastReroute=null; lastEnergyRoute=null;
      stopSpeed(); stopWatch(); showGuidance(); return true;
    })();
    try { return await request.promise; }
    finally {
      if (pendingStart===request) {
        pendingStart=null;
        if (!active) carOwnsLocation=false;
      }
    }
  }
  function start() { return startGuidance(false,leg?.id); }
  function end() {
    breakLearning();
    pendingStart=null;suspendedCarLeg=null;carOwnsLocation=false;active=false;interrupted=false;fix=null;progress=null;lastGood=null;resetRisk();lastReroute=null;lastEnergyRoute=null;pendingRoute=null;retryFailed=false;
    cancelLocation();DriveView.show(false);Cockpit.setDriving(false);
  }
  function stop(notifyNative=true) {
    const id=leg?.id;
    end();Journey.pauseDriving?.();
    if (leg) Cockpit.showTrip();
    if(id && notifyNative!==false)native({type:'guidanceStopped',id});
  }
  // Sequence numbers prevent an old, delayed disconnect from pausing a resumed leg.
  // Legacy string commands remain supported for older native bridges.
  function carCommand(value,action){
    const sequenced=value!=null && typeof value==='object';
    const id=sequenced?value.id:(value??leg?.id);
    if(!leg || id!==leg.id)return false;
    if(!sequenced)return action(id);
    const seq=value.sequence;
    if(!Number.isSafeInteger(seq) || seq<=0 || seq<lastCarSequence)return false;
    if(seq===appliedCarSequence)return true;
    lastCarSequence=seq;
    const done=ok=>{
      if(seq!==lastCarSequence)return false;
      if(ok===true)appliedCarSequence=seq;
      return ok===true;
    };
    const result=action(id);
    return result && typeof result.then==='function'?result.then(done):done(result);
  }
  function finishCharge() {
    if (!leg?.station || (!leg.parked && progress?.status!=='arrived')) return;
    const soc=freshSoc();
    if(soc!==null)return Journey.continueCharging(soc);
    stop();
    const input=document.getElementById('chargeDeparture');
    if(input){Cockpit.reveal(input);input.focus();}
  }
  function mount() {
    DriveView.mount({onStop:stop,onRecenter:()=>Cockpit.recenter(),onReroute:requestReroute,onContinue:finishCharge,
      onToggleCharging:()=>Journey.toggleCharging()});
    function markInterrupted(){interrupted=active && !carOwnsLocation;breakLearning('phone');}
    function resumeDriving(){
      if(!interrupted || document.hidden || !active || !leg || carOwnsLocation)return;
      interrupted=false;
      Cockpit.recenter();
      // Re-register once on return: an interrupted browser watch can remain silent.
      // In-flight callbacks from the previous watch must not move the car backwards.
      cancelLocation(true);resetRisk();beginLocation();tick();
    }
    document.addEventListener('visibilitychange',()=>{if(document.hidden)markInterrupted();else resumeDriving();});
    window.addEventListener('blur',markInterrupted);
    window.addEventListener('pagehide',markInterrupted);
    window.addEventListener('focus',resumeDriving);
    window.addEventListener('pageshow',event=>{if(event.persisted)resumeDriving();});
    window.mg4CarPlayRoadSpeed = ({fix,id,offset}) => {
      const context = id && leg?.id===id && active && carOwnsLocation ? tracker?.speedContext?.(offset) : {};
      return window.RoadSpeed?.read(fix,context) ?? null;
    };
    window.mg4CarPlayStart = value => carCommand(value,id=>startGuidance(true,id));
    window.mg4CarPlayStop = value => carCommand(value,id=>{
      if(!carOwnsLocation && suspendedCarLeg!==id)return false;
      stop(false);return true;
    });
    window.mg4CarPlaySuspend = value => carCommand(value,id=>{
      if(suspendedCarLeg===id)return true;
      if(!carOwnsLocation || !active || !Journey.suspendCarPlayDriving(id))return false;
      end();suspendedCarLeg=id;return true;
    });
    window.mg4CarPlayResume = value => carCommand(value,id=>{
      if(!Journey.resumeCarPlayDriving(id))return false;
      pendingStart=null;cancelLocation();interrupted=false;suspendedCarLeg=null;
      carOwnsLocation=true;active=true;positionError='';resetRisk();
      showGuidance();return true;
    });
    window.mg4CarPlayDisconnect = id => {
      if(!carOwnsLocation || (id!=null && leg && leg.id!==id))return false;
      stop(false);return true;
    };
    window.mg4CarPlayParked = data => {
      const id = typeof data==='string' ? data : data?.id;
      if(!leg || leg.id!==id)return false;
      Journey.reachedCharger(id,data?.timestamp);
      return true;
    };
    window.mg4CarPlayArrive = data => Journey.arrived(data.id,data.soc,data.timestamp);
    window.mg4CarPlayEnd = id => {
      if(!leg || leg.id!==id)return false;
      return Journey.finish()!==false;
    };
    window.mg4CarPlayToggleCharging = data => {
      if(!leg?.station || leg.id!==data?.id || typeof data.charging!=='boolean')return false;
      if(Journey.isCharging()!==data.charging)Journey.toggleCharging(data.timestamp);
      return Journey.isCharging()===data.charging;
    };
    window.mg4CarPlayLearningInterrupted = id => {if(leg?.id===id)breakLearning('car');};
    window.mg4CarPlayDistance = p => Journey.distance(p.id,p.lat,p.lon,p.time,p.accuracy);
    window.mg4CarPlayProgress = data => {
      if(leg?.id===data.id){
        const raw=data.learning;
        if(raw && leg.learningFactor){
          learn('car',{id:leg.id,offset:raw.offsetM,accuracy:raw.accuracy,time:data.timestamp,
            sampleTime:raw.obdTimestamp,soc:raw.obdSoc,predicted:raw.modeledKwhUsed,
            capacity:leg.capacityKWh,factor:leg.learningFactor,now:Date.now()});
        }else breakLearning('car');
      }
      if(data.matched!==false)Journey.progress(data.id,data,data.soc,data.timestamp);
      Journey.observeDrive?.(data.id,data.timestamp);
    };
    window.mg4CarPlayContinue = data => {
      // Older native builds supplied a percentage. New commands also identify the leg.
      const legacy=typeof data==='number';
      const soc=legacy?data:data?.soc;
      if(!leg?.station || leg.station.finalStop || (!legacy && leg.id!==data?.id) ||
         !Number.isFinite(soc) || soc<0 || soc>100)return false;
      return Journey.continueCharging(soc);
    };
    window.mg4CarPlayContinueVisit = data => Journey.continueVisitFromCar(data);
    window.mg4CarPlayEndInterrupted = id => Journey.endInterruptedFromCar(id);
    window.mg4CarPlayEndVisit = id => Journey.endVisitFromCar(id);
    window.mg4CarPlayContinueParked = data => Journey.continueParkedFromCar(data);
    window.mg4CarPlayEndParked = id => Journey.endParkedFromCar(id);
    window.mg4CarPlayToggleParked = data => Journey.toggleParkedFromCar(data);
    window.mg4CarPlayBackOnRoute = id => {
      if(pendingRoute?.id===id && pendingRoute.fromCar && pendingRoute.offroute)pendingRoute=null;
    };
    window.mg4CarPlayReroute = here => {
      if(!here || (here.timestamp!=null && (!Number.isFinite(here.timestamp) || Date.now()-here.timestamp>15000 || here.timestamp>Date.now()+1000)))return false;
      if(here.reason==='offroute' && (!here.id || leg?.parked))return false;
      return reroute(here,here.soc ?? freshSoc(),here.reason==='offroute',here.id ?? leg?.id,true);
    };
  }
  function setStations(corridor, showAll) {
    if(!window.webkit?.messageHandlers?.mg4Drive)return;
    const stations=showAll ? corridor.map(p=>({...p.position,name:p.poi?.name || 'CCS-lader'})) : [];
    native({type:'stations',showAll,stations});
  }
  function showVisitPause(name,id) { native({type:'visitPause',name,id}); }
  function showChargePause(name,id,point,retry=false) {
    if (!Number.isFinite(point?.lat) || !Number.isFinite(point.lon)) return;
    native({type:'chargePause',name,id,lat:point.lat,lon:point.lon,retry});
  }
  return {refreshTiming:()=>tick(),get vehicleId(){return vehicleId;},selectVehicle,consumptionCalibration:()=>learning.calibration(),mount,start,end,setLeg,setSoc,staleSoc,freshSoc,setStations,showVisitPause,showChargePause,
    showRouteProblem:(id,reason)=>native({type:'routeProblem',id,reason}),
    showTripReport:report=>native({type:'tripReport',...report}),setCharging:charging=>native({type:'charging',charging}),setKey:key=>native({type:'key',key})};
})();
