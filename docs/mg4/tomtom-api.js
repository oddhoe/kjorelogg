// The planner's routing and search requests share the user's TomTom key.
// Queue each service independently, including its retries, to keep bursts from
// long routes and concurrent POI lookups below the default five starts/second.
const TomTomApi = (() => {
  const spacingMs=250, maxAutoWaitMs=8000, maxRetries=2;
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

  function retryDelay(header,now){
    if(!header)return null;
    const value=header.trim();
    if(/^\d+$/.test(value))return Math.min(Number(value)*1000,Number.MAX_SAFE_INTEGER);
    const date=/[a-z]{3}/i.test(value)?Date.parse(value):NaN;
    return Number.isFinite(date)?Math.max(0,date-now):null;
  }

  function limited(retryAt,now){
    const seconds=Math.max(1,Math.ceil((retryAt-now)/1000));
    const delay=seconds<=60?seconds+' sek':Math.ceil(seconds/60)+' min';
    const error=Error('TomTom begrenser antall oppslag (429). Prøv igjen om '+delay+
      '. Sjekk forbruket i MyTomTom hvis det fortsetter.');
    return Object.assign(error,{status:429,retryAt});
  }

  function cacheTime(response,path){
    if(path.endsWith('/chargingAvailability.json'))return 0;
    const policy=response.headers.get('Cache-Control') || '';
    if(/\b(no-store|no-cache)\b/i.test(policy))return 0;
    const maxAge=policy.match(/(?:^|,)\s*max-age\s*=\s*"?(\d+)/i);
    const age=Number(response.headers.get('Age')) || 0;
    return maxAge?Math.max(0,Math.min(60000,(Number(maxAge[1])-age)*1000)):60000;
  }

  function create({getKey,send=fetch,now=Date.now,sleep=wait}){
    let currentKey, services;
    function request(path,params={},body){
      const key=getKey();
      if(key!==currentKey || !services){currentKey=key;services=new Map();}
      const service=path.split('/')[0];
      if(!services.has(service))services.set(service,{
        tail:Promise.resolve(),nextStart:0,blockedUntil:0,pending:new Map(),cache:new Map()
      });
      const lane=services.get(service);
      const url=new URL('https://api.tomtom.com/'+path);
      for(const [name,value] of Object.entries(params)){
        for(const item of (Array.isArray(value)?value:[value]))url.searchParams.append(name,String(item));
      }
      url.searchParams.sort();
      const payload=body==null?undefined:JSON.stringify(body);
      const id=url.href+'\n'+(payload ?? '');
      const cached=lane.cache.get(id);
      if(cached && cached.expires>now())return Promise.resolve(cached.data);
      lane.cache.delete(id);
      if(lane.pending.has(id))return lane.pending.get(id);
      url.searchParams.set('key',key);

      async function run(){
        if(lane.blockedUntil>now())throw limited(lane.blockedUntil,now());
        for(let attempt=0; ;attempt++){
          const delay=lane.nextStart-now();
          if(delay>0)await sleep(delay);
          if(getKey()!==key || services.get(service)!==lane)throw Error('TomTom-nøkkelen er endret.');
          lane.nextStart=now()+spacingMs;
          const response=await send(url,{method:payload===undefined?'GET':'POST',body:payload,
            headers:payload===undefined?{}:{'Content-Type':'application/json'},
            signal:AbortSignal.timeout(20000),cache:'no-store'});
          if(response.status===429){
            const backoff=retryDelay(response.headers.get('Retry-After'),now()) ?? 1200*2**attempt;
            if(attempt>=maxRetries || backoff>maxAutoWaitMs){
              // A persistent quota can affect all queued calls. Fail them locally
              // instead of letting every station or manual retry start a new burst.
              lane.blockedUntil=now()+(attempt>=maxRetries?Math.max(backoff,15000):backoff);
              throw limited(lane.blockedUntil,now());
            }
            lane.nextStart=Math.max(lane.nextStart,now()+backoff);
            continue;
          }
          if(!response.ok)throw Object.assign(Error('TomTom svarte '+response.status+
            (response.status===403?' · sjekk tilgang til valgt API.':'.')),{status:response.status});
          const data=await response.json();
          const ttl=cacheTime(response,path);
          if(ttl){
            const capacity=service==='routing'?12:48;
            if(lane.cache.size>=capacity)lane.cache.delete(lane.cache.keys().next().value);
            lane.cache.set(id,{data,expires:now()+ttl});
          }
          return data;
        }
      }
      const promise=lane.tail.then(run).finally(()=>lane.pending.delete(id));
      lane.pending.set(id,promise);
      lane.tail=promise.then(()=>{},()=>{});
      return promise;
    }
    return request;
  }
  return {create};
})();
if(typeof module!=='undefined')module.exports=TomTomApi;
