# night-shift-crew: plan

This is the plan as originally written. The "Verified facts" and "Plan adjustments" sections at the end supersede any earlier statement they contradict.

## What I verified

- **Workspace:** `F:\Hackathons\Night-shift-hackathon` contains only `.omega/` (`chat-sessions.v2`, `chat.config.json`, `config-history.json`, `.gitignore`). The crew project starts from scratch.
- **Tirion headless flags** from `tirion --help`:
  - `--prompt "<task>"` runs one turn and prints the answer.
  - `--cd <DIR>` sets the working folder, so the Fixer can point it at `work/target/...`.
  - `--prompt-permission-mode` takes `allow-and-record` (default), `auto-approve-ask`, or `fail-on-ask`.
  - Network is denied unless `--allow-network` is passed.
  - `--timeout <SECONDS>` bounds a run; on expiry it exits `143`.
  - `--result-file <FILE>` writes a JSON result per run.
  - `--output-last-message <FILE>` saves the final message.
  - `--session-id` / `--resume-existing` allow a named, resumable session.
  - Exit codes: `0` ok, `1` failed, `75` provider unreachable (safe to retry), `143` timed out or terminated.
- **Not verified:** I did not read the Omega packages or the cookbook examples (39, 41, 52) on github.com/future-agi/omega, and I did not check Civic_Track's `server/` build and test scripts. Those are the first things to confirm before coding.

## Package constraint conflict

You asked for only three npm packages. The hygiene asks need TypeScript, ESLint and Vitest, and none of those ship inside the three Omega packages. Those are the decision in the question below.

## File layout

```
night-shift-crew/
  package.json  tsconfig.json (strict)  eslint.config.js  vitest.config.ts
  .env.example  README.md  sonar-project.properties
  config/safe-rules.json                  rule allowlist
  .github/workflows/ci.yml                lint, test+coverage, Sonar scan
  src/
    index.ts                              entry: start or resume the shift
    config.ts                             env parsing and defaults (SHIFT_HOURS=7)
    state/store.ts                        atomic JSON writes (tmp file + rename), lock file
    state/machine.ts                      step transitions, terminal states, retry counter
    log/logger.ts                         run.jsonl + run.log writer
    clients/sonar.ts                      api/issues/search, qualitygates/project_status, retry/backoff
    clients/github.ts                     gh CLI wrapper: branch, PR list/create/merge/close, labels
    clients/git.ts                        local clone in work/target/, branch and push helpers
    agents/scout.ts                       picks safe issues, writes queue
    agents/fixer.ts                       branch + Tirion run + diff gate
    agents/gatekeeper.ts                  local checks, push, PR, gate poll, merge/close
    agents/reporter.ts                    morning-report.md / .html, Discord post
    workflow/issue-workflow.ts            runs one issue through the steps
    workflow/shift.ts                     deadline loop: scout, batches, sleep between cycles
  test/                                   mirrors src/, plus fakes for the network
  test/pull-plug/                         fake Sonar/GitHub HTTP server, stub tirion script
  config/, runs/<date>/                   runtime output (gitignored)
  work/target/                            the crew's own clone (gitignored)
```

## Workflow and step design

Each issue moves through: `picked → branched → fixed → checked → pushed → pr_opened → gate_result → merged | closed`, with `failed` (reason recorded) reachable from any step.

- **picked:** Scout writes the queue. The ledger keeps every issue key already attempted, so an issue merged but not yet re-analysed by Sonar is not picked again.
- **branched:** the branch `nightshift/<issueKey>` is created only if absent locally or on `origin`.
- **fixed:** Tirion runs with `--cd work/target`, `--timeout`, and `--result-file` into `runs/<date>/tirion/<key>.json`. Diff gate: changed files must equal the issue's one file; added+deleted lines ≤ `MAX_DIFF_LINES`; no protected paths.
- **checked:** Gatekeeper runs `npm run build && npm test` where present, in the server and client folders.
- **pushed:** plain `git push`, never force. A non-fast-forward rejection marks the issue failed.
- **pr_opened:** `gh pr create` only after `gh pr list --head nightshift/<key> --state all` finds no PR.
- **gate_result:** polls Sonar `project_status?pullRequest=N` until it returns a final status or times out.
- **merged / closed:** squash-merge on gate OK, local checks OK and diff small. On gate failure, the Fixer gets one retry with the PR's new issues in the prompt. A second failure closes the PR, adds `needs-human`, and records why.

