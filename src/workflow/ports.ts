import type { JsonValue } from "@future-agi/omega-core";
import { deterministicDraft, type GateFacts, type Gatekeeper, type PrDraft, type PrFacts } from "../agents/gatekeeper-agent.js";
import type { GitClient } from "../clients/git.js";
import type { GitHubClient } from "../clients/github.js";
import { checkDiffGate, type NumstatEntry, parseNumstat } from "../diff-gate.js";
import { SonarError } from "../clients/sonar.js";
import type { LogFields } from "../logger.js";
import { ensureBranch, ensureClosed, ensureMerged, ensurePr, ensurePushed, startFreshBranch } from "../probes.js";
import type { SleepFn } from "../retry.js";
import type { SafeRules } from "../rules.js";
import type { SonarIssue } from "../scout.js";
import { keepsPartialEdit, runTirion, type SupervisedRunner } from "../tirion.js";
import { type IssuePorts, type StepName, type StepPort, STEP_ORDER } from "./issue-workflow.js";

export interface SonarGate {
  projectStatus(projectKey: string, pullRequest?: string): Promise<string>;
}

export interface PortDeps {
  readonly issue: SonarIssue;
  readonly git: GitClient;
  readonly gh: GitHubClient;
  readonly sonar: SonarGate;
  /** Writes the PR text and the gate-failure summary. Absent: the deterministic text is used. Never decides a merge. */
  readonly gatekeeper?: Gatekeeper;
  readonly tirion: SupervisedRunner;
  readonly tirionRun: {
    readonly cwd: string;
    readonly timeoutSeconds: number;
    readonly resultFile: string;
    readonly maxModelRequests: number;
  };
  readonly rules: SafeRules;
  readonly remote: string;
  readonly base: string;
  readonly projectKey: string;
  readonly checkCommands: readonly (readonly string[])[];
  readonly runCheck: (command: readonly string[]) => Promise<void>;
  /** Draft PRs only; the merge and close steps are skipped. */
  readonly dryRun: boolean;
  readonly gatePolls: number;
  readonly gateIntervalMs: number;
  readonly sleep: SleepFn;
  readonly log: { event(kind: string, fields: LogFields): Promise<void> };
}

export function branchNameFor(issueKey: string): string {
  return `nightshift/${issueKey}`;
}

function taskFor(issue: SonarIssue): string {
  return `Fix ${issue.rule} at ${issue.file}:${String(issue.line ?? 1)}: ${issue.message}. Edit only ${issue.file}, and no other file. Do not run any shell commands, builds or tests: the crew's Gatekeeper runs tsc and jest itself after your edit. Never touch .env files, migrations, auth code or package files.`;
}

function numberField(state: Readonly<Record<string, JsonValue>>, key: string): number {
  const value = state[key];
  if (typeof value !== "number") {
    throw new Error(`workflow state is missing ${key}`);
  }
  return value;
}

function stringField(state: Readonly<Record<string, JsonValue>>, key: string): string {
  const value = state[key];
  if (typeof value !== "string") {
    throw new Error(`workflow state is missing ${key}`);
  }
  return value;
}

/**
 * The diff gate for the branch's change against origin/base: it must not be empty, must change exactly the issue's
 * file, and must stay within the limits. Returns the changed line count.
 */
function gateDiff(deps: PortDeps, entries: readonly NumstatEntry[]): number {
  if (entries.length === 0) {
    throw new Error(`empty diff: ${branchNameFor(deps.issue.key)} has no change ahead of ${deps.remote}/${deps.base}`);
  }
  const gate = checkDiffGate(entries, deps.issue.file, deps.rules);
  if (!gate.ok) {
    throw new Error(`diff gate rejected the change: ${gate.reasons.join("; ")}`);
  }
  return gate.lines;
}

/**
 * Tirion's change, gated on the working tree, then committed. Skips Tirion only when origin/base...HEAD already
 * changes the issue's file. The gate runs on both paths, so a resumed branch is judged the same as a fresh one.
 */
async function fixStep(deps: PortDeps): Promise<Record<string, JsonValue>> {
  const committed = parseNumstat(await deps.git.numstat(`${deps.remote}/${deps.base}`));
  if (committed.some((entry) => entry.path === deps.issue.file)) {
    return { fixed: "already-committed", lines: gateDiff(deps, committed) };
  }
  return runFix(deps, taskFor(deps.issue), `Fix ${deps.issue.rule} in ${deps.issue.file}`);
}

