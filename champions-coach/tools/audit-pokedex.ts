import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { Dex } from 'pokemon-showdown';
import { observedSetFormatId } from '../src/observed-sets';

const path = join(import.meta.dir, '../runs/league-sources/pokedex/data/pokedex.sqlite');
const db = new Database(path, { readonly: true });
const count = (table: string) => db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM ' + table).get()!.n;
const forms = db.query<{ display_name: string; base_total: number; hp: number; attack: number; defense: number;
  sp_attack: number; sp_defense: number; speed: number }, []>(`SELECT display_name,base_total,hp,attack,defense,
    sp_attack,sp_defense,speed FROM pokemon_forms`).all();
const statMismatches = forms.filter(row => row.base_total !== row.hp + row.attack + row.defense + row.sp_attack + row.sp_defense + row.speed);
if (statMismatches.length) throw new Error('Pokédex rows with inconsistent BST: ' + statMismatches.length);
const dex = Dex.forFormat(observedSetFormatId);
let matchedForms = 0;
const differingBST = forms.flatMap(row => {
  const species = dex.species.get(row.display_name);
  if (!species.exists || species.isNonstandard) return [];
  matchedForms++;
  const bst = Object.values(species.baseStats as Record<string, number>).reduce((sum, stat) => sum + stat, 0);
  return bst === row.base_total ? [] : [{ species: species.name, catalog: row.base_total, showdown: bst }];
});
const formats = db.query<{ format: string }, []>("SELECT format FROM smogon_formats WHERE format LIKE '%champions%'").all();
const sample = db.query("SELECT display_name, base_total, abilities_0, abilities_1, abilities_hidden FROM pokemon_forms WHERE display_name = 'Pikachu'").get();
console.log(JSON.stringify({ species: count('pokemon'), forms: forms.length, moves: count('moves'),
  abilities: count('abilities'), learnsetRows: count('pokemon_moves'), usageRows: count('smogon_usage'),
  championsFormats: formats.map(row => row.format), matchedForms, differingBST: differingBST.length,
  examplesOfDifferentBST: differingBST.slice(0, 5), sample }));
db.close();
