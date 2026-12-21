import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadShiftWindow } from "../src/shift-window.js";
import { pointTo, resolveShiftRun, shiftDirFor, shiftIdFor } from "../src/shift-session.js";

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 21, 23, 30, 12);

/** Starts a shift the way the CLI does: resolve, save its clock, then point the pointer at it. */
async function start(runsDir: string, fixture: boolean, nowMs: number, shiftHours: number, forceNew = false) {
  const run = await resolveShiftRun({ fixture, nowMs, forceNew, runsDir });
  const window = await loadShiftWindow(join(run.runDir, "shift.json"), nowMs, shiftHours);
  if (!run.resumed) {
    await pointTo(run.id, fixture, runsDir);
  }
  return { run, window };
}

describe("shift sessions", () => {
  let dir: string;
  let runsDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "shift-session-"));
    runsDir = join(dir, "runs");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("names a shift by its UTC start minute", () => {
    expect(shiftIdFor(Date.UTC(2026, 11, 21, 6, 30, 12))).toBe("2026-12-21T0630Z");
  });

  it("gives a second shift a new folder once the first has ended", async () => {
    const first = await start(runsDir, false, T0, 7);
    await appendFile(join(first.run.runDir, "run.jsonl"), '{"kind":"shift.ended"}\n', "utf8");

    const second = await start(runsDir, false, T0 + 8 * HOUR, 7);

    expect(second.run.resumed).toBe(false);
    expect(second.run.id).not.toBe(first.run.id);
    expect(second.run.runDir).not.toBe(first.run.runDir);
    expect(second.window.deadlineMs).toBe(T0 + 8 * HOUR + 7 * HOUR);
    expect(shiftDirFor(first.run.id, false, runsDir)).toBe(first.run.runDir);
  });

  it("resumes the same shift after the UTC date changes, with the original deadline", async () => {
    const first = await start(runsDir, false, T0, 7);

    // 23:30 UTC on the 21st, restart at 01:00 UTC on the 22nd, still before the deadline.
    const restarted = await start(runsDir, false, Date.UTC(2026, 11, 22, 1, 0, 0), 12);

    expect(restarted.run.resumed).toBe(true);
    expect(restarted.run.id).toBe(first.run.id);
    expect(restarted.run.runDir).toBe(first.run.runDir);
    expect(restarted.window.resumed).toBe(true);
    expect(restarted.window.deadlineMs).toBe(T0 + 7 * HOUR);
  });

  it("keeps the original deadline on a restart before the deadline, even with other hours set", async () => {
    await start(runsDir, false, T0, 7);

    const restarted = await start(runsDir, false, T0 + 2 * HOUR, 12);

    expect(restarted.run.resumed).toBe(true);
    expect(restarted.window.deadlineMs).toBe(T0 + 7 * HOUR);
  });

  it("refuses --new-shift while the pointed shift has not ended", async () => {
    await start(runsDir, false, T0, 7);

    await expect(start(runsDir, false, T0 + HOUR, 7, true)).rejects.toThrow("has not ended");
  });

  it("keeps fixture runs on their own pointer, away from the live shift", async () => {
    const live = await start(runsDir, false, T0, 7);

    const fixture = await start(runsDir, true, T0 + HOUR, 1);

    expect(fixture.run.resumed).toBe(false);
    expect(fixture.run.runDir).toBe(join(runsDir, `fixture-${fixture.run.id}`));
    const again = await resolveShiftRun({ fixture: false, nowMs: T0 + 2 * HOUR, forceNew: false, runsDir });
    expect(again.id).toBe(live.run.id);
  });
});
