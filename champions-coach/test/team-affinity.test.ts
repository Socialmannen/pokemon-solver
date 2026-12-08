import { expect, test } from 'bun:test';
import { teammateAffinity } from '../tools/team-affinity';

test('affinity favors frequent partners over equally common species and shrinks sparse data', () => {
  const usage = { Rillaboom: 25, Incineroar: 25, Sneasler: 25, Gholdengo: 25 };
  const heavy = teammateAffinity(usage, { rillaboom: { incineroar: 990, sneasler: 10 } });
  const sparse = teammateAffinity(usage, { rillaboom: { incineroar: 9, sneasler: 1 } });
  expect(heavy('incineroar', ['rillaboom'])).toBeGreaterThan(1);
  expect(heavy('sneasler', ['rillaboom'])).toBeLessThan(1);
  expect(heavy('incineroar', ['rillaboom'])).toBe(heavy('rillaboom', ['incineroar']));
  expect(sparse('incineroar', ['rillaboom'])).toBeLessThan(heavy('incineroar', ['rillaboom']));
  expect(heavy('unobserved', ['rillaboom'])).toBe(1);
  expect(heavy('incineroar', [])).toBe(1);
});
