# Daglig NSM-kildekontroll og automatisk oppdatering

Dette er et tillegg til [nsm-layer.md](nsm-layer.md). Appens kartkode og
reservekopi er uendret. Dokumentert referanse 5. desember 2026 kl. 10:37:52.915 UTC:
157 tegnbare polygoner, 197 kildeposter, 40 null-geometrier. Kontrollens
referanse leses dynamisk fra den medfølgende filens godkjente metadata,
ikke fra hardkodede antall. Ingen ny livekontroll er dokumentert her.

## Kjøring og rapporter

Arbeidsflyten `.github/workflows/nsm-source-check.yml` kjøres
04:17 UTC daglig (05:17 CET / 06:17 CEST) og manuelt ved behov. Den
kjører først alle syntetiske Python-tester, deretter
`prepare-nsm-update.py`, som bruker den eksisterende kontrollfunksjonen
med `stamp=False` og et validert øyeblikksbilde i minnet. Feil og
blokkerte avvik stopper oppdateringen.

Jobbens sammendrag og artefakt inneholder `report.md`, `report.json`,
`tests.log`, `run.txt`, `update.json` og `publication.log` når de er opprettet. Rapporten inneholder
forsøkstid, fullført sammenligningstid (dersom fullført), godkjent
kontrolldato, kildenes antall, tekniske endringssignaler, sammenligning,
feilsteg, kildekvitteringer og commit-SHA. Ingen rå geometrier lagres i
rapporten. Ved tidlig runner-/checkout-/testfeil kan rapportene mangle;
sammendraget sier da at kontrollen ikke er fullført. Hard kansellering
eller runner-feil kan også hindre artefaktopplasting. Artefakter har
oppbevaringstid 30 dager, innenfor repoets tillatte grense.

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

## Automatisk oppdatering og aktualitet

Bare `main` kan publisere. En komplett kontroll kan godkjenne:

- Uendrede polygoner: oppdater kontrollmetadata, behold `retrieved` og alle
  andre bytes (unntatt metadata).
- Nye entydig navngitte soner eller endret geometri med samme entydige navn:
  begge kilder må være enige om hele polygon-multimengden og postantallet.
  Filen beholder eksisterende skjema; `retrieved` får den faktiske nye
  innhentingsdatoen. Identitet basert på navn er ikke et stabilt kilde-ID.
- Fjernede soner, navneendringer, tvetydige eller dupliserte navn i endrede
  objekter, uenighet eller endret antall null-geometrier krever gjennomgang.
  Eksisterende uendrede duplikater hindrer ikke metadataoppdatering.
- Ufullstendige data, ugyldig struktur, nullareal eller tilbakedatering av
  kontroll- eller kildeendringsdato blokkerer oppdateringen.

Kandidaten bygges fra de samme validerte responsene som rapporten, uten
ny nedlasting eller endring av arbeidskopien. Kun navn og validert geometri
kopieres inn; null-geometrier blir fortsatt ikke tegnet. Eksisterende
kontrollfunksjon og manuelle stempling er beholdt. Ingen full GIS-topologi
eller juridisk gyldighet bekreftes.

Før push lastes forrige sonefil opp som egen backup (30 dager); Git-historien
beholder også tidligere versjoner. Publiseringssteget sjekker SHA-256,
uforandret `main`, og eksisterende Pages-oppsett (`legacy`, `main`, `/docs`).
Siste Pages-bygg må være fullført; diff mot den bygde revisjonen må
ikke inneholde andre endringer i `docs/`. Dermed stoppes en ny bygging
hvis en manuell nettsideendring venter på publisering. Kun
`docs/nsm-zones.geojson` kan committes, uten force-push. Jobben bruker
avgrensede repository-rettigheter `contents: write` og `pages: write`.
Ingen brukerdata eller IndexedDB-reservekopier endres.

En push med `GITHUB_TOKEN` starter ikke automatisk Pages-bygging. Derfor
ber jobben eksplisitt Pages-API-et om et nytt bygg og sjekker at den
serverte GeoJSON-filen er byte-identisk med kandidaten. Konfigurasjon
eller tilgang som avviker, blokkerer eller gir rød publiseringsstatus;
ingen Pages-innstillinger endres. Hvis repo-push lykkes men nettbygging
feiler, beholdes commit og backup; neste planlagte kjøring kan prøve på
nytt når siste bygg er fullført og øvrige nettsidefiler samsvarer. Et feilet eller pågående Pages-bygg må avklares først. Ikke tolk grønn kildekontroll som verifisert nettpublisering.
`update.json` og `publication.log` rapporterer begge delene separat.
Sju-døgnsgrensen fornyes i appen når den nye filen faktisk er publisert
og lest. Kildekontroll uten publisering fornyer ikke denne grensen.

## Lokal verifisering

Fra repoets rot:

```sh
python3 -B -m unittest discover -s tests -p 'test_nsm_source*.py' -v
# Nettkontroll er valgfri, og krever tilgang til begge kilder:
python3 -B scripts/report-nsm-source.py --report-dir /tmp/nsm-source-report
```

Den siste kommandoen skriver bare rapporter. For å teste kandidatbygging
uten publisering, kjør `python3 -B scripts/prepare-nsm-update.py --report-dir
/tmp/nsm-source-report --candidate /tmp/nsm-candidate.geojson` (krever
nett). GitHub Actions/Pages må verifiseres ved en virkelig kjøring. GitHub kan
forsinke eller droppe planlagte kjøringer, og i offentlige repositorier
kan de bli slått av etter 60 dager uten aktivitet. Kontroller derfor at
siste rapport faktisk finnes, ikke bare at cron er konfigurert.
