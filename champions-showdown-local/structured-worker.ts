import { eliteEncoder } from '../champions-coach/src/elite-observation';
import type { SmogonSet } from '../champions-coach/src/smogon-priors';
import { recommend, restoreCheckpoint, saveCheckpoint, type Model, type PortableCheckpoint } from './coach';
import { neutralChoices } from './neural-advice';

export type Job = { model: Model; observation: unknown; expected: Parameters<typeof recommend>[2]; priors: SmogonSet[]; cached?: PortableCheckpoint };
const worker = self as unknown as { onmessage: (event: MessageEvent<Job>) => void; postMessage: (data: unknown) => void };

worker.onmessage = ({ data: { model, observation, expected, priors, cached } }) => {
  try {
    const encode = eliteEncoder(priors);
    const checkpoint = restoreCheckpoint(model, cached);
    let prepared;
    const failure = recommend(model, observation, expected, checkpoint, {
      reconstructionMs: 12_000, allowPartialReconstruction: false,
      prepare(candidates) {
        const choices = candidates.map(({ battle }) =>
          new Map(neutralChoices(battle, model.side).map(choice => [choice.protocol, choice])));
        const legal = [...choices[0]!.values()].filter(choice => choice.protocol &&
          choices.every(menu => menu.has(choice.protocol)));
        const protocols = legal.map(choice => choice.protocol);
        if (!protocols.length) return;
        prepared = { phase: candidates[0]!.battle[model.side].requestState, choices: legal,
          rows: candidates.map(({ battle, hypothesis }) => ({ position: encode(battle, model.side, protocols), weight: hypothesis.weight })) };
      },
    });
    worker.postMessage(prepared ? { ...prepared, cutoff: failure.cutoff, checkpoint: saveCheckpoint(checkpoint) } : { failure });
  } catch (error) {
    worker.postMessage({ failure: { status: 'unmatched', reason: error instanceof Error ? error.message : String(error) } });
  }
};
