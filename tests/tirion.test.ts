import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SubagentProfile, SubagentRunResult, SubagentSessionRecord } from "@future-agi/omega-core";
import { attemptsFor, keepsPartialEdit, PERMISSION_FAIL, runTirion, type SupervisedRunner, type TirionOutcome, tirionArgs } from "../src/tirion.js";

const base = {
  task: "Fix the smell in src/a.ts",
  cwd: "work/target",
  timeoutSeconds: 600,
  maxModelRequests: 20,
  resultFile: "runs/2026-01-01/tirion/AX1.json",
};

function runResult(status: SubagentRunResult["status"], exitCode: number): SubagentRunResult {
  return {
    id: "run", profileId: "tirion-fixer", profileName: "Tirion fixer", runtime: "code-agent", status,
    command: "tirion", args: [], cwd: "work/target", startedAt: "t0", endedAt: "t1", durationMs: 1,
    exitCode, stdout: "", stderr: "", timedOut: status === "timed_out", cancelled: false, timeoutMs: 1000,
    summary: "", evidence: {
      commandLine: [], sandboxMode: "local", taskPreview: "", stdoutPreview: "", stderrPreview: "", stdoutBytes: 0, stderrBytes: 0,
    },
  };
}

/** A runner that answers each start with the next scripted result, or with a refusal. */
function fakeRunner(script: Array<SubagentRunResult | { error: string }>): { runner: SupervisedRunner; profiles: SubagentProfile[] } {
  const queue = [...script];
  const profiles: SubagentProfile[] = [];
  let counter = 0;
  const records = new Map<string, SubagentSessionRecord>();
  const runner: SupervisedRunner = {
    start: (input) => {
      profiles.push(input.profile);
      counter += 1;
      const id = `s${String(counter)}`;
      const next = queue.shift();
      const record: SubagentSessionRecord = next !== undefined && "error" in next
        ? { id, runtime: "code-agent", status: "failed", createdAt: "t", error: next.error } as unknown as SubagentSessionRecord
        : { id, runtime: "code-agent", status: next?.status ?? "failed", createdAt: "t", result: next as SubagentRunResult } as unknown as SubagentSessionRecord;
      records.set(id, record);
      return Promise.resolve(record);
    },
    wait: (id) => Promise.resolve(records.get(id) as SubagentSessionRecord),
  };
  return { runner, profiles };
}

const noSleep = (): Promise<void> => Promise.resolve();

/** The result file Tirion writes when a run was refused a permission it could not ask for. */
const PERMISSION_FAIL_RECORD = { exit_classification: "permission_fail", incomplete: { reason: "fail_on_ask" } };

describe("permission_fail outcome", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tirion-result-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Runs Tirion twice into a failure, with the given result file contents (or none). */
  async function failedRun(record: unknown): Promise<TirionOutcome> {
    const resultFile = join(dir, "AX1.json");
    if (record !== undefined) {
      await writeFile(resultFile, JSON.stringify(record), "utf8");
    }
    const fake = fakeRunner([runResult("failed", 1), runResult("failed", 1)]);
    return runTirion({ ...base, resultFile, runner: fake.runner, sleep: noSleep });
  }

  it("keeps the edit when permission_fail left a change in the tree", async () => {
    const outcome = await failedRun(PERMISSION_FAIL_RECORD);
    expect(outcome).toMatchObject({ ok: false, partial: true, classification: PERMISSION_FAIL });
    expect(keepsPartialEdit(outcome, true)).toBe(true);
  });

  it("fails a permission_fail run that left no change", async () => {
    const outcome = await failedRun(PERMISSION_FAIL_RECORD);
    expect(outcome).toMatchObject({ reason: "Tirion failed with exit 1 after 2 attempt(s) (permission_fail)" });
    expect(keepsPartialEdit(outcome, false)).toBe(false);
  });

  it("fails a plain exit 1 even when the tree changed", async () => {
    const outcome = await failedRun(undefined);
    expect(outcome).toEqual({ ok: false, reason: "Tirion failed with exit 1 after 2 attempt(s)", exitCode: 1, attempts: 2 });
    expect(keepsPartialEdit(outcome, true)).toBe(false);
  });
});

