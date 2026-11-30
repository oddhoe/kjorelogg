// Only the road reference for the chosen route is needed after closing the choices.
const RouteOptions = (() => {
  const earth = 6371000, rad = Math.PI / 180;
  let revision = 0, root, callbacks;
  function point(value) {
    const lat = value?.latitude ?? value?.lat, lon = value?.longitude ?? value?.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180)
      throw Error('Rutealternativet mangler gyldige veipunkter.');
    return {lat,lon};
  }
  function geometry(route) {
    const path = (route.legs || []).flatMap(leg => leg.points || []).map(point);
    if (path.length < 2) throw Error('Rutealternativet mangler rutelinje.');
    return path;
  }
  function metres(a,b) {
    return earth * rad * Math.hypot(b.lat-a.lat,(b.lon-a.lon)*Math.cos((a.lat+b.lat)*rad/2));
  }
  // Retain actual points on the returned roads and the distance along the original geometry.
  function sample(path) {
    const steps = [0];
    for (let i=1;i<path.length;i++) steps.push(steps[i-1] + metres(path[i-1],path[i]));
    const total = steps.at(-1);
    if (total < 1) throw Error('Rutealternativet er for kort.');
    if (path.length<=450) return path.map((p,i)=>[p.lat,p.lon,Math.round(steps[i])]);
    const spacing = total / 450, track = [];
    let threshold = 0;
    for (let i=0;i<path.length;i++) {
      if (i===path.length-1 || steps[i]>=threshold) {
        track.push([path[i].lat,path[i].lon,Math.round(steps[i])]);
        threshold = steps[i]+spacing;
      }
    }
    return track;
  }
  function project(track, location, hint) {
    const p = point(location), k = Math.cos(p.lat*rad);
    let nearest = null;
    for(let i=1;i<track.length;i++) {
      const [ya,xa,ma]=track[i-1], [yb,xb,mb]=track[i];
      const x=(p.lon-xa)*k,y=p.lat-ya, dx=(xb-xa)*k,dy=yb-ya;
      const t=Math.max(0,Math.min(1,(dx*x+dy*y)/(dx*dx+dy*dy || 1)));
      const distance=earth*rad*Math.hypot(x-t*dx,y-t*dy), along=ma+t*(mb-ma);
      // At crossings, prefer the matching pass when the route offset is known.
      const score=distance+(Number.isFinite(hint)?Math.min(100,Math.abs(along-hint)*.004):0);
      if(!nearest || score<nearest.score)nearest={distance,along,score};
    }
    return nearest;
  }
  function reference(route, primary) {
    const track=sample(geometry(route)), base=sample(geometry(primary));
    const peaks=[];
    let peak=null;
    function endDeviation(){if(peak)peaks.push(peak);peak=null;}
    for(let i=1;i<track.length-1;i++){
      const gap=project(base,{lat:track[i][0],lon:track[i][1]}).distance;
      if(gap<120){endDeviation();continue;}
      if(!peak || gap>peak.gap)peak={index:i,gap};
    }
    endDeviation();
    // Key points on divergent stretches come first. Add periodic points on long roads.
    const chosen=new Set(peaks.sort((a,b)=>b.gap-a.gap).slice(0,8).map(p=>p.index));
    const total=track.at(-1)[2], n=Math.min(10,Math.max(1,Math.ceil(total/45000)));
    for(let k=1;k<=n && chosen.size<12;k++){
      const middle=total*k/(n+1);
      let best=-1;
      for(let i=1;i<track.length-1;i++)
        if(best<0 || Math.abs(track[i][2]-middle)<Math.abs(track[best][2]-middle))best=i;
      if(best>=0 && [...chosen].every(i=>Math.abs(track[i][2]-track[best][2])>Math.min(2500,total*.05)))
        chosen.add(best);
    }
    if(!chosen.size)throw Error('TomTom ga ingen mellompunkt som kan brukes til å følge dette alternativet.');
    return {track,anchors:[...chosen].sort((a,b)=>a-b)};
  }
  function via(ref, a, b) {
    if(!ref)return [];
    const {track,anchors}=ref;
    if(!Array.isArray(track) || track.length<2 || !Array.isArray(anchors) || !anchors.length ||
       !track.every((row,i)=>Array.isArray(row) && row.length===3 && row.every(Number.isFinite) &&
        Math.abs(row[0])<=85 && Math.abs(row[1])<=180 && (!i || row[2]>=track[i-1][2])) ||
       !anchors.every(i=>Number.isInteger(i) && i>0 && i<track.length-1))
      throw Error('Den lagrede referanseruten er ugyldig. Beregn en ny rute.');
    // Departure and destination must use the correct end of a loop even if the roads cross.
    const first=track[0],last=track.at(-1);
    const origin=point(a),target=point(b);
    const from=metres(origin,{lat:first[0],lon:first[1]})<60 ? {along:0,distance:0}:project(track,origin,a.detourOffset);
    const to=metres(target,{lat:last[0],lon:last[1]})<60 ? {along:last[2],distance:0}:project(track,target,b.detourOffset);
    if(from.distance>20000 || to.distance>20000 || from.along>to.along+1000)
      throw Error('Etappen passer ikke den valgte referanseruten. Beregn en ny rute fra posisjonen din.');
    const margin=Math.min(200,Math.max(0,(to.along-from.along)*.08));
    const valid=i=>track[i][2]>from.along+margin && track[i][2]<to.along-margin;
    const chosen=anchors.filter(valid);
    if(!chosen.length && to.along-from.along>1000){
      const mid=(from.along+to.along)/2;
      let best=-1;
      for(let i=1;i<track.length-1;i++)if(valid(i) && (best<0 || Math.abs(track[i][2]-mid)<Math.abs(track[best][2]-mid)))best=i;
      if(best>=0)chosen.push(best);
    }
    return chosen.map(i=>({lat:track[i][0],lon:track[i][1]}));
  }
  function button(label,click) {
    const b=document.createElement('button');b.type='button';b.className='light';b.textContent=label;b.onclick=click;return b;
  }
  function status(message){
    const p=document.createElement('p');p.setAttribute('role','status');p.textContent=message;root.append(p);
  }
  function reset(){
    revision++;
    if(!root)return;
    Cockpit.previewAlternatives([]);
    root.replaceChildren(button('Vis rutealternativer',load));
  }
  async function load(){
    const id=++revision;
    root.replaceChildren();status('Henter rutealternativer fra TomTom …');
    root.append(button('Avbryt',reset));
    try{
      const routes=(await callbacks.load()).filter(r=>r?.summary && Number.isFinite(r.summary.travelTimeInSeconds) &&
        Number.isFinite(r.summary.lengthInMeters) && r.legs?.some(l=>l.points?.length>1));
      if(id!==revision)return;
      if(routes.length<2){reset();status('TomTom fant ingen andre kjøreruter med disse innstillingene.');return;}
      function show(index){
        root.replaceChildren();
        const options=document.createElement('div');
        options.className='route-choices';options.setAttribute('role','group');options.setAttribute('aria-label','Velg rute for forhåndsvisning');
        routes.forEach((r,i)=>{
          const time=Math.ceil(r.summary.travelTimeInSeconds/60), km=Math.round(r.summary.lengthInMeters/1000);
          const label=(i?'Alternativ '+i:'Hovedrute')+' · '+km+' km · '+(time>=60?Math.floor(time/60)+' t ':'')+time%60+' min';
          const b=button(label,()=>show(i));b.setAttribute('aria-pressed',String(i===index));options.append(b);
        });
        root.append(options,button('Bruk denne ruten',async()=>{
          const selected=routes[index];
          try{
            const ref=index===0?null:reference(selected,routes[0]);
            // Rebuilding may reset the form and this selector immediately.
            reset();
            await callbacks.select(selected,ref);
          }catch(e){reset();status(e.message);}
        }),button('Lukk alternativer',reset));
        Cockpit.previewAlternatives(routes,index);
      }
      show(0);
    }catch(e){if(id===revision){reset();status('Kunne ikke hente rutealternativer. '+e.message);}}
  }
  function mount(element,handlers){root=element;callbacks=handlers;reset();}
  return {mount,reset,via,reference};
})();
if(typeof module!=='undefined')module.exports=RouteOptions;
