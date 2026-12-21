import { describe, expect, it } from "vitest";
import { awaitMainAnalysis, parseSonarDate } from "../src/analysis-wait.js";

/** A fake clock: sleep advances time, so the wait is deterministic and instant. */
function fakeClock(start: number) {
  let time = start;
  return {
    now: () => time,
    sleep: (ms: number) => {
      time += ms;
      return Promise.resolve();
    },
  };
}

function sourceOf(dates: readonly (string | undefined)[]) {
  const seen: string[] = [];
  let calls = 0;
  return {
    seen,
    source: {
      latestAnalysisDate: (projectKey: string) => {
        seen.push(projectKey);
        const date = dates[Math.min(calls, dates.length - 1)];
        calls += 1;
        return Promise.resolve(date);
      },
    },
  };
}

describe("parseSonarDate", () => {
  it("reads Sonar's +0000 offset", () => {
    expect(parseSonarDate("2026-05-01T10:00:00+0000")).toBe(Date.parse("2026-05-01T10:00:00Z"));
  });
});

describe("awaitMainAnalysis", () => {
  const since = Date.parse("2026-05-01T10:00:00Z");

  it("returns true once an analysis is dated after the merge", async () => {
    const clock = fakeClock(since);
    const { source, seen } = sourceOf([undefined, "2026-05-01T09:59:00+0000", "2026-05-01T10:05:00+0000"]);
    const finished = await awaitMainAnalysis(source, "proj", since, { timeoutMs: 60_000, pollMs: 10_000, ...clock });
    expect(finished).toBe(true);
    expect(seen).toEqual(["proj", "proj", "proj"]);
    expect(clock.now()).toBe(since + 20_000);
  });

  it("gives up at the timeout and returns false", async () => {
    const clock = fakeClock(since);
    const { source } = sourceOf(["2026-05-01T09:00:00+0000"]);
    const finished = await awaitMainAnalysis(source, "proj", since, { timeoutMs: 30_000, pollMs: 10_000, ...clock });
    expect(finished).toBe(false);
    expect(clock.now()).toBe(since + 30_000);
  });
});
