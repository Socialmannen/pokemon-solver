import { recommend, restoreCheckpoint, saveCheckpoint, type Model, type PortableCheckpoint } from './coach';
import { damageHypotheses } from './damage-hypotheses';
import { readObservation } from './extension/protocol.mjs';
import { preliminaryMoves } from './preliminary';
import type { NeuralAdvice } from './neural-advice';

type Advice = (ReturnType<typeof recommend> | NonNullable<ReturnType<typeof preliminaryMoves>>) &
  { hypothesisSource?: 'damage-adjusted'; analysisOnly?: true; unknownEvent?: { kind: string; turn: number } };
export type TrainingJob = { model: Model; observation: unknown; expected: Parameters<typeof recommend>[2]; adjustDamage: boolean;
  firstPassMs?: number; neural?: NeuralAdvice; probability?: boolean; cached?: PortableCheckpoint; probabilityBudgetMs?: number };
export type TrainingStatus = {
  stage: 'reconstructing' | 'simulating' | 'weighing' | 'adjusting';
  depth?: number;
  completed?: number;
  total?: number;
  attempts?: number;
  etaMs?: number;
  budgetRemainingMs?: number;
};
export type TrainingUpdate =
  | { type: 'progress' | 'done'; report: Advice; checkpoint?: PortableCheckpoint }
  | { type: 'status'; status: TrainingStatus };
const worker = self as unknown as {
  onmessage: (event: MessageEvent<TrainingJob>) => void;
  postMessage: (message: TrainingUpdate) => void;
};

worker.onmessage = ({ data: { model, observation, expected, adjustDamage, neural, probability, cached, probabilityBudgetMs, firstPassMs = 5_000 } }) => {
  const started = performance.now();
  const state = readObservation(observation, expected);
  const fallback = (reason: string) => {
    if (neural) return null;
    try { return preliminaryMoves(model.own, state, reason); } catch { return null; }
  };
  const send = (type: 'progress' | 'done', report: Advice, checkpoint?: PortableCheckpoint) =>
    worker.postMessage({ type, report, checkpoint });
  const sendStatus = (status: TrainingStatus) => worker.postMessage({ type: 'status', status });
  const analyze = (candidate: Model, reconstructionMs: number, searchMs: number) => {
    sendStatus({ stage: 'reconstructing' });
    try {
      return recommend(candidate, observation, expected, undefined, {
        reconstructionMs, searchMs, allowPartialReconstruction: !neural, keepProgress: true, neural,
        onSearch: ({ depth, completed, total, elapsedMs }) => {
          const estimate = completed > 0 && elapsedMs >= 500 ? elapsedMs * (total - completed) / completed : undefined;
          const etaMs = estimate !== undefined && elapsedMs + estimate <= searchMs ? estimate : undefined;
          sendStatus({ stage: 'simulating', depth, completed, total, etaMs });
        },
      });
    } catch (error) {
      return { status: 'unmatched' as const, reason: neural && error instanceof Error ? error.message : 'Simuleringen kunde inte läsa den här positionen', cutoff: state.cutoff };
    }
  };
  const finish = (report: ReturnType<typeof analyze>) => {
    const preliminary = report.status === 'complete' ? null : fallback(report.reason ?? 'Inget simulerat råd');
    send('done', preliminary ? { ...preliminary, unknownEvent: 'unknownEvent' in report ? report.unknownEvent : undefined } : report);
  };
  if (probability && neural) {
    const budgetMs = probabilityBudgetMs ?? (state.request?.mode === 'teampreview' ? 120_000 : 30_000);
    const analysisOnly = true as const;
    const timeLeft = () => Math.max(0, budgetMs - (performance.now() - started));
    sendStatus({ stage: 'reconstructing', budgetRemainingMs: timeLeft() });
    try {
      send('progress', { status: 'incomplete', reason: 'Verifierar matchläget för sannolikhetsanalysen.',
        cutoff: state.cutoff, analysisOnly });
      const checkpoint = restoreCheckpoint(model, cached);
      const result = recommend(model, observation, expected, checkpoint, {
        reconstructionMs: budgetMs, allowPartialReconstruction: false, neural,
        probability: { budgetMs, onReady: () => {
          sendStatus({ stage: 'weighing', attempts: 0, budgetRemainingMs: timeLeft() });
          send('progress', {
            status: 'incomplete', reason: 'Matchläget är återskapat. Väger Showdown-utfall.',
            cutoff: state.cutoff, analysisOnly,
          }, checkpoint.latest?.requestId === state.cutoff.requestId ? saveCheckpoint(checkpoint) : undefined);
        },
        onProgress: (progress, cutoff) => {
          sendStatus({ stage: 'weighing', attempts: progress.attempts, budgetRemainingMs: timeLeft() });
          send('progress', { status: 'incomplete', reason: 'Väger återstående Showdown-utfall.',
            cutoff, probability: progress, analysisOnly });
        } },
      });
      send('done', { ...result, status: result.status === 'complete' ? 'analysis' : result.status, analysisOnly });
    } catch (error) {
      send('done', { status: 'unmatched', reason: error instanceof Error ? error.message :
        'Sannolikhetsanalysen kunde inte slutföras.', cutoff: state.cutoff, analysisOnly });
    }
    return;
  }
  const provisional = state.request?.mode === 'teampreview' ? null : fallback('');
  if (provisional) send('progress', provisional);

  const canAdjustDamage = adjustDamage && (state.request?.mode === 'move' || state.request?.mode === 'switch');
  const first = analyze(model, firstPassMs, 2_000);
  const needsMore = first.status === 'incomplete' ||
    ('reconstructionPartial' in first && first.reconstructionPartial) ||
    ('searchPartial' in first && first.searchPartial);
  if (!needsMore && (first.status === 'complete' || !canAdjustDamage)) {
    finish(first);
    return;
  }
  if (first.status === 'complete') send('progress', first);
  else if (!provisional && needsMore) send('progress', { status: 'incomplete', cutoff: state.cutoff,
    reason: 'Verifierar fortfarande matchförloppet.' });
  // The simulator requires a finite time value; the node budget ends the
  // extended search, and the worker is cancellable from the panel.
  const searchUntilNodeLimit = Number.MAX_SAFE_INTEGER;
  const continued = needsMore ? analyze(model, Infinity, searchUntilNodeLimit) : first;
  if (continued.status === 'complete') {
    send('done', continued);
    return;
  }
  if (canAdjustDamage && continued.status === 'unmatched') {
    sendStatus({ stage: 'adjusting' });
    const alternative = damageHypotheses(model, state);
    if (alternative) {
      const adapted = analyze(alternative, Infinity, searchUntilNodeLimit);
      if (adapted.status === 'complete') {
        send('done', { ...adapted, hypothesisSource: 'damage-adjusted' });
        return;
      }
    }
  }
  finish(first.status === 'complete' ? first : continued);
};
