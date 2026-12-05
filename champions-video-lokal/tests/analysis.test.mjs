import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inspectHpPixels, createStabilityTracker } from "../src/hp-analysis.mjs";
import { replayForDecision } from "../src/replay-adapter.mjs";

function bar(fill, mode = "clear") {
  const width = 100, height = 16, pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    let color = x < width * fill ? [55,205,103] : [45,54,48];
    if (mode === "occluded" && x > 34 && x < 66) color = [142,136,124];
    if (mode === "glare" && x > 35 && x < 65) color = [245,249,246];
    if (mode === "blur" && x > 37 && x < 64) color = [137,151,140];
    const i = (y * width + x) * 4;
    pixels[i] = color[0]; pixels[i+1] = color[1]; pixels[i+2] = color[2]; pixels[i+3] = 255;
  }
  return inspectHpPixels(pixels, width, height);
}
test("HP-pixelandel ger ett intervall", () => {
  const result = bar(.62);
  assert.equal(result.status, "observed");
  assert.ok(result.percent >= 59 && result.percent <= 65);
  assert.ok(result.min <= result.percent && result.max >= result.percent);
});
test("stabilitet kräver tre liknande rutor", () => {
  const tracker = createStabilityTracker(), result = bar(.62);
  assert.equal(tracker.update(result).stable, false);
  tracker.update(result);
  assert.equal(tracker.update(result).stable, true);
});
test("reflektion, oskärpa och skymning ger okänt", () => {
  for (const mode of ["glare", "blur", "occluded"]) assert.equal(bar(.62, mode).status, "unknown", mode);
});
test("framtida poster och testfacit hålls borta från beslutet", () => {
  const records = [
    { contractVersion:"champions-observation/1", kind:"screen_observation", observedAt:"2026-12-05T10:00:00Z", provenance:{role:"input"} },
    { contractVersion:"champions-observation/1", kind:"match_event", observedAt:"2026-12-05T10:00:01Z", provenance:{role:"input"} },
    { contractVersion:"champions-observation/1", kind:"match_event", observedAt:"2026-12-05T10:00:02Z", provenance:{role:"input"} },
    { contractVersion:"champions-observation/1", kind:"match_event", observedAt:"2026-12-05T10:00:00Z", provenance:{role:"test_oracle"} }
  ];
  assert.deepEqual(replayForDecision(records,"2026-12-05T10:00:01Z"),records.slice(0,2));
});
test("Pelipper har synlig och missad variant vid samma beslutsgräns", () => {
  const rows = readFileSync(new URL("../examples/pelipper-decision-v1.jsonl", import.meta.url), "utf8").trim().split(/\r?\n/).map(JSON.parse);
  const cutoff = "2026-12-05T11:00:00.500Z";
  const clear = replayForDecision(rows.filter((row) => row.provenance.variant === "clear" || row.provenance.role === "test_oracle"), cutoff);
  const missed = replayForDecision(rows.filter((row) => row.provenance.variant === "missed" || row.provenance.role === "test_oracle"), cutoff);
  assert.equal(clear.length, 1); assert.equal(clear[0].observation.status, "observed");
  assert.equal(missed.length, 1); assert.equal(missed[0].observation.status, "unknown");
  assert.equal(missed[0].coverage.frame, "missed");
  assert.equal(missed[0].observation.reason, "missed_callbacks_at_entry");
});
