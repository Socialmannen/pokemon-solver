import { readFile, writeFile } from "node:fs/promises";
import { reconcileBattleTracks } from "./src/reconcile-battle.mjs";

const [primary, supplemental, output, ...extra] = process.argv.slice(2);
if (!primary || !supplemental || !output) {
  console.error("node reconcile-events.mjs <kontrastprefix> <tätt-prefix> <utdata.jsonl> [extra OCR-prefix ...]");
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
const [a, b, catalog, ...additional] = await Promise.all([
  readTrack(primary), readTrack(supplemental), readFile(new URL("./src/ocr-catalog.json", import.meta.url),"utf8"), ...extra.map(readTrack)
]);
const rows = reconcileBattleTracks(a,b,JSON.parse(catalog), ...additional);
await writeFile(output, rows.map(row=>JSON.stringify(row)+"\n").join(""), {flag:"wx"});
console.log(JSON.stringify({ observationer:rows.length, dragMedAktör:rows.filter(row=>row.event.move&&row.event.actor).length }));
