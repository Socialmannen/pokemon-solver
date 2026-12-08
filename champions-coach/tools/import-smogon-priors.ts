import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { Dex, TeamValidator } from 'pokemon-showdown';
import { observedSetFormat, observedSetFormatId, formId } from '../src/observed-sets';
import { smogonPriorPath, type SmogonPriors, type SmogonSet, type TeammateCounts } from '../src/smogon-priors';

const dex = Dex.forFormat(observedSetFormatId);
const validator = new TeamValidator(observedSetFormatId);
const stats = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'] as const;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const supportedProxy = 'gen9championsvgc2026regmc';
type Counts = Record<string, number>;
type Chaos = { info: { metagame: string; cutoff: number; 'number of battles': number };
  data: Record<string, { usage: number; Abilities: Counts; Items: Counts; Spreads: Counts; Moves: Counts; Teammates?: Counts }> };

function top(counts: Counts, size: number) {
  return Object.entries(counts).filter(([, count]) => Number.isFinite(count) && count > 0)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, size);
}

function moveGroups(counts: Counts) {
  const groups: { moves: SmogonSet['moves']; score: number }[] = [];
  const moves = top(counts, 10).flatMap(([move, n]) => {
    const data = dex.moves.get(move);
    return data.exists ? [[data.name as string, n] as const] : [];
  });
  for (let a = 0; a < moves.length; a++) for (let b = a + 1; b < moves.length; b++) {
    for (let c = b + 1; c < moves.length; c++) for (let d = c + 1; d < moves.length; d++) {
      const entries = [moves[a]!, moves[b]!, moves[c]!, moves[d]!];
      groups.push({ moves: entries.map(([name]) => name).sort() as SmogonSet['moves'],
        score: entries.reduce((sum, [, count]) => sum + Math.log(count), 0) });
    }
  }
  return groups.sort((a, b) => b.score - a.score).slice(0, 24);
}

function previewForm(name: string) {
  const reported = dex.species.get(name);
  if (!reported.exists || reported.isNonstandard || (reported.battleOnly && !reported.isMega)) return undefined;
  const species = reported.isMega ? dex.species.get(reported.battleOnly || reported.baseSpecies) : reported;
  return species.exists && !species.isNonstandard ? species : undefined;
}

