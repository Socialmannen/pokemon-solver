import { join } from 'node:path';
import type { PokemonSetProfile } from './types';

export const observedSetFormat = '[Gen 9 Champions] VGC 2026 Reg M-D';
export const observedSetFormatId = 'gen9championsvgc2026regmd';
export const observedSetPath = join(import.meta.dir, '../runs/league-sources/pokepaste-regmd.json');
export const formId = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

export type ObservedSet = PokemonSetProfile & {
  id: string; item: string; ability: string; nature: string; level: number;
  ivs: PokemonSetProfile['evs']; gender?: 'M' | 'F' | 'N'; completeness: 'complete';
  occurrences: number; formOccurrences: number; weight: number; sources: string[];
};
export type ObservedCatalog = {
  format: typeof observedSetFormat;
  dataSource: { name: string; targetFormat: string; checksum: string; weightBasis: 'supplied-paste-frequency' };
  coverage: { sourceTeams: number; acceptedTeams: number; distinctTeams: number; setOccurrences: number;
    distinctSets: number; distinctForms: number };
  opponentSets: ObservedSet[];
  rejectedTeams: { source: string; reason: string }[];
};

export async function loadObservedSets(path = observedSetPath): Promise<ObservedCatalog | undefined> {
  const file = Bun.file(path);
  if (!await file.exists()) return undefined;
  const catalog: ObservedCatalog = await file.json();
  if (catalog.format !== observedSetFormat || catalog.dataSource?.weightBasis !== 'supplied-paste-frequency' ||
      !Array.isArray(catalog.opponentSets) || !catalog.opponentSets.length) {
    throw new Error('Invalid observed PokéPaste catalog: ' + path);
  }
  return catalog;
}

/** For covered forms, use counts from one population without mixing in synthetic prior weights. */
export function preferObserved<T extends { species: string }>(fallback: T[], observed: T[]) {
  const covered = new Set(observed.map(set => formId(set.species)));
  return [...fallback.filter(set => !covered.has(formId(set.species))), ...observed];
}
