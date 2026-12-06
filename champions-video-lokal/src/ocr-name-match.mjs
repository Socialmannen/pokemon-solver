export const textKey = text => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

function editDistance(a, b) {
  let older;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + Number(a[i - 1] !== b[j - 1]));
      if (older && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        current[j] = Math.min(current[j], older[j - 2] + 1);
      }
    }
    older = previous;
    previous = current;
  }
  return previous[b.length];
}

export function createNameMatcher(names = [], approximate = false, { minimumLength = 6, shortNameEdits = 1 } = {}) {
  const exact = new Map(names.map(name => [textKey(name), name]));
  const cache = new Map();
  return raw => {
    const read = textKey(raw);
    if (exact.has(read)) return { name: exact.get(read) };
    if (!approximate || read.length < minimumLength) return;
    if (cache.has(read)) return cache.get(read);
    const compactRead = read.replace(/\s+/gu, "");
    let best;
    let bestDistance = Infinity;
    let secondDistance = Infinity;
    for (const [candidate, name] of exact) {
      // Include near misses in the runner-up comparison even when they could not win.
      const compactCandidate = candidate.replace(/\s+/gu, "");
      if (Math.abs(compactCandidate.length - compactRead.length) > 3) continue;
      const distance = Math.min(editDistance(read, candidate),
        editDistance(compactRead, compactCandidate) + Number(candidate.includes(" ") !== read.includes(" ")));
      if (distance < bestDistance) {
        secondDistance = bestDistance;
        bestDistance = distance;
        best = name;
      } else {
        secondDistance = Math.min(secondDistance, distance);
      }
    }
    const limit = read.length >= 7 ? 2 : shortNameEdits;
    const match = bestDistance >= 1 && bestDistance <= limit && secondDistance - bestDistance >= bestDistance
      ? { name: best, correction: { read: raw, edits: bestDistance } }
      : undefined;
    cache.set(read, match);
    return match;
  };
}
