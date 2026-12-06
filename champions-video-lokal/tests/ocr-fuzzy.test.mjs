import test from "node:test";
import assert from "node:assert/strict";
import { createBattleLogReader } from "../src/battle-log.mjs";
import { createNameMatcher } from "../src/ocr-name-match.mjs";

const catalog = {
  moves: ["Helping Hand", "Fake Out"],
  items: ["Shuca Berry", "Sitrus Berry"],
  abilities: ["Rough Skin", "Transistor", "Drizzle"],
  species: ["Farigiraf"]
};
const reader = () => createBattleLogReader(true, catalog, { approximate: true });

test("requires a clearly better candidate and rejects short approximations", () => {
  const match = createNameMatcher(["Metronome", "Meteor Mash", "Surf", "Helping Hand", "Hold Back", "Hold Sack"], true);
  assert.equal(match("Surf").name, "Surf");
  assert.equal(match("Svrf"), undefined);
  assert.equal(match("Hold Xack"), undefined);
  assert.deepEqual(match("Hleping Hand"), { name:"Helping Hand", correction:{ read:"Hleping Hand", edits:1 } });
});

test("records a correction only after distinct frames support the same label", () => {
  const r = reader();
  const a = "The opposing Farigiraf used Hetping Hand!";
  const b = "The opposing Farigiraf used Helpimg Hand!";
  assert.deepEqual(r.update([a,a,a],1).events, []);
  assert.deepEqual(r.update([b],1.1).events, []);
  const [event] = r.update([a],1.2).events;
  assert.equal(event.move,"Helping Hand");
  assert.equal(event.actor,"Farigiraf");
  assert.deepEqual(event.ocrCorrection,{read:"Hetping Hand",edits:1});
  assert.equal(event.detail,a);
});

test("interprets an item as an item only with explicit item context", () => {
  const r = reader();
  const item = "Amber Kite’s Shuca Betry lessened the damage it took!";
  for (const t of [1,1.1,1.2]) assert.deepEqual(r.update(["Farigiraf used Shuca Betry!", "Shuca Betry"],t).events, []);
  assert.deepEqual(r.update([item],2).events, []);
  assert.deepEqual(r.update([item],2.1).events, []);
  const [event]=r.update([item],2.2).events;
  assert.equal(event.name,"item_observed");
  assert.equal(event.item,"Shuca Berry");
  assert.equal(event.actor,undefined);
});

test("accepts a fuzzy ability reveal without inventing an actor or a trigger", () => {
  const r = reader();
  assert.deepEqual(r.update(["Rovgh Skin"],1).events,[]);
  assert.deepEqual(r.update(["Ability", "Rovgh Skin"],1.1).events,[]);
  assert.deepEqual(r.update(["Ability: Rough Sxin"],1.2).events,[]);
  const [event] = r.update(["Ability: Rovgh Skin"],1.3).events;
  assert.equal(event.name,"ability_observed");
  assert.equal(event.ability,"Rough Skin");
  assert.equal(event.action,"revealed");
  assert.equal(event.actor,undefined);
});


test("uses a clipped action only with corroborated identity", () => {
  const r = reader();
  for (const t of [5, 5.1, 5.2]) assert.deepEqual(r.update(["??? d Helping Hand!"], t).events, []);
  for (const t of [6, 6.1]) assert.deepEqual(r.update(["The opposing Farigiraf d Helping Hand!"], t).events, []);
  const [event] = r.update(["The opposing Farigiraf d Helping Hand!"], 6.2).events;
  assert.equal(event.move, "Helping Hand");
  assert.equal(event.actor, "Farigiraf");
  assert.equal(event.ocrContext, "fragmented");
});

test("reconstructs a punctuated withdrawal only for a matching subject", () => {
  const r = reader();
  for (const t of [2, 2.1]) assert.deepEqual(r.update(["Farigitaf. come back!"], t).events, []);
  const [event] = r.update(["Farigitaf. come back!"], 2.2).events;
  assert.deepEqual(event.subjects, ["Farigiraf"]);
  assert.equal(event.action, "withdraw");
});

test("can enforce spacing so alternate OCR reads of one source image are not separate evidence", () => {
  const r = createBattleLogReader(true, catalog, { approximate: true, minEvidenceSpacing: .063 });
  const a = ["Farigiraf used Hetping Hand!"];
  for (const t of [1, 1.01, 1.03, 1.08]) assert.deepEqual(r.update(a, t).events, []);
  assert.equal(r.update(a, 1.16).events[0]?.move, "Helping Hand");
});
test("treats a held item card as disclosure rather than combat activation", () => {
  const r = reader();
  const lines = ["Held Item", "Shuca Berry"];
  assert.deepEqual(r.update(lines, 1).events, []);
  const [shown] = r.update(lines, 1.1).events;
  assert.equal(shown.action, "revealed");
  assert.equal(shown.item, "Shuca Berry");
  assert.equal(shown.actor, undefined);
});
test("a move-only crop never learns an actor from a corrupted switch", () => {
  const r = createBattleLogReader(true,catalog,{approximate:true,eventKinds:["move_observed"]});
  for (const t of [1,1.1,1.2]) assert.deepEqual(r.update(["Go! Prime Rb!"],t).events,[]);
  for (const t of [2,2.1]) r.update(["Prime Rb used Fake Out!"],t);
  const [event]=r.update(["Prime Rb used Fake Out!"],2.2).events;
  assert.equal(event.move,"Fake Out");
  assert.equal(event.actor,undefined);
});
