import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Dex, Teams, TeamValidator } from 'pokemon-showdown';
import { formId, observedSetFormat, observedSetFormatId, observedSetPath,
  type ObservedCatalog, type ObservedSet } from '../src/observed-sets';

const dex = Dex.forFormat(observedSetFormatId);
const validator = new TeamValidator(observedSetFormatId);
const stats = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'] as const;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const validUrl = /^https:\/\/pokepast\.es\/([0-9a-f]{16})\/?$/i;
type Source = { url: string; text?: string; error?: string };
type CompleteSet = Omit<ObservedSet, 'id' | 'occurrences' | 'formOccurrences' | 'weight' | 'sources'>;

export function pasteUrls(text: string) {
  const tokens = text.replace(/^\uFEFF/, '').trim().split(/\s+/);
  return [...new Set(tokens.map(token => {
    const id = validUrl.exec(token)?.[1];
    if (!id) throw new Error('Expected canonical PokéPaste URLs: ' + token);
    return 'https://pokepast.es/' + id.toLowerCase();
  }))];
}

function validatedTeam(text: string): CompleteSet[] {
  const normalized = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(line => line.trim()).join('\n').trim();
  const blocks = normalized.split(/\n{2,}/);
  const parsed = Teams.import(normalized);
  if (blocks.length !== 6 || parsed?.length !== 6) throw new Error('Expected six team members');
  const sets = parsed.map((raw, index): CompleteSet => {
    const block = blocks[index]!;
    if (!/^Ability:\s+\S/m.test(block) || !/^[A-Za-z]+ Nature$/m.test(block) || !/^EVs:\s+\S/m.test(block) ||
        raw.moves?.length !== 4 || new Set(raw.moves.map(formId)).size !== 4) {
      throw new Error('Incomplete ability, nature, stat points or moves on slot ' + (index + 1));
    }
    const species = dex.species.get(raw.species);
    const moves = (raw.moves as string[]).map(move => dex.moves.get(move));
    const ability = dex.abilities.get(raw.ability);
    const nature = dex.natures.get(raw.nature);
    const item = dex.items.get(raw.item ?? '');
    if (!species.exists || !ability.exists || !nature.exists || (raw.item && !item.exists) ||
        moves.some(move => !move.exists)) throw new Error('Unrecognized set field on slot ' + (index + 1));
    for (const [label, key] of [['EVs', 'evs'], ['IVs', 'ivs']] as const) {
      const row = block.split('\n').find(line => line.startsWith(label + ':'));
      if (!row) continue;
      const seen = new Set<string>();
      for (const allocation of row.slice(label.length + 1).trim().split(/\s*\/\s*/)) {
        const match = /^(\d+) (HP|Atk|Def|SpA|SpD|Spe)$/.exec(allocation);
        const stat = match?.[2]?.toLowerCase();
        if (!stat || seen.has(stat) || Number(match![1]) !== raw[key]?.[stat]) {
          throw new Error('Invalid ' + label + ' on slot ' + (index + 1));
        }
        seen.add(stat);
      }
    }
    return {
      species: species.name,
      item: raw.item ? item.name : '',
      ability: ability.name,
      nature: nature.name,
      moves: moves.map(move => move.name).sort() as CompleteSet['moves'],
      evs: Object.fromEntries(stats.map(stat => [stat, raw.evs?.[stat] ?? 0])),
      ivs: Object.fromEntries(stats.map(stat => [stat, raw.ivs?.[stat] ?? 31])),
      gender: species.gender || raw.gender || undefined,
      level: raw.level ?? 50,
      completeness: 'complete',
    };
  });
  const errors = validator.validateTeam(structuredClone(sets));
  if (errors?.length) throw new Error(errors.join(' | '));
  return sets;
}

