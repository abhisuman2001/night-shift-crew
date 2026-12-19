import type { JsonValue } from "@future-agi/omega-core";
import type { GitClient } from "../clients/git.js";
import type { GitHubClient } from "../clients/github.js";
import { checkDiffGate, type NumstatEntry, parseNumstat } from "../diff-gate.js";
import type { LogFields } from "../logger.js";
import { ensureBranch, ensureClosed, ensureMerged, ensurePr, ensurePushed } from "../probes.js";
import type { SleepFn } from "../retry.js";
import type { SafeRules } from "../rules.js";
import type { SonarIssue } from "../scout.js";
import { runTirion, type SupervisedRunner } from "../tirion.js";
import { type IssuePorts, type StepName, type StepPort, STEP_ORDER } from "./issue-workflow.js";

export interface SonarGate {
  projectStatus(projectKey: string, pullRequest?: string): Promise<string>;
}

export interface PortDeps {
  readonly issue: SonarIssue;
  readonly git: GitClient;
  readonly gh: GitHubClient;
  readonly sonar: SonarGate;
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
  return `Fix ${issue.rule} at ${issue.file}:${String(issue.line ?? 1)}: ${issue.message}. Change only ${issue.file}. Never touch .env files, migrations, auth code or package files.`;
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

/** Tirion's change, gated on the working tree, then committed. Skips Tirion when the commit already exists. */
async function fixStep(deps: PortDeps): Promise<Record<string, JsonValue>> {
  if ((await deps.git.numstat(deps.base)).trim() !== "") {
    return { fixed: "already-committed" };
  }
  const run = await runTirion({
    runner: deps.tirion,
    task: taskFor(deps.issue),
    cwd: deps.tirionRun.cwd,
    timeoutSeconds: deps.tirionRun.timeoutSeconds,
    resultFile: deps.tirionRun.resultFile,
    maxModelRequests: deps.tirionRun.maxModelRequests,
    sleep: deps.sleep,
  });
  if (!run.ok) {
    throw new Error(run.reason);
  }
  const untracked: NumstatEntry[] = (await deps.git.untrackedFiles()).map((path) => ({ path, added: 1, deleted: 0 }));
  const entries: NumstatEntry[] = [...parseNumstat(await deps.git.worktreeNumstat()), ...untracked];
  const gate = checkDiffGate(entries, deps.issue.file, deps.rules);
  if (!gate.ok) {
    throw new Error(`diff gate rejected the change: ${gate.reasons.join("; ")}`);
  }
  const commit = await deps.git.commitPath(deps.issue.file, `Fix ${deps.issue.rule} in ${deps.issue.file}`);
  return { fixed: "fixed", lines: gate.lines, commit };
}

/** Polls the PR's quality gate until it is OK or ERROR, or the poll budget runs out. */
async function pollGate(deps: PortDeps, pr: number): Promise<string> {
  for (let attempt = 0; attempt < deps.gatePolls; attempt += 1) {
    const status = await deps.sonar.projectStatus(deps.projectKey, String(pr));
    if (status === "OK" || status === "ERROR") {
      return status;
    }
    if (attempt < deps.gatePolls - 1) {
      await deps.sleep(deps.gateIntervalMs);
    }
  }
  return "TIMEOUT";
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
    branch: async () => ({ branch, branchAction: await ensureBranch(deps.git, deps.remote, branch, deps.base) }),
    fix: async () => fixStep(deps),
    checks: async () => {
      for (const command of deps.checkCommands) {
        await deps.runCheck(command);
      }
      return { checked: deps.checkCommands.length };
    },
    push: async () => ({ push: await ensurePushed(deps.git, deps.remote, branch) }),
    open_pr: async () => {
      const probe = await ensurePr(deps.gh, {
        head: branch,
        base: deps.base,
        title: `Fix ${deps.issue.rule} in ${deps.issue.file}`,
        body: `Automated fix for Sonar issue ${key} (${deps.issue.rule}): ${deps.issue.message}`,
        draft: deps.dryRun,
      });
      return { prNumber: probe.pr.number, prUrl: probe.pr.url, prAction: probe.action };
    },
    gate: async (state) => ({ gate: await pollGate(deps, numberField(state, "prNumber")) }),
    merge_or_close: async (state) => finishStep(deps, numberField(state, "prNumber"), stringField(state, "gate")),
  };
  const ports = {} as Record<StepName, StepPort>;
  for (const step of STEP_ORDER) {
    ports[step] = logged(deps.log, key, step, steps[step]);
  }
  return ports;
}
