import { loadSmogonPriors, type SmogonPriors } from '../src/smogon-priors';
import { makeTrainingPool, type Entry } from './training-pool';

export function smogonTeamPool(smogon: SmogonPriors) {
  const digest = Bun.CryptoHasher.hash('sha256', JSON.stringify(smogon), 'hex');
  return {
    id: 'smogon-affinity-v1-' + digest,
    pool: makeTrainingPool([], smogon.opponentSets.map(set => ({ ...set, usage: 1, setWeight: set.weight })),
      smogon.usage, smogon.teammates),
  };
}

export async function testTeamPool(priors: Entry[]) {
  const smogon = await loadSmogonPriors();
  return smogon ? { ...smogonTeamPool(smogon), smogon } : { id: 'legacy', pool: makeTrainingPool(priors), smogon };
}
