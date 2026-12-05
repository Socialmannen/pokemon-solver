import { test } from "node:test";
import assert from "node:assert/strict";
import { createBattleLogReader } from "../src/battle-log.mjs";
import { selectBattleSamples, sampleSelectExpression, textProbeWidth, textProbeHeight } from "../src/battle-sampling.mjs";

test("densifies samples after a text-like stroke signal without moving timestamps", () => {
  const frameBytes = textProbeWidth * textProbeHeight;
  const raw = Buffer.alloc(frameBytes * 16);
  for (const y of [14, 15, 16]) {
    for (let x = 20; x <= 100; x += 8) raw[frameBytes * 5 + textProbeWidth * y + x] = 180;
  }
  const selected = selectBattleSamples(raw);
  assert.deepEqual(selected, [0, 4, 5, 6, 7, 8, 9, 10, 12]);
  assert.equal(sampleSelectExpression(selected), "eq(n,0)+between(n,4,10)+eq(n,12)");
  assert.throws(() => selectBattleSamples(raw.subarray(1)), /Incomplete/);
});

test("a fragmented item effect requires two separate sightings of both exact anchors", () => {
  const reader = createBattleLogReader(true, { moves: [], items: ["Passho Berry"], species: [] });
  assert.equal(reader.update(["Foe's Passho Berry"], 0.1).events.length, 0);
  assert.equal(reader.update(["Foe's Passho Becry lessened the damage it took!"], 0.2).events.length, 0);
  const text = "Foe's Passho Berry less ne&thedamage it took";
  assert.equal(reader.update([text, text], 0.3).events.length, 0);
  const [event] = reader.update(["Foe's Passho Berry less;nedfthe/damage it took"], 0.4).events;
  assert.equal(event.item, "Passho Berry");
  assert.equal(event.action, "activated");
  assert.equal(event.actor, undefined);
});

test("the unambiguous catalogued actor can survive a corrupt prefix without guessing its side", () => {
  const reader = createBattleLogReader(true, { moves: ["Iron Head"], items: [], species: ["Corviknight"] });
  assert.equal(reader.update(["Th oposing Corviknight used Iron Head!"], 3).events.length, 0);
  assert.equal(reader.update(["Tbe opocs;ng Corviknight used Iron Head!"], 3.1).events.length, 0);
  const [event] = reader.update(["Tbe o?posing Corviknight used Iron Head!"], 3.2).events;
  assert.equal(event.actor, "Corviknight");
  assert.equal(event.side, undefined);
});
