import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { SubagentRunResult, SubagentSessionRecord } from "@future-agi/omega-core";
import type { GitClient } from "./clients/git.js";
import type { GitHubClient, PullRequest } from "./clients/github.js";
import { loadSafeRules, type SafeRules } from "./rules.js";
import type { SonarIssue } from "./scout.js";
import type { ShiftLog } from "./shift.js";
import type { SupervisedRunner } from "./tirion.js";
import { createGatekeeper, fixtureGatekeeperReply } from "./agents/gatekeeper-agent.js";
import { agentProvider, FAKE_AGENT_MODEL } from "./agents/model.js";
import { createIssuePorts, type SonarGate } from "./workflow/ports.js";
import type { IssuePorts } from "./workflow/issue-workflow.js";

/** One allowlisted issue in a file the fixture repo owns. */
export const FIXTURE_ISSUE: SonarIssue = {
  key: "FIX-1",
  rule: "typescript:S1192",
  severity: "MAJOR",
  type: "CODE_SMELL",
  file: "src/app.ts",
  line: 3,
  message: "Define a constant",
};

export const FIXTURE_RULES: SafeRules = loadSafeRules(JSON.stringify({
  allowedRules: ["typescript:S1192"],
  allowedIssueTypes: ["CODE_SMELL"],
  allowedSeverities: ["MAJOR"],
  deniedPathPatterns: ["(^|/)auth/"],
  maxFilesPerDiff: 1,
  maxDiffLines: 200,
}));

/** The fixture issues FIX-1 .. FIX-<count>, all in the fixture file. */
export function fixtureIssues(count: number): SonarIssue[] {
  return Array.from({ length: count }, (_, index) => ({ ...FIXTURE_ISSUE, key: `FIX-${String(index + 1)}` }));
}

/** The part of the fixture a restarted process must find again. */
interface SavedFixture {
  readonly branches: string[];
  readonly remoteShas: Record<string, string>;
  readonly commits: string[];
  readonly pushes: string[];
  readonly prs: PullRequest[];
  readonly prHeads: Record<string, string>;
  readonly calls: string[];
  readonly tirionRuns: number;
  readonly current: string;
}

function toSaved(state: FixtureState): SavedFixture {
  return {
    branches: [...state.branches],
    remoteShas: Object.fromEntries(state.remoteShas),
    commits: state.commits,
    pushes: state.pushes,
    prs: state.prs,
    prHeads: Object.fromEntries([...state.prHeads].map(([number, head]) => [String(number), head])),
    calls: state.calls,
    tirionRuns: state.tirionRuns,
    current: state.current,
  };
}

function applySaved(state: FixtureState, saved: SavedFixture): void {
  for (const branch of saved.branches) {
    state.branches.add(branch);
  }
  for (const [branch, sha] of Object.entries(saved.remoteShas)) {
    state.remoteShas.set(branch, sha);
  }
  state.commits.push(...saved.commits);
  state.pushes.push(...saved.pushes);
  state.prs.push(...saved.prs);
  for (const [number, head] of Object.entries(saved.prHeads)) {
    state.prHeads.set(Number(number), head);
  }
  state.calls.push(...saved.calls);
  state.tirionRuns = saved.tirionRuns;
  state.current = saved.current;
}

