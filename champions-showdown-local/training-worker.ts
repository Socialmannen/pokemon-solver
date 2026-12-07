import { recommend, type Model } from './coach';
import { damageHypotheses } from './damage-hypotheses';
import { readObservation } from './extension/protocol.mjs';
import { preliminaryMoves } from './preliminary';

type Advice = (ReturnType<typeof recommend> | NonNullable<ReturnType<typeof preliminaryMoves>>) &
  { hypothesisSource?: 'damage-adjusted' };
export type TrainingJob = { model: Model; observation: unknown; expected: Parameters<typeof recommend>[2]; adjustDamage: boolean;
  firstPassMs?: number };
export type TrainingUpdate = { type: 'progress' | 'done'; report: Advice };
const worker = self as unknown as {
  onmessage: (event: MessageEvent<TrainingJob>) => void;
  postMessage: (message: TrainingUpdate) => void;
};

worker.onmessage = ({ data: { model, observation, expected, adjustDamage, firstPassMs = 5_000 } }) => {
  const state = readObservation(observation, expected);
  const fallback = (reason: string) => {
    try { return preliminaryMoves(model.own, state, reason); } catch { return null; }
  };
  const send = (type: TrainingUpdate['type'], report: Advice) => worker.postMessage({ type, report });
  const analyze = (candidate: Model, reconstructionMs: number, searchMs: number) => {
    try {
      return recommend(candidate, observation, expected, undefined, {
        reconstructionMs, searchMs, allowPartialReconstruction: true, keepProgress: true,
      });
    } catch {
      return { status: 'unmatched' as const, reason: 'Simuleringen kunde inte läsa den här positionen', cutoff: state.cutoff };
    }
  };
  const finish = (report: ReturnType<typeof analyze>) => {
    const preliminary = report.status === 'complete' ? null : fallback(report.reason ?? 'Inget simulerat råd');
    send('done', preliminary ? { ...preliminary, unknownEvent: 'unknownEvent' in report ? report.unknownEvent : undefined } : report);
  };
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
  else if (!provisional && needsMore) send('progress', { ...first, reason: 'Verifierar fortfarande matchförloppet.' });
  // The simulator requires a finite time value; the node budget ends the
  // extended search, and the worker is cancellable from the panel.
  const searchUntilNodeLimit = Number.MAX_SAFE_INTEGER;
  const continued = needsMore ? analyze(model, Infinity, searchUntilNodeLimit) : first;
  if (continued.status === 'complete') {
    send('done', continued);
    return;
  }
  if (canAdjustDamage && continued.status === 'unmatched') {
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
