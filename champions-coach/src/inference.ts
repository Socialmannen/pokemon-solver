import type { Evidence, PokemonSetProfile, SetHypothesis } from './types';

function likelihood(set: PokemonSetProfile, evidence: Evidence): number {
  if (set.species.toLowerCase() !== evidence.species.toLowerCase()) return 1;
  if (evidence.kind === 'move-revealed') {
    if (evidence.method !== 'own') return 1;
    const id = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
    return set.moves.some(move => id(move) === id(evidence.move)) ? 1 : 0;
  }
  if (evidence.kind === 'ability-activated') return set.ability?.toLowerCase() === evidence.ability.toLowerCase() ? 1 : 0;
  if (evidence.kind === 'ability-did-not-activate') {
    if (evidence.coverage !== 'complete' || evidence.context === 'weather-already-active' || evidence.suppressed !== false) return 1;
    return set.ability?.toLowerCase() === evidence.ability.toLowerCase() ? 0 : 1;
  }
  if (evidence.coverage === 'partial') return 1;
  if (set.ability?.toLowerCase() !== evidence.ability.toLowerCase() || set.effectiveSpeed === undefined) return 1;
  const tied = set.effectiveSpeed === evidence.comparedToEffectiveSpeed;
  if (tied) return evidence.speedTieOrderLikelihood ?? 0.5;
  const actsFirst = set.effectiveSpeed > evidence.comparedToEffectiveSpeed;
  return actsFirst === (evidence.relation === 'before') ? 1 : 0;
}

export function updateSetWeights(sets: SetHypothesis[], evidence: Evidence[]): SetHypothesis[] {
  let posterior = sets.map(set => ({ ...set }));
  for (const fact of evidence) {
    posterior = posterior.map(set => ({ ...set, weight: set.weight * likelihood(set, fact) * (set.partner ? likelihood(set.partner, fact) : 1) }));
    const total = posterior.reduce((sum, set) => sum + set.weight, 0);
    if (total > 0) posterior = posterior.map(set => ({ ...set, weight: set.weight / total }));
  }
  return posterior;
}



