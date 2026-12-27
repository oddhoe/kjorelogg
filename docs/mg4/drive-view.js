// Presentation only. The driving controller supplies one time-consistent snapshot.
const DriveView = (() => {
  const get = id => document.getElementById(id);
  const number = new Intl.NumberFormat('nb-NO', {maximumFractionDigits: 1});
  const clock = new Intl.DateTimeFormat('nb-NO', {hour: '2-digit', minute: '2-digit', hour12: false});
  const sources = {obd: 'Live OBD', estimated: 'Anslått nå', manual: 'Manuell', stale: 'OBD-data utløpt', unknown: 'Ukjent'};
  const states = {
    waiting: 'Venter på GPS-posisjon.', poor: 'Unøyaktig GPS-posisjon.',
    stale: 'Venter på ny GPS-posisjon.', offroute: 'Bilen er utenfor den planlagte etappen.',
    rerouting: 'Beregner ny kjørerute fra din posisjon …',
    rerouteFailed: 'Fikk ikke hentet ny kjørerute. Prøver igjen automatisk.',
    arrived: 'Ved etappemålet.', onroute: ''
  };
  let latestPlan = null;
  let actions = {}, speaking = false, visible = false, lastSpeech = '', lastSnapshot = null;
  function write(id, value) {
    const el = get(id);
    if (el.textContent !== value) el.textContent = value;
  }
  function optional(id, value) {
    const el = get(id);
    write(id, value || '');
    el.hidden = !value;
  }
  function duration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '–';
    const minutes = Math.ceil(seconds / 60);
    return minutes >= 60 ? Math.floor(minutes / 60) + ' t' + (minutes % 60 ? ' ' + minutes % 60 + ' min' : '') : minutes + ' min';
  }
  function distance(metres) {
    if (!Number.isFinite(metres) || metres < 0) return '–';
    if (metres < 1000) return Math.round(metres / (metres < 100 ? 1 : 10)) * (metres < 100 ? 1 : 10) + ' m';
    return number.format(metres < 10000 ? Math.round(metres / 100) / 10 : Math.round(metres / 1000)) + ' km';
  }
  function percent(value) {
    if (!Number.isFinite(value)) return '–';
    return Math.round(value) + ' %';
  }
  function turnIcon(maneuver = '') {
    const m = maneuver.toUpperCase();
    if (m.includes('ROUNDABOUT')) return 'turn-round';
    if (/U_?TURN/.test(m)) return 'turn-back';
    if (/BEAR|KEEP|SLIGHT|FORK|EXIT_(LEFT|RIGHT)/.test(m)) return 'turn-keep';
    if (/LEFT|RIGHT/.test(m)) return 'turn-right';
    if (/ARRIVE|DESTINATION/.test(m)) return 'i-flag';
    if (/STRAIGHT|AHEAD|CONTINUE|FOLLOW/.test(m)) return 'turn-forward';
    return 'i-route';
  }
  function voiceMode(on) {
    speaking = on;
    if (!on) window.speechSynthesis?.cancel();
    lastSpeech = '';
    const toggle = get('driveVoice');
    toggle.setAttribute('aria-pressed', String(on));
    toggle.setAttribute('aria-label', on ? 'Slå av talevarsling' : 'Slå på talevarsling');
    toggle.querySelector('use').setAttribute('href', on ? '#i-audio' : '#i-silent');
  }
  function speak(snapshot) {
    const turn = snapshot.turn;
    if (!speaking || !visible || !turn?.message || !Number.isFinite(turn.metres) || turn.metres < 0) return;
    if (snapshot.status && !['onroute', 'arrived'].includes(snapshot.status)) return;
    const band = turn.metres <= 75 ? 'now' : turn.metres <= 500 ? 'near' : '';
    if (!band) return;
    const key = [turn.offsetM, turn.maneuver, turn.message, band].join('|');
    if (key === lastSpeech) return;
    lastSpeech = key;
    const speech = new SpeechSynthesisUtterance((turn.metres > 0 ? 'Om ' + distance(turn.metres) + '. ' : '') + turn.message);
    speech.lang = 'nb-NO';
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(speech);
  }

  function mount(handlers = {}) {
    actions = handlers;
    const price = get('chargePrice');
    try {price.value = localStorage.getItem('mg4-ladeplan.charge-price') || '';} catch {}
    price.addEventListener('input',()=>{
      if(price.validity.valid){
        try {localStorage.setItem('mg4-ladeplan.charge-price',price.value);} catch {}
      }
      summary(latestPlan);
    });
    get('driveExit').onclick = () => actions.onStop?.();
    get('driveRecenter').onclick = () => actions.onRecenter?.();
    get('driveReroute').onclick = () => actions.onReroute?.();
    get('driveCharging').onclick = () => actions.onToggleCharging?.();
    get('driveContinue').onclick = () => actions.onContinue?.();
    const voice = get('driveVoice');
    voice.hidden = !window.speechSynthesis || typeof window.SpeechSynthesisUtterance !== 'function';
    voice.onclick = () => { voiceMode(!speaking); if (lastSnapshot) speak(lastSnapshot); };
    const reserve = get('arrivalSoc');
    const updateReserve = () => {
      const display = percent(reserve.valueAsNumber);
      get('arrivalSetting').value = display;
      reserve.setAttribute('aria-valuetext', display);
    };
    reserve.addEventListener('input', updateReserve);
    reserve.addEventListener('change', updateReserve);
    get('settings').addEventListener('toggle', updateReserve);
    updateReserve();
  }

  function show(on) {
    if (visible === on) return;
    visible = on;
    get('driveHud').hidden = !on;
    document.body.classList.toggle('is-driving', on);
    if (on) {
      if (!lastSnapshot) update({status:'waiting'});
      get('driveHud').focus({preventScroll:true});
    } else {
      voiceMode(false); lastSnapshot = null;
      get('startDrive')?.focus({preventScroll:true});
    }
  }

  function update(snapshot) {
    lastSnapshot = snapshot;
    const turn = snapshot.turn;
    const isMatched = !snapshot.status || ['onroute', 'arrived'].includes(snapshot.status);
    const hasTurn = Boolean(turn && isMatched);
    get('turnSymbol').setAttribute('href', '#' + (hasTurn ? turnIcon(turn.maneuver) : snapshot.status === 'arrived' ? 'i-flag' : 'i-route'));
    get('turnSymbol').parentElement.classList.toggle('mirror-turn', hasTurn && /LEFT/i.test(turn.maneuver || '') && !/ROUNDABOUT/i.test(turn.maneuver || ''));
    optional('turnDistance', hasTurn && Number.isFinite(turn.metres) ? distance(turn.metres) : '');
    optional('turnStreet', hasTurn ? turn.street : '');
    const message = hasTurn ? (turn.message || (turn.exitNumber ? 'Utgang ' + turn.exitNumber : 'Følg ruten')) :
      snapshot.status === 'arrived' ? 'Ved etappemålet' : isMatched ? 'Følg ruten på kartet' : 'Kjøreveiledning';
    optional('turnMessage', message && message !== turn?.street ? message : '');
    write('currentSoc', percent(snapshot.currentSoc));
    write('socSource', sources[snapshot.socSource] || 'Ukjent');
    const hasSpeed = Number.isFinite(snapshot.speedKmh) && snapshot.speedKmh >= 0;
    const hasLimit = Number.isFinite(snapshot.speedLimitKmh) && snapshot.speedLimitKmh > 0;
    get('driveSpeedBox').hidden = !hasSpeed && !hasLimit;
    get('driveGpsSpeed').hidden = !hasSpeed;
    if (hasSpeed) write('driveSpeed', String(Math.round(snapshot.speedKmh)));
    optional('speedLimit', hasLimit ? String(Math.round(snapshot.speedLimitKmh)) : '–');
    get('speedLimit').setAttribute('aria-label',hasLimit ? 'Fartsgrense '+snapshot.speedLimitKmh+' km/t fra '+snapshot.speedSource : 'Ukjent fartsgrense');
    get('driveSpeed').style.color = snapshot.speeding ? '#ff655e' : '';
    write('targetKind', snapshot.targetKind || 'Etappemål');
    write('nextTarget', snapshot.targetName || 'Etappemål');
    write('timeRemaining', duration(snapshot.remainingSeconds));
    const hasDistance = Number.isFinite(snapshot.remainingMetres);
    write('distanceRemaining', hasDistance ? distance(snapshot.remainingMetres) + ' igjen' : 'Tid igjen');
    write('arrivalClock', Number.isFinite(snapshot.etaMs) ? clock.format(snapshot.etaMs) : '–');
    write('arrivalForecast', percent(snapshot.arrivalSoc));
    const reserve = Number.isFinite(snapshot.reserveSoc) ? snapshot.reserveSoc : 10;
    const low = Number.isFinite(snapshot.arrivalSoc) && snapshot.arrivalSoc < reserve;
    const shortfall = snapshot.shortfallKWh > 0;
    get('arrivalForecast').classList.toggle('low-charge', low || shortfall);
    optional('driveRisk', shortfall ? 'Anslått energimangel før etappemålet er ' + number.format(snapshot.shortfallKWh) + ' kWh.' :
      low ? 'Anslått ankomst under ønsket reserve på ' + percent(reserve) + '.' : '');
    optional('driveStatus', snapshot.status === 'arrived' ? '' : (states[snapshot.status] ?? snapshot.status ?? ''));
    optional('driveAvailability', snapshot.availabilityText || '');
    get('driveReroute').hidden = !(snapshot.canReroute && actions.onReroute);
    get('driveCharging').hidden = !(snapshot.canToggleCharging && actions.onToggleCharging);
    if (snapshot.canToggleCharging) write('driveCharging', snapshot.charging ? 'Stopp lading' : 'Start lading');
    get('driveContinue').hidden = !(snapshot.canContinue && actions.onContinue);
    if (snapshot.canContinue) write('driveContinue',snapshot.liveDeparture ? 'Ferdig ladet · fortsett' : 'Oppgi batterinivå etter lading');
    if (isMatched) speak(snapshot);
    else if (lastSpeech) { window.speechSynthesis?.cancel(); lastSpeech = ''; }
  }

  function summary(plan) {
    latestPlan = plan;
    const overview = get('tripOverview');
    overview.hidden = !plan;
    if (!plan) return;
    write('overviewName', plan.finalName || 'Ruteoversikt');
    optional('overviewTime', Number.isFinite(plan.totalSeconds) ? duration(plan.totalSeconds) + ' totalt' : '');
    const list = get('overviewMetrics');
    list.replaceChildren();
    function metric(label, value) {
      const row = document.createElement('div'), term = document.createElement('dt'), definition = document.createElement('dd');
      term.textContent = label; definition.textContent = value;
      row.append(term, definition); list.append(row);
    }
    if (Number.isFinite(plan.metres)) metric('Avstand', distance(plan.metres));
    if (Number.isFinite(plan.driveSeconds)) metric('Reisetid på ruten', duration(plan.driveSeconds));
    if (Number.isFinite(plan.stopCount)) metric('Ladestopp', String(plan.stopCount));
    if (Number.isFinite(plan.chargeSeconds)) metric('Anslått ladetid', duration(plan.chargeSeconds));
    if (Number.isFinite(plan.ferrySeconds) && plan.ferrySeconds > 0) metric('Herav anslått fergetid', duration(plan.ferrySeconds));
    const price = get('chargePrice').valueAsNumber;
    if (Number.isFinite(price) && price >= 0 && Number.isFinite(plan.chargeKwh)){
      metric('Lading ved planlagte stopp', 'Ca. ' + number.format(Math.round(plan.chargeKwh*price)) + ' kr');
    }
    if (Number.isFinite(plan.energyKwh)) metric('Anslått forbruk', number.format(plan.energyKwh) + ' kWh');
    if(plan.consumptionBasis)metric('Forbruksgrunnlag',plan.consumptionBasis);
    if(plan.environment || plan.consumptionBasis){
      if(plan.metres>0)metric('Anslått snittforbruk',number.format(plan.energyKwh*100000/plan.metres)+' kWh/100 km');
      if(plan.environment)metric('Vær og terreng på planlagt rute',plan.environment+' · Open-Meteo / Copernicus');
    }
    if (Number.isFinite(plan.arrivalSoc)) metric('Batteri ved reisemålet', percent(plan.arrivalSoc));
    if (plan.hasTolls === true) metric('Bompenger', 'Ja');
  }
  return {mount, show, update, summary};
})();
