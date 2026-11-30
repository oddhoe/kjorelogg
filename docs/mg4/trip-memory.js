// A tab may update only the revision it last read. An explicit new trip takes ownership.
const TripMemory = (() => {
  const originalKey='mg4-ladeplan.active-trip.v2', legacy='mg4-ladeplan.journey.v1';
  let vehicle='mg4', key=originalKey;
  let token=null, sequence=0, warned=false;
  function selectVehicle(id){
    vehicle=id;
    key=id==='mg4'?originalKey:originalKey+'.'+id;
    token=null;
  }
  function read(){
    let entry=null;
    try {entry=JSON.parse(localStorage.getItem(key));} catch {}
    if(entry?.state && entry.token && (entry.state.vehicleId ?? 'mg4')===vehicle){token=entry.token;return entry.state;}
    if(vehicle!=='mg4')return null;
    try {return JSON.parse(sessionStorage.getItem(legacy));} catch {return null;}
  }
  function write(state,replace=false){
    if(state && (state.vehicleId ?? 'mg4')!==vehicle)return;
    try {
      if(!replace && (JSON.parse(localStorage.getItem(key))?.token ?? null)!==token)return;
      if(state){
        const next=Date.now()+'-'+Math.random()+'-'+(++sequence);
        const record={token:next,state};
        try {localStorage.setItem(key,JSON.stringify(record));}
        catch(error){
          if(error.name!=='QuotaExceededError')throw error;
          localStorage.setItem(key,JSON.stringify({token:next,state:{...state,stations:[],needsRoute:true}}));
        }
        token=next;
      }else {localStorage.removeItem(key);token=null;}
      if(vehicle==='mg4'){try {sessionStorage.removeItem(legacy);} catch {}}
    }catch{
      if(!warned){warned=true;Cockpit.notice('Nettleseren kunne ikke lagre turen for neste åpning.');}
    }
  }
  return {read,write,selectVehicle};
})();
