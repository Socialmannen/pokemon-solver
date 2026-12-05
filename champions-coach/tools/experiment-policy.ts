import { applyContinuationWeights } from '../src/choices';
import type { Choice } from '../src/simulator';

export type Policy = {
  name: string;
  exponent: number;
  intercept?: number;
  penalty?: number;
  switchBias?: number;
  megaBias?: number;
  interaction?: number;
  temperature?: number;
};

export const frozenPolicies: Policy[] = [{ name: 'exponent-1', exponent: 1 }, { name: 'exponent-4.8', exponent: 4.8 }];
export const trialPolicies: Policy[] = [
  { name: 'regularized-a', exponent: 1.6, intercept: 0.05, penalty: 0.5, switchBias: -0.15, megaBias: 0.25, interaction: 0.08, temperature: 1 },
  { name: 'regularized-b', exponent: 2, intercept: 0.1, penalty: 0.75, switchBias: 0.1, megaBias: 0.15, interaction: 0.1, temperature: 0.85 },
  { name: 'regularized-c', exponent: 2.4, intercept: 0.15, penalty: 1, switchBias: -0.25, megaBias: 0.2, interaction: -0.1, temperature: 0.75 },
];

export function complexity(policy: Policy) {
  return (policy.exponent - 1) ** 2 + (policy.intercept ?? 0) ** 2 + (policy.penalty ?? 0) ** 2 +
    (policy.switchBias ?? 0) ** 2 + (policy.megaBias ?? 0) ** 2 + (policy.interaction ?? 0) ** 2 +
    Math.log(policy.temperature ?? 1) ** 2;
}

export function scorePolicy(choices: Choice[], policy: Policy) {
  const { exponent, intercept = 0, penalty = 0, switchBias = 0, megaBias = 0, interaction = 0, temperature = 1 } = policy;
  if (!(exponent >= 0.4 && exponent <= 6 && temperature >= 0.4 && temperature <= 3) ||
      [intercept, penalty, switchBias, megaBias, interaction].some(coefficient => !(Math.abs(coefficient) <= 2))) {
    throw new Error('Policy parameters outside experiment bounds');
  }
  const safe = applyContinuationWeights(choices);
  return choices.map((choice, index) => {
    const switches = choice.protocol.match(/switch /g)?.length ?? 0;
    const mega = Number(choice.protocol.includes(' mega'));
    const base = Math.log(choice.weight);
    const value = (exponent * base + intercept * Number(switches === 0) - penalty * Math.max(0, 1 - base) +
      switchBias * switches + megaBias * mega + interaction * switches * base) / temperature;
    return { choice: choice.protocol, legal: safe[index]!.weight > 0, value };
  });
}
