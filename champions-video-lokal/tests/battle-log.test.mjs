import test from "node:test";
import assert from "node:assert/strict";
import { createBattleLogReader, parseBattleMessage } from "../src/battle-log.mjs";
import { replayForDecision } from "../src/replay-adapter.mjs";

test("recognizes move announcements and sends/withdrawals with displayed subjects", () => {
  const move = parseBattleMessage("The opposing Farigiraf used Trick Room!");
  assert.equal(move.name, "move_observed");
  assert.equal(move.actor, "Farigiraf");
  assert.equal(move.move, "Trick Room");
  assert.equal(move.side, "opponent");
  assert.deepEqual(parseBattleMessage("Go! Froslass and Amber Kite!").subjects, ["Froslass", "Amber Kite"]);
  assert.deepEqual(parseBattleMessage("Trainer sent out Toxicroak!").subjects, ["Toxicroak"]);
  assert.equal(parseBattleMessage("Trainer withdrew Toxicroak!").action, "withdraw");
  assert.equal(parseBattleMessage("marven, come back!").action, "withdraw");
});

test("recognizes item events only from an explicit item message", () => {
  const herb = parseBattleMessage("The opposing Toxicroak returned its stats to normal using its White Herb!");
  assert.equal(herb.name, "item_observed");
  assert.equal(herb.actor, "Toxicroak");
  assert.equal(herb.item, "White Herb");
  assert.equal(herb.action, "activated");
  assert.equal(parseBattleMessage("Amber Kite’s Shuca Berry lessened the damage it took!").item, "Shuca Berry");
  assert.equal(parseBattleMessage("Toxicroak is holding a Life Orb!").action, "revealed");
  for (const noise of ["Earth Power", "Leftovers", "marven lost some of its HP!", "It failed!", "Toxicroak held its ground!", "Go!"]) {
    assert.equal(parseBattleMessage(noise), undefined);
  }
});

test("requires independent frames, suppresses OCR flicker, and rearms after a gap", () => {
  const reader = createBattleLogReader();
  const line = "Froslass, come back!";
  const noise = "Frosiass, come back!";
  assert.equal(reader.update([line, line], 0).events.length, 0);
  assert.equal(reader.update([line], 0.2).events.length, 0);
  assert.equal(reader.update([line], 0.4).events.length, 1);
  assert.equal(reader.update([noise], 0.6).events.length, 0);
  assert.equal(reader.update([noise], 0.8).events.length, 0);
  assert.equal(reader.update([line], 1).events.length, 0);
  assert.equal(reader.update([], 1.2).status, "unknown");
  assert.equal(reader.update([line], 10).events.length, 0);
  assert.equal(reader.update([line], 10.2).events.length, 0);
  assert.equal(reader.update([line], 10.4).events.length, 1);
});

test("confirmation is available to replay only at the confirming timestamp", () => {
  const reader = createBattleLogReader();
  const line = "Pelipper used Protect!";
  const rows = [];
  for (const mediaTimeSeconds of [3, 3.2, 3.4]) {
    for (const event of reader.update([line], mediaTimeSeconds).events) {
      rows.push({ contractVersion: "champions-observation/1", kind: "match_event", source: { type: "file", label: "sample" },
        event, mediaTimeSeconds, observedAt: "2026-12-05T12:00:00.000Z" });
    }
  }
  const decisionAt = "2026-12-05T12:00:00.000Z";
  assert.equal(rows.length, 1);
  assert.equal(replayForDecision(rows, decisionAt, { mediaTimeSeconds: 3.2, sourceLabel: "sample" }).length, 0);
  assert.equal(replayForDecision(rows, decisionAt, { mediaTimeSeconds: 3.4, sourceLabel: "sample" }).length, 1);
});


test("a detached Held Item heading does not label adjacent OCR text", () => {
  const reader = createBattleLogReader();
  for (const time of [0, .2, .4]) {
    assert.deepEqual(reader.update(["Held Item", "Liquid Voice", "Leftovers"], time).events, []);
  }
});
