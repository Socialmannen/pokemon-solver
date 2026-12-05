import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createBattleLogReader } from "./src/battle-log.mjs";
import { denseBattleRate, selectBattleSamples, sampleSelectExpression } from "./src/battle-sampling.mjs";

const [decoder, video, prefix, option] = process.argv.slice(2);
const dense = option === "--filmed";
const contrast = option === "--filmed-contrast";
const filmed = dense || contrast;
if (!decoder || !video || !prefix || (option && !filmed)) {
  console.error("node scan-events.mjs <ffmpeg.exe> <video.mp4> <utdata-prefix> [--filmed|--filmed-contrast]");
  process.exit(2);
}

const rate = dense ? denseBattleRate : contrast ? 10 : 5;
const filter = dense
  ? "crop=670:64:96:338,format=gbrp,extractplanes=r,scale=2010:192:flags=lanczos,unsharp=5:5:1.3,lut=y='clip((val-90)*3,0,255)'"
  : contrast
    ? "crop=650:74:105:326,format=gray,scale=1950:222:flags=lanczos,unsharp=5:5:1.4,split[a][b];[b]lut=y='clip((val-125)*5,0,255)'[contrast];[a][contrast]vstack=2"
    : "crop=680:62:86:347,scale=1360:124:flags=bicubic,format=gray,lut=y='clip((val-165)*5,0,255)'";
const folder = await mkdtemp(join(tmpdir(), "champions-battle-log-"));
const source = { type: "file", label: basename(video) };
const catalog = filmed ? JSON.parse(await readFile(new URL("./src/ocr-catalog.json", import.meta.url), "utf8")) : undefined;
const reader = createBattleLogReader(filmed, catalog);
const observedAt = new Date().toISOString();
const observations = [];
const diagnostics = [];
let frameIndex = 0;
let recognizer;
try {
  const baseFilters = "fps=fps=" + rate + ":start_time=0:round=up,scale=852:480";
  const inputArgs = ["-v", "error", "-xerror", "-i", resolve(video)];
  let selected;
  let filterArgs;
  if (dense) {
    const { stdout } = await promisify(execFile)(decoder, [
      ...inputArgs, "-map", "0:v:0", "-vf", baseFilters + ",crop=670:74:96:326,scale=336:37:flags=area,format=gray",
      "-an", "-f", "rawvideo", "pipe:1"
    ], { encoding: "buffer", maxBuffer: 512 * 1024 * 1024, windowsHide: true });
    selected = selectBattleSamples(stdout);
    const graph = "[0:v:0]" + baseFilters + ",select='" + sampleSelectExpression(selected) + "'," + filter + "[ocr]";
    const graphFile = join(folder, "ocr.ffgraph");
    await writeFile(graphFile, graph);
    filterArgs = ["-filter_complex_script", graphFile, "-map", "[ocr]", "-fps_mode", "passthrough"];
  } else {
    filterArgs = ["-map", "0:v:0", "-vf", baseFilters + "," + filter];
  }
  const ffmpeg = spawn(decoder, [
    ...inputArgs, ...filterArgs, "-an", join(folder, "frame-%08d.png")
  ], { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  const [decodeStatus] = await once(ffmpeg, "close");
  if (decodeStatus !== 0) throw new Error("Avkodningen slutfördes inte.");

  const script = await readFile(new URL("./ocr-battle-log.ps1", import.meta.url), "utf8");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  recognizer = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    env: { ...process.env, CHAMPIONS_OCR_FRAMES: folder },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true
  });
  const exited = once(recognizer, "close");
  // Await the rejection when the process finishes, even if it fails before stdout closes.
  exited.catch(() => {});
  let stderr = "";
  recognizer.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  let language;
  for await (const line of createInterface({ input: recognizer.stdout, crlfDelay: Infinity })) {
    const row = JSON.parse(line);
    if (row.language) { language = row.language; continue; }

    const expected = "frame-" + String(frameIndex + 1).padStart(8, "0");
    if (row.frame !== expected) throw new Error("OCR-rutorna saknas eller är i fel ordning.");
    const mediaTimeSeconds = (selected ? selected[frameIndex] : frameIndex) / rate;
    frameIndex++;
    const { events, status } = reader.update(row.lines, mediaTimeSeconds);
    diagnostics.push({ mediaTimeSeconds, status, lines: row.lines });
    for (const event of events) {
      observations.push({
        contractVersion: "champions-observation/1", kind: "match_event", id: randomUUID(),
        observedAt, source, mediaTimeSeconds, turn: { status: "unknown" }, confidence: filmed ? (event.actor ? 0.8 : 0.65) : 0.85,
        coverage: { frame: "partial", regions: { battle_log: "observed" } },
        event, provenance: { role: "input", fixture: false }
      });
    }
  }
  const [ocrStatus] = await exited;
  if (ocrStatus !== 0 || !frameIndex || (selected && selected.length !== frameIndex)) throw new Error("Windows OCR slutfördes inte. " + stderr.trim());

  const jsonl = rows => rows.map(row => JSON.stringify(row) + "\n").join("");
  await writeFile(prefix + "-diagnostik.jsonl", jsonl(diagnostics), { flag: "wx" });
  await writeFile(prefix + "-observationer.jsonl", jsonl(observations), { flag: "wx" });
  const counts = Object.groupBy(observations, row => row.event.name);
  console.log(JSON.stringify({
    frames: frameIndex, fps: rate, lastMediaTimeSeconds: (selected ? selected.at(-1) : frameIndex - 1) / rate, language,
    events: Object.fromEntries(Object.entries(counts).map(([name, rows]) => [name, rows.length]))
  }));
} finally {
  if (recognizer && recognizer.exitCode === null) {
    const closed = new Promise(done => recognizer.once("close", done));
    if (recognizer.kill()) await closed;
  }
  await rm(folder, { recursive: true, force: true });
}