## Resume and idempotency

- Each step writes its result atomically (temp file, then rename) before the next step starts. On restart, the state is loaded and the issue resumes at its saved step.
- Before acting, each step probes the real world:
  - branched: branch exists → reuse it.
  - fixed: branch already has the issue's commit → skip Tirion.
  - pushed: remote SHA equals local HEAD → skip.
  - pr_opened: an open PR for the head branch → reuse its number; a merged or closed one → jump to the matching terminal step.
  - merged: `gh pr view` shows `MERGED` → success with no second merge.
- A lock file with the PID stops two crews running at once. A stale lock whose PID is dead is reclaimed.
- SIGINT/SIGTERM: finish or abandon the current step, flush state, exit. The next start logs `process started` and `resumed from step X of issue Y`.
- Shift loop: stops picking new issues at the deadline; sleeps between cycles; re-scans Sonar between batches.
- Retries: Sonar and GitHub 429/5xx/network errors use exponential backoff with jitter and honour `Retry-After`. Tirion exit `75` retries; `1` or `143` retries once, then fails the issue and moves on.

## Test list (vitest, with coverage)

- **State machine:** legal transitions; illegal transition throws; terminal states are final; `failed` reachable from each step; the fix-retry counter stops at one.
- **Resume:** for each saved step, the run resumes there and earlier steps are not re-run (action counters are checked).
- **Idempotency:** branch exists; PR already open (no second `create`); PR already merged (no merge call); push already up to date; crash between temp write and rename leaves the previous state intact.
- **Lock:** second instance refused; stale lock reclaimed.
- **Scout:** allowlist applied; `.env*`, migrations, auth and package files skipped; cap at `MAX_FIXES_PER_NIGHT`; ledger dedupe; severity ordering.
- **Diff gate:** over the limit rejected; another file touched rejected; empty diff → failed.
- **Tirion runner:** argument building, prompt quoting on Windows, timeout and exit-code mapping, retry counts.
- **Sonar client (mocked network):** token auth, pagination, 429 backoff with `Retry-After`, 5xx and network retries, give-up behaviour.
- **GitHub client (mocked `gh`):** PR lookup, create, merge, close, label, rate-limit handling.
- **Gatekeeper:** gate OK → merge; gate ERROR → one Fixer retry; second ERROR → close and label; poll timeout.
- **Logger:** one JSONL line per event with timestamp and step; `process started` and `resumed` events; readable `run.log`.
- **Config:** defaults (`SHIFT_HOURS=7`); invalid values rejected with a clear message.
- **Reporter:** markdown and HTML from a fixture `run.jsonl`; failures listed first; HTML escapes all text; Discord post only when the URL is set, and truncated to fit.
- **Pull-the-plug test (`npm run test:pull-plug`):** a fake Sonar/GitHub server and a stub `tirion` run a shift; the process is killed with SIGKILL at random steps and restarted. It asserts: one PR per branch, exactly one terminal state per issue, no repeated finished step.

Coverage target: at least 80% overall, and the state machine, idempotency and client modules should be close to 100%.

## Other notes

- **Config:** `.env.example` lists `SONAR_TOKEN`, `SONAR_ORG`, `SONAR_PROJECT_KEY`, `GITHUB_TOKEN`, `TARGET_REPO`, `MAX_FIXES_PER_NIGHT`, `MAX_DIFF_LINES`, `SHIFT_HOURS`, `DISCORD_WEBHOOK_URL`, and model settings.
- **CI:** `ci.yml` runs lint, tests with coverage, and the SonarQube Cloud scan on push and PR, using `SONAR_TOKEN` as a secret.
- **Running the shift:** a long-running local process, started manually or through Task Scheduler. GitHub Actions is not used for the 7-hour run.
- **Sonar endpoints** (`issues/search`, `project_status`) must be checked against SonarQube Cloud's docs before coding.

## Decided

- **Recipe 53 package (user, revision 2):** the fourth package `@future-agi/omega-code-worker-adapter` is allowed, for recipe 53's admission, review and merge records. It is still not installed; it is added at build time. The `@omega` scope stays off-limits.

## Still open (superseded by Revision 2 where they conflict)

