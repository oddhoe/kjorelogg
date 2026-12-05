# NSM-kartlaget: datakvalitet, status og lokal reservekopi

Endringen er laget lokalt på grunnlag av commit
`e448d6e67fb47436a15771acc996a0e143ffb146` fra 2. desember 2026.
Den omfatter kartfanen i `docs/index.html`. Den publiserer ingenting og
endrer ikke fremdriftsregistreringer, GPS-logging eller vegnett.

## Hva brukeren ser

Et fast statusfelt over kartet viser innlasting, manglende data, ukjent
aktualitet, gammel kildekontroll, bruk av lokal kopi og manglende
geometrier i kilden. Meldingen forsvinner ikke etter noen sekunder.
Feil uten brukbare data får `role="alert"`; øvrig status bruker
`role="status"`. Sonebetegnelser settes med `textContent`.

«Prøv igjen» leser **appens medfølgende sonefil** på nytt. Knappen
kontrollerer ikke NSMs nettjeneste. «Åpne NSMs kart» gir tilgang til
det offisielle kartet. Datoer og forklaring ligger i «Datoer og datakilde».

Data som ble kontrollert 5. desember 2026 gir følgende varsel:

> NSM-soner: ufullstendig kildegrunnlag
>
> 157 soner kan vises. 40 kildeoppføringer mangler geometri.

De 40 oppføringene er **ikke dokumentasjon for 40 ulike manglende områder**.
Kildene inneholder gjentatte referanser og noen poster uten navn.
Oppføringene kan ikke tegnes uten geometri. Kartlaget brukes ikke til
å erklære områder som frie eller til å avgjøre tillatelser.

## Datoer og påminnelsesgrense

| Felt | Betydning |
| --- | --- |
| `retrieved` | Opprinnelig oppgitt dato for innhenting av kopien. |
| `sourceCheckedAt` | Dokumentert sammenligning med både dronesoner.no og NSMs primærkilde. |
| `sourceDataLastEditedAt` | Teknisk siste dataendring i primærkildens `editingInfo.dataLastEditDate`. Dette er ikke en juridisk gyldighetsdato. |
| `sourceRecordCount` | Antall poster i kildeuttrekket, inklusive poster uten geometri. |
| `sourceMissingGeometryCount` | Antall kildeposter med null-geometri. |
| `sourcePrimaryUrl` | Primærkartlaget som ble kontrollert. |
| `sourceSha256` | SHA-256 av den nedlastede dronesoner-filen ved kontrollen. |

`NSM_MAX_AGE_MS` er satt til **sju døgn**, som en lokal påminnelsesgrense.
Det er ingen frist fastsatt av NSM. På grensen og senere viser kartet
«NSM-soner kan være utdaterte». Ukjent/ugyldig kontrolldato gir varsel
om ukjent aktualitet; gammel hentetid kan i tillegg gi aldersvarsel.

En gammel siste-endret-dato er ikke tilstrekkelig til å erklære data
utdaterte: uendrede polygoner kan være kontrollert i dag. Tilsvarende
fornyer aldri en ny lesing av den medfølgende filen eller en ny
cache-skriving kildekontrollen. Fremtidige datoer utover fem minutters
klokketoleranse og innbyrdes motstridende metadata behandles som ukjent
aktualitet. Datoformatene er `YYYY-MM-DD` og UTC ISO-tid med `Z`.

## Innlasting og lokal mellomlagring

- Sonefilen leses fra `./nsm-zones.geojson` med HTTP-revalidering
  (`cache: 'no-cache'`). Oppdateringen gjelder denne filen, ikke en ny
  datakilde eller proxy.
- Hele GeoJSON-samlingen valideres før bruk: kjent kilde, minst ett
  objekt, Polygon/MultiPolygon, endelige WGS84-koordinater og lukkede
  ringer med minst tre forskjellige hjørner og ikke-null areal.
  Ugyldige objekter fjernes ikke stille fra en ellers god samling.
  Dette er strukturell validering, ikke en full topologisk GIS-kontroll.
