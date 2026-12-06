# Champions Video Lokal

Appen kör lokalt för efterhandsgranskning av inspelningar och privata matcher.

## Starta och välj bildkälla

Kör kommandot i PowerShell från projektmappen.

    node .\server.mjs

Öppna http://127.0.0.1:8765 i Chrome. Servern lyssnar på den här datorn. Stoppa servern med Ctrl+C.

- **Videoklipp** öppnar en lokal videofil. Om filen filmar en fysisk skärm, kryssa i **Bilden kommer från en filmad fysisk skärm**.
- **Kamera eller skärm → Starta kamera** startar den valda Windows-kameran. Telefonens bakre kamera kan användas om Windows redan ser den, exempelvis via en stödd USB-webbkamera eller en befintlig virtuell kamera. Se [Googles information om USB-webbkamera](https://support.google.com/pixelcamera/answer/14274129).
- **Välj fönster eller bildskärm** öppnar webbläsarens delningsdialog. Välj ett fönster eller en bildskärm med matchbilden. Appen fångar den bild som visas på datorn. Ljud är avstängt.
- Ladda ned loggen innan du stoppar eller byter källa. Det avslutar den aktuella sessionen och rensar dess logg från vyn.

## Kalibrera och läsa av

Klicka matchytans fyra hörn medurs från uppe till vänster. Om hela skrivbordet eller ett fönster delas, klicka på själva matchytans hörn. Under **Champions dubbelmatch** visas HP för upp till fyra positioner. För andra layouter finns **Manuellt HP-område**.

En kamera som filmar en skärm behöver hela skärmen i bild. När appen kan bekräfta ett kvalitetsfel visas ett råd om avstånd, vinkel, stabilitet, fokus eller ett starkt ljust område. Fel måste kvarstå över flera bildrutor för att en varning ska visas. Osäkra rutor blockeras direkt. Vid en dold HP-panel visas okänt HP och den tidigare loggen finns kvar.

Siffrorna på bekräftade paneler läses lokalt. Stapelns längd ger ett bredare intervall när siffrorna är svåra att läsa. **Ladda ned diagnostik** sparar metoden och eventuella felorsaker separat från observationsloggen.

## Verifiering från terminalen

    node --test .\tests\*.test.mjs
    node .\examples\replay-pelipper.mjs
    node .\scan-hp.mjs <ffmpeg.exe> <video.mp4> <utdata-prefix>

Terminalkommandot förutsätter att videon visar hela den raka matchytan utan marginaler. Det skapar en JSONL-logg och en separat JSONL-fil med diagnostik. För sneda klipp används webbappens fyrhörnskalibrering.

## Läs drag, byten och föremål från inspelad match

Kör från projektmappen. Ange sökvägen till FFmpeg och videon. Använd ett nytt prefix för varje körning.

    node .\scan-events.mjs <ffmpeg.exe> <video.mp4> <utdata-prefix>

Rapporten `*-observationer.jsonl` innehåller drag som spelet annonserar, Pokémon som skickas ut eller tas tillbaka och namngivna föremål som aktiveras eller visas i matchtexten. Diagnostikfilen innehåller OCR-text och status för varje provruta. Postens mediatid anger när texten har bekräftats i flera rutor. En okänd ruta säger ingenting om vad som hände.

Avläsningen använder Windows inbyggda OCR lokalt och väljer ett installerat engelskt OCR-språk framför datorns standardspråk. Den söker efter engelska matchmeddelanden i klipp där hela den raka spelytan fyller bilden. Namn återges från texten och kan innehålla OCR-fel. Matchens tur och Pokémonens slot lämnas okända. Funktionen körs från terminalen på inspelade klipp.


För en inspelning av en fysisk skärm kan terminalen använda läget för filmad bild efter fyrhörnsupprätning. Ge båda kommandona den upprätade inspelningen och behåll dess tidslinje. Använd svart bild för intervall där hörnen faktiskt saknas.

    node .\scan-hp.mjs <ffmpeg.exe> <upprätad-video.mp4> <hp-prefix> --filmed
    node .\scan-events.mjs <ffmpeg.exe> <upprätad-video.mp4> <händelse-prefix> --filmed

Filmläget söker efter en sammanhängande färgremsa under HP-panelen. Matchtexten läses med en kontrastanpassning för filmad skärm. Analysen går från sex upp till 24 provbilder per sekund när bildens textområde innehåller textliknande kanter. Drag, föremål och uttryckligen visade förmågor kontrolleras mot lokala ordlistor från Pokémon Showdown. En ungefärlig träff kräver en tydlig kandidat och stöd från minst tre olika provbilder. Exporten behåller OCR-raden i detail, och rättat namn får dessutom ocrCorrection med den avlästa texten och antalet ändringar. En visad förmåga kan exporteras med okänd aktör. Aktörens namn måste kunna läsas i flera bildrutor. Vid osäkert namn sparas draget med okänd aktör. Förhandsvisningen av ett lags hållna föremål ingår ännu inte i matchtextavläsningen.
Det kompletterande kontrastläget kan läsa andra bildrutor bättre. Kör spåren på exakt samma videofil och kombinera deras loggar med:

    node .\scan-events.mjs <ffmpeg.exe> <upprätad-video.mp4> <kontrast-prefix> --filmed-contrast
    node .\reconcile-events.mjs <kontrast-prefix> <händelse-prefix> <kombinerade-händelser.jsonl>

Kantläget ger ett extra OCR-spår för text mot en ljus spelbild. Det smala läget läser enbart drag och använder närliggande bildrutor för att minska brus. Observationen tidsstämplas när även den sista bildrutan i det filtret är tillgänglig.

    node .\scan-events.mjs <ffmpeg.exe> <upprätad-video.mp4> <kant-prefix> --filmed-edges
    node .\scan-events.mjs <ffmpeg.exe> <upprätad-video.mp4> <smalt-prefix> --filmed-narrow
    node .\reconcile-events.mjs <kontrast-prefix> <händelse-prefix> <kombinerade-händelser.jsonl> <kant-prefix> <smalt-prefix>

Kombinationen kräver två separata bildrutor i samma OCR-spår för att fylla i ett tidigare okänt aktörsnamn. Den flyttar observationens mediatid framåt om namnet bekräftades efter draget.


För korta matchtexter och brusiga bytesmeddelanden kan du lägga till två OCR-spår som bidrar med bildbevis. De körs på samma upprätade klipp som huvudspåren.

    node .\scan-events.mjs <ffmpeg.exe> <upprätad-video.mp4> <bytes-prefix> --filmed-switch-evidence
    node .\scan-events.mjs <ffmpeg.exe> <upprätad-video.mp4> <ord-prefix> --filmed-word-evidence
    node .\reconcile-events.mjs <kontrast-prefix> <händelse-prefix> <kombinerade-händelser.jsonl> <kant-prefix> <smalt-prefix> <bytes-prefix> <ord-prefix>

Ett kort drag kan bekräftas när två bildrutor från olika OCR-spår pekar på samma drag. En av rutorna måste visa hela dragnamnet och en måste visa ordet used. Vid ett svårt byte söker avläsaren flera bildrutor med samma namn. Ett felläst namn vid återkallning kan stödjas av tidigare matchtext i samma klipp. Om två namn fortfarande är möjliga lämnas namnet okänt.


Svår vit stridstext på mättad bakgrund kan behöva två kompletterande färgfilter. Båda analyserar samma klipp. Lägg deras prefix sist i kombineringskommandot.

    node .\scan-events.mjs <ffmpeg.exe> <upprätad-video.mp4> <färg-prefix-1> --filmed-chroma-loose
    node .\scan-events.mjs <ffmpeg.exe> <upprätad-video.mp4> <färg-prefix-2> --filmed-chroma-strict

Färgfiltren kräver det exakta dragnamnet i två bildrutor och ordet used tillsammans med ett entydigt dragnamn i ett annat OCR-spår. Mediatiden blir tidpunkten för den sista bekräftande rutan. Ett ensamt ord som Power räcker inte.

Automatiska terminalrader har okänd tur. Webbsidan tar emot ett manuellt turnummer. Avläsaren exporterar HP för båda egna positionerna och kan tidsstämpla utförda drag och byten. Den saknar automatisk avläsning av dragmenyns öppning och stängning, valbara drag, aktiv väljande position och tillåtna eller markerade mål.


## Kontrakt för dragmotorns import

Formatet är **champions-observation/1**. Se schema/observation-v1.schema.json och examples/pelipper-decision-v1.jsonl. Källan är file, camera, display eller manual. observedAt anger när posten registrerades i UTC. mediaTimeSeconds anger positionen i källan. Vid filreplay skickas båda beslutsgränserna till replayForDecision, samt matchId eller sourceLabel för att välja rätt källa. observedAt kan vara gemensam för en batch och får därför aldrig ensam bestämma vilka rader som föregår ett videobeslut.

Match-ID och verifierad identitet kan anges i matchId och observation.subject. Automatisk HP-avläsning verifierar panelpositionen men identifierar i den här versionen ingen Pokémon eller tur. Positionerna är hp_player_1, hp_player_2, hp_opponent_1 och hp_opponent_2. En saknad, skymd eller oläsbar panel markeras som unknown. En stabil synlig grå panel kan ge 0 % om siffran går att läsa.

Pelipper-exemplet visar en läsbar Drizzle-aktivering och en missad bild med okänd aktivering. Körkommandot använder samma beslutsgräns för båda varianterna och lämnar ute både testfacit och senare mediatid. En missad bildruta ska inte användas som bevis för att Drizzle uteblev.
