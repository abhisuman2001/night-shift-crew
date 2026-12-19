import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckpointStore } from "../src/checkpoint-store.js";
import { createFixtureWorld, FIXTURE_ISSUE, fixturePorts } from "../src/fixture.js";
import { runShift, type ShiftLog, type ShiftOptions } from "../src/shift.js";
import type { SonarIssue } from "../src/scout.js";

function recordingLog(): { log: ShiftLog; kinds: string[] } {
  const kinds: string[] = [];
  return {
    kinds,
    log: {
      event: (kind) => {
        kinds.push(kind);
        return Promise.resolve();
      },
    },
  };
}

describe("runShift", () => {
  let dir: string;
  let store: CheckpointStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "shift-"));
    store = new CheckpointStore(join(dir, "ckpt"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function options(overrides: Partial<ShiftOptions> & { readonly issues: readonly SonarIssue[]; readonly makePorts: ShiftOptions["makePorts"]; readonly log: ShiftLog }): ShiftOptions {
    return {
      rules: createFixtureWorld().rules,
      cap: 5,
      attempted: new Set(),
      deadlineMs: Number.MAX_SAFE_INTEGER,
      now: () => 0,
      store,
      ...overrides,
    };
  }

  it("runs the fixture issue to a merged PR with the logged events", async () => {
    const world = createFixtureWorld();
    const { log, kinds } = recordingLog();
    const summary = await runShift(options({ issues: world.issues, makePorts: fixturePorts(world, { dryRun: false, log }), log }));
    expect(summary.selected).toEqual([FIXTURE_ISSUE.key]);
    expect(summary.outcomes).toEqual([{ key: "FIX-1", status: "succeeded", terminal: "merged", error: undefined, resumed: false }]);
    expect(world.state.prs[0]?.state).toBe("MERGED");
    expect(kinds).toEqual(expect.arrayContaining(["shift.selected", "issue.started", "issue.finished", "step.finished"]));
  });

  it("opens a draft and never merges in a dry run", async () => {
    const world = createFixtureWorld();
    const { log } = recordingLog();
    const summary = await runShift(options({ issues: world.issues, makePorts: fixturePorts(world, { dryRun: true, log }), log }));
    expect(summary.outcomes[0]?.terminal).toBe("draft-only");
    expect(world.state.prs[0]?.state).toBe("OPEN");
    expect(world.state.calls).not.toContain("merge");
  });

  it("starts no issue at or after the deadline and says so", async () => {
    const world = createFixtureWorld();
    const { log } = recordingLog();
    const summary = await runShift(options({ issues: world.issues, deadlineMs: 10, now: () => 10, makePorts: fixturePorts(world, { dryRun: false, log }), log }));
    expect(summary.outcomes).toEqual([]);
    expect(summary.stoppedAtDeadline).toBe(true);
    expect(world.state.tirionRuns).toBe(0);
  });

  it("records a crash in one issue and moves on to the next", async () => {
    const world = createFixtureWorld({ issues: [FIXTURE_ISSUE, { ...FIXTURE_ISSUE, key: "FIX-2" }] });
    const { log } = recordingLog();
    const healthy = fixturePorts(world, { dryRun: false, log });
    const summary = await runShift(options({
      issues: world.issues,
      makePorts: (issue) => {
        if (issue.key === "FIX-1") {
          throw new Error("boom");
        }
        return healthy(issue);
      },
      log,
    }));
    expect(summary.outcomes.map((o) => [o.key, o.status])).toEqual([["FIX-1", "crashed"], ["FIX-2", "succeeded"]]);
    expect(summary.outcomes[0]?.error).toBe("boom");
  });

  it("skips issues Scout rejects and records the reason", async () => {
    const world = createFixtureWorld({ issues: [{ ...FIXTURE_ISSUE, rule: "x:unknown" }] });
    const { log } = recordingLog();
    const summary = await runShift(options({ issues: world.issues, makePorts: fixturePorts(world, { dryRun: false, log }), log }));
    expect(summary.selected).toEqual([]);
    expect(summary.skipped).toEqual([{ key: "FIX-1", reason: "rule x:unknown not allowlisted" }]);
  });
});
