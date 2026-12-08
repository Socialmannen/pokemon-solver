
import { recommend } from '../coach';
import { loadNeuralAdvice } from '../neural-advice';
import { threeFixtures } from './fixtures';

const budget = Number(Bun.argv[2] ?? 8_000);
if (!Number.isSafeInteger(budget) || budget <= 0) throw new Error('Provide a positive budget in milliseconds');
const { models, frames } = threeFixtures();
const neural = await loadNeuralAdvice();
let certified = 0;
for (const [i, frame] of frames.entries()) {
  const started = performance.now();
  const report = recommend(models[i]!, frame.observation, frame.expected, undefined, {
    neural, reconstructionMs: budget, allowPartialReconstruction: false, probability: { budgetMs: budget },
  });
  const result = 'probability' in report ? report.probability : undefined;
  if (result?.certified) certified++;
  const elapsedMs = Math.round(performance.now() - started);
  const before = performance.now();
  const baseline = recommend(models[i]!, frame.observation, frame.expected, undefined, {
    neural, reconstructionMs: budget, searchMs: budget, allowPartialReconstruction: false,
  });
  const oldChoice = 'recommendation' in baseline ? baseline.recommendation?.protocol : null;
  console.log(JSON.stringify({ baselineMs: Math.round(performance.now() - before), oldChoice, request: ['preview', 'move', 'replacement'][i], elapsedMs,
    generation: neural.generation, status: report.status, choices: result?.rows.length, attempts: result?.attempts,
    highestCoverage: result?.rows.length ? Math.max(...result.rows.map(row => 1 - row.remaining)) : undefined,
    certificate: result?.certified ?? null }));
}
console.log(JSON.stringify({ budgetMs: budget, certified, requests: frames.length }));
