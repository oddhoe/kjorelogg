// Elapsed guidance, charger visits and driver-marked charging are independent measurements.
const TripTiming = (() => {
  // The phone ticks every two seconds and CarPlay reports fixes about every ten.
  // An unobserved gap can include hours with the app suspended or the car parked.
  const maxDriveGap = 60000;

  function create() {
    return {metres:0, partialDistance:false, lastPoint:null, mode:'idle', lastAt:null, driveSpans:[], stopSince:null, drivingMs:0, stopMs:0, chargingMs:0, stopCount:0,
      charging:false, marked:false, partialDriving:false, partialCharging:false, partialStops:false};
  }

  function observe(t, now) {
    if (t.mode !== 'driving' || !Number.isFinite(now) || now <= t.lastAt) return;
    if (now - t.lastAt > maxDriveGap) t.driveSpans.push([now, now]);
    else t.driveSpans.at(-1)[1] = now;
    t.lastAt = now;
  }

  function distance(t, lat, lon, time, accuracy) {
    if(t.mode!=='driving' || ![lat,lon,time,accuracy].every(Number.isFinite) ||
        Math.abs(lat)>90 || Math.abs(lon)>180 || accuracy<0 || accuracy>50)return;
    const prev=t.lastPoint;
    if(prev && time<=prev.time)return;
    t.metres ??= 0;
    t.hasDistanceFix=true;
    if(prev && time-prev.time<=60000){
      const rad=Math.PI/180;
      const a=Math.sin((lat-prev.lat)*rad/2)**2+
        Math.cos(prev.lat*rad)*Math.cos(lat*rad)*Math.sin((lon-prev.lon)*rad/2)**2;
      const metres=12742000*Math.asin(Math.sqrt(Math.min(1,a)));
      if(metres<Math.max(5,Math.min(prev.accuracy,accuracy)))return;
      if(metres/(time-prev.time)*1000<=65)t.metres+=metres;
      else t.partialDistance=true;
    }else if(prev)t.partialDistance=true;
    t.lastPoint={lat,lon,time,accuracy};
  }

  function idle(t, now) {
    t.lastPoint=null;
    if (t.mode === 'driving') {
      observe(t, now);
      // WebKit can receive a CarPlay arrival after the phone's clock resumed.
      // Count only observed spans before that arrival, including time in traffic.
      const elapsed = t.driveSpans.reduce((sum,[a,b]) => sum + Math.max(0, Math.min(b,now)-a), 0);
      t.drivingMs += elapsed;
      if (now-t.driveSpans[0][0] > elapsed) t.partialDriving = true;
      t.driveSpans = [];
    } else if (t.mode === 'stop') {
      const end = Math.max(t.lastAt, now);
      t.stopMs += end-t.stopSince;
      if (t.charging) t.chargingMs += end-t.lastAt;
      if (!t.marked) t.partialCharging = true;
      t.stopSince = null;
    }
    t.mode = 'idle';
    t.charging = false;
    t.marked = false;
    t.lastAt = null;
  }

  function drive(t, now) {
    if (t.mode !== 'idle') return;
    t.mode = 'driving';
    t.driveSpans = [[now, now]];
    t.lastAt = now;
  }

  function park(t, now) {
    if (t.mode === 'stop') return;
    idle(t, now);
    t.stopCount++;
    t.mode = 'stop';
    t.stopSince = now;
    t.lastAt = now;
  }

  function toggleCharging(t, now) {
    if (t.mode !== 'stop') return false;
    const time = Math.max(now, t.lastAt);
    if (t.charging) t.chargingMs += time-t.lastAt;
    t.lastAt = time;
    t.charging = !t.charging;
    t.marked = true;
    return true;
  }

  function restore(state, now) {
    const t = state.timing;
    if (t) {
      // Older snapshots may lack the flag. Never bridge an interrupted drive.
      t.partialDistance = Boolean(t.partialDistance || t.metres == null || t.mode === 'driving');
      if (t.mode === 'driving') {
        // A restored trip waits for the driver to start guidance again. End at
        // the last saved observation, never at the time the app happened to reopen.
        if (now > t.lastAt) t.partialDriving = true;
        idle(t, t.lastAt);
      }
      return t;
    }
    const migrated = create();
    migrated.partialDistance=true;
    migrated.partialDriving = Boolean(state.started || state.hasDriven || state.parked || state.pause || state.number > 1);
    if (state.parked || state.visited?.length) {
      migrated.partialCharging = true;
      migrated.partialStops = true;
      migrated.stopCount = state.visited?.length || 0;
    }
    if (state.parked) park(migrated, now);
    return migrated;
  }

  function report(t, reason, destination, now) {
    idle(t, now);
    return {reason, destination, metres:t.hasDistanceFix ? t.metres : null, partialDistance:Boolean(t.partialDistance),
      drivingSeconds:t.drivingMs/1000, chargingSeconds:t.chargingMs/1000,
      stopSeconds:t.stopMs/1000, stopCount:t.stopCount, partialDriving:t.partialDriving,
      partialCharging:t.partialCharging, partialStops:t.partialStops};
  }

  return {create, distance, observe, idle, drive, park, toggleCharging, restore, report};
})();
if (typeof module !== 'undefined') module.exports = TripTiming;
