export function replayForDecision(records, decisionTime) {
  const cutoff = Date.parse(decisionTime);
  if (!Number.isFinite(cutoff)) throw new TypeError("decisionTime must be a valid ISO timestamp");
  return records.filter((record) => {
    const observed = Date.parse(record.observedAt);
    return record.contractVersion === "champions-observation/1" &&
      record.provenance?.role !== "test_oracle" &&
      Number.isFinite(observed) && observed <= cutoff;
  });
}
