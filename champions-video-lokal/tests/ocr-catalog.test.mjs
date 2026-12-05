import test from "node:test";
import assert from "node:assert/strict";
import { createBattleLogReader } from "../src/battle-log.mjs";

test("stable OCR noise is not promoted to a catalogued move or item", () => {
  const reader = createBattleLogReader(true, {
    moves: ["Helping Hand"], items: ["Shuca Berry"], species: ["Farigiraf"]
  });
  for (const t of [1, 1.1, 1.2, 1.3]) {
    assert.deepEqual(reader.update(["Farigiraf used Hetping Hand!", "Example's Shuca Betty lessened the damage!"], t).events, []);
  }
  for (const t of [2, 2.1]) assert.deepEqual(reader.update(["Farigiraf used Helping Hand!"], t).events, []);
  const [event] = reader.update(["Farigiraf used Helping Hand!"], 2.2).events;
  assert.equal(event.move, "Helping Hand");
});
