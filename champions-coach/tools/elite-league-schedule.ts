import { scramble } from './paired-match';

export const exponents = ['exponent:1', 'exponent:4.8'] as const;
export const improvement = 0.52;
export type Frozen = { generation: number; path: string };

export function historicalPool(models: Frozen[], excluded: string[], generation: number, stream: number) {
  const available = models.filter(model => !excluded.includes(model.path))
    .sort((a, b) => a.generation - b.generation);
  const count = Math.min(3, available.length);
  return Array.from({ length: count }, (_, index) => {
    const start = Math.floor(index * available.length / count);
    const end = Math.floor((index + 1) * available.length / count);
    return available[start + scramble(generation, index, stream) % (end - start)]!;
  });
}

export function trainingMatch(id: number, slots: number) {
  const slot = id % slots;
  const candidateSide = id < slots ? 'p1' as const : 'p2' as const;
  return { slot, held: slot % 4 === 1, candidateSide };
}

export function trainingOpponent(id: number, latest: string, best: string, history: Frozen[]) {
  if (id % 4 === 1) return best;
  const slot = id % 12;
  if (history.length && (slot === 2 || slot === 6)) {
    const index = Math.floor(id / 12) * 2 + Number(slot === 6);
    return history[index % history.length]!.path;
  }
  if (id % 16 === 0) return exponents[0];
  if (id % 16 === 4) return exponents[1];
  return id % 3 === 0 ? best : latest;
}

export type Tally = { tried: number; complete: number; points: number };
export type Phase = 'legacy' | 'screen' | 'confirm';
export type ArenaRow = { model: string; label: string; budget: number; tally: Tally };
export type Arena = {
  phase: 'screen' | 'confirm';
  rows: ArenaRow[];
  reason?: 'milestone' | 'promising';
};

export const arenaStream: Record<Phase, number> = {
  legacy: 0x293d54c0,
  screen: 0x2510849c,
  confirm: 0x73c1eb54,
};

export function arenaRows(best: string, base: number, confirm = false, history: Frozen[] = []): ArenaRow[] {
  return [
    { model: best, label: 'incumbent', budget: confirm ? base * 8 : Math.min(base, 32) },
    ...exponents.map(model => ({ model, label: model, budget: confirm ? base : Math.min(base, 32) })),
    ...(confirm ? history.map(model => ({ model: model.path, label: 'model-' + model.generation, budget: base })) : []),
  ].map(row => ({ ...row, tally: { tried: 0, complete: 0, points: 0 } }));
}

export function confirmationReason(generation: number, screen: ArenaRow[]): Arena['reason'] {
  if (screen.some(({ tally, budget }) => tally.tried < budget)) return;
  if (generation % 10 === 0) return 'milestone';
  if (screen[0]!.tally.points / screen[0]!.budget >= 0.55 &&
      screen.slice(1).every(({ tally, budget }) => tally.points / budget >= 0.40)) return 'promising';
}

export function arenaInterval(tally: Tally, generation: number, references: number) {
  // Promotion and stopping only look at the completed confirmation. Screen
  // outcomes never enter its interval. Spend a separate error budget each generation.
  const alpha = 0.05 / (references * generation * (generation + 1));
  const err = tally.tried ? Math.sqrt(Math.log(2 / alpha) / (2 * tally.tried)) : Infinity;
  return { score: tally.complete ? tally.points / tally.complete : null,
    low: tally.tried ? Math.max(0, tally.points / tally.tried - err) : 0,
    high: tally.tried ? Math.min(1, (tally.points + tally.tried - tally.complete) / tally.tried + err) : 1,
    ...tally };
}
