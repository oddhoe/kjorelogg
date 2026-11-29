const TomTomNav = (() => {
  function valid(lat, lon) {
    return Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lon) && Math.abs(lon) <= 180;
  }

  function coordinates({lat, lon}) {
    if (!valid(lat, lon)) throw Error('Ugyldig reisemål.');
    return lat.toFixed(6) + ' ' + lon.toFixed(6);
  }

  function gpx(points, name='MG4 Ladeplan') {
    if (!Array.isArray(points) || points.length < 2) throw Error('Rutelinja mangler.');
    const track = points.map(({latitude, longitude}) => {
      if (!valid(latitude, longitude)) throw Error('Rutelinja inneholder et ugyldig punkt.');
      return '<trkpt lat="' + latitude.toFixed(7) + '" lon="' + longitude.toFixed(7) + '"/>';
    });
    const safeName = String(name).replace(/[^\u0020-\uD7FF\uE000-\uFFFD]/g, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="MG4 Ladeplan" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>' +
      safeName + '</name><trkseg>\n' + track.join('\n') + '\n</trkseg></trk></gpx>\n';
  }

  function controls(position, points, name) {
    const box = document.createElement('div');
    const links = node('div','');
    links.className = 'navlinks';
    const go = node('a','Åpne mål i TomTom GO');
    go.href = Lade.tomtom(position);
    const apple = node('a','Kjør med Apple Kart');
    apple.href = Lade.directions(position);
    links.append(go, apple);
    box.append(links);

    const help = node('details','');
    help.append(node('summary','TomTom åpnet uten rute?'));
    const pair = coordinates(position);
    help.append(node('p','I GO: velg Søk, deretter Breddegrad/lengdegrad. Lim inn koordinatene, velg treffet og trykk Kjør.'));
    const copy = node('button','Kopier målkoordinater');
    copy.type = 'button';
    copy.className = 'light';
    const status = node('output','');
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(pair);
        status.textContent = ' Koordinater kopiert.';
      } catch {
        status.textContent = ' Marker og kopier tallene ovenfor.';
      }
    };
    help.append(node('p',pair),copy,status);
    if (points?.length > 1) {
      const download = node('button','Last ned beregnet rute som GPX');
      download.type = 'button';
      download.onclick = () => {
        try {
          const blob = new Blob([gpx(points,name)],{type:'application/gpx+xml'});
          const url = URL.createObjectURL(blob);
          const a = node('a',''); a.href = url; a.download = 'MG4-ladeplan.gpx';
          document.body.append(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        } catch (error) {
          status.textContent = error.message;
        }
      };
      const planner = node('a','Åpne TomTom Plan');
      planner.href = 'https://plan.tomtom.com/';
      planner.target = '_blank'; planner.rel = 'noopener noreferrer';
      help.append(node('p','For å følge hele rutelinja i GO Expert: last ned GPX, importer filen under Ruter i TomTom Plan og slå på synkronisering som spor. Åpne sporet i GO Expert med samme TomTom-konto.'),download,document.createElement('br'),planner);
    }
    box.append(help);
    return box;
  }

  return {coordinates, gpx, controls};
})();
if (typeof module !== 'undefined') module.exports = TomTomNav;
