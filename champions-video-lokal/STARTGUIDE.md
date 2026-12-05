# Champions Video Lokal

Lokal prototyp för efterhandsgranskning av inspelningar och privata matcher. HP-provet uppskattar färgad fyllnad i ett manuellt markerat område. Osäkra bildrutor blir okända observationer.

## Starta

Öppna PowerShell i projektmappen och kör:

    node .\server.mjs

Öppna http://127.0.0.1:8765 i Chrome. Servern lyssnar endast på den här datorn. Stoppa den med Ctrl+C.

## Klipp eller kamera

Under Videoklipp öppnar du en lokal videofil. Under Kamera väljer du en kamera som Windows ser och trycker på Starta kamera. Webbläsaren kan fråga om kameratillstånd. Telefon kan provas om den redan erbjuder en källa som Windows ser, exempelvis USB-webbkamera på stödda Pixel-enheter eller redan installerad Camo-kamera för iPhone eller Android. Googles [Pixel-information om USB-webbkamera](https://support.google.com/pixelcamera/answer/14274129).

## Kalibrering och HP

Pausa gärna klippet på en läsbar bild. Klicka på skärmens hörn medurs från uppe till vänster. Rita sedan en ruta runt hela HP-stapelns fyllning och tomma del. Tre liknande avläsningar behövs för att en observation ska märkas stabil. Reflektion, oskärpa, skymning eller missade videorams-callbacks visas som okänt. Bakåtspolning och källbyte startar en ny analysgeneration så att äldre resultat inte återanvänds.

Skapa syntetiskt testklipp spelar in ett tydligt märkt WebM-klipp med sned bild, reflektion, oskärpa och skymning. Det är en syntetisk fixture, inte Pokémon Champions-material. Kör pixelprov provar avläsningen.

## JSONL v1

examples/observations-v1.jsonl och schema/observation-v1.schema.json beskriver kontraktet. Varje post innehåller källa, tid, tur om känd, tillförlitlighet och täckning. Okänt, skymt och saknad observation hålls åtskilda från frånvaro.

src/replay-adapter.mjs exponerar replayForDecision(records, decisionTime). Adaptern tar bara poster observerade senast vid beslutstidpunkten och utesluter test_oracle. examples/pelipper-decision-v1.jsonl visar två Pelipper-inträdesvarianter vid samma beslutsgräns. Den missade eller skymda aktiveringsbilden har okänd täckning och säger inget om huruvida Drizzle utlöstes. Facit ligger efter beslutet och utesluts från indata.

Den separata dragmotorns gränssnitt finns ännu inte här, så motorintegration är inte verifierad.

## Kontroller

Kör testerna med:

    node --test .\tests\*.test.mjs

Riktig telefonbild och riktiga Champions-skärmbilder behöver provas separat. Börja med inspelning eller privat match.
