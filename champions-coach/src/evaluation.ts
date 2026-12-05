import type { Position } from './types';

export type ScoreParts = { material: number; koThreat: number; actionAbility: number; total: number };
const clamp = (value: number) => Math.max(-1, Math.min(1, value));

function sideMaterial(team: Position['p1']): number {
  const slots = Math.max(1, team.length);
  const alive = team.filter(mon => mon.alive).length / slots;
  const hp = team.reduce((sum, mon) => sum + (mon.alive ? Math.max(0, Math.min(mon.hp / Math.max(1, mon.maxHp), 1)) : 0), 0) / slots;
  return (alive + hp) / 2;
}

function average(team: Position['p1'], score: (mon: Position['p1'][number]) => number): number {
  return team.length ? team.reduce((sum, mon) => sum + score(mon), 0) / team.length : 0;
}

export function evaluatePosition(position: Position, perspective: 'p1' | 'p2'): ScoreParts {
  const own = perspective === 'p1' ? position.p1 : position.p2;
  const foe = perspective === 'p1' ? position.p2 : position.p1;
  const opponent = perspective === 'p1' ? 'p2' : 'p1';
  const material = clamp(sideMaterial([...own, ...(position.reserves?.[perspective] ?? [])]) -
    sideMaterial([...foe, ...(position.reserves?.[opponent] ?? [])]));
  const koRate = (team: Position['p1'], targets: Position['p1']) => average(team, attacker => {
    if (!attacker.alive || attacker.moves?.length === 0) return 0;
    const threats = targets.filter(target => target.alive && target.hp / Math.max(1, target.maxHp) <= 0.25).length;
    return threats / Math.max(1, targets.filter(target => target.alive).length);
  });
  const koThreat = clamp(koRate(own, foe) - koRate(foe, own));
  const speedScore = (team: Position['p1'], opposingTeam: Position['p1'], teamTailwind: number, opposingTailwind: number, trickRoom: boolean) => {
    const ours = team.filter(mon => mon.alive && mon.effectiveSpeed !== undefined);
    const theirs = opposingTeam.filter(mon => mon.alive && mon.effectiveSpeed !== undefined);
    if (!ours.length || !theirs.length) return 0.5;
    let wins = 0;
    let ties = 0;
    let pairs = 0;
    for (const a of ours) for (const b of theirs) {
      const aSpeed = a.effectiveSpeed! * (teamTailwind > 0 ? 2 : 1);
      const bSpeed = b.effectiveSpeed! * (opposingTailwind > 0 ? 2 : 1);
      if (aSpeed === bSpeed) ties++;
      else if ((aSpeed > bSpeed) !== trickRoom) wins++;
      pairs++;
    }
    return pairs ? (wins + ties * 0.5) / pairs : 0.5;
  };
  const trickRoom = position.field.trickRoomTurns > 0;
  const ownWind = perspective === 'p1' ? position.field.tailwindTurnsP1 : position.field.tailwindTurnsP2;
  const foeWind = perspective === 'p1' ? position.field.tailwindTurnsP2 : position.field.tailwindTurnsP1;
  const actionAbility = clamp(
    speedScore(own, foe, position.speedIncludesTailwind ? 0 : ownWind, position.speedIncludesTailwind ? 0 : foeWind, trickRoom) - speedScore(foe, own, position.speedIncludesTailwind ? 0 : foeWind, position.speedIncludesTailwind ? 0 : ownWind, trickRoom),
  );
  return { material, koThreat, actionAbility, total: 100 * (0.35 * material + 0.45 * koThreat + 0.20 * actionAbility) };
}

export { rankCandidates, scenarioSensitivity } from './matrix';
