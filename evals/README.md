# Public HH evaluation

The public repository maintains the shared evaluation Runner, Case registry, and archive format. Synthetic cases start an isolated public Runtime Service and use the Webhook or the Goal conversation API. Distribution-specific cases use the owning distribution’s product entry points and reports.

Build the checkout with the locked dependencies and configure an authenticated local Codex CLI. Run the following from the repository root on a POSIX host.

```sh
scratch=$(mktemp -d)
node evals/harness/harness-setup.mjs "$PWD" "$scratch/setup"
node evals/run.mjs suite --list
node evals/run.mjs suite --setup "$scratch/setup" --parallel 4 --out "$scratch/suite"
node evals/harness/eval.mjs score --out "$scratch/suite/run"
```

Use repeated --case flags to select specific Case IDs. The Suite retains the selected registry, and the Run retains both reports, the frozen Plan and grader, and structured evidence. Keep the local Run private. Its temporary product workspace can contain runtime state. For a release comparison, prepare each version separately, keep the Case definitions, runner, model, and execution settings fixed, and retain the original reports.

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

The top-level reports.md and reports.json files retain the four Case verdicts.
Native runs retain their own frozen plans, scores and archive manifests. The
visibility Case uses its own two-slot plan so its peer observations remain
independent. Controlled Cases require their exact registered tests to pass and
archive TAP and required JSON evidence. The installer-upgrade Case stays
not executed until the exact before-and-after artifacts and original executor
configuration can be supplied.

Distribution-specific inputs, identity, and installer acceptance use separate
plans and reports in their owning distribution.