/** Renames over the state file, retrying briefly: Windows can refuse a rename (EPERM) while the file is briefly held. */
function replaceFile(temp: string, target: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(temp, target);
      return;
    } catch (error) {
      if (attempt >= 10 || (error as { code?: string }).code !== "EPERM") {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/** What the fixture recorded, for assertions and the run summary. */
export interface FixtureState {
  readonly branches: Set<string>;
  readonly remoteShas: Map<string, string>;
  readonly commits: string[];
  readonly pushes: string[];
  readonly prs: PullRequest[];
  readonly prHeads: Map<number, string>;
  readonly calls: string[];
  tirionRuns: number;
  /** The branch the fixture repo is on. */
  current: string;
}

export interface FixtureWorld {
  readonly issues: SonarIssue[];
  readonly rules: SafeRules;
  readonly git: GitClient;
  readonly gh: GitHubClient;
  readonly sonar: SonarGate;
  readonly tirion: SupervisedRunner;
  readonly state: FixtureState;
}

/**
 * In-memory stand-in for the repo, the PR host, Sonar and Tirion. It touches no network and no disk, so the
 * shift runs end to end offline. Tirion succeeds and changes nothing; the diff gate still sees a one-file change.
 */
export function createFixtureWorld(options: { readonly gateStatus?: string; readonly issues?: readonly SonarIssue[]; readonly statePath?: string | undefined } = {}): FixtureWorld {
  const state: FixtureState = {
    branches: new Set(),
    remoteShas: new Map(),
    commits: [],
    pushes: [],
    prs: [],
    prHeads: new Map(),
    calls: [],
    tirionRuns: 0,
    current: "",
  };
  if (options.statePath !== undefined && existsSync(options.statePath)) {
    applySaved(state, JSON.parse(readFileSync(options.statePath, "utf8")) as SavedFixture);
  }
  /** Writes the state to statePath (temp file, then rename) after each mutation, so a restart sees it. */
  const save = (): void => {
    if (options.statePath === undefined) {
      return;
    }
    const temp = `${options.statePath}.tmp`;
    writeFileSync(temp, JSON.stringify(toSaved(state)), "utf8");
    replaceFile(temp, options.statePath);
  };
  const sha = (): string => `sha-${String(state.commits.length)}`;
  const git = {
    localBranchExists: (branch: string) => Promise.resolve(state.branches.has(branch)),
    remoteBranchSha: (_remote: string, branch: string) => Promise.resolve(state.remoteShas.get(branch)),
    createBranch: (branch: string) => {
      state.branches.add(branch);
      state.current = branch;
      state.calls.push(`create ${branch}`);
      save();
      return Promise.resolve();
    },
    checkout: (branch: string) => {
      state.current = branch;
      save();
      return Promise.resolve();
    },
    headSha: () => Promise.resolve(sha()),
    push: (_remote: string, branch: string) => {
      state.remoteShas.set(branch, sha());
      state.pushes.push(branch);
      state.calls.push(`push ${branch}`);
      save();
      return Promise.resolve();
    },
    numstat: () => Promise.resolve(state.commits.some((commit) => commit.startsWith(`${state.current}:`)) ? `1\t1\t${FIXTURE_ISSUE.file}\n` : ""),
    commitsAhead: (_base: string, branch: string) => Promise.resolve(state.commits.filter((commit) => commit.startsWith(`${branch}:`)).length),
    worktreeNumstat: () => Promise.resolve(`1\t1\t${FIXTURE_ISSUE.file}\n`),
    untrackedFiles: () => Promise.resolve([]),
    commitPath: (path: string, message: string) => {
      state.commits.push(`${state.current}:${path}:${message}`);
      state.calls.push(`commit ${path}`);
      save();
      return Promise.resolve(sha());
    },
  } as unknown as GitClient;
  const updatePr = (next: PullRequest): void => {
    const index = state.prs.findIndex((pr) => pr.number === next.number);
    state.prs[index] = next;
  };
  const gh = {
    prsForHead: (head: string) => Promise.resolve(state.prs.filter((pr) => state.prHeads.get(pr.number) === head)),
    createPr: (request: { readonly head: string; readonly draft: boolean }) => {
      const number = state.prs.length + 1;
      const pr: PullRequest = { number, state: "OPEN", url: `https://fixture.invalid/pull/${String(number)}` };
      state.prs.push(pr);
      state.prHeads.set(number, request.head);
      state.calls.push(`create draft=${String(request.draft)}`);
      save();
      return Promise.resolve(pr);
    },
    prState: (number: number) => Promise.resolve(state.prs.find((pr) => pr.number === number) ?? { number, state: "OPEN" as const, url: "" }),
    squashMerge: (number: number) => {
      const pr = state.prs.find((p) => p.number === number);
      if (pr !== undefined) {
        updatePr({ ...pr, state: "MERGED" });
      }
      state.calls.push("merge");
      save();
      return Promise.resolve();
    },
    closePr: (number: number) => {
      const pr = state.prs.find((p) => p.number === number);
      if (pr !== undefined) {
        updatePr({ ...pr, state: "CLOSED" });
      }
      state.calls.push("close");
      save();
      return Promise.resolve();
    },
    addLabel: (_number: number, label: string) => {
      state.calls.push(`label ${label}`);
      save();
      return Promise.resolve();
    },
  } as unknown as GitHubClient;
  const sonar: SonarGate = { projectStatus: () => Promise.resolve(options.gateStatus ?? "OK") };
  const tirion: SupervisedRunner = {
    start: () => {
      state.tirionRuns += 1;
      state.calls.push("tirion");
      save();
      return Promise.resolve({ id: `run-${String(state.tirionRuns)}` } as unknown as SubagentSessionRecord);
    },
    wait: (id: string) =>
      Promise.resolve({
        id,
        status: "succeeded",
        result: { status: "succeeded", exitCode: 0 } as unknown as SubagentRunResult,
      } as unknown as SubagentSessionRecord),
  };
  return { issues: [...(options.issues ?? [FIXTURE_ISSUE])], rules: FIXTURE_RULES, git, gh, sonar, tirion, state };
}

/** Port factory over a fixture world: each issue gets its own ports, logged to the given sink. */
export function fixturePorts(world: FixtureWorld, options: { readonly dryRun: boolean; readonly log: ShiftLog; readonly stepDelayMs?: number }): (issue: SonarIssue) => IssuePorts {
  return (issue) => {
    const ports = createIssuePorts({
      issue,
      git: world.git,
      gh: world.gh,
      sonar: world.sonar,
      // Fixture runs never reach a model API: the Gatekeeper is the scripted fake.
      gatekeeper: createGatekeeper(agentProvider(FAKE_AGENT_MODEL, fixtureGatekeeperReply)),
      tirion: world.tirion,
      tirionRun: { cwd: "fixture", timeoutSeconds: 600, resultFile: `fixture-${issue.key}.json`, maxModelRequests: 20 },
      rules: world.rules,
      remote: "origin",
      base: "main",
      projectKey: "fixture",
      checkCommands: [],
      runCheck: () => Promise.resolve(),
      dryRun: options.dryRun,
      gatePolls: 3,
      gateIntervalMs: 0,
      sleep: () => Promise.resolve(),
      log: options.log,
    });
    const delayMs = options.stepDelayMs ?? 0;
    if (delayMs === 0) {
      return ports;
    }
    return Object.fromEntries(Object.entries(ports).map(([step, port]) => [step, slowed(port, delayMs)])) as unknown as IssuePorts;
  };
}

/** Wraps a step port so each call waits delayMs first, which makes each step visible in a demo run. */
function slowed<A extends unknown[], R>(port: (...args: A) => Promise<R>, delayMs: number): (...args: A) => Promise<R> {
  return async (...args: A) => {
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    return port(...args);
  };
}
