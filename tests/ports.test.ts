import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SubagentRunResult, SubagentSessionRecord } from "@future-agi/omega-core";
import type { GitClient } from "../src/clients/git.js";
import type { GitHubClient, PullRequest } from "../src/clients/github.js";
import { CheckpointStore } from "../src/checkpoint-store.js";
import { SonarError } from "../src/clients/sonar.js";
import { loadSafeRules, type SafeRules } from "../src/rules.js";
import type { SonarIssue } from "../src/scout.js";
import type { SupervisedRunner } from "../src/tirion.js";
import { createIssuePorts, type PortDeps, type SonarGate } from "../src/workflow/ports.js";
import { runIssueWorkflow } from "../src/workflow/issue-workflow.js";

const rules: SafeRules = loadSafeRules(JSON.stringify({
  allowedRules: ["typescript:S1192"],
  allowedIssueTypes: ["CODE_SMELL"],
  allowedSeverities: ["MAJOR"],
  deniedPathPatterns: ["(^|/)auth/"],
  maxFilesPerDiff: 1,
  maxDiffLines: 200,
}));

const issue: SonarIssue = {
  key: "AX1", rule: "typescript:S1192", severity: "MAJOR", type: "CODE_SMELL", file: "src/app.ts", line: 3, message: "Define a constant",
};

interface Fakes {
  readonly git: { numstat: string; worktree: string; untracked: string[]; local: boolean; ahead: number; calls: string[] };
  readonly gh: { calls: string[]; prs: PullRequest[] };
  readonly sonarStatuses: string[];
  tirionStarts: number;
}

function buildDeps(fakes: Fakes, overrides: Partial<PortDeps> = {}): PortDeps {
  const git = {
    localBranchExists: () => Promise.resolve(fakes.git.local),
    remoteBranchSha: () => Promise.resolve(undefined),
    createBranch: (b: string) => {
      fakes.git.calls.push(`create ${b}`);
      return Promise.resolve();
    },
    checkout: () => Promise.resolve(),
    headSha: () => Promise.resolve("abc"),
    push: (_remote: string, b: string) => {
      fakes.git.calls.push(`push ${b}`);
      return Promise.resolve();
    },
    numstat: () => Promise.resolve(fakes.git.numstat),
    commitsAhead: () => Promise.resolve(fakes.git.ahead),
    fetch: () => Promise.resolve(),
    syncTo: () => {
      fakes.git.calls.push("sync");
      return Promise.resolve();
    },
    deleteBranch: (b: string) => {
      fakes.git.calls.push(`delete-local ${b}`);
      return Promise.resolve();
    },
    deleteRemoteBranch: (_remote: string, b: string) => {
      fakes.git.calls.push(`delete-remote ${b}`);
      return Promise.resolve();
    },
    worktreeNumstat: () => Promise.resolve(fakes.git.worktree),
    untrackedFiles: () => Promise.resolve(fakes.git.untracked),
    commitPath: (path: string) => {
      fakes.git.calls.push(`commit ${path}`);
      fakes.git.numstat = fakes.git.worktree;
      return Promise.resolve("newsha");
    },
  } as unknown as GitClient;
  const gh = {
    prsForHead: () => Promise.resolve(fakes.gh.prs),
    createPr: (o: { draft: boolean }) => {
      fakes.gh.calls.push(`create draft=${String(o.draft)}`);
      return Promise.resolve({ number: 7, state: "OPEN" as const, url: "https://x/7" });
    },
    prState: () => Promise.resolve({ number: 7, state: "OPEN" as const, url: "https://x/7" }),
    squashMerge: () => {
      fakes.gh.calls.push("merge");
      return Promise.resolve();
    },
    closePr: () => {
      fakes.gh.calls.push("close");
      return Promise.resolve();
    },
    addLabel: (_n: number, label: string) => {
      fakes.gh.calls.push(`label ${label}`);
      return Promise.resolve();
    },
  } as unknown as GitHubClient;
  const sonar: SonarGate = {
    projectStatus: () => Promise.resolve(fakes.sonarStatuses.shift() ?? "NONE"),
  };
  const tirion: SupervisedRunner = {
    start: () => {
      fakes.tirionStarts += 1;
      const record = { id: "s", status: "succeeded", result: { status: "succeeded", exitCode: 0 } as unknown as SubagentRunResult } as unknown as SubagentSessionRecord;
      return Promise.resolve(record);
    },
    wait: () => Promise.resolve({ id: "s", status: "succeeded", result: { status: "succeeded", exitCode: 0 } as unknown as SubagentRunResult } as unknown as SubagentSessionRecord),
  };
  return {
    issue,
    git,
    gh,
    sonar,
    tirion,
    tirionRun: { cwd: "work/target", timeoutSeconds: 600, resultFile: "runs/t.json", maxModelRequests: 20 },
    rules,
    remote: "origin",
    base: "main",
    projectKey: "proj",
    checkCommands: [["npx", "tsc", "--noEmit"]],
    runCheck: () => Promise.resolve(),
    dryRun: false,
    gatePolls: 3,
    gateIntervalMs: 0,
    sleep: () => Promise.resolve(),
    log: { event: () => Promise.resolve() },
    ...overrides,
  };
}