- **Dev tooling:** resolved. TypeScript, ESLint, Vitest and `@vitest/coverage-v8` are allowed as dev-only dependencies; runtime dependencies stay the three Omega packages.
- **Start build:** held. Nothing is built or installed until the user asks.

---

## Verified facts

- `future-agi/omega` has `examples/cookbook/39-crash-safe-workflow`, `41-nightly-scheduled-agent` and `52-supervise-cli-subagents`. Example 52 is the one for running a coding agent as a worker.
- Civic_Track `server/` scripts: `build` = `tsc`, `test` = `jest`, `lint` = `eslint src/**/*.ts`. `tsc` currently passes with no errors.
- Civic_Track has **no test files**, so plain `npm test` fails with "No tests found".
- Civic_Track has `server/.env`, `client/.env` and `server/database.sqlite` committed.

## Plan adjustments

- **Example 52 name:** the reference is `52-supervise-cli-subagents`, not just "52". Its pattern is the basis for running Tirion as a worker.
- **Gatekeeper local checks** replace `npm run build && npm test`:
  - Server: `npx tsc --noEmit` and `npx jest --passWithNoTests`.
  - A run with no test files is recorded as **"no tests in target"** in `morning-report.md` and `.html`. It is not a failure.
  - Client: run its build check only if it exists; the same no-tests rule applies.
- **Protected files** (never read, edited, staged or committed by the crew):
  - `server/.env`, `client/.env`, `server/database.sqlite`, and any other `.env*` file.
  - Scout skips any issue whose file is one of these or sits under `migrations/`, `auth/` or in a package file.
  - Gatekeeper stages only the Fixer's one changed file, never `git add -A`. The diff gate rejects any change to a protected path.
  - Tirion's prompt states the protected list, and `--cd work/target` is a clone, not the user's checkout.
- **Optional:** the target's `lint` script (`eslint src/**/*.ts`) may run as an extra local check, but it is not required for a fix to merge until its baseline is known.
- **Unchanged:** the test list, and the decision to run the shift as a local process rather than in GitHub Actions. Still unverified: the Omega package APIs and the Sonar endpoint details.

---

## Revision 2: Omega-native design

This revision supersedes the earlier sections it contradicts: the hand-rolled `state/store.ts` and `state/machine.ts`, the file layout's agent modules, the "Resume and idempotency" mechanics, the Tirion invocation, and the scheduling assumption. The test list and the SonarQube/Civic_Track facts still hold.

### Verified by reading (sources: the Omega cookbook pages on github.com/future-agi/omega, read through webfetch; no source code)

- **Recipe 39 (crash-safe workflow):** `defineWorkflow` builds the graph; `AgentWorkflowRunner` runs and resumes it. Steps are `inputStep`, `toolStep`, `agentStep` and `outputStep`. `toolStep` has `retry: { maxAttempts, backoffMs }`. A checkpoint is taken after each superstep and passed to `onEvent` as `workflow.checkpointed`; the runner awaits the handler, so a synchronous write-through saver is on disk before the next step starts. The saver writes to a temp file and renames it. Resume is `runner.resume(workflow, { input }, { checkpoint })`, and it checks that the checkpoint's step and edge ids exist in the workflow.
- **Recipe 39 limits:** the step running when the process died runs again on resume, because checkpoints are taken only between supersteps. Steps in the same superstep are checkpointed together. External calls need an idempotency key. A tool step with no durable tool journal prints `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`. An agent step with `tools: []` is offered no tools. `omega workflow run` saves only when the run returns, so a custom saver is needed for crash recovery.
- **Recipe 41 (nightly scheduled agent):** `omega durable-task due-run` queues one run per schedule epoch, keyed by `scheduleId::taskId::epochId`. `omega worker` drains the queue. `lastRunAt` in the schedule file moves forward only after a success. A missed night is caught up one per tick, oldest first, and each is a full agent run. The CLI worker serves only the echo model, an OpenAI-compatible endpoint, or Anthropic, and cannot build a Vertex provider. Other models need a `DurableRunWorker` in your own process. Omega does not call the tick on a clock; cron or a scheduler does.
- **Recipe 52 (supervise CLI subagents):** `CommandSubagentRunner.run` takes a `SubagentProfile` (command, args, env, `timeoutMs`, default 120,000 ms). The task goes to the child's stdin. The status is `succeeded`, `failed`, `timed_out` or `cancelled`. `LocalSandbox` with `inheritEnv: false` gives the child only PATH, HOME, temp variables and the profile env; the shell is not confined unless `confineShell` is set. `SubagentSupervisor` offers `start`, `wait` and `cancel`, and persists sessions through `FileSubagentSessionStore`. `sweepStaleSessions()` marks unfinished sessions failed, but only those whose `supervisorId` matches, so a fixed `supervisorId` is needed for a restarted process to sweep its predecessor's sessions. `compareSubagentSessionReplays` gives a regression verdict.
- **Recipe 53 (delegated worker admission):** it imports `@future-agi/omega-code-worker-adapter`, which is not one of the three allowed packages. It also needs the `omega` CLI. Its review, merge and rest records are the lead-runs-its-own-check pattern. Its gates are real, but it does not fit without a decision (see Open decisions).
- **Tirion headless help:** `--prompt-permission-mode` takes `allow-and-record` (default), `auto-approve-ask` or `fail-on-ask`. `--timeout <SECONDS>` exits `143` on expiry. `--result-file <FILE>` writes a result JSON. `--cd <DIR>`. `--max-model-requests <N>` caps requests per turn. Network is off unless `--allow-network` is passed.

