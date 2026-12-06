import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Dex, TeamValidator } from 'pokemon-showdown';

const targetFormat = 'gen9championsvgc2026regmd';
const [sourceFormat, input, output] = process.argv.slice(2);
if (!sourceFormat || !['gen9championsvgc2026regmc', targetFormat].includes(sourceFormat) ||
    !input || !output || resolve(input) === resolve(output)) {
  throw new Error('Usage: bun run tools/import-pkmn-teams.ts <Reg M-C or M-D format ID> <raw sample teams JSON> <catalog JSON>');
}

const original = await readFile(input);
const teams: unknown = JSON.parse(original.toString('utf8'));
if (!Array.isArray(teams) || !teams.length || teams.some(team => !Array.isArray(team?.data) || team.data.length !== 6)) {
  throw new Error('Expected the PKMN /teams response with complete six-Pokémon sample teams');
}
const sourceValidator = new TeamValidator(sourceFormat);
const validator = new TeamValidator(targetFormat);
const dex = Dex.forFormat(targetFormat);
const stats = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'] as const;
const format = Dex.formats.get(targetFormat);
const battleLevel: number = Dex.formats.getRuleTable(format).adjustLevel;
type StatValues = Partial<Record<typeof stats[number], number>>;
type SampleSet = {
  species: string; item: string; nature: string; ability: string; moves: string[];
  evs: StatValues; ivs?: StatValues; gender?: string; level?: number;
};
type SelectableForm = {
  id: string; name: string; isNonstandard?: string; battleOnly?: string | string[];
  requiredItems?: string[]; abilities: Record<string, string>;
};

function complete(set: SampleSet) {
  return Boolean(set && typeof set.species === 'string' && typeof set.item === 'string' &&
    typeof set.ability === 'string' && set.ability && typeof set.nature === 'string' && set.nature &&
    Array.isArray(set.moves) && set.moves.length === 4 && set.moves.every(move => typeof move === 'string' && move) &&
    set.evs && typeof set.evs === 'object' && !Array.isArray(set.evs) &&
    Object.entries(set.evs).every(([key, value]) => stats.some(stat => stat === key) &&
      typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 32));
}

const unique = new Map<string, SampleSet>();
let acceptedTeams = 0;
for (const { data } of teams) {
  if (!data.every(complete)) continue;
  const roster: SampleSet[] = data.map((set: SampleSet) => ({ ...set, level: set.level ?? battleLevel }));
  if (sourceValidator.validateTeam(structuredClone(roster))?.length ||
      validator.validateTeam(structuredClone(roster))?.length) continue;
  acceptedTeams++;
  for (const set of roster) {
    const key = JSON.stringify([
      dex.species.get(set.species).id, dex.toID(set.item), dex.toID(set.ability), dex.toID(set.nature),
      set.moves.map(move => dex.toID(move)).sort(), set.gender ?? '', set.level,
      stats.map(stat => set.evs[stat] ?? 0), stats.map(stat => set.ivs?.[stat] ?? 31),
    ]);
    if (!unique.has(key)) unique.set(key, set);
  }
}
if (!unique.size) throw new Error('No complete sample set passed validation');

const covered = new Set([...unique.values()].map(set => dex.species.get(set.species).id));
const legalForms = (dex.species.all() as SelectableForm[]).filter(species => {
  if (species.isNonstandard || species.battleOnly) return false;
  const items = species.requiredItems?.length ? species.requiredItems : [''];
  const moves = [...dex.species.getMovePool(species.id) as Set<string>];
  return items.some(item => Object.values(species.abilities).some(ability => moves.some(move => {
    const probe = { name: '', species: species.name, item, ability, moves: [move], level: battleLevel,
      nature: 'Hardy', evs: {} };
    return !validator.validateSet(probe, {})?.length && dex.species.get(probe.species).id === species.id;
  })));
}).map(species => species.id);

const bySpecies = new Map<string, number>();
for (const set of unique.values()) {
  const key = dex.species.get(set.species).id;
  bySpecies.set(key, (bySpecies.get(key) ?? 0) + 1);
}
const catalog = {
  format: format.name,
  dataSource: {
    name: 'PKMN Smogon sample teams',
    source: 'https://data.pkmn.cc/teams/' + sourceFormat + '.json',
    sourceFormat,
    targetFormat,
    checksum: createHash('sha256').update(original).digest('hex'),
    weightBasis: 'model-assumption',
    description: 'Uniform across distinct published sample sets per form. No ladder frequency claim.',
  },
  coverage: {
    sourceTeams: teams.length,
    acceptedTeams,
    distinctSets: unique.size,
    distinctForms: covered.size,
    totalSelectableForms: legalForms.length,
    coveredSelectableForms: [...covered].filter(species => legalForms.includes(species)).length,
  },
  opponentSets: [...unique.values()].map(set => ({
    ...set, completeness: 'complete', weight: 1 / bySpecies.get(dex.species.get(set.species).id)!,
  })),
  partialProfiles: [],
};
await writeFile(output, JSON.stringify(catalog, null, 2) + '\n');
console.log(JSON.stringify(catalog.coverage));
