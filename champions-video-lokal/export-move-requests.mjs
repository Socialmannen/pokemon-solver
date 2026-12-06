import { readFile, writeFile } from "node:fs/promises";
import { createDecisionRequestExporter } from "./src/decision-request.mjs";

const [input,prefix] = process.argv.slice(2);
if (!input || !prefix) throw new Error("node export-move-requests.mjs <paneler.jsonl> <utdata-prefix>");
const exporter = createDecisionRequestExporter();
const rows = [], contexts = [], reasons = new Map();
const lines = (await readFile(input,"utf8")).split(/\r?\n/u).filter(line=>line.trim());
for (const line of lines) {
  const result = exporter.update(JSON.parse(line));
  rows.push(...result.rows);
  if (result.context) contexts.push(result.context);
  if (result.reason) reasons.set(result.reason,1+(reasons.get(result.reason) ?? 0));
}
const write = (suffix,data) => writeFile(prefix+suffix,data.map(row=>JSON.stringify(row)+"\n").join(""),{flag:"wx"});
await write("-observationer.jsonl",rows);
await write("-beslut.jsonl",contexts);
console.log(JSON.stringify({ input:lines.length,rows:rows.length,requests:contexts.length,reasons:Object.fromEntries(reasons) }));
