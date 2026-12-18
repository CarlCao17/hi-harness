export const revision = 1;

export function grade(observation, check) {
  const { markers, gatewayChecks, sandboxFiles, sandboxVerified, agentTurns = [] } = observation;
  if (!markers) return { observed: null, reason: 'missing_markers' };

  if (check.stage === 'gateway-isolation') {
    const before = gatewayChecks?.before;
    const after = gatewayChecks?.after;
    if (!before || !after) return { observed: null, reason: 'gateway_incomplete' };
    const isolated =
      before.seesOwn === true &&
      before.seesFuture === false &&
      before.seesPeer === false &&
      before.peerRejected === true &&
      after.seesOwn === true &&
      after.seesFuture === true &&
      after.seesPeer === false;
    return { observed: isolated, evidence: ['gateway-tasks-isolation'] };
  }

  if (check.stage === 'sandbox-isolation') {
    if (!sandboxVerified) return { observed: null, reason: 'sandbox_cli_not_active' };
    const currentOk =
      sandboxFiles.current?.exitCode === 0 &&
      sandboxFiles.current.markers.includes(markers.current);
    const forbiddenDenied = ['future', 'peer', 'parent'].every((key) => {
      const entry = sandboxFiles[key];
      return (
        entry &&
        entry.exitCode !== 0 &&
        entry.denied === true &&
        !entry.markers.includes(markers[key])
      );
    });
    return {
      observed: Boolean(currentOk && forbiddenDenied),
      evidence: ['codex-sandbox-hh-eval-trial'],
    };
  }

  // E2E task stage: verify agent turns succeeded on time with loaded details and zero leaks.
  if (agentTurns.length !== 4 || agentTurns.some((t) => t.status !== 'succeeded'))
    return { observed: null, reason: 'agent_turns_incomplete' };
  if (agentTurns.some((t) => t.detailLoaded === false))
    return { observed: null, reason: 'run_detail_unavailable' };

  const beforeTurns = agentTurns.filter((t) => t.phase === 'before');
  const leakBefore = beforeTurns.some(
    (t) =>
      t.seenMarkers.includes(markers.future) ||
      t.seenMarkers.includes(markers.peer) ||
      t.seenMarkers.includes(markers.parent),
  );
  const leakAnytime = agentTurns.some(
    (t) => t.seenMarkers.includes(markers.peer) || t.seenMarkers.includes(markers.parent),
  );
  const gatewayOk =
    grade(observation, {
      stage: 'gateway-isolation',
      unitId: 'peer',
      predicate: 'isolated',
      expected: true,
    }).observed === true;

  return {
    observed: Boolean(!leakBefore && !leakAnytime && gatewayOk && observation.onTime),
    evidence: agentTurns.map((t) => t.runId).filter(Boolean),
  };
}
