# Kjørelogg 2026 · Møre og Romsdal

## Legge til en leser

1. Gå til **Cloudflare → Zero Trust → Access controls → Policies** og åpne **Kjørelogg MR – lesetilgang → Configure**. Kontroller under **Applications** at regelen gjelder MR-piloten.
2. Sjekk at adressen ikke allerede har skrivetilgang i Workerens sjåførliste. Under **Include → Emails** legger du inn personens fulle e-postadresse, trykker **Enter** og velger **Save policy**.
3. Be brukeren åpne MR-piloten, oppgi samme adresse og fullføre innloggingen. Lesesiden har **Lesetilgang** øverst. En ny bruker kan mangle i **Test policies** før første innlogging.

## Legge til en sjåfør

Denne prosedyren forutsetter at MR-versjonen med støtte for flere sjåfører er aktiv. Godkjenn først tilgangen til fylkesloggen. Begge sjåfører kan oppdatere den felles loggen, inkludert asfaltplanen.

1. Legg til adressen i **Kjørelogg MR – sjåfør** på samme måte som over. Kontroller at riktig person kan logge inn.
2. Åpne **Workers & Pages → kjorelogg-mr-pilot → Settings → Runtime variables and secrets**. Finn `DRIVER_EMAILS` i produksjonsmiljøet. Dersom den administreres i en ekstern konfigurasjon, oppdateres den der.
3. Behold alle godkjente sjåfører. Bruk en JSON-liste som `["forste@example.org","andre@example.org"]`. MR støtter både en JSON-variabel og hele listen som JSON-tekst i en hemmelig variabel. En hemmelig variabel kan ikke leses tilbake i kontrollpanelet. Bevar den autoriserte listen separat. Bruk aldri personadresser i et offentlig kodelager.
4. Kontroller at personen ikke har en uttrykkelig lesebegrensning i `READER_EMAILS` eller eldre `READER_EMAIL`. Etter godkjent publisering skal sjåføren laste inn siden på nytt og se **Lagre fylkeslogg i MR** i menyen. Kontroll av menyen krever ingen skriving i databasen.

Access-reglene styrer innloggingen. Workerens egen liste gir skrivetilgang. Så lenge `DRIVER_EMAILS` finnes, erstatter den `DRIVER_EMAIL` fullstendig. Tom liste `[]` fjerner alle skriverettigheter. Ugyldig liste gir ingen skrivetilgang. Hvis flertallsvariabelen slettes, kan den gamle enkeltadressen bli aktiv igjen. Ved nedgradering fjernes adressen fra skriverlisten før Access-regelen flyttes. Ved avslutning må alle relevante Access-regler og aktive økter også kontrolleres.

## Felles logg

Hent siste fylkeslogg før kjøring når lokale registreringer er sikret. **Vis** leser uten å erstatte data. **Hent** kan erstatte lokale registreringer. **Eksporter** lager en lokal GeoJSON-kopi. Stopp GPS før henting og lagring.

I versjonen med flere sjåfører sammenlignes grunnversjonen, den lokale kopien og siste lagrede versjon ved konflikt. Uavhengige endringer kan slås sammen. Ved motstridende endringer på samme strekning eller tiltak stanses lagringen. Eksporter først, bruk **Vis** for å sammenligne, avklar endringene og hent deretter riktig versjon. Etter automatisk sammenslåing må sjåføren som fikk meldingen hente den samlede loggen før videre arbeid.

## Teknisk kontroll før aktivering

- Worker-filen er selvstendig. Bevar korrekt `PILOT_HOST`, `ACCESS_ISSUER`, `ACCESS_AUDIENCE`, `APP_REVISION`, eventuelle lesebegrensninger og D1-bindingen `DB`. Kontroller aktiv versjon og gjeldende konfigurasjon før nytt oppsett. Ingen nye tabeller eller overføring av data kreves.
- Behold den tidligere fungerende versjonen og tilhørende konfigurasjon tilgjengelig for eventuell tilbakeføring. Ta først en lokal eksport på enheter med ulagret arbeid. Sørg for at alle laster inn den nye siden før de lagrer. Gamle forespørsler uten den nye lagringsprotokollen avvises med HTTP 428 når sjåførlisten er i bruk.
- Lokal kontroll med Node.js 24 og Python 3 kan kjøres fra prosjektmappen med `node --test tests/*.test.cjs` og `python -m unittest discover -s tests -p 'test*.py'`. Testene for MR bruker kun fiktive brukere og lokale data. Verifiser senere med reelle pålogginger for begge sjåfører og minst én leser, uten å skrive prøvedata i produksjon.
