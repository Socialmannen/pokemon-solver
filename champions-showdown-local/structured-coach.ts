import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Scorer } from '../champions-coach/tools/elite-league';
import type { Position } from '../champions-coach/tools/elite-match-worker';
import { eliteSchema } from '../champions-coach/src/elite-observation';
import type { PortableCheckpoint } from './coach';
import type { Job } from './structured-worker';

type Cutoff = { requestId: number; turn: number; through: number };
type Prepared = { phase: string; cutoff: Cutoff; choices: { id: string; protocol: string }[];
  rows: { weight: number; position: Position }[]; checkpoint?: PortableCheckpoint };
type Decision = { cutoff: Cutoff; position: Position; selected: number };
type Match = { expires: number; decisions: Map<string, Decision>; checkpoint?: PortableCheckpoint; model?: Job['model'] };
const ttl = 3 * 60 * 60 * 1000;

export function chooseStructured(logits: number[][], weights: number[]): number {
  if (!logits.length || !logits[0]?.length || logits.length !== weights.length ||
      logits.some(row => row.length !== logits[0]!.length || row.some(value => !Number.isFinite(value))) ||
      weights.some(weight => !Number.isFinite(weight) || weight <= 0)) throw new Error('Invalid policy scores');
  const scores = logits[0]!.map(() => 0);
  logits.forEach((row, i) => {
    const peak = Math.max(...row);
    const exp = row.map(value => Math.exp(value - peak));
    const sum = exp.reduce((a, b) => a + b, 0);
    exp.forEach((value, j) => { scores[j]! += weights[i]! * value / sum; });
  });
  return scores.indexOf(Math.max(...scores));
}

function prepare(job: Job, signal: AbortSignal) {
  return new Promise<Prepared | { failure: { status: string; reason?: string; cutoff?: Cutoff } }>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('./structured-worker.ts', import.meta.url).href);
    const clean = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      worker.terminate();
    };
    const abort = () => { clean(); reject(new Error('Match analysis cancelled')); };
    const timer = setTimeout(abort, 16_000);
    signal.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data }) => { clean(); resolve(data); };
    worker.onerror = abort;
    worker.postMessage(job);
  });
}

export function structuredCoach(run: string, python: string) {
  const matches = new Map<string, Match>();
  let scorer: Scorer | undefined;
  let generation = 0;
  let active = 0;
  const collect = (body: { session?: string; room?: string; side?: string; accepted?: string[]; outcome?: number }) => {
    const key = JSON.stringify([body.session, body.room, body.side]);
    const match = matches.get(key);
    if (!match || match.expires < Date.now() ||
        (body.outcome !== 0 && body.outcome !== 0.5 && body.outcome !== 1) ||
        !Array.isArray(body.accepted) || !body.accepted.length || body.accepted.length > 150) return false;
    const accepted = [...new Set(body.accepted)];
    const decisions = accepted.map(token => match.decisions.get(token));
    if (decisions.some(row => !row) || new Set(decisions.map(row => row!.cutoff.requestId)).size !== decisions.length) return false;
    const directory = join(run, 'priority-matches');
    mkdirSync(directory, { recursive: true });
    const output = join(directory, crypto.randomUUID() + '.json');
    writeFileSync(output + '.partial', JSON.stringify({ schema: eliteSchema, generation, rows:
      decisions.map(row => ({ ...row!.position, selected: row!.selected, y: body.outcome })) }) + '\n', { flag: 'wx' });
    renameSync(output + '.partial', output);
    matches.delete(key);
    return true;
  };
  return {
    collect,
    async close() { await scorer?.close(); },
    advise(job: Job, source: Record<string, string>, session: unknown, signal: AbortSignal) {
      if (typeof session !== 'string' || !/^[0-9a-f-]{36}$/.test(session)) throw new Error('A match session is required');
      if (active >= 4) return new Response(null, { status: 503 });
      const now = Date.now();
      for (const [key, match] of matches) if (match.expires <= now) matches.delete(key);
      const key = JSON.stringify([session, job.model.source.room, job.model.side]);
      const match = matches.get(key) ?? { expires: now + ttl, decisions: new Map<string, Decision>() };
      if (!matches.has(key) && matches.size >= 24) return new Response(null, { status: 503 });
      if (!scorer) {
        const { best } = JSON.parse(readFileSync(join(run, 'state.json'), 'utf8')) as { best: string };
        generation = Number(/^model-(\d+)\.pt$/.exec(basename(best))?.[1] ?? 0);
        if (!existsSync(best)) throw new Error('League checkpoint unavailable');
        scorer = new Scorer(python, best, 'cpu', '1');
      }
      const inference = scorer;
      matches.set(key, match);
      match.expires = now + ttl;
      active++;
      const abort = new AbortController();
      const cancel = () => abort.abort();
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const write = (value: object) => { if (!abort.signal.aborted) controller.enqueue(encoder.encode(JSON.stringify(value) + '\n')); };
          write({ type: 'status', status: { stage: 'reconstructing' } });
          const pulse = setInterval(() => write({ type: 'working' }), 4_000);
          void (async () => {
            try {
              const result = await prepare({ ...job, cached: match.model === job.model ? match.checkpoint : undefined }, abort.signal);
              if ('failure' in result) {
                write({ type: 'done', report: { ...source, ...result.failure } });
                return;
              }
              write({ type: 'status', status: { stage: 'ranking', depth: 0 } });
              const logits = await Promise.all(result.rows.map(row => inference.score(row.position)));
              abort.signal.throwIfAborted();
              const selected = chooseStructured(logits, result.rows.map(row => row.weight));
              const token = crypto.randomUUID();
              if (match.decisions.size >= 300) match.decisions.delete(match.decisions.keys().next().value!);
              match.decisions.set(token, { cutoff: result.cutoff, position: result.rows[0]!.position, selected });
              if (result.checkpoint && (match.model !== job.model || !match.checkpoint ||
                  match.checkpoint.requestId < result.checkpoint.requestId)) {
                match.model = job.model;
                match.checkpoint = result.checkpoint;
              }
              write({ type: 'done', report: { ...source, status: 'complete', phase: result.phase,
                cutoff: result.cutoff, compatible: result.rows.length,
                recommendation: { ...result.choices[selected], label: result.choices[selected]!.id },
                neuralGeneration: generation, structuredPolicy: true, trainingToken: token } });
            } catch {
              write({ type: 'error', error: 'Det strukturerade nätet kunde inte verifiera och ranka matchläget.' });
            } finally {
              clearInterval(pulse);
              signal.removeEventListener('abort', cancel);
              active--;
              try { controller.close(); } catch { /* The client disconnected. */ }
            }
          })();
        },
        cancel,
      });
      return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } });
    },
  };
}
