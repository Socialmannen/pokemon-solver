export type Outcome = {
  ownPair: string; ownProtocol?: string; opponentReply: string; replyProtocol?: string;
  setId: string; score: number; opponentReplyWeight: number; setWeight: number;
};

export function averageCells(rows: Outcome[]): Outcome[] {
  const cells = new Map<string, { first: Outcome; total: number; count: number }>();
  for (const row of rows) {
    if (row.setWeight <= 0) continue;
    const key = JSON.stringify([row.ownPair, row.setId, row.opponentReply]);
    const cell = cells.get(key) ?? { first: row, total: 0, count: 0 };
    cell.total += row.score;
    cell.count++;
    cells.set(key, cell);
  }
  return [...cells.values()].map(({ first, total, count }) => ({ ...first, score: total / count }));
}

export function hiddenSetPolicyValue(rows: Outcome[], probabilities: Map<string, number>) {
  const scenarios = new Map<string, { weight: number; replies: Map<string, number> }>();
  for (const cell of averageCells(rows)) {
    const scenario = scenarios.get(cell.setId) ?? { weight: cell.setWeight, replies: new Map() };
    scenario.replies.set(cell.opponentReply, (scenario.replies.get(cell.opponentReply) ?? 0) +
      (probabilities.get(cell.ownPair) ?? 0) * cell.score);
    scenarios.set(cell.setId, scenario);
  }
  const mass = [...scenarios.values()].reduce((sum, scenario) => sum + scenario.weight, 0);
  return [...scenarios.values()].reduce((sum, scenario) =>
    sum + scenario.weight * Math.min(...scenario.replies.values()), 0) / mass;
}

export function rankCandidates(rows: Outcome[]) {
  const groups = new Map<string, Map<string, Outcome[]>>();
  for (const cell of averageCells(rows)) {
    const byScenario = groups.get(cell.ownPair) ?? new Map<string, Outcome[]>();
    const replies = byScenario.get(cell.setId) ?? [];
    replies.push(cell);
    byScenario.set(cell.setId, replies);
    groups.set(cell.ownPair, byScenario);
  }
  const scores = [...groups].map(([ownPair, scenarioGroups]) => {
    let expected = 0;
    let mass = 0;
    const cells = [...scenarioGroups.values()].flat();
    const worstReply = cells.reduce((worst, reply) => reply.score < worst.score ? reply : worst);
    for (const group of scenarioGroups.values()) {
      const weight = group[0]!.setWeight;
      const replyWeight = group.reduce((sum, reply) => sum + reply.opponentReplyWeight, 0);
      if (!replyWeight) continue;
      expected += weight * group.reduce((sum, reply) => sum + reply.score * reply.opponentReplyWeight, 0) / replyWeight;
      mass += weight;
    }
    return { ownPair, protocol: cells[0]!.ownProtocol, worstReply, expected: mass ? expected / mass : undefined };
  });
  return {
    expected: scores.flatMap(({ expected, ...choice }) => expected === undefined ? [] : [{ ...choice, value: expected }]).sort((a, b) => b.value - a.value),
    robust: scores.map(({ expected, ...choice }) => ({ ...choice, value: choice.worstReply.score })).sort((a, b) => b.value - a.value),
  };
}

export function scenarioSensitivity(rows: Outcome[]) {
  const ids = [...new Set(rows.filter(row => row.setWeight > 0).map(row => row.setId))];
  if (ids.length < 2) return [];
  return ids.map(setId => {
    const other = rankCandidates(rows.filter(row => row.setId !== setId)).expected;
    const atOne = new Map(rankCandidates(rows.filter(row => row.setId === setId)).expected.map(row => [row.ownPair, row.value]));
    const lines = other.filter(row => atOne.has(row.ownPair)).map(row => ({
      name: row.ownPair, intercept: row.value, slope: atOne.get(row.ownPair)! - row.value,
    })).sort((a, b) => a.slope - b.slope || b.intercept - a.intercept);
    const hull: Array<typeof lines[number] & { start: number }> = [];
    for (const line of lines) {
      let start = -Infinity;
      while (hull.length) {
        const previous = hull[hull.length - 1]!;
        start = (previous.intercept - line.intercept) / (line.slope - previous.slope);
        if (line.slope === previous.slope || start > previous.start) break;
        hull.pop();
        start = -Infinity;
      }
      if (hull.at(-1)?.slope === line.slope) continue;
      hull.push({ ...line, start });
    }
    return { setId, changes: hull.flatMap((line, index) => line.start > 0 && line.start < 1
      ? [{ weight: line.start, from: hull[index - 1]!.name, to: line.name }] : []) };
  });
}

export function mixedMaximin(rows: Outcome[]) {
  const cells = averageCells(rows);
  const own = [...new Set(cells.map(cell => cell.ownPair))];
  if (!own.length) return null;
  const rowIndex = new Map(own.map((name, index) => [name, index]));
  const protocols = new Map(cells.map(cell => [cell.ownPair, cell.ownProtocol]));
  const scenarios = new Map<string, { weight: number; columns: Map<string, Float64Array> }>();
  for (const cell of cells) {
    const scenario = scenarios.get(cell.setId) ?? { weight: cell.setWeight, columns: new Map() };
    const column = scenario.columns.get(cell.opponentReply) ?? new Float64Array(own.length).fill(NaN);
    column[rowIndex.get(cell.ownPair)!] = cell.score;
    scenario.columns.set(cell.opponentReply, column);
    scenarios.set(cell.setId, scenario);
  }
  const mass = [...scenarios.values()].reduce((sum, scenario) => sum + scenario.weight, 0);
  const games = [...scenarios].map(([setId, scenario]) => ({
    setId,
    weight: scenario.weight / mass,
    columns: [...scenario.columns].map(([reply, scores]) => ({ reply, scores, accumulated: 0 })),
  }));
  if (games.some(game => game.columns.some(column => column.scores.some(score => !Number.isFinite(score))))) return null;

  // Fictitious play averages the player’s responses to one opponent policy across all sets.
  const counts = new Uint32Array(own.length);
  const adversary = new Float64Array(own.length);
  const worstColumn = (columns: typeof games[number]['columns']) =>
    columns.reduce((worst, column) => column.accumulated < worst.accumulated ? column : worst);
  const iterations = Math.max(50, Math.min(20_000, Math.floor(4_000_000 / cells.length)));
  for (let iteration = 0; iteration < iterations; iteration++) {
    let best = 0;
    for (let index = 1; index < own.length; index++) {
      if (adversary[index]! > adversary[best]!) best = index;
    }
    counts[best]!++;
    for (const game of games) {
      for (const column of game.columns) column.accumulated += column.scores[best]!;
      const reply = worstColumn(game.columns);
      for (let index = 0; index < own.length; index++) adversary[index]! += game.weight * reply.scores[index]!;
    }
  }
  const replies = games.map(game => {
    const reply = worstColumn(game.columns);
    return { setId: game.setId, weight: game.weight, reply: reply.reply, value: reply.accumulated / iterations };
  });
  const value = replies.reduce((sum, reply) => sum + reply.weight * reply.value, 0);
  const upperBound = adversary.reduce((best, score) => Math.max(best, score / iterations), -Infinity);
  return {
    value, upperBound, gap: Math.max(0, upperBound - value), iterations, replies,
    strategy: own.flatMap((name, index) => counts[index]!
      ? [{ ownPair: name, protocol: protocols.get(name), probability: counts[index]! / iterations }] : []),
  };
}
