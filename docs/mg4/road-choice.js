// Compare routed driving alternatives by gaps between the driver's charging networks.
const RoadChoice = (() => {
  const core=typeof Lade==='undefined'?require('./core.js'):Lade;
  const trip=typeof Trip==='undefined'?require('./trip.js'):Trip;
  const options=typeof RouteOptions==='undefined'?require('./route-options.js'):RouteOptions;
  const oppdal={lat:62.58973,lon:9.68498}, dombas={lat:62.074,lon:9.12541};
  const northRoad=[
    {lat:63.10,lon:7.73},{lat:63.025,lon:7.97},{lat:62.912,lon:8.20},
    {lat:62.868,lon:8.52},{lat:62.669,lon:8.56},{lat:62.634,lon:8.86},
    {lat:62.565,lon:9.13},oppdal
  ];
  function segmentDistance(p,a,b){
    const scale=Math.cos(p.lat*Math.PI/180),dx=(b.lon-a.lon)*scale,dy=b.lat-a.lat;
    const t=Math.max(0,Math.min(1,(((p.lon-a.lon)*scale)*dx+(p.lat-a.lat)*dy)/(dx*dx+dy*dy || 1)));
    return core.distance(p,{lat:a.lat+t*dy,lon:a.lon+t*(b.lon-a.lon)});
  }
  const nearNorth=p=>northRoad.some((b,i)=>i && segmentDistance(p,northRoad[i-1],b)<12000);
  function anchors(from,to){
    function outbound(north,south){
      if(!nearNorth(north))return [];
      const atDombas=core.distance(south,dombas)<5000;
      if(!atDombas && (south.lat>=dombas.lat || south.lon<9))return [];
      const via=[];
      if(core.distance(north,oppdal)>6000)via.push(oppdal);
      if(!atDombas)via.push(dombas);
      return via;
    }
    const forward=outbound(from,to);
    return forward.length?forward:outbound(to,from).reverse();
  }
  function geometry(road){
    return road.legs.flatMap(leg=>leg.points.map(p=>({lat:p.latitude,lon:p.longitude})));
  }
  function follows(road,via){
    if(!via.length)return false;
    const path=geometry(road);
    let i=1;
    for(const anchor of via){
      while(i<path.length && segmentDistance(anchor,path[i-1],path[i])>600)i++;
      if(i===path.length)return false;
    }
    return true;
  }
  function sameRoad(a,b){
    if(a===b)return true;
    if(a.summary.lengthInMeters!==b.summary.lengthInMeters)return false;
    const x=geometry(a), y=geometry(b);
    return x.length===y.length && x.every((p,i)=>p.lat===y[i].lat && p.lon===y[i].lon);
  }
  // Keep the actual Rv70/E6 junctions when later recalculating charger-to-charger legs.
  function reference(road,primary,via){
    const ref=options.reference(road,primary);
    if(!via.length)return ref;
    const track=ref.track, anchored=new Set(ref.anchors.map(index=>track[index]));
    const path=geometry(road), chain=[0];
    for(let i=1;i<path.length;i++)chain.push(chain[i-1]+core.distance(path[i-1],path[i]));
    const total=track.at(-1)[2];
    for(const pin of via){
      let nearest=0;
      for(let i=1;i<path.length;i++)if(core.distance(pin,path[i])<core.distance(pin,path[nearest]))nearest=i;
      if(nearest===0 || nearest===path.length-1)continue;
      const p=path[nearest];
      let row=track.find(r=>r[0]===p.lat && r[1]===p.lon);
      if(!row){
        row=[p.lat,p.lon,Math.round(total*chain[nearest]/chain.at(-1))];
        track.push(row);
      }
      anchored.add(row);
    }
    track.sort((a,b)=>a[2]-b[2]);
    return {track,anchors:track.flatMap((row,index)=>anchored.has(row)?[index]:[])};
  }
  async function select({from,to,primary,alternatives,stations,networks=core.operators,strict=false,ionity=false,
      settings,preferDombas=true,explicit=false}){
    settings={departureSoc:80,arrivalTarget:10,...settings};
    const via=preferDombas && !explicit?anchors(from,to):[];
    const length=primary.summary.lengthInMeters;
    const needsCharge=length*settings.useKWhPer100/100000>settings.capacityKWh*(settings.soc-settings.arrivalTarget)/100;
    const compare=!explicit && (via.length>0 || length>=120000 || needsCharge);
    const maxTime=primary.summary.travelTimeInSeconds+Math.max(1800,Math.min(5400,primary.summary.travelTimeInSeconds*.3));
    function limitStatus(error){
      const code=Number(error?.status ?? error?.message?.match(/\b(401|403|429)\b/)?.[1]);
      return [401,403,429].includes(code)?code:null;
    }
    let routingLimit=null, searchLimit=null;
    const assessed=[];
    async function assess(road){
      const metres=road.summary.lengthInMeters;
      let found,stationError='';
      try {
        found=await stations(road);
        if(!Array.isArray(found?.stations))throw Error('Ufullstendig svar ved ladesøk.');
      }catch(error){
        found={stations:[],failedSections:1,totalSections:1};stationError=error.message;
        found.limitStatus=limitStatus(error);found.retryAt=error.retryAt;
      }
      stationError ||= found.stationError || '';
      if(found.limitStatus)searchLimit={limitStatus:found.limitStatus,retryAt:found.retryAt,stationError};
      const matches=found.stations.filter(s=>core.eligible(s,networks,strict,ionity));
      const offsets=matches.map(s=>s.detourOffset).filter(m=>Number.isFinite(m) && m>=0 && m<=metres);
      offsets.sort((a,b)=>a-b);
      let prior=0,largestGap=0;
      for(const m of [...offsets,metres]){largestGap=Math.max(largestGap,m-prior);prior=m;}
      const estimate=trip.plan({...settings,distanceM:metres},matches);
      const range=settings.capacityKWh*(settings.departureSoc-10)/100/settings.useKWhPer100*100000;
      const target=Math.min(130000,range*0.65);
      return {road,...found,stationError,usual:follows(road,via),complete:estimate.status==='complete',
        coverage:offsets.length>0 && largestGap<=target?0:largestGap<=range && offsets.length>0?1:2,
        score:road.summary.travelTimeInSeconds/60+Math.max(0,largestGap-target)/1000
          +estimate.legs.reduce((total,l)=>total+l.chargeMinutes,0)};
    }
    const base=await assess(primary);
    assessed.push(base);
    async function compareRoads(points){
      if(searchLimit || routingLimit)return;
      let alternativesFound;
      try{alternativesFound=await alternatives(from,to,points);}
      catch(error){
        const code=limitStatus(error);
        if(code)routingLimit={limitStatus:code,limitService:'routing',retryAt:error.retryAt,stationError:error.message};
        return;
      }
      for(const road of alternativesFound){
        if(!road?.legs?.length || !(road.summary?.lengthInMeters>0) || !(road.summary.travelTimeInSeconds>0))continue;
        if(assessed.some(row=>sameRoad(row.road,road)))continue;
        // A very slow detour can never displace a feasible primary.
        if(base.complete && road.summary.travelTimeInSeconds>maxTime)continue;
        assessed.push(await assess(road));
        if(searchLimit)break;
      }
    }
    if(compare){
      if(via.length && !base.usual)await compareRoads(via);
      // Keep a complete primary with dense coverage, and retain the user's usual
      // corridor when viable. The driver can still explicitly request alternatives.
      const needAlternatives=via.length
        ? !assessed.some(row=>row.usual) || !assessed.some(row=>row.complete)
        : !base.complete || base.coverage!==0 || base.failedSections>0;
      if(needAlternatives)await compareRoads([]);
    }
    assessed.sort((a,b)=>Number(b.complete)-Number(a.complete) ||
      Number(Boolean(a.stationError))-Number(Boolean(b.stationError)) || a.coverage-b.coverage ||
      Number(b.usual)-Number(a.usual) || a.score-b.score);
    for(const row of assessed){
      let selectedReference=null;
      if(row.road!==primary || row.usual){
        try{selectedReference=reference(row.road,primary,row.usual?via:[]);}
        catch{if(row.road!==primary)continue;}
      }
      const reason=row.usual?'Via riksvei 70 og E6 ved Dombås':
        row.road!==primary?'Veivalg med bedre lademuligheter':'';
      const limited=row.limitStatus?row:!row.complete && (searchLimit || routingLimit);
      return {road:row.road,stations:row.stations,failedSections:row.failedSections || 0,
        totalSections:row.totalSections || 0,stationError:limited?.stationError || row.stationError || '',
        ...(limited && {limitStatus:limited.limitStatus,limitService:limited.limitService || 'search',retryAt:limited.retryAt}),reference:selectedReference,reason};
    }
  }
  return {select,anchors};
})();
if(typeof module!=='undefined')module.exports=RoadChoice;
