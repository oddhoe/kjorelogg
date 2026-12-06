# Daglig NSM-kildekontroll (forslag – ikke publisert)

Dette er et tillegg til [nsm-layer.md](nsm-layer.md), ikke en endring i
kartlaget. Dokumentert referanse 5. desember 2026 kl. 10:37:52.915 UTC:
157 tegnbare polygoner, 197 kildeposter, 40 null-geometrier. Kontrollens
referanse leses dynamisk fra den medfølgende filens godkjente metadata,
ikke fra hardkodede antall. Ingen ny livekontroll er dokumentert her.

## Kjøring og rapporter

Arbeidsflyten `.github/workflows/nsm-source-check.yml` foreslås kjørt
04:17 UTC daglig (05:17 CET / 06:17 CEST) og manuelt ved behov. Den
kjører først eksisterende og nye syntetiske Python-tester, deretter
`report-nsm-source.py`, som bruker den eksisterende kontrollfunksjonen
med `stamp=False`. En nettfeil, ufullstendig validering eller avvik gjør
jobben rød. En feil i de syntetiske testene stopper kildekontrollen.

Jobbens sammendrag og artefakt inneholder `report.md`, `report.json`,
`tests.log` og `run.txt` når de er opprettet. Rapporten inneholder
forsøkstid, fullført sammenligningstid (dersom fullført), godkjent
kontrolldato, kildenes antall, tekniske endringssignaler, sammenligning,
feilsteg, kildekvitteringer og commit-SHA. Ingen rå geometrier lagres i
rapporten. Ved tidlig runner-/checkout-/testfeil kan rapportene mangle;
sammendraget sier da at kontrollen ikke er fullført. Hard kansellering
eller runner-feil kan også hindre artefaktopplasting. Artefakter har
foreslått oppbevaringstid 30 dager, innenfor repoets tillatte grense.

| Daglig status | Kode | Betydning |
| --- | --- | --- |
| match | 0 | Navn/polygoner og antall samsvarer med godkjent referanse. Kjente null-geometrier er informasjon. |
| source_change | 2 | Avvik i navn, polygoner, kildenes antall eller godkjent referanseantall, inklusive endring i antall null-geometrier. |
| load_error | 1 | Fil-, nett-, HTTP-, JSON- eller responssvikt under innlasting. |
| validation_error | 1 | Ugyldig struktur, geometri, metadata, ufullstendig uttrekk eller lignende. |
| source_changed_during_check | 1 | Endringsdato endret seg under kontrollen; sammenligning kan ikke godkjennes. |
| baseline_unavailable | 1 | Ukjent/ugyldig kontrolldato eller inkonsistente/manglende referansetall; ingen godkjent daglig kontroll. |
| internal_error | 1 | Uventet feil; kontrollen kan ikke godkjennes. |

Rapporter skiller mellom manglende geometri og ufullstendig kontroll.
Ukjente antall vises ikke som null. Dersom alle geometrier er null,
beholdes avvisningen, men antallet rapporteres. Antall null-geometrier
sier ikke hvor mange ulike områder som mangler. Et likt antall betyr
ikke at hver ikke-tegnbar post er uendret. Rå SHA-256 og teknisk
endringstid kan endres uten at navn, geometri eller antall endres;
slike signaler gir egne merknader (GitHub-advarsler), ikke alene kode 2.
Sammenligningen validerer fortsatt ikke full GIS-topologi, juridisk
status eller alle kildeegenskaper. Se hoveddokumentasjonen.

## Skrivemodus og aktualitet

Den daglige jobben bruker bare lesetilgang og `persist-credentials: false`.
Den bruker aldri `--stamp-local` og inneholder ingen commit, push,
publisering eller oppdatering av appens reservekopier. Kontroll av
sporede filer kjøres etter kontrollforsøket. Kontrollmetadataene i
`docs/nsm-zones.geojson` forblir uendret, selv ved samsvar. En grønn
kontrollrapport fornyer derfor **ikke** appens sju-døgnsgrense. Rapporten
viser separat om den publiserte datoen er gammel eller ukjent; en
advarsel betyr ikke nødvendigvis at kildens geometri har endret seg.
Eksisterende manuell stempling og atomiske sikkerhetskontroller beholdes.
En eventuell oppdatert publisert kontrolldato krever en separat,
godkjent prosess. Nye polygoner må gjennomgås før de godkjennes.

## Lokal verifisering

Fra repoets rot etter lokal anvendelse av forslaget:

```sh
python3 -B -m unittest discover -s tests -p 'test_nsm_source*.py' -v
# Nettkontroll er valgfri, og krever tilgang til begge kilder:
python3 -B scripts/report-nsm-source.py --report-dir /tmp/nsm-source-report
```

Den siste kommandoen skriver bare rapporter. Kildekontrollen og den
planlagte jobben er ikke live-testet i denne leveransen. Ikke legg
arbeidsflyten på standardgrenen før aktivering er godkjent. GitHub kan
forsinke eller droppe planlagte kjøringer, og i offentlige repositorier
kan de bli slått av etter 60 dager uten aktivitet. Kontroller derfor at
siste rapport faktisk finnes, ikke bare at cron er konfigurert.
