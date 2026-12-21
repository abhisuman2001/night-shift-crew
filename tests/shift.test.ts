import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { beforeEach, describe, expect, it } from "vitest";
import { CheckpointStore } from "../src/checkpoint-store.js";
import { createFixtureWorld, FIXTURE_ISSUE, fixturePorts } from "../src/fixture.js";
import type { LogFields } from "../src/logger.js";
import { runShift, type IssueOutcome, type ShiftOptions } from "../src/shift.js";
import type { SonarIssue } from "../src/scout.js";

const MIN = 60_000;

/**
 * A fake clock: sleep advances time, so pacing, watch and heartbeat run instantly and deterministically. Each sleep
 * yields to the event loop, as a real timer does, so work that waits on a timer cannot starve the loop.
 */
function fakeClock() {
  let time = 0;
  return {
    now: () => time,
    sleep: (ms: number) => {
      time += ms;
      return new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

interface Entry {
  readonly kind: string;
  readonly fields: LogFields;
  readonly at: number;
}

function recordingLog(now: () => number) {
  const entries: Entry[] = [];
  return {
    entries,
    log: {
      event: (kind: string, fields: LogFields = {}) => {
        entries.push({ kind, fields, at: now() });
        return Promise.resolve();
      },
    },
  };
}

/**
 * Checkpoints held in memory. A disk store would make each issue wait on real I/O, and the fake clock would run past
 * the deadline while the issue was still in flight.
 */
class MemoryCheckpointStore extends CheckpointStore {
  private readonly saved = new Map<string, AgentWorkflowCheckpoint>();
  override save(key: string, checkpoint: AgentWorkflowCheckpoint): Promise<void> {
    this.saved.set(key, checkpoint);
    return Promise.resolve();
  }
  override load(key: string): Promise<AgentWorkflowCheckpoint | undefined> {
    return Promise.resolve(this.saved.get(key));
  }
  override remove(key: string): Promise<void> {
    this.saved.delete(key);
    return Promise.resolve();
  }
}

const kinds = (entries: readonly Entry[]): string[] => entries.map((entry) => entry.kind);
const messages = (entries: readonly Entry[]): string[] =>
  entries.flatMap((entry) => (typeof entry.fields["message"] === "string" ? [entry.fields["message"]] : []));

describe("runShift", () => {
  let store: CheckpointStore;

  beforeEach(() => {
    store = new MemoryCheckpointStore("unused");
  });

  /** Options for a fixture world. The ledger is in memory and, like the live run, skips crashed issues. */
  function baseOptions(
    world: ReturnType<typeof createFixtureWorld>,
    clock: ReturnType<typeof fakeClock>,
    log: ShiftOptions["log"],
    overrides: Partial<ShiftOptions> = {},
  ): ShiftOptions {
    const attempted = new Set<string>();
    return {
      scan: () => Promise.resolve(world.issues),
      attempted: () => Promise.resolve(attempted),
      recordOutcome: (outcome: IssueOutcome) => {
        if (outcome.status !== "crashed") {
          attempted.add(outcome.key);
        }
        return Promise.resolve();
      },
      rules: world.rules,
      cap: 5,
      startedBefore: 0,
      spendCapUsd: 3,
      spentBeforeUsd: 0,
      spendOf: () => Promise.resolve(undefined),
      paceMs: 0,
      watchMs: 30 * MIN,
      heartbeatMs: 10 * MIN,
      deadlineMs: 120 * MIN,
      awaitAnalysis: () => Promise.resolve(true),
      now: clock.now,
      sleep: clock.sleep,
      store,
      makePorts: fixturePorts(world, { dryRun: false, log }),
      log,
      ...overrides,
    };
  }

  it("merges the fixture issue, waits for analysis, then re-scans and watches to the deadline", async () => {
    const world = createFixtureWorld();
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    const analysisSince: number[] = [];
    const summary = await runShift(baseOptions(world, clock, rec.log, {
      deadlineMs: 60 * MIN,
      awaitAnalysis: (sinceMs) => {
        analysisSince.push(sinceMs);
        return Promise.resolve(true);
      },
    }));
    expect(summary.outcomes).toEqual([{ key: "FIX-1", status: "succeeded", terminal: "merged", error: undefined, resumed: false }]);
    expect(world.state.prs[0]?.state).toBe("MERGED");
    expect(analysisSince).toHaveLength(1);
    const kindList = kinds(rec.entries);
    expect(kindList.indexOf("analysis.checked")).toBeLessThan(kindList.lastIndexOf("scan"));
    expect(messages(rec.entries)).toContain("watch: no new safe issues");
    expect(kindList.at(-1)).toBe("shift.deadline");
    expect(summary.stoppedAtDeadline).toBe(true);
  });

  it("lets the Scout drop a candidate: nothing starts and the drop is logged", async () => {
    const world = createFixtureWorld();
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    await runShift(baseOptions(world, clock, rec.log, {
      deadlineMs: 60 * MIN,
      reviewCandidates: (candidates) =>
        Promise.resolve({ ratings: candidates.map((issue) => ({ key: issue.key, risk: "high" as const, reason: "shared state", keep: false })) }),
    }));
    expect(world.state.prs).toHaveLength(0);
    expect(messages(rec.entries)).toContain("scout dropped issue=FIX-1 reason=shared state");
    expect(kinds(rec.entries)).not.toContain("handoff");
  });

  it("logs the Scout's hand-off to the Fixer with its risk and reason", async () => {
    const world = createFixtureWorld();
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    await runShift(baseOptions(world, clock, rec.log, {
      deadlineMs: 60 * MIN,
      reviewCandidates: (candidates) =>
        Promise.resolve({ ratings: candidates.map((issue) => ({ key: issue.key, risk: "low" as const, reason: "unused assignment", keep: true })) }),
    }));
    expect(messages(rec.entries)).toContain("handoff scout->fixer issue=FIX-1 risk=low reason=unused assignment");
    expect(world.state.prs[0]?.state).toBe("MERGED");
  });

  it("logs the fixer->gatekeeper hand-off when the PR is written", async () => {
    const world = createFixtureWorld();
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    await runShift(baseOptions(world, clock, rec.log, { deadlineMs: 60 * MIN }));
    expect(messages(rec.entries).some((text) => text.startsWith("handoff fixer->gatekeeper issue=FIX-1 rule="))).toBe(true);
  });

  it("logs the gatekeeper->fixer retry hand-off when the gate returns ERROR", async () => {
    const world = createFixtureWorld({ gateStatus: "ERROR" });
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    await runShift(baseOptions(world, clock, rec.log, { deadlineMs: 60 * MIN }));
    expect(messages(rec.entries).some((text) => text.startsWith("handoff gatekeeper->fixer issue=FIX-1 retry=1 summary="))).toBe(true);
  });

  it("re-scans before a pick and never re-picks an issue the ledger holds", async () => {
    const world = createFixtureWorld();
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    await runShift(baseOptions(world, clock, rec.log, { deadlineMs: 60 * MIN }));
    expect(world.state.prs).toHaveLength(1);
    expect(kinds(rec.entries).filter((kind) => kind === "scan").length).toBeGreaterThanOrEqual(2);
  });

  it("starts issues at least paceMs apart", async () => {
    const world = createFixtureWorld({ issues: [FIXTURE_ISSUE, { ...FIXTURE_ISSUE, key: "FIX-2" }] });
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    const summary = await runShift(baseOptions(world, clock, rec.log, { paceMs: 5 * MIN, deadlineMs: 60 * MIN }));
    expect(summary.outcomes.map((outcome) => outcome.key)).toEqual(["FIX-1", "FIX-2"]);
    const starts = rec.entries.filter((entry) => entry.kind === "issue.started").map((entry) => entry.at);
    expect(starts).toHaveLength(2);
    expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBeGreaterThanOrEqual(5 * MIN);
  });

  it("stops picking at the cap and watches until the deadline", async () => {
    const world = createFixtureWorld({ issues: [FIXTURE_ISSUE, { ...FIXTURE_ISSUE, key: "FIX-2" }] });
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    const summary = await runShift(baseOptions(world, clock, rec.log, { cap: 1, deadlineMs: 60 * MIN }));
    expect(summary.selected).toEqual(["FIX-1"]);
    expect(messages(rec.entries).some((text) => text.startsWith("watch: cap reached"))).toBe(true);
    expect(summary.stoppedAtDeadline).toBe(true);
  });

  it("stops starting issues once reported spend reaches the cap", async () => {
    const world = createFixtureWorld({ issues: [FIXTURE_ISSUE, { ...FIXTURE_ISSUE, key: "FIX-2" }] });
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    const summary = await runShift(baseOptions(world, clock, rec.log, {
      spendCapUsd: 1,
      spendOf: (key) => Promise.resolve(key === "FIX-1" ? 1.5 : undefined),
      deadlineMs: 60 * MIN,
    }));
    expect(summary.selected).toEqual(["FIX-1"]);
    expect(summary.outcomes[0]?.costUsd).toBe(1.5);
    expect(messages(rec.entries).some((text) => text.startsWith("watch: spend cap reached"))).toBe(true);
  });

  it("counts starts from earlier runs against the cap", async () => {
    const world = createFixtureWorld();
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    const summary = await runShift(baseOptions(world, clock, rec.log, { cap: 1, startedBefore: 1, deadlineMs: 10 * MIN }));
    expect(summary.selected).toEqual([]);
    expect(world.state.tirionRuns).toBe(0);
  });

  it("writes a heartbeat every 10 minutes while watching, with the fixed and failed counts", async () => {
    const world = createFixtureWorld({ issues: [] });
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    await runShift(baseOptions(world, clock, rec.log, { deadlineMs: 35 * MIN }));
    const beats = rec.entries.filter((entry) => entry.kind === "heartbeat");
    expect(beats.map((entry) => entry.at)).toEqual([10 * MIN, 20 * MIN, 30 * MIN]);
    expect(messages(beats)[0]).toMatch(/^heartbeat: 0 fixed, 0 failed, next action at \d{2}:\d{2}$/);
    expect(messages(rec.entries).filter((text) => text === "watch: no new safe issues")).toHaveLength(2);
  });

  it("starts no issue at or after the deadline", async () => {
    const world = createFixtureWorld();
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    const summary = await runShift(baseOptions(world, clock, rec.log, { deadlineMs: 0 }));
    expect(summary.outcomes).toEqual([]);
    expect(summary.stoppedAtDeadline).toBe(true);
    expect(world.state.tirionRuns).toBe(0);
  });

  it("opens a draft and never merges in a dry run", async () => {
    const world = createFixtureWorld();
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    const summary = await runShift(baseOptions(world, clock, rec.log, {
      deadlineMs: 10 * MIN,
      makePorts: fixturePorts(world, { dryRun: true, log: rec.log }),
    }));
    expect(summary.outcomes[0]?.terminal).toBe("draft-only");
    expect(world.state.prs[0]?.state).toBe("OPEN");
    expect(world.state.calls).not.toContain("merge");
  });

  it("records a crash in one issue, moves on, and does not pick the crashed issue again", async () => {
    const world = createFixtureWorld({ issues: [FIXTURE_ISSUE, { ...FIXTURE_ISSUE, key: "FIX-2" }] });
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    const healthy = fixturePorts(world, { dryRun: false, log: rec.log });
    const summary = await runShift(baseOptions(world, clock, rec.log, {
      deadlineMs: 60 * MIN,
      makePorts: (issue: SonarIssue) => {
        if (issue.key === "FIX-1") {
          throw new Error("boom");
        }
        return healthy(issue);
      },
    }));
    expect(summary.outcomes.map((o) => [o.key, o.status])).toEqual([["FIX-1", "crashed"], ["FIX-2", "succeeded"]]);
    expect(summary.outcomes[0]?.error).toBe("boom");
  });

  it("skips issues Scout rejects and records the reason", async () => {
    const world = createFixtureWorld({ issues: [{ ...FIXTURE_ISSUE, rule: "x:unknown" }] });
    const clock = fakeClock();
    const rec = recordingLog(clock.now);
    const summary = await runShift(baseOptions(world, clock, rec.log, { deadlineMs: 10 * MIN }));
    expect(summary.selected).toEqual([]);
    expect(summary.skipped).toEqual([{ key: "FIX-1", reason: "rule x:unknown not allowlisted" }]);
  });
});
