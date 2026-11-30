// Coarse terrain and hourly forecasts along the selected road, in driving order.
const RouteEnergy=((profiles)=>{
  const cache=new Map();
  async function get(endpoint,params,ttl){
    const url='https://api.open-meteo.com/v1/'+endpoint+'?'+new URLSearchParams(params);
    const cached=cache.get(url);
    if(cached && Date.now()<cached.until)return cached.promise;
    const promise=fetch(url,{signal:AbortSignal.timeout(8000)}).then(response=>{
      if(!response.ok)throw Error('Datakilden svarte '+response.status);
      return response.json();
    }).catch(()=>null);
    if(cache.size>=64)cache.delete(cache.keys().next().value);
    const entry={promise,until:Date.now()+ttl};cache.set(url,entry);
    const data=await promise;
    if(!data)entry.until=Date.now()+30000;
    return data;
  }
  function samples(road,step){
    const points=road.legs.flatMap(l=>l.points), chain=[0], length=road.summary.lengthInMeters;
    for(let i=1;i<points.length;i++){
      const a=points[i-1],b=points[i];
      chain.push(chain[i-1]+Lade.distance({lat:a.latitude,lon:a.longitude},{lat:b.latitude,lon:b.longitude}));
    }
    const total=chain.at(-1);
    if(!(total>0 && length>0))return [];
    const sections=(road.sections || []).filter(s=>['FERRY','TUNNEL'].includes(s.sectionType))
      .filter(s=>Number.isFinite(chain[s.startPointIndex]) && Number.isFinite(chain[s.endPointIndex]))
      .map(s=>({a:chain[s.startPointIndex],b:chain[s.endPointIndex],kind:s.sectionType}));
    const count=Math.ceil(length/step), offsets=new Set([0,total]);
    for(let k=1;k<count;k++)offsets.add(total*k/count);
    for(const s of sections){offsets.add(s.a);offsets.add(s.b);}
    let i=1,previous=0;
    return [...offsets].sort((a,b)=>a-b).map(offset=>{
      while(i<chain.length-1 && chain[i]<offset)i++;
      const a=points[i-1],b=points[i],t=(offset-chain[i-1])/(chain[i]-chain[i-1] || 1);
      const mid=(offset+previous)/2;previous=offset;
      return {m:length*offset/total,lat:a.latitude+(b.latitude-a.latitude)*t,lon:a.longitude+(b.longitude-a.longitude)*t,
        section:sections.find(s=>s.a<mid && mid<s.b)?.kind};
    });
  }
  const key=p=>p.lat.toFixed(4)+','+p.lon.toFixed(4);
  function coords(points){
    return {latitude:points.map(p=>p.lat.toFixed(4)).join(','),longitude:points.map(p=>p.lon.toFixed(4)).join(',')};
  }
  async function load(segments,departure=Date.now()){
    const length=segments.reduce((sum,s)=>sum+s.road.summary.lengthInMeters,0);
    const profiles=[], weatherPoints=new Map(),terrainPoints=new Map();
    let elapsed=0;
    for(const s of segments){
      const road=s.road, rows=samples(road,Math.max(1000,length/240));
      const seconds=road.summary.travelTimeInSeconds;
      const anchors=[];
      for(const [i,row] of rows.entries()){
        terrainPoints.set(key(row),row);
        row.time=departure/1000+elapsed+seconds*row.m/road.summary.lengthInMeters;
        if(!i || i===rows.length-1 || row.m-anchors.at(-1).m>=Math.max(60000,length/18)){
          anchors.push(row);weatherPoints.set(key(row),row);
        }
      }
      profiles.push({rows,anchors,seconds});elapsed+=seconds;
    }
    const heights=new Map(),forecasts=new Map();
    async function batches(points,size,work){
      const all=[...points.values()];
      for(let i=0;i<all.length;i+=size){
        if(!await work(all.slice(i,i+size)))break;
      }
    }
    await Promise.all([
      batches(terrainPoints,100,async group=>{
        const data=await get('elevation',coords(group),86400000);
        if(data?.elevation?.length!==group.length)return false;
        group.forEach((p,i)=>heights.set(key(p),data.elevation[i]));return true;
      }),
      batches(weatherPoints,20,async group=>{
        const data=await get('forecast',{...coords(group),hourly:'temperature_2m,wind_speed_10m,wind_direction_10m',
          wind_speed_unit:'ms',timeformat:'unixtime',timezone:'GMT',forecast_days:7},1800000);
        const entries=Array.isArray(data)?data:[data];
        if(entries.length!==group.length || !entries[0]?.hourly)return false;
        group.forEach((p,i)=>forecasts.set(key(p),entries[i]?.hourly));return true;
      })
    ]);
    return profiles.map(({rows,anchors,seconds})=>{
      let j=0;
      for(let i=1;i<rows.length;i++){
        const row=rows[i],prev=rows[i-1],mid=(prev.m+row.m)/2;
        while(j+1<anchors.length && Math.abs(anchors[j+1].m-mid)<Math.abs(anchors[j].m-mid))j++;
        const hour=forecasts.get(key(anchors[j])), ts=(row.time+prev.time)/2;
        const at=hour?.time?.length?Math.round((ts-hour.time[0])/3600):-1;
        const a=heights.get(key(prev)),b=heights.get(key(row));
        row.dh=row.section?null:Number.isFinite(a)&&Number.isFinite(b)?b-a:null;
        row.temp=hour?.temperature_2m?.[at];
        const speed=hour?.wind_speed_10m?.[at],dir=hour?.wind_direction_10m?.[at];
        const heading=Math.atan2((row.lon-prev.lon)*Math.cos((row.lat+prev.lat)*Math.PI/360),row.lat-prev.lat);
        row.headwind=Number.isFinite(speed)&&Number.isFinite(dir)?speed*Math.cos(dir*Math.PI/180-heading):null;
        row.hours=(row.m-prev.m)/rows.at(-1).m*seconds/3600;
      }
      return rows;
    });
  }

  function automaticRate(temperature,factor=1,vehicleId='mg4'){
    const profile=profiles.get(vehicleId);
    const fraction=Number.isFinite(temperature)?
      Math.min(1,Math.max(0,(profile.mildC-temperature)/(profile.mildC-profile.coldC))):null;
    const rate=fraction===null?profile.fallbackRate:profile.mildRate+fraction*(profile.coldRate-profile.mildRate);
    return rate*(Number.isFinite(factor) && factor>0?factor:1);
  }
  function model(rows,base,{automatic=false,factor=1,vehicleId='mg4'}={}){
    const profile=profiles.get(vehicleId);
    factor=automatic && Number.isFinite(factor) && factor>0?factor:1;
    const curve=[{m:0,kwh:0}],temps=[];
    let up=0,down=0,terrain=false,drivingMetres=0,missingTemperatureMetres=0;
    let weatherComplete=true,terrainComplete=true;
    for(let i=1;i<rows.length;i++){
      const p=rows[i],m=p.m-rows[i-1].m;
      const flat=m*(automatic?automaticRate(p.temp,1,vehicleId):base)/100000;
      // Reference vehicle mass, 88% uphill efficiency, 60% effective regeneration.
      const dh=p.dh ?? 0;
      if(Number.isFinite(p.dh)){terrain=true;up+=Math.max(0,dh);down+=Math.max(0,-dh);}
      const gravity=profile.massKg*9.81*dh/3600000*(dh>=0?1/.88:.60);
      const temp=p.temp;
      // Temperature-specific rates already include cold-weather consumption.
      const hvac=!automatic && Number.isFinite(temp)?Math.min(4,Math.max(0,(15-temp)*.11,(temp-23)*.09))*p.hours:0;
      if(Number.isFinite(temp))temps.push(temp);
      if(m>0 && p.section!=='FERRY'){
        drivingMetres+=m;
        if(!Number.isFinite(temp)){missingTemperatureMetres+=m;weatherComplete=false;}
        if(p.section!=='TUNNEL'){
          if(!Number.isFinite(p.headwind))weatherComplete=false;
          if(!Number.isFinite(p.dh))terrainComplete=false;
        }
      }
      const wind=p.section?0:Math.max(-.25,Math.min(.45,(p.headwind || 0)*.025));
      const kwh=p.section==='FERRY'?0:Math.max(0,flat*(1+wind)+gravity+hvac)*factor;
      curve.push({m:p.m,kwh:curve.at(-1).kwh+kwh});
    }
    function cumulative(m){
      let lo=0,hi=curve.length-1;
      while(hi-lo>1){const mid=(lo+hi)>>1;if(curve[mid].m<=m)lo=mid;else hi=mid;}
      const a=curve[lo],b=curve[hi];
      return a.kwh+(b.kwh-a.kwh)*Math.max(0,Math.min(1,(m-a.m)/(b.m-a.m || 1)));
    }
    function portion(a,b,length){
      if(!(b>a && length>0))return [];
      const scale=length/(b-a),start=cumulative(a);
      const offsets=[a,...curve.filter(p=>p.m>a && p.m<b).map(p=>p.m),b];
      return offsets.map(m=>[(m-a)*scale,(cumulative(m)-start)*scale]);
    }
    return {up,down,terrain,temps,portion,total:curve.at(-1).kwh,metres:curve.at(-1).m,cumulative,
      automatic,factor,vehicleId:profile.id,missingTemperatureMetres,weatherComplete:weatherComplete && drivingMetres>0,
      terrainComplete:terrainComplete && drivingMetres>0};
  }
  function range(models,a,b){
    let start=0,energy=0;
    for(const m of models){energy+=m.cumulative(b-start)-m.cumulative(a-start);start+=m.metres;}
    return energy;
  }
  function label(models){
    const temps=models.flatMap(m=>m.temps),fmt=n=>Math.round(n).toLocaleString('nb-NO');
    const terrain=models.some(m=>m.terrain);
    const low=Math.round(Math.min(...temps)),high=Math.round(Math.max(...temps));
    const t=temps.length?(low===high?fmt(low):fmt(low)+' til '+fmt(high))+' °C':'Temperaturvarsel mangler';
    const missing=models.find(m=>m.automatic && m.missingTemperatureMetres>0);
    const p=missing && profiles.get(missing.vehicleId);
    const fallback=p?' · '+p.fallbackLabel+' '+p.fallbackRate.toLocaleString('nb-NO')+
      ' kWh/100 km på strekninger uten temperaturvarsel':'';
    return t+' · '+(terrain?'ca. '+fmt(models.reduce((n,m)=>n+m.up,0))+' høydemeter opp / '+fmt(models.reduce((n,m)=>n+m.down,0))+' ned':'Høydedata mangler')+fallback;
  }
  return {load,model,range,label,automaticRate};
})(typeof module!=='undefined'?require('./vehicle-profiles.js'):VehicleProfiles);
if(typeof module!=='undefined')module.exports=RouteEnergy;
