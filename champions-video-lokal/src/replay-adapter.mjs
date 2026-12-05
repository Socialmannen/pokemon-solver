export function replayForDecision(records, decisionTime, { mediaTimeSeconds, matchId, sourceLabel } = {}) {
  const cutoff = Date.parse(decisionTime);
  if (!Number.isFinite(cutoff)) throw new TypeError("decisionTime must be a valid ISO timestamp");
  if (mediaTimeSeconds !== undefined && (!Number.isFinite(mediaTimeSeconds) || mediaTimeSeconds < 0)) {
    throw new TypeError("mediaTimeSeconds must be finite and non-negative");
  }
  return records.filter((record) => {
    const observed = Date.parse(record.observedAt);
    if (record.contractVersion !== "champions-observation/1" ||
        record.provenance?.role === "test_oracle" || !Number.isFinite(observed) || observed > cutoff) return false;
    if (matchId !== undefined && record.matchId !== matchId) return false;
    if (sourceLabel !== undefined && record.source?.label !== sourceLabel) return false;
    if (mediaTimeSeconds === undefined) return true;
    return Number.isFinite(record.mediaTimeSeconds) && record.mediaTimeSeconds <= mediaTimeSeconds;
  });
}
