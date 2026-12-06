import { once } from "node:events";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import { inspectChampionsHp, createHpConfirmation, hpSlots } from "./src/champions-hp.mjs";

const [decoder, video, prefix, option] = process.argv.slice(2);
const filmed = option === "--filmed";
if (!decoder || !video || !prefix || (option && !filmed)) {
  console.error("node scan-hp.mjs <ffmpeg.exe> <video> <utdata-prefix> [--filmed]");
  process.exit(2);
}
const width = 852, rate = 30, band = filmed ? 100 : 80;
const frame = Buffer.alloc(width * band * 2 * 4);
const child = spawn(decoder, [
  "-v", "error", "-xerror", "-i", video,
  "-filter_complex", `[0:v]fps=30,scale=852:480,split[t][b];[t]crop=852:${band}:0:0[top];[b]crop=852:${band}:0:${480-band}[bottom];[top][bottom]vstack=inputs=2`,
  "-an", "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1"
], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
const finished = once(child, "close");
const confirmations = hpSlots.map(() => createHpConfirmation());
const diagnostics = [], observations = [], last = [];
let frameIndex = 0, bytes = 0;
const started = new Date().toISOString();
const readPixel = (x, y) => {
  if (x < 0 || x >= width || y < 0 || (y >= band && y < 480 - band) || y >= 480) return [0,0,0];
  const start = ((y < band ? y : y - (480 - 2 * band)) * width + x) * 4;
  return frame.subarray(start, start + 3);
};

function processFrame() {
  const mediaTimeSeconds = frameIndex / rate;
  hpSlots.forEach((region, index) => {
    const result = confirmations[index].update(inspectChampionsHp(readPixel, index, filmed), mediaTimeSeconds, filmed);
    diagnostics.push(JSON.stringify({ frame: frameIndex, mediaTimeSeconds, region, ...result }));
    const readable = result.stable;
    const reason = result.reason ?? "unstable_frame";
    const key = readable ? result.min + ":" + result.max : reason;
    if (last[index] === key) return;
    last[index] = key;
    observations.push(JSON.stringify({
      contractVersion: "champions-observation/1", kind: "screen_observation", id: randomUUID(),
      observedAt: started, source: { type: "file", label: basename(video) },
      mediaTimeSeconds, turn: { status:"unknown" }, confidence: readable ? result.confidence : 0,
      coverage: { frame: readable ? "clear" : "partial", regions: { [region]: readable ? "observed" : "unknown" } },
      observation: readable
        ? { region, status: "observed", hpPercent: { min: result.min, max: result.max }, stable: true }
        : { region, status: "unknown", reason },
      provenance: { role:"input", fixture:false }
    }));
  });
  frameIndex++;
}

for await (const chunk of child.stdout) {
  let index = 0;
  while (index < chunk.length) {
    const copied = chunk.copy(frame, bytes, index);
    bytes += copied;
    index += copied;
    if (bytes === frame.length) { processFrame(); bytes = 0; }
  }
}
const [code] = await finished;
if (code || bytes || !frameIndex) throw new Error("Avkodningen slutfördes inte");
writeFileSync(prefix + "-diagnostik.jsonl", diagnostics.join("\n") + "\n", { flag: "wx" });
writeFileSync(prefix + "-observationer.jsonl", observations.join("\n") + "\n", { flag: "wx" });
console.log(JSON.stringify({ frameIndex, fps: rate, lastMediaTimeSeconds: (frameIndex - 1) / rate, rows: diagnostics.length, observations: observations.length }));
