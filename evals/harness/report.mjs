import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeJson, writeText } from './files.mjs';

const verdicts = ['pass', 'fail', 'unknown', 'not_executed'];
export function localReportDate(date = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short' }).format(date);
}

export function reportBaseName(date) {
  assert.match(date ?? '', /^\d{4}-\d{2}-\d{2}$/, 'Invalid report date');
  return 'eval-' + date;
}

const metricNames = ['passAt1', 'passCubed'];
const labels = { pass: 'pass', fail: 'fail', unknown: 'unknown', not_executed: 'not_executed' };

export function validateCaseMetrics(caseMetrics, repeat) {
  if (caseMetrics === undefined) return;
  assert.ok(
    Array.isArray(caseMetrics) &&
      caseMetrics.length > 0 &&
      new Set(caseMetrics).size === caseMetrics.length &&
      caseMetrics.every((name) => metricNames.includes(name)),
    'Case metrics must select passAt1, passCubed or both',
  );
  assert.ok(
    !caseMetrics.includes('passCubed') || repeat >= 3,
    'Case passCubed requires --repeat 3 or more',
  );
}

function count(results) {
  const counts = Object.fromEntries(verdicts.map((verdict) => [verdict, 0]));
  for (const verdict of results) {
    assert.ok(verdicts.includes(verdict), 'Invalid report verdict: ' + verdict);
    counts[verdict]++;
  }
  return counts;
}

// Preserve the Case outcome used by suite selection and exit status.
export function caseVerdict(results) {
  if (results.includes('fail')) return 'fail';
  if (results.every((verdict) => verdict === 'pass')) return 'pass';
  if (results.every((verdict) => verdict === 'not_executed')) return 'not_executed';
  return 'unknown';
}

function threeRoundVerdict(rounds) {
  if (rounds.length < 3) return null;
  const results = rounds.slice(0, 3).map(({ verdict }) => verdict);
  return ['fail', 'unknown', 'not_executed', 'pass'].find((verdict) => results.includes(verdict));
}

function group(rounds, selectedMetrics) {
  return {
    rounds,
    selectedMetrics,
    passAt1: selectedMetrics.includes('passAt1') ? rounds[0].verdict : null,
    passCubed: selectedMetrics.includes('passCubed') ? threeRoundVerdict(rounds) : null,
  };
}

function metric(results) {
  const applicable = results.filter((verdict) => verdict !== null);
  if (!applicable.length) return null;
  const counts = count(applicable);
  return { numerator: counts.pass, denominator: applicable.length, counts };
}

function metrics(groups) {
  return {
    passAt1: metric(groups.map(({ passAt1 }) => passAt1)),
    passCubed: metric(groups.map(({ passCubed }) => passCubed)),
  };
}

export function buildReport(plan, run, results, recovery = null) {
  assert.equal(results.length, plan.slots.length, 'Report must include all planned slots');
  const byCase = new Map();
  const slots = plan.slots.map((slot, index) => {
    const result = results[index];
    assert.equal(result.slotId, slot.id, 'Graded slot does not match the Plan');
    let variants = byCase.get(slot.caseKey);
    if (!variants) {
      variants = new Map();
      byCase.set(slot.caseKey, variants);
    }
    let rounds = variants.get(slot.variantId);
    if (!rounds) {
      rounds = [];
      variants.set(slot.variantId, rounds);
    }
    rounds.push({ repeat: slot.repeat, slotId: slot.id, verdict: result.verdict });
    return {
      caseKey: slot.caseKey,
      variantId: slot.variantId,
      repeat: slot.repeat,
      ...result,
    };
  });

  const cases = [];
  const variants = [];
  for (const [caseKey, byVariant] of byCase) {
    const {
      grader,
      requiredChecks,
      metrics: selectedMetrics = metricNames,
    } = plan.caseDefinitions[caseKey];
    const caseVariants = Array.from(byVariant, ([variantId, rounds]) => {
      rounds.sort((a, b) => a.repeat - b.repeat);
      assert.ok(
        rounds.length === plan.repeat && rounds.every(({ repeat }, index) => repeat === index + 1),
        'Variant must include exactly one slot per planned round',
      );
      return { caseKey, variantId, ...group(rounds, selectedMetrics) };
    });
    variants.push(...caseVariants);
    const rounds = caseVariants[0].rounds.map(({ repeat }, index) => ({
      repeat,
      verdict: caseVerdict(caseVariants.map((variant) => variant.rounds[index].verdict)),
    }));
    cases.push({
      caseKey,
      grader,
      requiredChecks,
      verdict: caseVerdict(rounds.map(({ verdict }) => verdict)),
      ...group(rounds, selectedMetrics),
    });
  }

  return {
    reportSchemaVersion: 2,
    runId: run.runId,
    planSha256: run.planSha256,
    startedAt: run.startedAt,
    reportDate: run.reportDate ?? run.startedAt?.slice(0, 10),
    finishedAt: run.finishedAt ?? null,
    codeIdentity: plan.codeIdentity,
    codex: plan.codex,
    build: plan.build,
    buildVerification: {
      planned: plan.productIdentity,
      final: run.finalProductIdentity ?? null,
      source: run.buildVerificationSource ?? null,
      error: run.buildVerificationError ?? null,
    },
    repeat: plan.repeat,
    maxParallelTrials: plan.maxParallelTrials,
    planned: slots.length,
    counts: count(slots.map(({ verdict }) => verdict)),
    ...(recovery && { recovery }),
    metrics: { variant: metrics(variants), case: metrics(cases) },
    cases,
    variants,
    slots,
  };
}

