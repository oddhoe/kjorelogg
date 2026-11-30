const LegStatus = (() => {
  const core = typeof module !== 'undefined' && module.exports ? require('./core.js') : Lade;
  // Local freshness window for a lookup, not the operator's observation time.
  const maxAgeMs = 60000;

  function fresh(status, now = Date.now()) {
    if (!Number.isFinite(status?.checkedAt)) return false;
    const age = now - status.checkedAt;
    return age >= 0 && age < maxAgeMs;
  }

  function unknown(reason) {
    return {state: 'unknown', count: null, checkedAt: Date.now(), reason};
  }

  async function check(api, station) {
    const id = station?.dataSources?.chargingAvailability?.id;
    if (!id) return unknown('Stasjonen mangler sanntidsdata.');
    try {
      const data = await api('search/2/chargingAvailability.json', {
        chargingAvailability: id, connectorSet: core.ccs
      });
      if (data.chargingAvailability && data.chargingAvailability !== id) {
        return unknown('Oppslaget gjaldt en annen stasjon.');
      }
      const count = core.available(data, core.ccs);
      if (count === null) return unknown('Ledighet for CCS er ukjent.');
      return {state: count > 0 ? 'available' : 'none', count, checkedAt: Date.now(), reason: ''};
    } catch (error) {
      // An authorization or quota failure applies to the request, independent of the station.
      const code=error?.status ?? Number(error?.message?.match(/\b(401|403|429)\b/)?.[1]);
      if(code===401 || code===403 || code===429){
        const reason=code===429?'TomTom ber om færre oppslag (429). Vent litt og prøv igjen.':
          'TomTom avviste oppslaget ('+code+'). Sjekk nøkkelens tilgang til ladestatus og brukskvote.';
        return {...unknown(reason),serviceError:true};
      }
      return unknown('Kunne ikke hente ledighet fra TomTom.');
    }
  }

  async function firstAvailable(api, candidates) {
    const checked = [];
    for (const station of candidates) {
      const status = await check(api, station);
      checked.push({station, status});
      if (status.state === 'available') return {station, status, checked};
    }
    return {station: null, status: null, checked};
  }

  return {check, firstAvailable, fresh};
})();
if (typeof module !== 'undefined') module.exports = LegStatus;