function freshFakes(overrides: Partial<Fakes["git"]> = {}, prs: PullRequest[] = [], statuses: string[] = ["OK"]): Fakes {
  return {
    git: { numstat: "", worktree: "1\t1\tsrc/app.ts\n", untracked: [], local: false, ahead: 1, calls: [], ...overrides },
    gh: { calls: [], prs },
    sonarStatuses: [...statuses],
    tirionStarts: 0,
  };
}

describe("createIssuePorts through the workflow", () => {
  let dir: string;
  let store: CheckpointStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ports-"));
    store = new CheckpointStore(join(dir, "ckpt"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("runs a passing issue to a merged PR with the gate OK", async () => {
    const fakes = freshFakes();
    const result = await runIssueWorkflow({ issueKey: "AX1", ports: createIssuePorts(buildDeps(fakes)), store });
    expect(result).toMatchObject({ status: "succeeded", terminal: "merged" });
    expect(fakes.tirionStarts).toBe(1);
    expect(fakes.git.calls).toEqual(["create nightshift/AX1", "commit src/app.ts", "push nightshift/AX1"]);
    expect(fakes.gh.calls).toEqual(["create draft=false", "merge"]);
  });

  it("opens only a draft and never merges in a dry run", async () => {
    const fakes = freshFakes();
    const result = await runIssueWorkflow({ issueKey: "AX1", ports: createIssuePorts(buildDeps(fakes, { dryRun: true })), store });
    expect(result).toMatchObject({ status: "succeeded", terminal: "draft-only" });
    expect(fakes.gh.calls).toEqual(["create draft=true"]);
  });

  it("fails the issue when the diff gate rejects a second file, and never commits", async () => {
    const fakes = freshFakes({ worktree: "1\t0\tsrc/app.ts\n2\t0\tsrc/other.ts\n" });
    const result = await runIssueWorkflow({ issueKey: "AX1", ports: createIssuePorts(buildDeps(fakes)), store });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("diff gate rejected the change");
    expect(fakes.git.calls.some((c) => c.startsWith("commit"))).toBe(false);
  });

  it("skips Tirion when the branch already holds the commit", async () => {
    const fakes = freshFakes({ numstat: "1\t1\tsrc/app.ts\n" });
    const result = await runIssueWorkflow({ issueKey: "AX1", ports: createIssuePorts(buildDeps(fakes)), store });
    expect(result.status).toBe("succeeded");
    expect(fakes.tirionStarts).toBe(0);
  });

  it("runs Tirion on resume when the old branch has no commit touching the issue file", async () => {
    const fakes = freshFakes({ local: true, numstat: "" });
    await createIssuePorts(buildDeps(fakes)).fix({});
    expect(fakes.tirionStarts).toBe(1);
    expect(fakes.git.calls).toEqual(["commit src/app.ts"]);
  });

  it("runs Tirion when the committed diff changes only other files", async () => {
    const fakes = freshFakes({ numstat: "1\t1\tsrc/other.ts\n" });
    await createIssuePorts(buildDeps(fakes)).fix({});
    expect(fakes.tirionStarts).toBe(1);
  });

  it("fails a resumed run whose Tirion left no change, with reason empty diff", async () => {
    const fakes = freshFakes({ local: true, numstat: "", worktree: "" });
    await expect(createIssuePorts(buildDeps(fakes)).fix({})).rejects.toThrow("empty diff");
    expect(fakes.tirionStarts).toBe(1);
    expect(fakes.git.calls.some((c) => c.startsWith("commit"))).toBe(false);
  });

  it("gates a skipped fix too: a committed second file fails without running Tirion", async () => {
    const fakes = freshFakes({ numstat: "1\t1\tsrc/app.ts\n2\t0\tsrc/other.ts\n" });
    await expect(createIssuePorts(buildDeps(fakes)).fix({})).rejects.toThrow("diff gate rejected the change");
    expect(fakes.tirionStarts).toBe(0);
  });

  it("refuses to open a PR when the branch has no commit ahead of base, without calling gh", async () => {
    const fakes = freshFakes({ ahead: 0 });
    const result = await runIssueWorkflow({ issueKey: "AX1", ports: createIssuePorts(buildDeps(fakes)), store });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("has no commits ahead of origin/main");
    expect(fakes.gh.calls).toEqual([]);
  });

  it("a retry deletes an old branch with no commit ahead, then cuts a fresh one", async () => {
    const fakes = freshFakes({ local: true, ahead: 0 });
    const result = await createIssuePorts(buildDeps(fakes)).branch({ retry: true });
    expect(result["freshAction"]).toBe("deleted");
    expect(fakes.git.calls).toEqual(["sync", "delete-local nightshift/AX1"]);
  });

  it("a retry keeps an old branch that has a commit ahead", async () => {
    const fakes = freshFakes({ local: true, ahead: 1 });
    const result = await createIssuePorts(buildDeps(fakes)).branch({ retry: true });
    expect(result["freshAction"]).toBe("kept");
    expect(fakes.git.calls.some((c) => c.startsWith("delete"))).toBe(false);
  });

  it("a first attempt never deletes the branch", async () => {
    const fakes = freshFakes({ local: true, ahead: 0 });
    await createIssuePorts(buildDeps(fakes)).branch({});
    expect(fakes.git.calls.some((c) => c.startsWith("delete") || c === "sync")).toBe(false);
  });

  it("keeps polling while Sonar has no analysis for the PR yet (404), then merges on OK", async () => {
    const fakes = freshFakes({}, [], []);
    let calls = 0;
    const sonar: SonarGate = {
      projectStatus: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new SonarError("HTTP 404 from /api/qualitygates/project_status", 404)) : Promise.resolve("OK");
      },
    };
    const result = await runIssueWorkflow({ issueKey: "AX1", ports: createIssuePorts(buildDeps(fakes, { sonar })), store });
    expect(result).toMatchObject({ status: "succeeded", terminal: "merged" });
    expect(calls).toBe(2);
  });

  it("fails the issue when Sonar errors with anything other than a 404", async () => {
    const fakes = freshFakes({}, [], []);
    const sonar: SonarGate = { projectStatus: () => Promise.reject(new SonarError("HTTP 401 from /api/qualitygates/project_status", 401)) };
    const result = await runIssueWorkflow({ issueKey: "AX1", ports: createIssuePorts(buildDeps(fakes, { sonar })), store });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("401");
  });

  it("closes with needs-human when the gate never settles", async () => {
    const fakes = freshFakes({}, [], ["NONE", "NONE", "NONE"]);
    const result = await runIssueWorkflow({ issueKey: "AX1", ports: createIssuePorts(buildDeps(fakes)), store });
    expect(result).toMatchObject({ status: "succeeded", terminal: "closed" });
    expect(fakes.gh.calls).toEqual(["create draft=false", "close", "label needs-human"]);
  });

  it("records each step to the run log, with a failure logged as step.failed", async () => {
    const events: string[] = [];
    const fakes = freshFakes({ worktree: "1\t0\tsrc/other.ts\n" });
    const deps = buildDeps(fakes, { log: { event: (kind, fields) => { events.push(`${kind}:${String(fields["step"])}`); return Promise.resolve(); } } });
    await runIssueWorkflow({ issueKey: "AX1", ports: createIssuePorts(deps), store });
    expect(events).toContain("step.started:branch");
    expect(events).toContain("step.finished:branch");
    expect(events).toContain("step.failed:fix");
  });

  it("sends an ERROR gate back to fix once, pushes, and merges when the retry passes", async () => {
    const fakes = freshFakes({}, [], ["ERROR", "OK"]);
    const result = await runIssueWorkflow({ issueKey: "AX1", ports: createIssuePorts(buildDeps(fakes)), store });
    expect(result).toMatchObject({ status: "succeeded", terminal: "merged" });
    expect(fakes.tirionStarts).toBe(2);
    expect(fakes.git.calls).toEqual(["create nightshift/AX1", "commit src/app.ts", "push nightshift/AX1", "commit src/app.ts", "push nightshift/AX1"]);
    expect(fakes.gh.calls).toEqual(["create draft=false", "merge"]);
  });

  it("closes when the gate is still ERROR after the one retry, with no second retry", async () => {
    const fakes = freshFakes({}, [], ["ERROR", "ERROR"]);
    const result = await runIssueWorkflow({ issueKey: "AX1", ports: createIssuePorts(buildDeps(fakes)), store });
    expect(result).toMatchObject({ status: "succeeded", terminal: "closed" });
    expect(fakes.tirionStarts).toBe(2);
    expect(fakes.gh.calls).toEqual(["create draft=false", "close", "label needs-human"]);
  });

  it("closes without committing again when the retry's Tirion run fails", async () => {
    const fakes = freshFakes({}, [], ["ERROR"]);
    let starts = 0;
    const outcomes = new Map<string, boolean>();
    const tirion: SupervisedRunner = {
      start: () => {
        starts += 1;
        const id = `s${String(starts)}`;
        outcomes.set(id, starts === 1);
        return Promise.resolve({ id } as unknown as SubagentSessionRecord);
      },
      wait: (id) => {
        const ok = outcomes.get(id) === true;
        return Promise.resolve({ id, status: "succeeded", result: { status: ok ? "succeeded" : "failed", exitCode: ok ? 0 : 2 } as unknown as SubagentRunResult } as unknown as SubagentSessionRecord);
      },
    };
    const result = await runIssueWorkflow({ issueKey: "AX1", ports: createIssuePorts(buildDeps(fakes, { tirion })), store });
    expect(result).toMatchObject({ status: "succeeded", terminal: "closed" });
    expect(starts).toBe(2);
    expect(fakes.git.calls.filter((c) => c.startsWith("commit"))).toHaveLength(1);
    expect(fakes.gh.calls).toEqual(["create draft=false", "close", "label needs-human"]);
  });
});