function markdownCell(value) {
  return String(value)
    .replaceAll('|', '\\|')
    .replace(/[\r\n]+/g, ' ');
}

function table(headers, rows) {
  const line = (cells) => '| ' + cells.map(markdownCell).join(' | ') + ' |';
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

function displayMetric(value) {
  const states = (counts) => verdicts.map((status) => counts[status]).join(' / ');
  return value
    ? value.numerator + '/' + value.denominator + '（' + states(value.counts) + '）'
    : '—';
}

export function renderReport(report, name = reportBaseName(report.reportDate)) {
  const displayVerdict = (verdict) => labels[verdict] ?? '—';
  const rounds = (row) => row.rounds.map(({ verdict }) => displayVerdict(verdict)).join(' / ');
  const issues = report.slots.filter(
    ({ verdict, archiveIssue }) => verdict !== 'pass' || archiveIssue,
  );
  const execution = {
    completed: 'completed',
    interrupted: 'interrupted',
    unknown: 'unknown',
  };
  const build = report.buildVerification;
  const buildSummary =
    build.final && build.final === build.planned
      ? 'verified' + (build.source === 'recovery' ? ' (during recovery)' : '')
      : 'unverified' + (build.error ? ' · ' + build.error : '');
  const recoverySummary = report.recovery
    ? [
        '## Recovery',
        '',
        'Recovered at ' +
          report.recovery.recoveredAt +
          '. Original business inputs were preserved without replay.',
        '',
        table(
          ['Slot', 'Recovery action', 'Notes'],
          report.recovery.slots.map(({ slotId, state, reason }) => [
            slotId,
            {
              not_executed: 'not admitted',
              recovered: 'reclaimed',
              completed: 'kept completed record',
              interrupted: 'kept interrupted record',
              unknown: 'incomplete archive',
              blocked: 'blocked',
            }[state] ?? state,
            reason ?? '—',
          ]),
        ),
        '',
      ]
    : [];
  const issueRows = issues.map((slot) => {
    const check = slot.checks.find(({ verdict }) => verdict === slot.verdict);
    const anchor = check?.refs[0]?.path;
    const evidence = anchor ? '[evidence](slots/' + slot.slotId + '/' + anchor + ')' : '—';
    return [
      slot.slotId,
      displayVerdict(slot.verdict),
      execution[slot.execution] ?? '—',
      slot.cleaned === true ? 'verified' : slot.cleaned === false ? 'incomplete' : '—',
      slot.archiveIssue ??
        slot.reason ??
        slot.interruption ??
        check?.reason ??
        'Missing sufficient evidence for verdict',
      evidence,
    ];
  });
  return [
    '# HH-PA Eval ' + report.reportDate,
    '',
    '- Run ID ' + report.runId,
    '- Product commit ' +
      report.build.commitSha +
      (report.build.coreRevision ? ' · core ' + report.build.coreRevision : '') +
      ' · model ' +
      report.build.decisionModelId,
    '- Planned trials ' +
      report.planned +
      ' · ' +
      report.repeat +
      ' round(s) per variant · max concurrency ' +
      (report.maxParallelTrials ?? '—'),
    '- Trial verdicts ' +
      verdicts.map((status) => labels[status] + ' ' + report.counts[status]).join(' · '),
    '- Build verification ' + buildSummary,
    '',
    ...recoverySummary,
    '## Pass@1 and Pass³',
    '',
    'Counts in parentheses are pass, fail, unknown, and not_executed. A dash indicates the metric is disabled or has fewer than 3 rounds.',
    '',
    table(
      ['Scope', 'Pass@1', 'Pass³'],
      [
        [
          'Case',
          displayMetric(report.metrics.case.passAt1),
          displayMetric(report.metrics.case.passCubed),
        ],
        [
          'Variant',
          displayMetric(report.metrics.variant.passAt1),
          displayMetric(report.metrics.variant.passCubed),
        ],
      ],
    ),
    '',
    '## Trials requiring attention',
    '',
    issueRows.length
      ? table(['Slot', 'Verdict', 'Execution', 'Cleanup', 'Reason', 'Evidence'], issueRows)
      : 'All planned trials passed.',
    '',
    '## Case breakdown',
    '',
    table(
      ['Case', 'Round verdicts', 'Pass@1', 'Pass³'],
      report.cases.map((entry) => [
        entry.caseKey,
        rounds(entry),
        displayVerdict(entry.passAt1),
        displayVerdict(entry.passCubed),
      ]),
    ),
    '',
    '## Variant breakdown',
    '',
    table(
      ['Case', 'Variant', 'Round verdicts', 'Pass@1', 'Pass³'],
      report.variants.map((entry) => [
        entry.caseKey,
        entry.variantId,
        rounds(entry),
        displayVerdict(entry.passAt1),
        displayVerdict(entry.passCubed),
      ]),
    ),
    '',
    '[Machine report](' + name + '.json) · [Frozen plan](run-plan.json)',
    '',
  ].join('\n');
}

export async function saveReport(out, report) {
  const name =
    reportBaseName(report.reportDate) +
    (report.recovery ? '-recovery-' + report.recovery.recoveredAt.replace(/[:.]/g, '-') : '');
  await writeJson(join(out, name + '.json'), report);
  await writeText(join(out, name + '.md'), renderReport(report, name));
}
