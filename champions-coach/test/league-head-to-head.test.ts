import { expect, test } from 'bun:test';
import { headToHeadResult } from '../tools/league-head-to-head';
import { completedGenerations } from '../tools/value-league';

test('only earlier generations with all final arena counts become references', () => {
  const finished = (checkpoint: number) => ['initial', 'previous', 'exponent-1', 'exponent-4.8'].map(reference =>
    ({ event: 'arena', checkpoint, reference, count: 48, required: 48 }));
  expect(completedGenerations([...finished(8), ...finished(16).slice(0, 3), ...finished(24)], 24)).toEqual([8]);
});

test('unfinished and capped pairs cannot manufacture a confirmed gain or plateau', () => {
  expect(headToHeadResult({ attempted: 99, completed: 99, points: 99 }, 100, 1).verdict).toBe('running');
  const draw = { attempted: 20_000, completed: 20_000, points: 10_000 };
  expect(headToHeadResult(draw, 20_000, 3).verdict).toBe('equivalent');
  expect(headToHeadResult({ ...draw, completed: 19_000, points: 9_500 }, 20_000, 3).verdict).toBe('inconclusive');
  expect(headToHeadResult({ ...draw, points: 11_000 }, 20_000, 3).verdict).toBe('better');
});