### Verified or disproved in this environment

- `node_modules` does not exist. None of the three Omega packages are installed, so no package API has been read from code.
- Tirion has **no `--model` flag** in its headless help. There is `--build-base-model`, which is for Build, not the Fixer. A model comes from provider and model defaults (`--no-default` re-runs startup selection) or a model profile (`[model_profiles.<name>]`). How to pin `claude-sonnet-5-5` is **unverified**.
- Tirion's headless help shows **no stdin task input**. The task goes in `--prompt`, so the Fixer's task must fit in one argument.
- Tirion's `--result-file` description lists exit classification, turn ids and model requests. **No cost field is documented in what I could read.** The budget guard below depends on this and is unverified.

### Still unverified

- The Omega package exports (the cookbook imports `@omega/core`, and the npm names must be checked after install).
- Whether `AgentWorkflowRunner`, `SubagentSupervisor` and the `omega` CLI are exported by the three allowed packages, or by the fourth (`@future-agi/omega-code-worker-adapter`).
- Conditional edges for the one-retry loop (the Gatekeeper-to-Fixer edge). This revision implements the retry as bounded code, not as a graph edge.
- Whether the tool journal (`OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`) can be set up, and what its setup is.
- Tirion's model pin, its cost reporting, and whether `TIRION_*` provider keys reach the sandboxed child (`tirion doctor` should show this).
- Durable-task run time limits, which matter for a 7-hour run.
- SonarQube Cloud's technical-debt metric endpoint and the Automatic Analysis rule (the two-analysis conflict in item 9 is from general knowledge, not a read doc).

### 1. Durability on Omega

- **The pipeline is an Omega workflow, one per issue.** Workflow id `nightshift-<issueKey>`. Steps:
  - `inputStep` (the queue entry)
  - `toolStep` `branch` (idempotent probe, then create the branch)
  - `toolStep` `fix` (supervised Tirion, see item 3; then the diff gate)
  - `toolStep` `checks` (`npx tsc --noEmit`, `npx jest --passWithNoTests`)
  - `toolStep` `push` (probe `ls-remote`, then `git push`, no force)
  - `toolStep` `open_pr` (probe `gh pr list --head`, then `gh pr create`)
  - `toolStep` `gate` (poll Sonar `project_status?pullRequest=N` until final or timeout)
  - `agentStep` `gatekeeper` (judgement, see item 2)
  - `toolStep` `merge_or_close` (probe PR state, then squash-merge or close with `needs-human`)
  - `outputStep` (the terminal state)
- **Checkpoints on disk.** A saver passed as `onEvent` writes `runs/<date>/checkpoints/<issueKey>.json` on each `workflow.checkpointed` event. It writes to a `.tmp` file and renames it, as in recipe 39. The saver throws on a write error, which fails the run rather than skipping the checkpoint.
- **Resume.** On start, each unfinished issue checkpoint is read and the run is resumed with `runner.resume(workflow, { input }, { checkpoint })`. The log records `resumed from step X of issue Y`. A fresh start logs `process started`.
- **Idempotency probes stay.** Omega re-runs the in-flight step on resume, so each tool step probes the real world first: branch exists, remote SHA equals local HEAD, PR exists (open, merged or closed), PR already merged. The probes are the only idempotency mechanism; the state machine and its state file are removed.
- **The retry-once loop** runs in code: `fixAttempts` is part of the workflow input, and the Gatekeeper's failed gate sends the issue back to `fix` once before closing it. This avoids depending on conditional edges (unverified).
- **Scout** is a workflow too. It runs once per batch before the per-issue workflows.
- **Reporter** is a workflow after the batches end. Its facts come from `run.jsonl`, not from in-memory state, so it counts crashes and resumes correctly.
- **Tool journal.** Recipe 39's warning says the in-flight tool step reruns. We accept that and rely on the probes. Setting up a journal is a possible improvement, unverified.

