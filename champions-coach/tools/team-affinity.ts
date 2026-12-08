import { formId } from '../src/observed-sets';
import type { TeammateCounts } from '../src/smogon-priors';

export function teammateAffinity(usage: Record<string, number>, teammates: TeammateCounts) {
  const weights = new Map(Object.entries(usage).filter(([, pct]) => pct > 0).map(([name, pct]) => [formId(name), pct]));
  const totalUsage = [...weights.values()].reduce((sum, weight) => sum + weight, 0);
  const totals = new Map(Object.entries(teammates).map(([anchor, row]) =>
    [anchor, Object.values(row).reduce((sum, count) => sum + count, 0)]));
  const cache = new Map<string, number>();

  function logLift(anchor: string, partner: string) {
    const total = totals.get(anchor);
    const partnerUsage = weights.get(partner);
    const anchorUsage = weights.get(anchor);
    if (!total || !partnerUsage || !anchorUsage || totalUsage <= anchorUsage) return undefined;
    const baseline = partnerUsage / (totalUsage - anchorUsage);
    const count = teammates[anchor]?.[partner] ?? 0;
    const priorEvents = 300;
    const lift = (count + baseline * priorEvents) / ((total + priorEvents) * baseline);
    return Math.log(Math.max(1 / 4, Math.min(4, lift)));
  }

  return (candidate: string, team: readonly string[]) => {
    if (!team.length) return 1;
    let combined = 0;
    for (const partner of team) {
      const key = candidate < partner ? candidate + ':' + partner : partner + ':' + candidate;
      let affinity = cache.get(key);
      if (affinity === undefined) {
        const forward = logLift(candidate, partner);
        const reverse = logLift(partner, candidate);
        affinity = forward === undefined ? reverse ?? 0 : reverse === undefined ? forward : (forward + reverse) / 2;
        cache.set(key, affinity);
      }
      combined += affinity;
    }
    return Math.exp(combined / team.length);
  };
}
