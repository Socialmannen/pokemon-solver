import { readFile, writeFile } from "node:fs/promises";
import { reconcileBattleTracks } from "./src/reconcile-battle.mjs";

const [primary, supplemental, output] = process.argv.slice(2);
if (!primary || !supplemental || !output) {
  console.error("node reconcile-events.mjs <kontrastprefix> <tätt-prefix> <utdata.jsonl>");
  process.exit(2);
}
async function jsonl(file) {
  const data = (await readFile(file,"utf8")).trim();
  return data ? data.split(/\r?\n/).map(JSON.parse) : [];
}
async function readTrack(prefix) {
  const [observations, diagnostics] = await Promise.all([
    jsonl(prefix + "-observationer.jsonl"), jsonl(prefix + "-diagnostik.jsonl")
  ]);
  return { observations, diagnostics };
}
const [a, b, catalog] = await Promise.all([
  readTrack(primary), readTrack(supplemental), readFile(new URL("./src/ocr-catalog.json", import.meta.url),"utf8")
]);
const rows = reconcileBattleTracks(a,b,JSON.parse(catalog).species);
await writeFile(output, rows.map(row=>JSON.stringify(row)+"\n").join(""), {flag:"wx"});
console.log(JSON.stringify({ observationer:rows.length, dragMedAktör:rows.filter(row=>row.event.move&&row.event.actor).length }));
