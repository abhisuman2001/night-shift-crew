import { describe, expect, it } from "vitest";
import { type CommandResult, type RunFn } from "../src/clients/exec.js";
import { GitClient } from "../src/clients/git.js";

function fakeRun(respond: (args: readonly string[]) => CommandResult): { run: RunFn; calls: string[][] } {
  const calls: string[][] = [];
  const run: RunFn = (program, args) => {
    calls.push([program, ...args]);
    return Promise.resolve(respond(args));
  };
  return { run, calls };
}

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const fail = (code: number, stderr: string): CommandResult => ({ code, stdout: "", stderr });

const identity = { name: "crew", email: "crew@example.com" };

describe("GitClient", () => {
  it("reads HEAD and trims the SHA", async () => {
    const fake = fakeRun(() => ok("abc123\n"));
    expect(await new GitClient(fake.run, "/repo", identity).headSha()).toBe("abc123");
  });

  it("reports a local branch as present only on a zero exit", async () => {
    const present = new GitClient(fakeRun(() => ok()).run, "/repo", identity);
    const absent = new GitClient(fakeRun(() => fail(1, "")).run, "/repo", identity);
    expect(await present.localBranchExists("nightshift/AX1")).toBe(true);
    expect(await absent.localBranchExists("nightshift/AX1")).toBe(false);
  });

  it("returns the remote SHA when the branch exists on origin", async () => {
    const fake = fakeRun(() => ok("deadbeef\trefs/heads/nightshift/AX1\n"));
    const sha = await new GitClient(fake.run, "/repo", identity).remoteBranchSha("origin", "nightshift/AX1");
    expect(sha).toBe("deadbeef");
    expect(fake.calls[0]).toEqual(["git", "ls-remote", "origin", "refs/heads/nightshift/AX1"]);
  });

  it("returns undefined when the remote has no such branch", async () => {
    const sha = await new GitClient(fakeRun(() => ok("")).run, "/repo", identity).remoteBranchSha("origin", "x");
    expect(sha).toBeUndefined();
  });

  it("creates a branch from the base and checks it out", async () => {
    const fake = fakeRun(() => ok());
    await new GitClient(fake.run, "/repo", identity).createBranch("nightshift/AX1", "main");
    expect(fake.calls[0]).toEqual(["git", "checkout", "-b", "nightshift/AX1", "main"]);
  });

  it("lists numstat against the base", async () => {
    const fake = fakeRun(() => ok("1\t0\tsrc/a.ts\n"));
    expect(await new GitClient(fake.run, "/repo", identity).numstat("main")).toBe("1\t0\tsrc/a.ts\n");
    expect(fake.calls[0]).toEqual(["git", "diff", "--numstat", "main...HEAD"]);
  });

  it("stages one path with --, commits with per-command identity, and returns the new SHA", async () => {
    const fake = fakeRun((args) => (args[0] === "rev-parse" ? ok("new123\n") : ok()));
    const sha = await new GitClient(fake.run, "/repo", identity).commitPath("src/a.ts", "Fix smell");
    expect(sha).toBe("new123");
    expect(fake.calls[0]).toEqual(["git", "add", "--", "src/a.ts"]);
    expect(fake.calls[1]).toEqual(["git", "-c", "user.name=crew", "-c", "user.email=crew@example.com", "commit", "-m", "Fix smell"]);
  });

  it("pushes without force", async () => {
    const fake = fakeRun(() => ok());
    await new GitClient(fake.run, "/repo", identity).push("origin", "nightshift/AX1");
    expect(fake.calls[0]).toEqual(["git", "push", "origin", "nightshift/AX1"]);
    expect(fake.calls[0]).not.toContain("--force");
  });

  it("throws with stderr when a command fails", async () => {
    const fake = fakeRun(() => fail(1, "rejected: non-fast-forward\n"));
    await expect(new GitClient(fake.run, "/repo", identity).push("origin", "b")).rejects.toThrow("non-fast-forward");
  });
});