describe("tirionArgs", () => {
  it("passes the task in --prompt and forbids network and asking", () => {
    const args = tirionArgs(base);
    expect(args.slice(0, 2)).toEqual(["--prompt", base.task]);
    expect(args).toContain("fail-on-ask");
    expect(args[args.indexOf("--access") + 1]).toBe("workspace");
    expect(args).not.toContain("--allow-network");
    expect(args[args.indexOf("--timeout") + 1]).toBe("600");
    expect(args[args.indexOf("--cd") + 1]).toBe("work/target");
  });
});

describe("attemptsFor", () => {
  it("gives 75 three attempts, 1 and 143 two, and anything else one", () => {
    expect(attemptsFor(75)).toBe(3);
    expect(attemptsFor(1)).toBe(2);
    expect(attemptsFor(143)).toBe(2);
    expect(attemptsFor(2)).toBe(1);
    expect(attemptsFor(undefined)).toBe(1);
  });
});

describe("runTirion", () => {
  it("returns the result on success with one attempt and the profile built from the call", async () => {
    const fake = fakeRunner([runResult("succeeded", 0)]);
    const outcome = await runTirion({ ...base, runner: fake.runner, sleep: noSleep });
    expect(outcome.ok).toBe(true);
    expect(outcome.attempts).toBe(1);
    expect(fake.profiles[0]?.command).toBe("tirion");
    expect(fake.profiles[0]?.timeoutMs).toBe(630_000);
  });

  it("retries a provider-unreachable exit and then succeeds", async () => {
    const fake = fakeRunner([runResult("failed", 75), runResult("succeeded", 0)]);
    const outcome = await runTirion({ ...base, runner: fake.runner, sleep: noSleep });
    expect(outcome).toMatchObject({ ok: true, attempts: 2 });
  });

  it("retries a failure once and then gives up with the reason", async () => {
    const fake = fakeRunner([runResult("failed", 1), runResult("failed", 1)]);
    const outcome = await runTirion({ ...base, runner: fake.runner, sleep: noSleep });
    expect(outcome).toEqual({ ok: false, reason: "Tirion failed with exit 1 after 2 attempt(s)", exitCode: 1, attempts: 2 });
  });

  it("treats a timeout as retryable once", async () => {
    const fake = fakeRunner([runResult("timed_out", 143), runResult("timed_out", 143)]);
    const outcome = await runTirion({ ...base, runner: fake.runner, sleep: noSleep });
    expect(outcome).toMatchObject({ ok: false, exitCode: 143, attempts: 2 });
  });

  it("does not retry an exit code outside the retry list", async () => {
    const fake = fakeRunner([runResult("failed", 2)]);
    const outcome = await runTirion({ ...base, runner: fake.runner, sleep: noSleep });
    expect(outcome).toMatchObject({ ok: false, exitCode: 2, attempts: 1 });
  });

  it("fails without retry when the supervisor refuses the spawn", async () => {
    const fake = fakeRunner([{ error: "subagent_depth_limit" }]);
    const outcome = await runTirion({ ...base, runner: fake.runner, sleep: noSleep });
    expect(outcome).toEqual({ ok: false, reason: "subagent_depth_limit", exitCode: undefined, attempts: 1 });
  });

  it("waits a growing backoff between retries", async () => {
    const fake = fakeRunner([runResult("failed", 75), runResult("failed", 75), runResult("succeeded", 0)]);
    const sleeps: number[] = [];
    await runTirion({
      ...base,
      runner: fake.runner,
      backoffMs: 10,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    expect(sleeps).toEqual([10, 20]);
  });
});