- Fetch og lesing av JSON-body har samlet tidsgrense på 10 sekunder.
  Forespørselen avbrytes når nettleseren støtter AbortController.
- Den eksisterende IndexedDB-basen `nvdb_tiles`, butikken `appdata`,
  lagrer én reservekopi under `__nsm_zones_v1` som
  `{schema: 1, data, savedAt}`. Ingen databaseskjemaendring kreves.
- Hver cachelesing/-skriving har tidsgrense på 1,5 sekunder. Nettlesing
  starter parallelt med cachelesing når appen er på nett. Feil i
  mellomlagring hindrer ikke bruk av en gyldig sonefil.
- Gyldig dokumentert kildekontroll prioriteres foran en udokumentert
  hentedato. Deretter prioriteres den nyere kopien innen samme klasse.
  En eldre eller udaterbar fil overskriver ikke en bedre kontrollert kopi.
- Ved nettfeil, HTTP-feil, ugyldig JSON eller ugyldig geometri beholdes
  en brukbar kopi med synlig varsel. Uten brukbar kopi vises en tydelig
  feilmelding. Utdaterte kopier kan fortsatt tegnes, med aldersvarsel.
- Offline-modus bruker en eksisterende kopi uten nettforespørsel.
  Uten kopi forsøkes den medfølgende filen, som kan være lokalt tilgjengelig
  i nativeappen. Dette innfører ikke offline-støtte for hele nettsiden.
- En vellykket filinnlasting gjenbrukes i minnet i høyst fem minutter.
  Feil/fallback blir ikke en permanent vellykket promise.
- NSM-cachen utelukkes fra fremdriftsbackup og gjeninnlesing av slike
  ekstrafelt. Brukerregistreringer forblir atskilt fra referansedata.

## Kartets levetid

Klyngevisningen under zoom 13 og polygonvisningen fra zoom 13 er bevart.
Oppdatering erstatter bare NSM-laget og beholder tidligere tegnede soner
mens nye data lastes. Kartet får én zoomlytter og én kildehenvisning.
En sen respons til et fjernet kart ignoreres. Nett-/offline-skifte under
innlasting samles til én etterfølgende oppdatering.

Statusalder kontrolleres hvert minutt uten automatisk nedlasting hvert
minutt. Endret varselhøyde og åpning/lukking av datadetaljer utløser
Leaflets størrelseskontroll. Timer, knapp og eksterne hendelseslyttere
ryddes ved kartets `unload`.

## Kildekontroll 5. desember 2026

Siste kontroll i denne endringen ble fullført kl. **11:37:52 norsk tid**.

| Kontroll | Resultat |
| --- | --- |
| Medfølgende fil | 157 polygoner, opprinnelig `retrieved: 2026-12-02`. |
| Dronesoner-uttrekk | 197 poster: 157 polygoner og 40 null-geometrier. |
| NSM-primæruttrekk | Samme 197 poster, 157 polygoner og 40 null-geometrier. |
| Navn og geometri | Alle 157 medfølgende polygoner samsvarer med begge kildene. |
| Teknisk dataendring i NSM-laget | 14. november 2026 kl. 22:00:20.247 norsk tid. |
| Lokal endring i sonefilen | Kun kontrollmetadata. Opprinnelig hentetid, navn og geometrier er bevart. |

Primærkilden ble identifisert i JavaScriptet til kartet som NSMs egen
nettside lenker til. Dronesoner.no opplyser at faste kilder oppdateres
manuelt, og at en ny eksportfil ikke innebærer at alle kildedata er nye.
Ved kontrollen manglet dronesoner-filen `Last-Modified` og CORS-tillatelse
for GitHub Pages. NSM-laget eksponerte teknisk endringsmetadata.

Kilder:

- [NSMs side og lenke til det offisielle kartet](https://nsm.no/tjenester/kart-over-forbudsomrader-for-luftbarne-sensorsystemer/)
- [NSMs kart](https://registrering.sensor.nsm.cloudgis.no/)
- [NSM-kartets observerte JavaScript](https://registrering.sensor.nsm.cloudgis.no/assets/index-d84s51SB.js)
- [NSM primærlag og metadata](https://services9.arcgis.com/qCxEdsGu1A7NwfY1/ArcGIS/rest/services/Forbudsomr%C3%A5derNSM_v/FeatureServer/0?f=json)
- [Dronesoner GeoJSON](https://dronesoner.no/data/forbud_nsm_sensor.geojson)
- [Dronesoner lisens og oppdateringspraksis](https://dronesoner.no/lisensvilkaar.html)
- [Leaflet 1.9.4: kartmetoder og hendelser](https://leafletjs.com/reference-1.9.4.html#map-invalidatesize)
- [MDN: HTTP-cachevalg for fetch](https://developer.mozilla.org/en-US/docs/Web/API/Request/cache)

## Vedlikeholdskontroll

Kjør fra repoets rot, med Python 3 og tilgang til begge datakildene:

```sh
python3 -B scripts/check-nsm-source.py
```

Standardkjøringen er skrivebeskyttet og skriver en JSON-rapport til stdout.
Exitkode 0 betyr samsvar; 1 betyr feil eller ufullstendig kontroll;
2 betyr endringer eller avvik mellom datakildene/kopien.

Bare når alle polygoner samsvarer og kontrollen er fullført, kan denne
kommandoen oppdatere **lokale kontrollmetadata**:

```sh
python3 -B scripts/check-nsm-source.py --stamp-local
```

Skriptet laster kildene på nytt, sjekker separat posttelling,
`exceededTransferLimit`, koordinatsystem og kildeendring under kontrollen.
Stempling bevarer opprinnelige bytes utenfor kontrollmetadata og skjer
atomisk. Det endrer ikke sonenes geometrier og publiserer ikke til GitHub.
Ved avvik må selve dataendringen gjennomgås før en ny kopi kan godkjennes.

Bevisst begrensning: Dersom postantallet overstiger tjenestens
`maxRecordCount`, avbryter skriptet med melding om at paginering kreves.
Det godkjenner aldri et mulig avkortet uttrekk. HTTP-kall har tidsgrense
og 20 MiB størrelsesgrense.

## Tester og avgrensning

```sh
node --test tests/nsm-zones.test.cjs
node --test tests/*.test.cjs
python3 -B -m unittest discover -s tests -p test_nsm_source_check.py -v
git diff --check
```

Testene kjører faktisk inline-appkode med syntetiske data, fast klokke,
kontrollerbare timere og stubbede I/O-, DOM- og Leaflet-grensesnitt.
De omfatter geometri-/metadatavalidering, sju-døgnsgrense, HTTP 404/503,
nettfeil, ugyldig JSON, fetch-/body-timeout, IDB-feil/kvote/blokkering,
fallback uten datoendring, nedgraderingsvern, retry, modusbytte,
zoomveksling, kartfjerning, sene svar og tilgjengelig varseltekst.
Vedlikeholdskontrollen har egne tester av feil, avkorting, kildeendringer
og atomisk metadataoppdatering.

Resultat 5. desember 2026: **90 NSM-tester bestått**, **216 Node-tester
totalt bestått** (de 90 inngår i de 216) og **21 Python-tester bestått**.
Ingen feil, avbrudd eller hoppede tester. Før endringen besto repoets
126 eksisterende Node-tester.

**IKKE TESTET visuelt i en kjørende nettleser eller fysisk iPhone.**
Playwright var tilgjengelig, men nettleserbinæren manglet. Forsøk på å
laste den ned ble avvist med HTTP 403. DOM-/Leaflet-stubbene verifiserer
logikk og API-kall, ikke faktisk mobilplassering, lesbarhet eller
Safari/WKWebView-lagring. Dette er en gjenstående kontroll før publisering.
