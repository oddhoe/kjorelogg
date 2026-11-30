// Battery-side energy references in kWh/100 km. All model estimates are separate
// from the brochure's WLTP range and from an individual vehicle's live state.
const VehicleProfiles = (() => {
  const profiles = {
    mg4: {
      id: 'mg4', name: 'MG4 Long Range', variant: '2024', referenceLabel: '425 km rekkevidde',
      capacityKWh: 61.7, useKWhPer100: 20, massKg: 1800, chargePower: 75, obdSupported: true,
      // Owner's OBD estimates and mean of the two reported journeys.
      coldC: -11, coldRate: 22.8, mildC: 0, mildRate: 17.8, fallbackRate: (23.4 + 16.8) / 2,
      automaticBasis: 'vinterprofil for din MG4', fallbackLabel: 'Vinterreferanse',
      automaticHint: 'Bruker vintertallene fra din MG4 og justerer for ruten. Pålitelige OBD-målinger tilpasser senere anslag.'
    },
    idbuzz: {
      id: 'idbuzz', name: 'Volkswagen ID. Buzz GTX', variant: 'Lang · 4MOTION', referenceLabel: 'Inntil 466 km WLTP',
      // VW Norge MY2027 GTX Lang: 86 kWh net, 29 minutes from 10–80%.
      // https://www.volkswagen.no/idhub/content/dam/onehub_pkw/importers/no/priser-og-brosjyrer/id-buzz/id-buzz-gtx.pdf
      capacityKWh: 86, useKWhPer100: 20, chargePower: 125, obdSupported: false,
      // EV Database MY27 LWB GTX, estimated combined battery energy, typical efficiency and EU unladen mass.
      // https://ev-database.org/car/3636/Volkswagen-ID-Buzz-LWB-GTX
      massKg: 2755, coldC: -10, coldRate: 26.1, mildC: 23, mildRate: 20, fallbackRate: 22.6,
      automaticBasis: 'modellanslag for ID. Buzz GTX Lang', fallbackLabel: 'Modellanslag',
      automaticHint: 'Ved blandet kjøring anslår EV Database 26,1 kWh/100 km ved −10 °C og 20,0 ved +23 °C. Forbruket justeres for ruten.'
    }
  };
  function get(id) {
    return Object.hasOwn(profiles, id) ? profiles[id] : profiles.mg4;
  }
  return {get};
})();
if (typeof module !== 'undefined') module.exports = VehicleProfiles;