### 2. Omega agents with roles

- **Scout** is an `agentStep` (model from env, default `anthropic:claude-haiku-5-5`). The deterministic allowlist, path denylist and cap run first. Only candidates that pass go to the model, which rates each one's risk (low, medium, high). The model can drop a candidate but cannot add one. The denylist (`.env*`, `server/.env`, `client/.env`, `server/database.sqlite`, `migrations/`, `auth/`, package files) is applied before the model sees anything.
- **Gatekeeper** is an `agentStep` that writes the PR body and, on a gate failure, the summary of the new Sonar issues for the Fixer's single retry. Its output never decides a merge.
- **Reporter** is an `agentStep` that writes the morning narrative from the facts it is given. The counts, the failures and the "Needs you" list are computed in code.
- **Guards always win.** Allowlist, denylist, diff gate, protected-path check, check results and the gate result are code. A model verdict cannot override them.
- Hand-offs are workflow edges: Scout produces the queue, the issue workflows consume it, and the Reporter reads the outcomes.

### 3. Tirion as a supervised worker

- The Fixer's Tirion run goes through `CommandSubagentRunner` with a `SubagentSupervisor`, as in recipe 52. Profile: command `tirion`, args `["--prompt", <task>, "--cd", "work/target", "--prompt-permission-mode", "fail-on-ask", "--timeout", <s>, "--result-file", "runs/<date>/tirion/<key>.json"]`. No `--allow-network`.
- The task is passed in `--prompt`, not stdin, because the help shows no stdin input. The task text is kept short.
- Sandbox: `LocalSandbox` with `inheritEnv: false`. The shell is not confined, so the Fixer's diff gate and protected-path check are the real controls for what Tirion changes.
- Runaway: `supervisor.cancel` on the session when the profile timeout or Tirion's own `--timeout` fires. The `timed_out` and `cancelled` statuses map to a retry, then `failed`.
- Worker died: the crew uses a fixed `supervisorId` (for example `night-shift-crew`). On restart, `sweepStaleSessions()` marks the dead run's sessions failed. The workflow then resumes at `fix` and re-runs it. The branch probe and the diff gate make that safe.
- **Recipe 53** (admission, review, merge, rest) is used for the Gatekeeper's review step. The user allowed its fourth package, `@future-agi/omega-code-worker-adapter`. A worker's change is admitted, reviewed and merged through its records, and the Gatekeeper's deterministic guards still decide the merge.

### 4. Scheduling: why the shift is not a durable-task run

- **Decision:** the shift is a process started by Windows Task Scheduler (or run by hand). It is not queued through `durable-task`.
- **Reasons:**
  - Recipe 41 runs one agent run per epoch. The shift is one long loop of batches with sleeps. Its durability comes from the per-issue checkpoints, not from the queue.
  - Recipe 41's catch-up rule runs each missed night as a full agent run. A few missed nights could start several shifts at once.
  - The CLI worker serves only echo, an OpenAI-compatible endpoint or Anthropic. Whether it can serve `claude-haiku-5-5` and run a 7-hour job is unverified.
- **Revisit if:** `durable-task` run limits allow a 7-hour run, and the worker can serve the configured model. Until both are verified, the shift is not queued.

### 5. Package names

- Only `@future-agi/omega-core`, `@future-agi/omega-sdk` and `@future-agi/omega-memory` are installed. Code imports these names. The `@omega/*` names in the cookbook are not used, and nothing from the `@omega` scope is installed.
- Recipe 53's `@future-agi/omega-code-worker-adapter` is the allowed fourth package (user decision, revision 2). It is installed at build time, and its exports are unverified until then.

### 6. Tirion flags for unattended runs