export function buildObservedCatalog(sources: Source[]): ObservedCatalog {
  const unique = new Map(sources.map(source => [source.url, source]));
  const variants = new Map<string, { set: CompleteSet; sources: string[] }>();
  const formCounts = new Map<string, number>();
  const teamKeys = new Set<string>();
  const rejectedTeams: ObservedCatalog['rejectedTeams'] = [];
  let acceptedTeams = 0;
  let setOccurrences = 0;
  for (const { url, text, error } of unique.values()) {
    let team: CompleteSet[];
    try {
      if (!text) throw new Error(error ?? 'Missing source');
      team = validatedTeam(text);
    } catch (problem) {
      rejectedTeams.push({ source: url, reason: problem instanceof Error ? problem.message : String(problem) });
      continue;
    }
    acceptedTeams++;
    const keys = team.map(set => {
      const key = hash(JSON.stringify(set));
      const form = formId(set.species);
      formCounts.set(form, (formCounts.get(form) ?? 0) + 1);
      const variant = variants.get(key) ?? { set, sources: [] };
      variant.sources.push(url);
      variants.set(key, variant);
      setOccurrences++;
      return key;
    });
    teamKeys.add(keys.sort().join('/'));
  }
  const opponentSets = [...variants].map(([key, { set, sources }]) => {
    const formOccurrences = formCounts.get(formId(set.species))!;
    return { ...set, id: 'pokepaste-' + key, sources: sources.sort(), occurrences: sources.length,
      formOccurrences, weight: sources.length / formOccurrences };
  }).sort((a, b) => a.species.localeCompare(b.species) || b.occurrences - a.occurrences || a.id.localeCompare(b.id));
  return {
    format: observedSetFormat,
    dataSource: { name: 'User-supplied PokéPaste teams', targetFormat: observedSetFormatId,
      checksum: hash(JSON.stringify([...unique.values()].sort((a, b) => a.url.localeCompare(b.url)))),
      weightBasis: 'supplied-paste-frequency' },
    coverage: { sourceTeams: unique.size, acceptedTeams, distinctTeams: teamKeys.size, setOccurrences,
      distinctSets: variants.size, distinctForms: formCounts.size },
    opponentSets,
    rejectedTeams,
  };
}

async function sourceFor(url: string, folder: string, offline: boolean): Promise<Source> {
  const path = join(folder, url.slice(-16) + '.txt');
  const cached = Bun.file(path);
  if (await cached.exists()) return { url, text: await cached.text() };
  if (offline) return { url, error: 'Missing cached paste' };
  let error = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url + '/raw', { redirect: 'error', signal: AbortSignal.timeout(12_000) });
      if (response.status === 404 || response.status === 410) return { url, error: 'HTTP ' + response.status };
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const text = await response.text();
      if (!text.trim() || text.length > 50_000 || /<(?:!doctype|html)\b/i.test(text)) throw new Error('Unexpected raw response');
      await writeFile(path + '.partial', text);
      await rename(path + '.partial', path);
      return { url, text };
    } catch (problem) {
      error = String(problem);
      if (attempt < 2) await Bun.sleep(400 * 2 ** attempt);
    }
  }
  return { url, error };
}

if (import.meta.main) {
  const [list, ...flags] = Bun.argv.slice(2);
  if (!list || flags.some(flag => !['--offline', '--apply'].includes(flag))) {
    throw new Error('Usage: bun run tools/import-pokepaste.ts URLS.txt [--offline] [--apply]');
  }
  const urls = pasteUrls(await readFile(list, 'utf8'));
  const folder = join(dirname(resolve(list)), 'raw');
  await mkdir(folder, { recursive: true });
  const sources: Source[] = [];
  for (let i = 0; i < urls.length; i += 4) {
    sources.push(...await Promise.all(urls.slice(i, i + 4).map(url => sourceFor(url, folder, flags.includes('--offline')))));
  }
  const catalog = buildObservedCatalog(sources);
  await writeFile(join(dirname(resolve(list)), 'report.json'), JSON.stringify({
    coverage: catalog.coverage, rejectedTeams: catalog.rejectedTeams, checksum: catalog.dataSource.checksum,
  }, null, 2) + '\n');
  console.log(JSON.stringify({ ...catalog.coverage, rejected: catalog.rejectedTeams.length }));
  if (flags.includes('--apply')) {
    if (!catalog.opponentSets.length || sources.some(source => source.error && !/^HTTP (404|410)$/.test(source.error))) {
      throw new Error('No valid sets or temporary download failures remain. Catalog left in place.');
    }
    await writeFile(observedSetPath + '.partial', JSON.stringify(catalog, null, 2) + '\n');
    await rename(observedSetPath + '.partial', observedSetPath);
    console.log(observedSetPath);
  }
}
