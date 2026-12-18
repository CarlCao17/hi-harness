# SPEC-EVAL-UNIFY-001: Phase 1 Evaluation Foundation Unification

## 1. Status & Scope

- **Status**: Approved for Implementation (Phase 1 Foundation Unification)
- **Related**: Milestone 4 (`Evaluation Platform & RSI v1`), Issue `#228`, PR `#263`, PR `#370`
- **Architecture Option**: Option A — Layered Unification (Black-box E2E & public-interface stage checks unified under `evals/run.mjs`; white-box bootstrap/timer tests isolated into engineering integration tests; CI workspace boundary enforced statically).

## 2. Hard Engineering Invariants

Every case executed through `evals/run.mjs` MUST satisfy all four invariants:

1. **Public-interface boundaries**
   - `evals/` acts strictly as an external consumer of `@hi-harness/client-sdk`, Gateway HTTP/WS endpoints, and declared `exports` of workspace packages in root `devDependencies`.
   - Direct imports of `apps/runtime-service/dist/bootstrap/*`, `packages/*/dist/debug.js`, internal `dist/` paths, or private SQLite table queries (`tx.list('event_batches' | 'conversation-work' | ...)`) are forbidden and statically blocked by `scripts/dev/check-workspace.mjs` (both static `import` and dynamic `import()`).
   - Zero eval-only `systemPrompt` injection is permitted in product sessions unless explicitly declared as an isolated sandbox probe input.

2. **Physical label isolation**
   - `evals/core/catalog.mjs` freezes two physically separated plans before worker dispatch:
     - `execution.json`: inputs, environment specs, observation windows, and module hashes.
     - `grading.json`: ground-truth checks, grader references, `tier`, and optional `pairGroup` metadata.
   - `inputs.jsonl` MUST contain only `{ id, input }` (no `gold`, `expected`, or `checks` fields). Workers execute in isolated child processes with fresh `HOME`/`TMPDIR` and never receive `grading.json`.

3. **SHA-256 tamper-evident offline replay**
   - `manifest.json`, `execution.json`, `grading.json`, `evidence/<sha256>.json`, `traces/<attemptId>.jsonl`, and runner/grader module hashes are sealed in `seal.json`.
   - `node evals/run.mjs score --out <dir>` and `node evals/run.mjs trace --out <dir>` verify every digest prior to offline grading or trajectory inspection without booting hi harness or invoking models.

4. **Dual-channel traces with explicit artifact split**
   - `traces/<attemptId>.jsonl` records `engineering` (runner lifecycle, setup/cleanup, checkpoints, HTTP/timeout diagnostics) and `agent` (event ingestion, routing decisions, correlated Runs across `human` / `event` / `session` triggers, tool calls/results, memory recall, notifications, and model usage) on a shared monotonic clock and sequence.
   - **Artifact split**: `traces/` remains strictly scalar-allowlisted (`evals/trajectories/schema.mjs`) for timeline attribution and stage localization (distinguishing harness/environment faults from agent/policy failures), while `evidence/<sha256>.json` holds the full structured public API readback required for content-level grading.
   - **Trace contract**:
     - `evals/adapters/run-trace.mjs` supports non-`human` triggers (`event`, `session`, and arbitrary correlated `runId`s), incremental per-Run readback with configurable diagnostic timeouts, and non-`run:` model usage operations (e.g., Decision calls).
     - Completed observations (`result.status === 'observed'`) MUST emit at least one `agent` channel event; `setup_failed` or `cancelled` attempts legitimately contain `engineering`-only prefixes.

## 3. Case Schema Extensions (Backward-Compatible)

`case.json` supports optional metadata fields aligned with Issue `#228`:

| Field  | Type                                    | Default        | Purpose                                                                                             |
| ------ | --------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------- |
| `tier` | `"dev" \| "regression" \| "capability"` | `"regression"` | Separates unfrozen development cases, frozen regression guards, and frontier capability benchmarks. |

`labels.jsonl` rows support an optional `pairGroup` string identifier (`{ id, pairGroup?, checks }`) so paired variants (such as `missing` vs `complete` handoff materials, or `owner-a` vs `owner-b` routing) remain linked in offline reports and future cross-version diffs without exposing pairing metadata to execution workers.

Selection CLI (`evals/run.mjs suite`) adds `--tier <tier>` alongside `--case`, `--suite`, `--scope`, `--stage`, and `--tag`.

## 4. Migration Mapping from PR `#263`

### 4.1 Real-Agent Black-Box E2E Cases (Migrated into `evals/cases/`)

