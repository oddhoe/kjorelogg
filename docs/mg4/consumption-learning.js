// Calibrate a vehicle model against continuous, route-matched driving with live
// battery readings. Only dimensionless calibration and aggregate distance persist.
const ConsumptionLearning=(()=>{
  const legacyKey='mg4-ladeplan.consumption-learning.v1';
  const clamp=(n,low,high)=>Math.max(low,Math.min(high,n));
  const empty=()=>({factor:1,windows:0,kilometres:0});
  function create(getStorage,vehicleId='mg4'){
    const storageKey=vehicleId==='mg4'?legacyKey:legacyKey+'.'+vehicleId;
    let totals=empty(),start=null,previous=null,stationary=null;
    try{
      const saved=JSON.parse(getStorage().getItem(storageKey));
      if(Number.isFinite(saved?.factor) && saved.factor>=.75 && saved.factor<=1.25 &&
         Number.isSafeInteger(saved.windows) && saved.windows>0 && Number.isFinite(saved.kilometres) &&
         saved.kilometres>=15*saved.windows)totals={factor:saved.factor,windows:saved.windows,kilometres:saved.kilometres};
    }catch{}
    function reset(){start=null;previous=null;stationary=null;}
    function begin(point){start=previous=stationary=point;}
    function observe(point){
      if(!point || ![point.offset,point.predicted,point.time,point.soc,point.capacity,point.sampleTime,point.accuracy,point.factor,point.now].every(Number.isFinite) ||
         point.soc<0 || point.soc>100 || point.capacity<=0 || point.predicted<0 || point.offset<0 ||
         point.factor<.75 || point.factor>1.25 || point.accuracy<=0 || point.accuracy>25 ||
         Math.abs(point.time-point.sampleTime)>10000 || point.now-point.sampleTime>10000 ||
         point.now-point.time>10000 || point.sampleTime>point.now || point.time>point.now){
        reset();return;
      }
      if(!previous){begin(point);return;}
      const dt=point.time-previous.time,delta=point.offset-previous.offset;
      // GPS gaps, a new route, implausible jumps and parking/charging break the
      // measurement. Separate climbs/descents can still contribute to one window.
      if(point.id!==previous.id || point.factor!==previous.factor || point.capacity!==previous.capacity ||
         dt<=0 || dt>30000 || point.sampleTime<previous.sampleTime ||
         delta < -50 || delta>50+dt*.050 || Math.abs(point.soc-previous.soc)>2){
        begin(point);return;
      }
      if(point.offset-stationary.offset>=80)stationary=point;
      else if(point.time-stationary.time>120000 || point.soc-stationary.soc>.25){
        begin(point);return;
      }
      previous=point;
      const km=(point.offset-start.offset)/1000, drop=start.soc-point.soc;
      if(km<15 || drop<5 || point.time-start.time<480000)return;
      const actual=drop*point.capacity/100;
      const expected=(point.predicted-start.predicted)/point.factor;
      const ratio=actual/expected,rate=actual*100/km;
      if(expected>=1.5 && Number.isFinite(ratio) && ratio>=.5 && ratio<=1.7 && rate>=7 && rate<=45){
        // Start with 60 km of prior weight, then gradually adapt. Limit the
        // influence of any single window and of an atypical trip.
        const prior=60+Math.min(240,totals.kilometres), weight=Math.min(30,km);
        totals={factor:(totals.factor*prior+clamp(ratio,.75,1.25)*weight)/(prior+weight),
          windows:totals.windows+1,kilometres:totals.kilometres+km};
        try{getStorage().setItem(storageKey,JSON.stringify(totals));}catch{}
      }
      begin(point);
    }
    return {observe,reset,calibration:()=>({...totals})};
  }
  return {create};
})();
if(typeof module!=='undefined')module.exports=ConsumptionLearning;
