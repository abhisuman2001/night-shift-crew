import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CommandResult, type RunFn, runProcess } from "../src/clients/exec.js";
import { isTransientNetworkError, withNetworkRetry } from "../src/clients/network.js";

const TLS = "Post \"https://api.github.com/graphql\": net/http: TLS handshake timeout";
const noWait = { baseMs: 1, sleep: () => Promise.resolve() };

/** A runner that returns the given results in order, one per call, and counts its calls. */
function scripted(results: readonly (CommandResult | Error)[]): { run: RunFn; calls: () => number } {
  let calls = 0;
  const run: RunFn = () => {
    const next = results[Math.min(calls, results.length - 1)];
    calls += 1;
    if (next === undefined) {
      return Promise.reject(new Error("no scripted result"));
    }
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
  return { run, calls: () => calls };
}

const failed = (stderr: string): CommandResult => ({ code: 1, stdout: "", stderr });
const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });

describe("transient network errors", () => {
  it("recognizes a TLS handshake timeout, a reset, a timeout and 502, 503, 504", () => {
    expect(isTransientNetworkError(TLS)).toBe(true);
    expect(isTransientNetworkError("read: connection ECONNRESET")).toBe(true);
    expect(isTransientNetworkError("connect ETIMEDOUT 140.82.112.6:443")).toBe(true);
    expect(isTransientNetworkError("HTTP 502 Bad Gateway")).toBe(true);
    expect(isTransientNetworkError("returned 503")).toBe(true);
    expect(isTransientNetworkError("gateway 504")).toBe(true);
  });

  it("does not treat an ordinary failure as transient", () => {
    expect(isTransientNetworkError("gh pr list exited 1: no such branch")).toBe(false);
    expect(isTransientNetworkError("HTTP 404 Not Found")).toBe(false);
  });
});

describe("withNetworkRetry", () => {
  it("retries a transient failure and returns the first success", async () => {
    const script = scripted([failed(TLS), failed(TLS), ok("done")]);
    const result = await withNetworkRetry(script.run, noWait)("gh", ["pr", "list"], ".");
    expect(result).toEqual(ok("done"));
    expect(script.calls()).toBe(3);
  });

  it("gives up after 3 retries, so 4 attempts in all, and returns the last failure", async () => {
    const script = scripted([failed(TLS)]);
    const result = await withNetworkRetry(script.run, noWait)("git", ["push"], ".");
    expect(result.code).toBe(1);
    expect(script.calls()).toBe(4);
  });

  it("does not retry an ordinary failure", async () => {
    const script = scripted([failed("no such branch")]);
    const result = await withNetworkRetry(script.run, noWait)("git", ["fetch"], ".");
    expect(result.code).toBe(1);
    expect(script.calls()).toBe(1);
  });

  it("retries a call that throws a transient error, then rethrows once the retries run out", async () => {
    const script = scripted([new Error(TLS)]);
    await expect(withNetworkRetry(script.run, noWait)("gh", ["pr", "view"], ".")).rejects.toThrow("TLS handshake timeout");
    expect(script.calls()).toBe(4);
  });

  it("waits with growing backoff between attempts", async () => {
    const waits: number[] = [];
    const script = scripted([failed(TLS)]);
    await withNetworkRetry(script.run, { baseMs: 100, random: () => 0.5, sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    } })("gh", ["api"], ".");
    expect(waits).toEqual([100, 200, 400]);
  });

  it("retries a real process that fails with a TLS timeout, using a counter file as the fake command", async () => {
    const counter = join(tmpdir(), `nightshift-network-${String(process.pid)}-${String(Date.now())}.count`);
    const script = `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stderr.write(${JSON.stringify(TLS)}); process.exit(1);`;
    try {
      const result = await withNetworkRetry(runProcess, noWait)(process.execPath, ["-e", script], process.cwd());
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("TLS handshake timeout");
      expect(readFileSync(counter, "utf8")).toBe("xxxx");
    } finally {
      rmSync(counter, { force: true });
    }
  }, 20_000);
});