- `--prompt-permission-mode fail-on-ask`: an overnight run never waits for a person.
- `--timeout <seconds>` and `--result-file`.
- `--cd work/target`.
- No `--allow-network`.
- `--max-model-requests <N>` as a cap on each Fixer turn, as a second cost bound.
- **Model:** the `claude-sonnet-5-5` pin is not verified. There is no `--model` flag, so the pin goes in a model profile or provider default, and the plan checks it with `tirion providers` and `tirion doctor` before use. If neither works, the Fixer uses Tirion's default and the report says so.

### 7. Budget guard

- Each Tirion run's cost is read from its `--result-file` if the field exists. The crew sums it and stops picking new issues once the total passes `MAX_SPEND_USD` (default 3).
- **Unverified:** no cost field is documented. If there is none, Tirion's spend cannot be measured, and the guard can only count runs and requests (`--max-model-requests`). That is a weaker guard, and the report must say so.
- Omega agent spend (Scout, Gatekeeper, Reporter) is added to the total only if the Omega packages expose usage. Unverified.
- The morning report shows `tonight cost $X`, with the parts marked as measured or estimated.

### 8. Morning report

- **SonarQube before/after:** open issues by type and the technical-debt total, read at the start and end of the shift. The exact measure key is unverified (likely `sqale_index`).
- **"Needs you" list** includes standing risks the crew finds but must not fix. For Civic_Track: `server/.env`, `client/.env` and `server/database.sqlite` are committed. Those are reported only, never read, edited or committed.

### 9. SonarQube for this repo

- The night-shift-crew SonarQube project's **Automatic Analysis must be turned off**, because it cannot run together with the CI scanner (general knowledge; unverified against the docs). The README states this, and the CI workflow is the only analysis source.

---

## Verified in the installed packages (1.5.0, pinned exact)

Read from `node_modules/@future-agi/*/dist/*.d.ts`. Each package's root `index.d.ts` re-exports the modules named below.

| Symbol | Package | Declared in |
| --- | --- | --- |
| `defineWorkflow`, `inputStep`, `agentStep`, `toolStep`, `outputStep`, `workflowEdge` | `@future-agi/omega-core` | `dist/framework.d.ts` |
| `AgentWorkflowRunner` (`run`, `resume`) | `@future-agi/omega-core` | `dist/workflow.d.ts` |
| `CommandSubagentRunner` (`run`) | `@future-agi/omega-core` | `dist/subagents.d.ts` |
| `SubagentSupervisor` (`start`, `wait`, `cancel`, `sweepStaleSessions`) | `@future-agi/omega-core` | `dist/subagents.d.ts` |
| `FileSubagentSessionStore` | `@future-agi/omega-core` | `dist/subagents.d.ts` |
| `LocalSandbox` (policy: `antiLeak`, `confineShell`, `extraWritablePaths`, `inheritEnv`, `secretEnv`, `timeoutMs`) | `@future-agi/omega-core` | `dist/sandbox.d.ts`, `dist/types.d.ts` |
| `createOmegaCodeWorkerAdapterSubagentProfile`, `createOmegaCodeWorkerLanePolicy`, `createOmegaCodeWorkerAdapterKitResult` (recipe 53 helpers) | `@future-agi/omega-code-worker-adapter` | `dist/index.d.ts` |

Resolved from the code:

- The checkpoint hook is `AgentWorkflowRunnerOptions.onCheckpoint(checkpoint, context)`, with `durability: "sync"` as the default. A write failure rejects `run`/`resume`, so the checkpoint is on disk before the next step.
- `resume(workflow, input, { checkpoint })` takes `allowGraphChange` and `allowUnfingerprintedCheckpoint`. Checkpoints carry a `graphFingerprint`.
- `AgentWorkflowRunnerOptions.journal: false` turns the tool journal off. The crew uses it, because the Scout's probes are the idempotency mechanism.
- `SubagentSupervisor` takes `supervisorId`, `maxDepth` (default 3) and `maxConcurrent` (default 20). `sweepStaleSessions` only sweeps records whose `supervisorId` matches, so the crew uses a fixed id.
- `SubagentProfile.timeoutMs` and `CommandSubagentRunner.defaultTimeoutMs` (default 120,000 ms) are the runaway limits.

Still unverified: the exact `LocalSandboxPolicy` root field name (the compiler will check it at M2), the durable-task run limits, and Tirion's model pin and cost field.
