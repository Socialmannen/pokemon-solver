import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { replayForDecision } from "../src/replay-adapter.mjs";

const rows = readFileSync(new URL("./pelipper-decision-v1.jsonl", import.meta.url), "utf8")
  .trim().split(/\r?\n/).map(JSON.parse);
const decisionAt = "2026-12-05T11:00:00.500Z";
const mediaTimeSeconds = 12.1;
for (const variant of ["clear", "missed"]) {
  const candidateRows = rows.filter(row => row.provenance.variant === variant || !row.provenance.variant);
  const input = replayForDecision(candidateRows, decisionAt, { mediaTimeSeconds, matchId: "pelipper-demo" });
  assert.equal(input.length, 1);
  assert.equal(input[0].observation.status, variant === "clear" ? "observed" : "unknown");
  console.log(JSON.stringify({ variant, decisionAt, mediaTimeSeconds, input }));
}
