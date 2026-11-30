// One location subscription and one guidance tracker for the active leg.
const Driving = (() => {
  let leg = null, tracker = null, fix = null, sample = null, progress = null;
  let active = false, pendingStart = null, watchId = null, clock = null, positionError = '';
  let pendingRoute=null, retryFailed=false, riskSince=null, lastRiskFix=null, lastReroute=null, lastEnergyRoute=null, lastGood=null;
  let riskType=null;
  let availabilityCheck = 0, checking = false, version = 0;
  let previousFuture, previousStops, nativeStatus;
  let locationGeneration=0, interrupted=false;
  let vehicleId='mg4';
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
    vehicleId=next;sample=null;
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
  function freshSoc() {
    const age = Date.now() - (sample?.timestamp ?? 0);
    return sample && age >= 0 && age <= 45000 ? sample.soc : null;
  }
  function setSoc(soc, source = 'obd') {
    if(source==='obd' && !VehicleProfiles.get(vehicleId).obdSupported)return;
    if (!Number.isFinite(soc) || soc < 0 || soc > 100) {
      if (source==='manual') { breakLearning('phone'); sample=null; if(active) tick(); }
      return;
    }
    if(source!=='obd')breakLearning('phone');
    sample = source === 'obd' ? {soc, timestamp: Date.now()} : null;
    native({type:'soc', soc, source, timestamp:Date.now()});
    if (active) tick();
  }
  function staleSoc() {
    breakLearning('phone');
    if (sample) sample = {...sample, timestamp:0};
    if (active) tick();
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
      version++; leg=null; tracker=null; lastGood=null; progress=null;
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
      DriveView.show(true); Cockpit.setDriving(true);
      beginLocation(); tick();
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
  function reroute(here,soc,offroute,id=leg?.id,fromCar=false){
    if(!active || !leg || leg.id!==id || !Number.isFinite(here?.lat) || !Number.isFinite(here?.lon) ||
        (!offroute && !Number.isFinite(soc)))return false;
    if(pendingRoute?.id===id)return pendingRoute.promise;
    const request={id,offroute,fromCar};
    pendingRoute=request; retryFailed=false; resetRisk();
    if(offroute)lastReroute=Date.now();else lastEnergyRoute=Date.now();
    // Keep showing the existing leg while TomTom calculates; discard a late result after
    // stopping, changing legs, or returning to the original road during the request.
    const wanted=()=>active && pendingRoute===request && leg?.id===id &&
      (fromCar || progress?.status==='offroute');
    request.promise=(async()=>{
      try{
        return offroute ? await Journey.rerouteLeg(here,soc,id,wanted) : await Journey.rerouteFrom(here,soc);
      }catch{
        if(wanted())retryFailed=true;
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
    return reroute({lat:fix.coords.latitude,lon:fix.coords.longitude},rerouteSoc(),progress?.status==='offroute');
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
    if (!active || !leg || !tracker) return;
    const now=Date.now();
    const p=tracker.update({fix,obd:sample,startSoc:leg.startSoc,capacityKWh:leg.capacityKWh,
      useKWhPer100:leg.useKWhPer100,energyCurve:leg.energyCurve || [],now});
    progress=p;
    const matched=p.status==='onroute' || p.status==='arrived';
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
    DriveView.update({targetName:leg.name,targetKind:targetKind(),remainingMetres:p.remainingM,
      remainingSeconds:p.remainingS,etaMs:p.etaMs,currentSoc:p.currentSoc,socSource:p.source,
      arrivalSoc:p.arrivalSoc,reserveSoc:leg.reserveSoc,speedKmh:p.speedKmh,speedLimitKmh:p.speedLimitKmh,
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
  async function start() {
    if (active && leg) return true;
    if (pendingStart) return pendingStart;
    const id=leg?.id;
    if (!leg) return false;
    pendingStart=(async()=>{
      if (!await Journey.startDriving() || !leg || leg.id!==id) return false;
      active=true; positionError=''; lastReroute=null; lastEnergyRoute=null;
      stopSpeed(); stopWatch(); DriveView.show(true); Cockpit.setDriving(true);
      beginLocation(); tick(); return true;
    })();
    try {return await pendingStart;} finally {pendingStart=null;}
  }
  function end() {
    breakLearning();
    active=false;interrupted=false;fix=null;progress=null;lastGood=null;resetRisk();lastReroute=null;lastEnergyRoute=null;pendingRoute=null;retryFailed=false;
    cancelLocation();DriveView.show(false);Cockpit.setDriving(false);
  }
  function stop() {
    end();Journey.pauseDriving?.();
    if (leg) Cockpit.showTrip();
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
    function markInterrupted(){interrupted=active;breakLearning('phone');}
    function resumeDriving(){
      if(!interrupted || document.hidden || !active || !leg)return;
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
    window.mg4CarPlayStart = start;
    window.mg4CarPlayStop = id => { if(active && leg?.id===id) stop(); };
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
    window.mg4CarPlayContinue = soc => Journey.continueCharging(soc);
    window.mg4CarPlayBackOnRoute = id => {
      if(pendingRoute?.id===id && pendingRoute.fromCar && pendingRoute.offroute)pendingRoute=null;
    };
    window.mg4CarPlayReroute = here => {
      if(!here || (here.timestamp!=null && (Date.now()-here.timestamp>15000 || here.timestamp>Date.now()+1000)))return false;
      return reroute(here,here.soc ?? freshSoc(),here.reason==='offroute',here.id ?? leg?.id,true);
    };
  }
  function setStations(corridor, showAll) {
    if(!window.webkit?.messageHandlers?.mg4Drive)return;
    const stations=showAll ? corridor.map(p=>({...p.position,name:p.poi?.name || 'CCS-lader'})) : [];
    native({type:'stations',showAll,stations});
  }
  function showVisitPause(name) { native({type:'visitPause',name}); }
  return {refreshTiming:()=>tick(),get vehicleId(){return vehicleId;},selectVehicle,consumptionCalibration:()=>learning.calibration(),mount,start,end,setLeg,setSoc,staleSoc,freshSoc,setStations,showVisitPause,
    showTripReport:report=>native({type:'tripReport',...report}),setCharging:charging=>native({type:'charging',charging}),setKey:key=>native({type:'key',key})};
})();
