# Public HH evaluation

The public repository maintains the shared evaluation Runner, Case registry, and archive format. Synthetic cases start an isolated public Runtime Service and use the Webhook or the Goal conversation API. Distribution-specific cases use the owning distribution’s product entry points and reports.

Build the checkout with the locked dependencies and configure an authenticated local Codex CLI. Run the following from the repository root on a POSIX host.

```sh
scratch=$(mktemp -d)
node evals/harness/harness-setup.mjs "$PWD" "$scratch/setup"
node evals/run.mjs suite --list
node evals/run.mjs suite --setup "$scratch/setup" --parallel 4 --out "$scratch/suite"
node evals/run.mjs score --full-suite --out "$scratch/suite"
node evals/harness/eval.mjs score --out "$scratch/suite/run"
```

Official baseline comparisons default to `gpt-6.2-sol`. Pass `--model <id>` (to `harness-setup.mjs`, `evals/run.mjs suite`, or `evals/harness/eval.mjs plan`) or set `HH_EVAL_MODEL` to run locally with another Codex-accessible model, which is recorded in `build.decisionModelId` and report metadata. Use score without --full-suite to replay a selection or a historical archive. The Suite retains the selected registry, and the Run retains both reports, the frozen Plan and grader, and structured evidence. Keep the local Run private. Its temporary product workspace can contain runtime state. For a release comparison, prepare each version separately, keep the Case definitions, runner, model, and execution settings fixed, and retain the original reports.

## Select a dataset

Discovery reads every `case.json` under `evals/cases` in stable ID order. Run
`--list` without a build or a model login. Each case declares one or more
suite labels. Repeated `--suite` flags form a union. Repeated `--case` flags
restrict that union to the requested IDs. Unknown names and empty selections
stop before execution.

```sh
node evals/run.mjs suite --list --suite routing --suite goal
node evals/run.mjs suite --list --suite native
node evals/run.mjs suite --suite controlled --case PUBLIC-NTF-04 \
  --setup "$scratch/setup" --out "$scratch/notification"
node evals/run.mjs score --out "$scratch/notification"
```

Use `--suite native` for real-model trials or `--suite controlled` for named
component tests. A controlled notification test fixes the review decision
and exercises the output service with a local receiver. A native handoff
trial sends a Webhook, waits for the agent to edit the Task, and checks the
resulting conversation and output. These paths answer different questions.
A component pass alone cannot establish an end-to-end outcome.

## Add a case

Copy a directory such as [PUBLIC-ROUTE-01](cases/routing/PUBLIC-ROUTE-01)
or [PUBLIC-NTF-04](cases/notification/PUBLIC-NTF-04). Give it a unique ID.
The top-level `suite.json` tracks the release identity only.

| File          | Contents                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `case.json`   | Stable ID, revision, suite labels, executor, environment, grader and shared fixture or timing policy.                                                                          |
| `inputs.json` | Ordered samples with unique IDs. Native samples carry a timeline and optional fixture overrides. Controlled samples bind an exact Node test and may supply a structured input. |
| `gt.json`     | Ground truth keyed by sample ID. Native graders receive the corresponding gold object. Controlled graders declare evidence filenames, expected values or required fields.      |

For example, the `silent` sample in PUBLIC-NTF-04 supplies a synthetic message
and a scripted review. The separate label requires a suppressed output, zero
Main messages and zero desktop receipts. A successful capture can still fail
those checks. An incomplete observation stays unknown. The seven notification
samples using this driver run through the suite CLI, which supplies each
input via `HH_EVAL_INPUT`. Other named component tests still own their
fixtures and some assertions. Their evidence contract is explicit in the case.

Keep labels out of inputs. Missing, orphaned and duplicate sample IDs
invalidate discovery. Bump the case revision when its meaning changes.
The catalog records a digest of the assembled definition. Offline scoring
uses frozen definitions, evidence and graders. `score --full-suite` also
checks the current catalog, including definition digests. Use plain
`score` for historical archives.

