import { describe, expect, it } from "vitest";
import { type CommandResult, type RunFn } from "../src/clients/exec.js";
import { GitClient } from "../src/clients/git.js";

function fakeRun(stdout: string): { run: RunFn; calls: string[][] } {
  const calls: string[][] = [];
  const run: RunFn = (program, args) => {
    calls.push([program, ...args]);
    const result: CommandResult = { code: 0, stdout, stderr: "" };
    return Promise.resolve(result);
  };
  return { run, calls };
}

describe("GitClient worktree reads", () => {
  it("reads uncommitted numstat against HEAD", async () => {
    const fake = fakeRun("2\t1\tsrc/a.ts\n");
    expect(await new GitClient(fake.run, "/repo", { name: "n", email: "e" }).worktreeNumstat()).toBe("2\t1\tsrc/a.ts\n");
    expect(fake.calls[0]).toEqual(["git", "diff", "--numstat", "HEAD"]);
  });

  it("lists untracked files and skips blank lines", async () => {
    const fake = fakeRun("new.ts\n\n  other.ts  \n");
    expect(await new GitClient(fake.run, "/repo", { name: "n", email: "e" }).untrackedFiles()).toEqual(["new.ts", "other.ts"]);
    expect(fake.calls[0]).toEqual(["git", "ls-files", "--others", "--exclude-standard"]);
  });
});