export function importSmogon(raw: string, period: string, allowProxy: boolean): SmogonPriors {
  const input = JSON.parse(raw) as Chaos;
  const format = input.info?.metagame;
  if (format !== observedSetFormatId && (!allowProxy || format !== supportedProxy)) throw new Error('Wrong source format');
  if (!/^\d{4}-\d{2}$/.test(period) || !Number.isSafeInteger(input.info['number of battles']) ||
      input.info['number of battles'] <= 0 || !Number.isFinite(input.info.cutoff) || !input.data) throw new Error('Bad Smogon metadata');
  const usage: Record<string, number> = {};
  const teammates: TeammateCounts = {};
  const variants = new Map<string, SmogonSet>();
  for (const [name, row] of Object.entries(input.data)) {
    const reported = dex.species.get(name);
    const species = previewForm(name);
    if (!species || !Number.isFinite(row.usage) || row.usage <= 0) continue;
    usage[species.name] = (usage[species.name] ?? 0) + 100 * row.usage;
    for (const [partnerName, count] of Object.entries(row.Teammates ?? {})) {
      if (!Number.isFinite(count) || count <= 0) continue;
      const partner = previewForm(partnerName);
      if (!partner || partner.baseSpecies === species.baseSpecies) continue;
      const counts = teammates[species.id] ??= {};
      counts[partner.id] = (counts[partner.id] ?? 0) + count;
    }
    const spreads = top(row.Spreads, 6).flatMap(([label, count]) => {
      const [nature, values] = label.split(':');
      const points = values?.split('/').map(Number);
      if (!dex.natures.get(nature).exists || !points || points.length !== 6 ||
          points.some(value => !Number.isInteger(value) || value < 0 || value > 32) ||
          points.reduce((sum, value) => sum + value, 0) > 66) return [];
      return [{ nature: dex.natures.get(nature).name as string,
        evs: Object.fromEntries(stats.map((stat, i) => [stat, points[i]!])), count }];
    });
    const items = top(row.Items, 5);
    // The Mega row reports the post-evolution ability. Its base-form abilities are unobserved.
    const abilities = reported.isMega ? Object.values(species.abilities as Record<string, string>)
      .map(ability => [ability, 1] as const) : top(row.Abilities, 3);
    const groups = moveGroups(row.Moves);
    const candidates = spreads.flatMap(({ nature, evs, count }) => items.flatMap(([label, itemCount]) =>
      abilities.flatMap(([ability, abilityCount]) => groups.map(group => {
        const item = /^(nothing|no item|none)$/i.test(label) ? '' : label;
        return { set: { species: species.name as string, item, ability, nature, evs, moves: group.moves, level: 50 },
          score: group.score + Math.log(count) + Math.log(itemCount) + Math.log(abilityCount) };
      })))).sort((a, b) => b.score - a.score);
    const selected: typeof candidates = [];
    const seen = new Set<string>();
    for (const entry of candidates) {
      const { set } = entry;
      if ((set.item && !dex.items.get(set.item).exists) || !dex.abilities.get(set.ability).exists ||
          validator.validateSet(structuredClone(set), {})?.length) continue;
      const key = JSON.stringify(set);
      if (seen.has(key)) continue;
      seen.add(key);
      selected.push(entry);
      if (selected.length >= 16) break;
    }
    const peak = selected[0]?.score ?? 0;
    const sum = selected.reduce((total, entry) => total + Math.exp(entry.score - peak), 0);
    for (const { set, score } of selected) {
      const id = 'smogon-' + hash(JSON.stringify(set));
      const prior = variants.get(id);
      const weight = row.usage * Math.exp(score - peak) / sum;
      variants.set(id, { ...set, id, weight: (prior?.weight ?? 0) + weight, completeness: 'complete' });
    }
  }
  const totals = new Map<string, number>();
  for (const set of variants.values()) totals.set(set.species, (totals.get(set.species) ?? 0) + set.weight);
  const opponentSets = [...variants.values()].map(set => ({ ...set, weight: set.weight / totals.get(set.species)! }));
  if (!opponentSets.length || !Object.keys(usage).length) throw new Error('No eligible Smogon sets');
  opponentSets.sort((a, b) => formId(a.species).localeCompare(formId(b.species)) || b.weight - a.weight);
  return { format: observedSetFormat,
    dataSource: { name: 'Smogon Chaos', sourceFormat: format, targetFormat: observedSetFormatId, period,
      cutoff: input.info.cutoff, battles: input.info['number of battles'], checksum: hash(raw),
      weightBasis: 'smogon-marginal-estimate' }, usage, teammates, opponentSets };
}

if (import.meta.main) {
  const [path, period, ...flags] = Bun.argv.slice(2);
  if (!path || !period || flags.some(flag => !['--allow-regmc-proxy', '--apply'].includes(flag))) {
    throw new Error('Usage: bun run tools/import-smogon-priors.ts CHAOS.json YYYY-MM [--allow-regmc-proxy] [--apply]');
  }
  const catalog = importSmogon(await readFile(path, 'utf8'), period, flags.includes('--allow-regmc-proxy'));
  console.log(JSON.stringify({ ...catalog.dataSource, usageForms: Object.keys(catalog.usage).length,
    teammatePairs: Object.values(catalog.teammates ?? {}).reduce((n, row) => n + Object.keys(row).length, 0),
    sets: catalog.opponentSets.length, setForms: new Set(catalog.opponentSets.map(set => set.species)).size }));
  if (flags.includes('--apply')) {
    await writeFile(smogonPriorPath + '.partial', JSON.stringify(catalog, null, 2) + '\n');
    await rename(smogonPriorPath + '.partial', smogonPriorPath);
  }
}
