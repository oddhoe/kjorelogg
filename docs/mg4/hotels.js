const HotelSearch = (() => {
  const core = typeof module !== 'undefined' && module.exports ? require('./core.js') : Lade;
  const radius = 1000;
  const destinationRadius = 5000;

  // Hotel position: OpenStreetMap way 760665936 (Photon). Parking facilities:
  // https://hotellcharlottenberg.se/bo/faq/ and the Tesla listing below.
  const charlottenberg = {
    id: 'hotel-charlottenberg',
    poi: {name: 'Hotell Charlottenberg'},
    position: {lat: 59.8821667, lon: 12.2863745}
  };
  const hotelParking = {
    text: 'Tesla oppgir tre destinasjonsladere med opptil 6 kW på hotellet. Spør hotellet om tilgang for bilen din og om betalingsvilkårene.',
    source: 'https://www.tesla.com/no_NO/findus/location/charger/53239'
  };

  async function destination(api, point) {
    const nearby = (categorySet, searchRadius, extra={}) => api('search/2/nearbySearch/.json', {
      lat: point.lat, lon: point.lon, radius: searchRadius, limit: 100, categorySet, ...extra
    }).then(data => data.results);
    const [hotelSearch, chargerSearch] = await Promise.allSettled([
      nearby(7314, destinationRadius),
      nearby(7309, destinationRadius + radius, {
        connectorSet: [...core.ac, core.ccs].join(','), minPowerKW: 11, maxPowerKW: 22
      })
    ]);
    const hotels = hotelSearch.status === 'fulfilled' ? [...hotelSearch.value] : [];
    const chargers = chargerSearch.status === 'fulfilled' ? chargerSearch.value : [];
    if (core.distance(point, charlottenberg.position) <= destinationRadius) hotels.push(charlottenberg);
    const errors = [];
    if (hotelSearch.status === 'rejected') errors.push('Hotellsøk ved reisemålet: ' + hotelSearch.reason.message);
    if (chargerSearch.status === 'rejected') errors.push('Ladersøk ved reisemålet: ' + chargerSearch.reason.message);
    return {hotels, chargers, errors};
  }

  function matches(hotels, chargers) {
    const supported = chargers.filter(p => p.position && core.hotelSockets(p).length);
    const seen = new Set(), results = [];
    for (const hotel of hotels) {
      if (!hotel.position || !hotel.poi?.name) continue;
      const onsite = core.distance(hotel.position, charlottenberg.position) <= 200 &&
        /charlottenberg/i.test(hotel.poi.name) && /hotel/i.test(hotel.poi.name) ? hotelParking : null;
      const id = onsite ? charlottenberg.id : hotel.id || [hotel.poi.name, hotel.position.lat, hotel.position.lon].join('|');
      if (seen.has(id)) continue;
      seen.add(id);
      let station = null, distance = null;
      for (const p of supported) {
        const d = core.distance(hotel.position, p.position);
        if (d <= radius && (distance === null || d < distance)) {
          station = p;
          distance = d;
        }
      }
      if (station || onsite) results.push({hotel, station, distance, onsite});
    }
    return results;
  }
  return {radius, destination, matches};
})();
if (typeof module !== 'undefined') module.exports = HotelSearch;
