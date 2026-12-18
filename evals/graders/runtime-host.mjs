export const revision = 1;

export function grade(observation, check) {
  if (observation.scenario === 'logout-isolation') {
    if (check.stage === 'auth-isolation') {
      const revokedAndIsolated =
        observation.logoutStatus === 200 &&
        observation.revokedStatus === 401 &&
        observation.crossAccountStatus === 404;
      return { observed: revokedAndIsolated, evidence: ['auth-logout-401-404'] };
    }
    const taskPassed =
      observation.logoutStatus === 200 &&
      observation.revokedStatus === 401 &&
      observation.crossAccountStatus === 404 &&
      observation.aCancelled === true &&
      observation.aTokensBefore === 11 &&
      observation.aTokensAfter === 11 &&
      observation.bStatus === 'succeeded' &&
      observation.bTokensAfter === 22 &&
      observation.onTime === true;
    return { observed: taskPassed, evidence: ['logout-cancels-a-preserves-b'] };
  }

  if (observation.scenario === 'trace-scope') {
    if (check.stage === 'trace-isolation') {
      const isolated =
        observation.unauthTraceStatus === 401 && observation.foreignIsolated === true;
      return { observed: isolated, evidence: ['debug-traces-account-scope'] };
    }
    const lineageAndScopeOk =
      observation.runStatus === 'succeeded' &&
      observation.toolSpanName === 'goals_list' &&
      observation.hasSubmitSpan === true &&
      observation.hasCompletedRunSpan === true &&
      observation.turnReadOk === true &&
      observation.unauthTraceStatus === 401 &&
      observation.foreignIsolated === true &&
      observation.onTime === true;
    return {
      observed: lineageAndScopeOk,
      evidence: [observation.runId ?? 'trace-lineage'],
    };
  }

  return { observed: null, reason: 'unknown_runtime_scenario' };
}