For a native case, a bare module name selects a shared script or grader in
`cases/`. Use `./script.mjs` or `./grader.mjs` for a module inside the new
directory. Keep module and directory names to letters, numbers, underscores
and hyphens. The runner snapshots these modules for replay. A script exports
`prepare` and returns `drive`, `capture` and `diagnose`. A grader exports
`requiredChecks` and `grade`, with optional `validateCase` for plan checks.
Run `node --test evals/tests/*.test.mjs` after changing the harness.

## Execution boundaries

1. [Catalog](harness/catalog.mjs) validates data and joins labels by ID. [Suite runner](harness/suite-runner.mjs) freezes the selected definitions, code and plans.
2. [Scheduler](harness/scheduler.mjs) admits jobs up to the requested concurrency and drains active jobs after a stop. Controlled tests share a checkout and run serially. Independent visibility plans preserve concurrent A/B trials.
3. [Native environment](harness/trial-environment.mjs) owns the clock, isolated Runtime, request selection and idempotent shutdown. [Controlled environment](harness/controlled-environment.mjs) snapshots tests and removes temporary checkout links on exit.
4. [HH adapter](harness/hh-adapter.mjs) exposes the public chat SDK and Gateway operations to native scripts. The [read-only observer](harness/durable-observer.mjs) isolates the remaining storage reads for cross-checking durable routing, work and delivery evidence. The visibility probe additionally needs native session records and fixture paths. Controlled tests may use internal service fixtures.
5. [Controlled scoring](harness/controlled-score.mjs) checks named TAP results and dispatches the declared grader over archived evidence. The native runner strips gold from trial inputs and scores captured evidence with the frozen grader. Keep trusted run archives private.

## Coverage

The public suite registers 19 scenarios. Five use the shared model Runner, one
uses an independent native visibility plan, and thirteen use named controlled
scenarios, including the gated installer-upgrade Case.

| Area                     | Public Cases                                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------------------- |
| Webhook routing          | PUBLIC-ROUTE-01, PUBLIC-ROUTE-RESPONSIBILITY-01, PUBLIC-MESSAGE-TRIAGE-01                       |
| Goal and Task            | PUBLIC-GOAL-TASK-01, PUBLIC-GOAL-SCOPE-01, PUBLIC-GOAL-PROGRESS-01, PUBLIC-GOAL-CONFIRMATION-01 |
| Handoff and notification | PUBLIC-HANDOFF-01, PUBLIC-NTF-01 through PUBLIC-NTF-05                                          |
| Reliability              | PUBLIC-RUN-01, PUBLIC-RUN-02, PUBLIC-RUN-03, PUBLIC-RUN-04, PUBLIC-RUN-06                       |
| Trial visibility         | PUBLIC-AGENT-VISIBILITY-01                                                                      |

The top-level reports.md and reports.json files retain the four Case verdicts. A native child without a report is recorded as unknown,
with the error in the JSON report, so other planned Cases remain in the summary.
Native runs retain their own frozen plans, scores and archive manifests. The
visibility Case uses its own two-slot plan so its peer observations remain
independent. Before native Trial admission, the Suite and standalone Runner require an effective permission preflight. The gate uses scripted model responses to make
the same bundled Codex driver that Runtime uses issue each synthetic file read. Its four managed native
sessions represent A/B Main and Goal. The gate requires an allowed read and
three explicit denials per session. The standalone Codex sandbox also checks one allowed and three forbidden reads on each side before admission. The real-model visibility run uses separate
native Turns for files and Tasks. It must pass all 54 checks across both trials.
Missing tool calls remain unknown. A passing gate cannot substitute for a
passing real-model run.

Controlled Cases archive TAP and required JSON evidence. Passing requires both a successful named test and a passing evidence grader. A failed assertion with a corroborated
product violation is a fail. Capture, setup, or contradictory evidence leaves
the verdict unknown. The installer-upgrade Case stays
not executed until the exact before-and-after artifacts and original executor
configuration can be supplied.

Distribution-specific inputs, identity, and installer acceptance use separate
plans and reports in their owning distribution.

Run only the native permission gate against an already built public checkout.

```sh
node evals/harness/native-permission-gate.mjs "$PWD" /path/to/native-permission-gate.json
```
