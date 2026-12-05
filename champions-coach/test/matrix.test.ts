import { expect, test } from 'bun:test';
import { mixedMaximin, rankCandidates, scenarioSensitivity } from '../src/matrix';

const matrix = (setId: string, values: number[][], setWeight = 1) =>
  values.flatMap((row, own) => row.map((score, reply) => ({
    ownPair: ['Attack', 'Protect'][own]!,
    opponentReply: setId + String(reply),
    setId, score, setWeight, opponentReplyWeight: 1,
  })));

test('a crossed matrix supports a half-and-half policy above the pure maximin', () => {
  const rows = matrix('known', [[20, -20], [-20, 20]]);
  const result = mixedMaximin(rows)!;
  expect(result.strategy[0]!.probability).toBeCloseTo(0.5, 2);
  expect(result.value).toBeCloseTo(0, 0);
  expect(result.gap).toBeLessThan(0.5);
  expect(rankCandidates(rows).robust[0]!.value).toBe(-20);
});

test('one policy works across two hidden sets with different worst replies', () => {
  const rows = [
    ...matrix('fast', [[-20, -20], [20, 40]], 0.5),
    ...matrix('slow', [[40, 20], [-20, -20]], 0.5),
  ];
  const result = mixedMaximin(rows)!;
  expect(result.value).toBeCloseTo(0, 4);
  expect(result.replies.map(reply => reply.reply)).toEqual(['fast0', 'slow1']);
  expect(scenarioSensitivity(rows)[0]?.changes[0]?.weight).toBeCloseTo(0.5, 4);
});

