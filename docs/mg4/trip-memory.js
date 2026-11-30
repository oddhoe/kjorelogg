// A tab may update only the revision it last read. An explicit new trip takes ownership.
const TripMemory = (() => {
  const originalKey='mg4-ladeplan.active-trip.v2', legacy='mg4-ladeplan.journey.v1';
  let vehicle='mg4', key=originalKey;
  let token=null, reportToken=null, sequence=0, warned=false;
  function nextToken(){return Date.now()+'-'+Math.random()+'-'+(++sequence);}
  function stored(){return JSON.parse(localStorage.getItem(key));}
  function clearLegacy(){
    if(vehicle==='mg4'){try {sessionStorage.removeItem(legacy);} catch {}}
  }
  function storageWarning(){
    if(!warned){warned=true;Cockpit.notice('Kunne ikke lagre turdata for neste åpning.');}
  }
  function selectVehicle(id){
    vehicle=id;
    key=id==='mg4'?originalKey:originalKey+'.'+id;
    token=null;reportToken=null;
  }
  function read(){
    let entry=null;
    try {entry=stored();} catch {}
    if(entry?.state && entry.token && (entry.state.vehicleId ?? 'mg4')===vehicle){token=entry.token;return entry.state;}
    token=null;
    if(entry?.closed)return null;
    if(vehicle!=='mg4')return null;
    try {return JSON.parse(sessionStorage.getItem(legacy));} catch {return null;}
  }
  // The finished report replaces the active trip in one write. Keep the closure
  // marker after dismissal so an old tab cannot restore a legacy session.
  function complete(report){
    try {
      const current=stored();
      if(current?.closed || (current?.token ?? null)!==token)return false;
      const next=nextToken();
      localStorage.setItem(key,JSON.stringify({token:next,closed:true,report}));
      reportToken=next;token=null;clearLegacy();
    }catch{storageWarning();}
    return true;
  }
  function readReport(){
    try{
      const current=stored();
      reportToken=current?.closed && current.report ? current.token : null;
      return reportToken ? current.report : null;
    }catch{return null;}
  }
  function dismissReport(){
    try{
      const current=stored();
      if(reportToken && current?.closed && current.token===reportToken){
        localStorage.setItem(key,JSON.stringify({token:current.token,closed:true}));
      }
      reportToken=null;
    }catch{storageWarning();}
  }
  function write(state,replace=false){
    if(state && (state.vehicleId ?? 'mg4')!==vehicle)return;
    try {
      const current=replace ? null : stored();
      if(!replace && (current?.closed || (current?.token ?? null)!==token))return;
      if(state){
        const next=nextToken();
        const record={token:next,state};
        try {localStorage.setItem(key,JSON.stringify(record));}
        catch(error){
          if(error.name!=='QuotaExceededError')throw error;
          localStorage.setItem(key,JSON.stringify({token:next,state:{...state,stations:[],needsRoute:true}}));
        }
        token=next;
      }else {localStorage.removeItem(key);token=null;}
      reportToken=null;clearLegacy();
    }catch{storageWarning();}
  }
  return {read,write,selectVehicle,complete,readReport,dismissReport};
})();
