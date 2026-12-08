import { join } from 'node:path';
import type { PokemonSetProfile } from './types';
import { observedSetFormat, observedSetFormatId } from './observed-sets';

export const smogonPriorPath = join(import.meta.dir, '../runs/league-sources/smogon-regmd-priors.json');
export type SmogonSet = PokemonSetProfile & {
  id: string; weight: number; level: number; completeness: 'complete'; item: string; ability: string; nature: string;
};
export type TeammateCounts = Record<string, Record<string, number>>;
export type SmogonPriors = {
  format: typeof observedSetFormat;
  dataSource: { name: string; sourceFormat: string; targetFormat: string; period: string; cutoff: number;
    battles: number; checksum: string; weightBasis: 'smogon-marginal-estimate' };
  usage: Record<string, number>;
  teammates?: TeammateCounts;
  opponentSets: SmogonSet[];
};

export async function loadSmogonPriors(): Promise<SmogonPriors | undefined> {
  const file = Bun.file(smogonPriorPath);
  if (!await file.exists()) return undefined;
  const catalog: SmogonPriors = await file.json();
  if (catalog.format !== observedSetFormat || catalog.dataSource?.targetFormat !== observedSetFormatId ||
      catalog.dataSource.weightBasis !== 'smogon-marginal-estimate' || !catalog.opponentSets?.length ||
      !Object.keys(catalog.usage ?? {}).length) {
    throw new Error('Invalid Smogon catalog: ' + smogonPriorPath);
  }
  return catalog;
}
