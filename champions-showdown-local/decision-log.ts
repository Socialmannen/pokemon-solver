import { appendFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { settingsFile } from './server-settings';

type Entry = {
  event: string;
  turn: number;
  phase: string;
  reason: 'unsupported-event' | 'simulation-unmatched' | 'simulation-budget';
};
const recent = new Set<string>();
let writes = Promise.resolve();

export function logDecision(room: string, entry: Entry) {
  const key = JSON.stringify([room, entry]);
  if (recent.has(key)) return;
  if (recent.size >= 128) recent.delete(recent.values().next().value!);
  recent.add(key);
  const path = process.env.CHAMPIONS_DECISION_LOG ?? join(dirname(settingsFile()), 'decisions.jsonl');
  const line = JSON.stringify({ ...entry, at: new Date().toISOString() }) + '\n';
  writes = writes.then(async () => {
    await mkdir(dirname(path), { recursive: true });
    const file = await stat(path).catch(() => undefined);
    if ((file?.size ?? 0) + Buffer.byteLength(line) > 128 * 1024) await writeFile(path, line);
    else await appendFile(path, line);
  }).catch(() => { /* Diagnostic storage must not block a live decision. */ });
}
