import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { JsonValue } from "@future-agi/omega-core";
import { CheckpointStore } from "../src/checkpoint-store.js";
import { type IssuePorts, runIssueWorkflow, STEP_ORDER, type StepName } from "../src/workflow/issue-workflow.js";

/** Ports that count their calls. The gate can be made to fail on its first call, as a crash or outage would. */
function countingPorts(opts: { failGateOnce?: boolean }): { ports: IssuePorts; counts: Record<StepName, number> } {
  const counts = Object.fromEntries(STEP_ORDER.map((s) => [s, 0])) as Record<StepName, number>;
  let gateFailed = false;
  const port = (step: StepName, output: Record<string, JsonValue>) => (): Promise<Record<string, JsonValue>> => {
    counts[step] += 1;
    if (step === "gate" && opts.failGateOnce === true && !gateFailed) {
      gateFailed = true;
      return Promise.reject(new Error("gate service unavailable"));
    }
    return Promise.resolve(output);
  };
  const ports = {
    branch: port("branch", { branch: "nightshift/AX1" }),
    fix: port("fix", { lines: 3 }),
    checks: port("checks", { checked: true }),
    push: port("push", { push: "pushed" }),
    open_pr: port("open_pr", { prNumber: 7 }),
    gate: port("gate", { gate: "OK" }),
    merge_or_close: port("merge_or_close", { terminal: "merged" }),
  } as unknown as IssuePorts;
  return { ports, counts };
}

describe("runIssueWorkflow", () => {
  let dir: string;
  let store: CheckpointStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "issue-wf-"));
    store = new CheckpointStore(join(dir, "checkpoints"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("runs every step once, reports the terminal state, and leaves a finished checkpoint", async () => {
    const fake = countingPorts({});
    const result = await runIssueWorkflow({ issueKey: "AX1", ports: fake.ports, store });
    expect(result).toEqual({ status: "succeeded", resumed: false, terminal: "merged", error: undefined });
    for (const step of STEP_ORDER) {
      expect(fake.counts[step]).toBe(1);
    }
    expect((await store.load("AX1"))?.phase).toBe("finished");
  });

  it("resumes at the failed step and does not re-run completed steps", async () => {
    const fake = countingPorts({ failGateOnce: true });
    const first = await runIssueWorkflow({ issueKey: "AX1", ports: fake.ports, store });
    expect(first.status).toBe("failed");
    expect(first.error).toContain("gate service unavailable");
    expect(fake.counts.gate).toBe(1);
    expect(fake.counts.merge_or_close).toBe(0);

    const second = await runIssueWorkflow({ issueKey: "AX1", ports: fake.ports, store });
    expect(second).toMatchObject({ status: "succeeded", resumed: true, terminal: "merged" });
    expect(fake.counts.branch).toBe(1);
    expect(fake.counts.fix).toBe(1);
    expect(fake.counts.open_pr).toBe(1);
    expect(fake.counts.gate).toBe(2);
    expect(fake.counts.merge_or_close).toBe(1);
  });

  it("does not call any port again once the issue has finished", async () => {
    const fake = countingPorts({});
    await runIssueWorkflow({ issueKey: "AX1", ports: fake.ports, store });
    const again = await runIssueWorkflow({ issueKey: "AX1", ports: fake.ports, store });
    expect(again).toEqual({ status: "already-finished", resumed: true, terminal: undefined, error: undefined });
    expect(fake.counts.branch).toBe(1);
    expect(fake.counts.merge_or_close).toBe(1);
  });
});
