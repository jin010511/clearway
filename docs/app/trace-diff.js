/**
 * Clearway — trace diff.
 *
 * Two runs of the same flight, six hours apart, are the normal case in an operations desk:
 * the weather moved, a defect was signed off, the crew changed. The audit question is rarely
 * "what does this trace say" but "what changed between the release we filed and the one we
 * would file now". `diffTraces` answers it from the two trace files alone, with no network and
 * no server, so the answer survives the desk.
 *
 * Pure function: same pair in, same diff out.
 */

const key = (f) => `${f.code}|${f.subject ?? ''}`;

const MISSION_FIELDS = ['origin', 'destination', 'alternate', 'etd', 'operation', 'tail', 'crewId', 'cargoLb', 'fuelOnBoardGal'];

export function diffTraces(baseline, current) {
  if (!baseline || !current) throw new Error('two traces are needed to compare');
  const before = new Map((baseline.findings || []).map((f) => [key(f), f]));
  const after = new Map((current.findings || []).map((f) => [key(f), f]));

  const added = [...after.keys()].filter((k) => !before.has(k)).map((k) => after.get(k));
  const removed = [...before.keys()].filter((k) => !after.has(k)).map((k) => before.get(k));
  const severityChanged = [...after.keys()]
    .filter((k) => before.has(k) && before.get(k).severity !== after.get(k).severity)
    .map((k) => ({ code: after.get(k).code, subject: after.get(k).subject, from: before.get(k).severity, to: after.get(k).severity }));

  const mission = MISSION_FIELDS
    .filter((f) => JSON.stringify(baseline.mission?.[f] ?? null) !== JSON.stringify(current.mission?.[f] ?? null))
    .map((f) => ({ field: f, from: baseline.mission?.[f] ?? null, to: current.mission?.[f] ?? null }));

  const metric = (a, b) => ({ from: a?.metrics?.[b] ?? null, to: current?.metrics?.[b] ?? null });
  const unchanged = !added.length && !removed.length && !severityChanged.length && !mission.length
    && baseline.verdict?.level === current.verdict?.level;

  return {
    unchanged,
    verdict: { from: baseline.verdict?.level ?? null, to: current.verdict?.level ?? null },
    mission,
    added,
    removed,
    severityChanged,
    counts: {
      findings: { from: (baseline.findings || []).length, to: (current.findings || []).length },
      toolCalls: { from: baseline.metrics?.toolCalls ?? null, to: current.metrics?.toolCalls ?? null },
      wallMs: metric(baseline, 'wallMs'),
    },
    note: unchanged
      ? 'Same mission, same findings, same verdict: the second run reproduced the first.'
      : `Verdict ${baseline.verdict?.level ?? '?'} → ${current.verdict?.level ?? '?'}; +${added.length} / −${removed.length} findings.`,
  };
}