/** Runs Tirion on the branch, gates the working tree against HEAD, and commits the change with the given message. */
async function runFix(deps: PortDeps, task: string, message: string): Promise<Record<string, JsonValue>> {
  const run = await runTirion({
    runner: deps.tirion,
    task,
    cwd: deps.tirionRun.cwd,
    timeoutSeconds: deps.tirionRun.timeoutSeconds,
    resultFile: deps.tirionRun.resultFile,
    maxModelRequests: deps.tirionRun.maxModelRequests,
    sleep: deps.sleep,
  });
  const untracked: NumstatEntry[] = (await deps.git.untrackedFiles()).map((path) => ({ path, added: 1, deleted: 0 }));
  const entries: NumstatEntry[] = [...parseNumstat(await deps.git.worktreeNumstat()), ...untracked];
  if (!run.ok) {
    if (!keepsPartialEdit(run, entries.length > 0)) {
      throw new Error(run.reason);
    }
    await deps.log.event("tirion.partial", { issue: deps.issue.key, message: "edit kept, verification left to Gatekeeper", reason: run.reason });
  }
  if (entries.length === 0) {
    throw new Error(`empty diff: Tirion left no change to commit in ${deps.issue.file}`);
  }
  gateDiff(deps, entries);
  const commit = await deps.git.commitPath(deps.issue.file, message);
  // The gate runs again on the branch as committed, so an earlier commit on the branch is judged too.
  const lines = gateDiff(deps, parseNumstat(await deps.git.numstat(`${deps.remote}/${deps.base}`)));
  return { fixed: "fixed", lines, commit };
}

/** Polls the PR's quality gate until it is OK or ERROR, or the poll budget runs out. */
async function pollGate(deps: PortDeps, pr: number): Promise<string> {
  for (let attempt = 0; attempt < deps.gatePolls; attempt += 1) {
    const status = await gateStatus(deps, pr);
    if (status === "OK" || status === "ERROR") {
      return status;
    }
    if (attempt < deps.gatePolls - 1) {
      await deps.sleep(deps.gateIntervalMs);
    }
  }
  return "TIMEOUT";
}

/** A 404 means Sonar has not finished the pull request's analysis yet, so it reads as pending; other errors fail the step. */
async function gateStatus(deps: PortDeps, pr: number): Promise<string> {
  try {
    return await deps.sonar.projectStatus(deps.projectKey, String(pr));
  } catch (error) {
    if (error instanceof SonarError && error.status === 404) {
      return "PENDING";
    }
    throw error;
  }
}

/** Tirion's task for the one retry, after the quality gate for the PR returned ERROR, with the Gatekeeper's summary. */
function retryTaskFor(issue: SonarIssue, pr: number, summary: string): string {
  return `${taskFor(issue)} The quality gate for pull request ${String(pr)} failed after the first fix; fix what is still wrong in ${issue.file} and change nothing else. Gatekeeper's summary: ${summary}`;
}

/** The Sonar rule page for a rule key, on SonarCloud's standard coding-rules path. */
function sonarRuleUrl(rule: string): string {
  return `https://sonarcloud.io/coding_rules?open=${encodeURIComponent(rule)}`;
}

/** The Gatekeeper writes the PR text, logged as a hand-off. Without a Gatekeeper the deterministic text is used. */
async function writePr(deps: PortDeps, facts: PrFacts): Promise<PrDraft> {
  if (deps.gatekeeper === undefined) {
    return deterministicDraft(facts);
  }
  await deps.log.event("handoff", { from: "fixer", to: "gatekeeper", issue: facts.issueKey, message: `handoff fixer->gatekeeper issue=${facts.issueKey} rule=${facts.rule}` });
  return deps.gatekeeper.describePr(facts);
}

/** The gate-failure summary for the Fixer's retry, one line, logged as the hand-off gatekeeper->fixer. */
async function gateSummary(deps: PortDeps, pr: number, gate: string): Promise<string> {
  const facts: GateFacts = { issueKey: deps.issue.key, prNumber: pr, gate, rule: deps.issue.rule, file: deps.issue.file };
  const raw = deps.gatekeeper === undefined ? `Sonar quality gate ${gate} on PR ${String(pr)}; fix what is still wrong in ${deps.issue.file}.` : await deps.gatekeeper.summarizeGateFailure(facts);
  const summary = raw.replace(/\s+/g, " ").trim().slice(0, 400);
  await deps.log.event("handoff", { from: "gatekeeper", to: "fixer", issue: deps.issue.key, message: `handoff gatekeeper->fixer issue=${deps.issue.key} retry=1 summary=${summary}` });
  return summary;
}

/** Bounded fix retries: an ERROR gate sends the issue back to fix at most this many times. */
const MAX_FIX_ATTEMPTS = 1;

