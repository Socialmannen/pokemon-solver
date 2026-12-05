# Champions Coach

Lokal TypeScript-CLI för efterhandsanalys av sparade slutspel i Pokémon Champions Reg M-D-dubblar. Showdown är låst till `7aa073fb2e466ad984fa24619312f87e42543a46`.

## Kör lokalt

Installera Node och Bun. Kör från projektmappen.

```powershell
bun install --frozen-lockfile
bun run test
bun run analyze -- --input examples/saved-position.json --time-ms 5000 --seed 42
bun run analyze -- --input examples/speed.json --node-budget 64 --json
bun run validate:rockslide
```

En jämförelse med fast nodbudget och samma frö blir reproducerbar när tidsgränsen inte bryter körningen. `--max-depth` anger högsta sökdjup, normalt tre turer. `--hp-only` byter till en ren HP-värdering för jämförelser. `bun run make:demo` och `bun run tools/create-speed-demo.ts` återskapar exemplen efter att simulatorn byggts.

## Lägen och set

Analysfilen innehåller spelarens observation, evidens och ett separat Showdown-snapshot per komplett scenario. Skapa varje snapshot från uttryckligt valda set. Sparade privata originalset och resultat från View Log hör till verifieringen efter analysen. CLI:t kontrollerar att scenarierna delar tur, egen lagvy, synlig HP, statsteg, väder och terräng. Projektet tar emot redan konstruerade scenarier. Rekonstruktion av snapshots från full matchhistorik återstår.

Om `ownChoices` och respektive `opponentChoices` utelämnas läser coachen Showdowns dragbegäran och räknar upp drag och mål. Exempel med angivna listor granskar en mindre del av dragmatrisen. Utbyte och engångsval som Mega Evolution ligger utanför den automatiska uppräkningen.

Importera en daterad lokal katalog eller en kompatibel HTTPS-fil via `bun run import:sets -- source.json catalog.json`. Indata innehåller `format`, `name`, `period` och `records`. Varje post innehåller `species`, `moves`, `nature`, `ability`, `item`, `evs` (Champions Stat Points) och `count`. Ange `weightBasis: "observed-joint-counts"` när underlaget faktiskt innehåller gemensamma frekvenser för hela set. I övriga fall märks vikterna som modellantagande. Importen sparar kontrollsumma och slår ihop identiska kompletta set. Fördela hela set till scenarier före analys.

Canekos Limitless-lagblad saknar Stat Points. Fullständiga gemensamma setfrekvenser från Pikalytics Top Teams har ännu inte verifierats. Exempelvikterna är syntetiska. Lagblad med saknade värden ligger under `partialProfiles`. Utebliven Drizzle kan användas som bevis först med `coverage: "complete"`, väderfritt fält och `suppressed: false`.

## Vad rapporten mäter

Showdown återställer en klonad snapshot för varje prov och använder parade frön över dragmatrisen. Fördjupningen simulerar ytterligare turer under en fast fortsättningspolicy. Varje sida väljer från sin egen dragbegäran, utan tillgång till den andras val. Skadeval får högre vikt än övriga. Rapporten använder senaste djup som uppnått minsta antal prov för alla jämförelser och visar även vilken djupaste gren budgeten räckte till.

Vid matchslut ger Showdown vinst, oavgjort eller förlust värdet +100, 0 eller −100. För öppna lägen använder sökningen 35 % material, 45 % faktiska KO i ett kort simulatorprov och 20 % genomförda drag i samma prov. Värdena är heuristiska fördelspoäng. Den fristående lägespoängen före sökning är en enklare uppskattning från indata.

- **Robust rent val** maximerar den lägsta genomsnittspoängen bland modellerade scenarier och svar.
- **Förväntat val** väger varje svar enligt den angivna motståndarpolicyn och varje scenario enligt sin posterior.
- **Blandat val** använder samma dragfördelning i varje scenario. Motståndaren kan anpassa sitt svar efter sitt eget set. Optimeringsgapet i rapporten mäter approximationen i den beräknade dragmatrisen. Det omfattar inte osäkerhet över frön eller setunderlag.

Rock Slide-kontrollen använder 10 000 försök och mäter träff per mål och flinch per träffat mål separat.

