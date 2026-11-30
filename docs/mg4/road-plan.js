// Road selection is per pair of mandatory stops. A different road on one
// segment must never move, omit, or reverse another visit.
const RoadPlan = (() => {
  function targets(state){
    const schedule=state.schedule;
    if(Array.isArray(schedule) && schedule.length && schedule.at(-1)?.kind==='final' &&
       schedule.every((s,i)=>s?.key && Number.isFinite(s.to?.lat) && Math.abs(s.to.lat)<=90 &&
         Number.isFinite(s.to?.lon) && Math.abs(s.to.lon)<=180 &&
         (i===schedule.length-1 || s.kind==='via' || s.kind==='turn')) &&
       new Set(schedule.map(s=>s.key)).size===schedule.length)return schedule;
    const visits=(state.waypoints || []).map((to,i)=>({to,kind:'via',key:'visit-'+i,returnStop:false}));
    const round=Boolean(state.home && state.phase);
    const destination=round ? state.via || state.destination : state.destination;
    const out=[...visits,{to:destination,kind:round?'turn':'final',key:'out',returnStop:false}];
    if(!round)return out;
    const back=visits.filter(visit=>visit.to.alsoReturn).reverse()
      .map(visit=>({...visit,key:'back-'+visit.key,returnStop:true}));
    return [...out,...back,{to:state.home,kind:'final',key:'back',returnStop:true}];
  }
  function samePlace(a,b){return a?.lat===b?.lat && a?.lon===b?.lon;}
  function roadPoints(road){return road.legs.flatMap(leg=>leg.points);}
  function sameRoad(a,b){
    if(a===b)return true;
    if(a.summary.lengthInMeters!==b.summary.lengthInMeters)return false;
    const ap=roadPoints(a),bp=roadPoints(b);
    return ap.length===bp.length && ap.every((p,i)=>p.latitude===bp[i].latitude && p.longitude===bp[i].longitude);
  }
  async function build(state,remaining,{existing=[],overrides={},isCurrent=()=>true,onSegment=()=>{}}={}){
    const segments=[];
    let from=state.origin;
    const check=()=>{if(!isCurrent())throw Error('Rutevalgene er endret.');};
    const matches=station=>Lade.eligible(station,state.networks,state.strict,state.ionity);
    const search=(...args)=>{check();return api(...args);};
    for(const target of remaining){
      check();onSegment(from,target.to,segments.length+1,remaining.length);
      if(samePlace(from,target.to))throw Error('To påfølgende reisepunkter har samme posisjon. Fjern ett av dem.');
      const prior=existing.find(s=>s.key===target.key && samePlace(s.from,from) && samePlace(s.to,target.to));
      const override=overrides[target.key];
      if(prior && !override){segments.push(prior);from=target.to;continue;}
      let reference=override?.reference || state.segmentRefs?.[target.key] || null;
      if(!reference && segments.length===0 && !(state.waypoints?.length) && !state.segmentRefs)
        reference=state.reference || null;
      if(reference && !override){
        try{RouteOptions.via(reference,from,target.to);}catch{reference=null;}
      }
      const primary=override?.road || await route(from,target.to,true,reference);
      check();
      const selected=await RoadChoice.select({
        from,to:target.to,primary,networks:state.networks,strict:state.strict,ionity:state.ionity,settings:state,
        explicit:Boolean(reference || override),
        alternatives:(a,b,anchors)=>{check();return routeChoices(a,b,true,anchors.length?0:2,null,anchors);},
        stations:road=>{check();return Corridor.stations(search,roadPoints(road),matches);}
      });
      check();
      segments.push({...target,from,...selected,reference:reference || selected.reference,
        reason:override?'Manuelt veivalg':reference ? state.segmentReasons?.[target.key] || '' : selected.reason});
      from=target.to;
    }
    return segments;
  }
  function outward(segments){
    const out=segments.filter(s=>!s.returnStop);
    const road={summary:{lengthInMeters:0,travelTimeInSeconds:0},legs:[]};
    for(const s of out){
      road.summary.lengthInMeters+=s.road.summary.lengthInMeters;
      road.summary.travelTimeInSeconds+=s.road.summary.travelTimeInSeconds;
      road.legs.push(...s.road.legs);
    }
    return road;
  }
  async function alternatives(segments,isCurrent=()=>true){
    const out=segments.filter(s=>!s.returnStop);
    const main=outward(out);
    main.overrides={};
    const candidates=[main];let failures=0,firstError;
    for(const seg of out){
      if(!isCurrent())throw Error('Rutevalgene er endret.');
      let roads;
      try{roads=await routeChoices(seg.from,seg.to,true,2,null);}
      catch(error){failures++;firstError ||= error;continue;}
      const unique=[seg.road];
      for(const road of roads){
        if(unique.some(other=>sameRoad(road,other)))continue;
        unique.push(road);
        let reference;
        try{reference=RouteOptions.reference(road,seg.road);}catch{continue;}
        const alternative=outward(out.map(s=>s===seg?{...s,road}:s));
        alternative.overrides={[seg.key]:{road,reference}};
        candidates.push(alternative);
      }
    }
    if(failures===out.length && firstError)throw firstError;
    return candidates;
  }
  return {targets,build,outward,alternatives};
})();
if(typeof module!=='undefined')module.exports=RoadPlan;