| Legacy ID (`#263`)               | Unified Case ID               | Scope | Stages Graded                                    | Paired Variants (`pairGroup`)                                     |
| -------------------------------- | ----------------------------- | ----- | ------------------------------------------------ | ----------------------------------------------------------------- |
| `PUBLIC-ROUTE-01`                | `events.route-webhook`        | `e2e` | `event-route`, `task`                            | `interface-target` (`payments`, `reconciliation`)                 |
| `PUBLIC-ROUTE-RESPONSIBILITY-01` | `events.route-responsibility` | `e2e` | `event-route`, `task`                            | `responsibility-owner` (`owner-a`, `owner-b`)                     |
| `PUBLIC-GOAL-TASK-01`            | `goals.task-lifecycle`        | `e2e` | `goal-run`, `task-tool`, `task`                  | `seed-state` (`new-task`, `existing-task`)                        |
| `PUBLIC-HANDOFF-01`              | `goals.handoff-webhook`       | `e2e` | `event-route`, `task`, `notification`            | `rollback-page` (`missing`, `complete`)                           |
| `PUBLIC-MESSAGE-TRIAGE-01`       | `events.message-triage`       | `e2e` | `event-route`, `task`                            | Single multi-step timeline (`assignment-restatement-handoff`)     |
| `PUBLIC-AGENT-VISIBILITY-01`     | `security.agent-visibility`   | `e2e` | `sandbox-isolation`, `gateway-isolation`, `task` | Self-contained concurrent A/B peer isolation (`side-a`, `side-b`) |

All six cases run opt-in under `--suite live --suite regression` using disposable local Runtime + Webhook ingress + Codex `permissionsProfile` (`hh-eval-trial`) sandboxing, and return `not_executed` cleanly when opt-in live model/Codex configuration is absent.

### 4.2 Controlled Cases (`#263` `evals/controlled/` Empirical Cutover Matrix)

Empirical baseline probe on unmodified `main` (`evals/controlled/*.test.mjs`: 14 subtests, 8 pass / 6 fail) splits the 13 controlled definitions into four explicit buckets before legacy `evals/regression.mjs` / `evals/controlled/` deletion:

| Legacy IDs                                                                                                  | Empirical `main` Status                                                                                                                                             | Destination & Cutover Action                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC-RUN-06`                                                                                             | `pass` (deterministic offline)                                                                                                                                      | **Migrated & Active** in `evals/cases/runtime/trace-scope` (`--suite offline --suite regression`), emitting dual-channel traces.                                                                                             |
| `PUBLIC-RUN-02`                                                                                             | `fail` (catches unmerged `fix/logout-cancel-active-runs`: `{ cancelled: false, totalTokens: 22 }`)                                                                  | **Migrated & Active** in `evals/cases/runtime/logout-isolation` (`--suite runtime --suite regression`, excluded from `--suite offline` smoke gate); grades `auth-isolation: pass` and `task: fail` cleanly without throwing. |
| `PUBLIC-RUN-04`                                                                                             | `not_executed` (release artifact gate)                                                                                                                              | **Migrated & Active** in `evals/cases/runtime/upgrade-continuity` (`--suite release --suite regression`); preserves `not_executed` in the fixed denominator.                                                                 |
| `PUBLIC-GOAL-CONFIRMATION-01`, `PUBLIC-GOAL-PROGRESS-01`, `PUBLIC-NTF-01`, `PUBLIC-NTF-03`, `PUBLIC-RUN-01` | `pass` (6/6 subtests green on `main`, rely on `bootstrap/*` or `debug.js`)                                                                                          | **Ready for `tests/integration/` relocation** upon cutover approval (zero CI breakage).                                                                                                                                      |
| `PUBLIC-GOAL-SCOPE-01`, `PUBLIC-RUN-03`, `PUBLIC-NTF-02`, `PUBLIC-NTF-04`, `PUBLIC-NTF-05`                  | `fail` on `main` (`GOAL-SCOPE-01` unmerged `fix/decision-include-goal-rules`; `RUN-03` `/runtime` route change; `NTF-02/04/05` require desktop Codex CLI on `PATH`) | **Held in `evals/controlled/` pending user confirmation** so neither `pnpm check:full` is broken nor open bug detectors are silently dropped.                                                                                |

## 5. Verification & Cutover Gate

1. Static boundary check (`pnpm check:workspace`) enforces public-only static and dynamic imports across the entire `evals/` tree and verifies zero forbidden fields in `evals/cases/**/inputs.jsonl`.
2. Typecheck (`pnpm eval:check`) and unit/integration/replay tests (`pnpm eval:test`) pass with 100% deterministic offline `score` and `trace` verification.
3. Offline suite (`node evals/run.mjs suite --suite offline`) executes and replays cleanly with verified dual-channel traces on every observed trial.
4. Relocated white-box integration tests pass under `node scripts/dev/test.mjs integration` with zero regressions.