/**
 * Polls the gate. On ERROR, and only while fixAttempts is under the cap, it runs fix again on the branch,
 * pushes the new commit and polls once more. A failed retry records ERROR, so the issue closes.
 */
async function gateStep(deps: PortDeps, state: Readonly<Record<string, JsonValue>>): Promise<Record<string, JsonValue>> {
  const pr = numberField(state, "prNumber");
  const attempts = typeof state["fixAttempts"] === "number" ? state["fixAttempts"] : 0;
  const status = await pollGate(deps, pr);
  if (status !== "ERROR" || attempts >= MAX_FIX_ATTEMPTS) {
    return { gate: status, fixAttempts: attempts };
  }
  const summary = await gateSummary(deps, pr, status);
  try {
    await runFix(deps, retryTaskFor(deps.issue, pr, summary), `Fix ${deps.issue.rule} in ${deps.issue.file} (retry after quality gate ERROR)`);
    await ensurePushed(deps.git, deps.remote, branchNameFor(deps.issue.key));
  } catch (error) {
    return { gate: "ERROR", fixAttempts: attempts + 1, retryError: error instanceof Error ? error.message : String(error) };
  }
  return { gate: await pollGate(deps, pr), fixAttempts: attempts + 1 };
}

/** Merges on a passing gate and closes with needs-human otherwise. Dry runs never merge or close. */
async function finishStep(deps: PortDeps, pr: number, gate: string): Promise<Record<string, JsonValue>> {
  if (deps.dryRun) {
    return { terminal: "draft-only" };
  }
  if (gate === "OK") {
    return { terminal: "merged", mergeAction: await ensureMerged(deps.gh, pr) };
  }
  return {
    terminal: "closed",
    closeAction: await ensureClosed(deps.gh, pr, `Sonar quality gate ${gate}; closed for a human to review.`),
  };
}

/** Wraps a port so each step writes step.started and step.finished or step.failed to the run log. */
function logged(log: PortDeps["log"], issueKey: string, step: StepName, port: StepPort): StepPort {
  return async (state) => {
    await log.event("step.started", { issue: issueKey, step });
    try {
      const output = await port(state);
      await log.event("step.finished", { issue: issueKey, step });
      return output;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await log.event("step.failed", { issue: issueKey, step, error: message });
      throw error;
    }
  };
}

/** Binds the real clients to the seven workflow steps for one issue. */
export function createIssuePorts(deps: PortDeps): IssuePorts {
  const key = deps.issue.key;
  const branch = branchNameFor(key);
  const steps: Record<StepName, StepPort> = {
    branch: async (state) => {
      // A retry starts clean: the old branch goes unless it holds a commit, and the branch is cut from the current base.
      const freshAction = state["retry"] === true ? await startFreshBranch(deps.git, deps.remote, branch, deps.base) : "none";
      return { branch, freshAction, branchAction: await ensureBranch(deps.git, deps.remote, branch, deps.base) };
    },
    fix: async () => fixStep(deps),
    checks: async () => {
      for (const command of deps.checkCommands) {
        await deps.runCheck(command);
      }
      return { checked: deps.checkCommands.length };
    },
    push: async () => ({ push: await ensurePushed(deps.git, deps.remote, branch) }),
    open_pr: async (state) => {
      // GitHub refuses a PR with no commits between base and head, so the guard fails here with a clear reason.
      if ((await deps.git.commitsAhead(`${deps.remote}/${deps.base}`, branch)) === 0) {
        throw new Error(`branch ${branch} has no commits ahead of ${deps.remote}/${deps.base}; no pull request opened`);
      }
      const facts: PrFacts = {
        issueKey: key,
        rule: deps.issue.rule,
        ruleUrl: sonarRuleUrl(deps.issue.rule),
        file: deps.issue.file,
        message: deps.issue.message,
        lines: typeof state["lines"] === "number" ? state["lines"] : 0,
      };
      const draft = await writePr(deps, facts);
      const probe = await ensurePr(deps.gh, {
        head: branch,
        base: deps.base,
        title: draft.title,
        body: draft.body,
        draft: deps.dryRun,
      });
      return { prNumber: probe.pr.number, prUrl: probe.pr.url, prAction: probe.action };
    },
    gate: async (state) => gateStep(deps, state),
    merge_or_close: async (state) => finishStep(deps, numberField(state, "prNumber"), stringField(state, "gate")),
  };
  const ports = {} as Record<StepName, StepPort>;
  for (const step of STEP_ORDER) {
    ports[step] = logged(deps.log, key, step, steps[step]);
  }
  return ports;
}
