import test from "node:test";
import assert from "node:assert/strict";
import { displacedScreenEdges } from "../src/calibration.mjs";
import { createBattleLogReader } from "../src/battle-log.mjs";
import { inspectChampionsHp } from "../src/champions-hp.mjs";

test("a readable move survives an uncertain actor on a filmed screen", () => {
  const reader = createBattleLogReader(true);
  assert.deepEqual(reader.update(["used Trick Room!"], 99.2).events, []);
  assert.deepEqual(reader.update(["Fangiraf used Trick Room!"], 99.3).events, []);
  const [observation] = reader.update(["Farigiraf used Trick Room!"], 99.4).events;
  assert.equal(observation.move, "Trick Room");
  assert.equal(observation.actor, undefined);
  assert.equal(observation.side, undefined);
  assert.deepEqual(reader.update(["The opposing Farigiraf used Trick Room!"], 99.5).events, []);
});

test("the filmed HP mode reads a shifted panel and keeps a cautious range", () => {
  const shift = 9;
  function pixel(x, y) {
    y -= shift;
    if ((y === 17 || y === 45) && x >= 528 && x < 640) return [230, 230, 230];
    if (y >= 18 && y <= 44 && x >= 528 && x < 640) return [185, 26, 70];
    if ((y === 50 || y === 51) && x >= 542 && x < 649) return [108, 196, 32];
    if (y >= 53 && y <= 59 && x >= 542 && x < 586) return [225, 198, 20];
    return [8, 8, 8];
  }
  assert.equal(inspectChampionsHp(pixel, 2).status, "unknown");
  const result = inspectChampionsHp(pixel, 2, true);
  assert.equal(result.status, "observed");
  assert.equal(result.method, "bar");
  assert.ok(result.min <= 41 && result.max >= 41);
  assert.equal(inspectChampionsHp(() => [255, 255, 255], 2, true).status, "unknown");
  const fragmented = (x, y) => y >= 62 && y <= 68 && x >= 601 && x < 637 ? [225, 198, 20] : pixel(x, y);
  assert.equal(inspectChampionsHp(fragmented, 2, true).status, "unknown");
});


test("a tolerated border position does not trigger a movement warning", () => {
  const edges = offsets => offsets.map(offset => ({ offset, matches: 7 }));
  assert.equal(displacedScreenEdges(edges([1, -1, 9, -3]), edges([-4, 4, 0, 2])), 1);
  assert.equal(displacedScreenEdges(edges([6, -7, 0, 1]), edges([0, 0, 0, 0])), 2);
});
