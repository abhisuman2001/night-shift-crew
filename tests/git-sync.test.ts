import { describe, expect, it } from "vitest";
import { type CommandResult, type RunFn } from "../src/clients/exec.js";
import { GitClient } from "../src/clients/git.js";

const ok: CommandResult = { code: 0, stdout: "", stderr: "" };

describe("GitClient.syncTo", () => {
  it("resets the clone to origin/<base> in order, discarding local work", async () => {
    const calls: string[][] = [];
    const run: RunFn = (program, args) => {
      calls.push([program, ...args]);
      return Promise.resolve(ok);
    };
    await new GitClient(run, "/clone", { name: "crew", email: "crew@example.com" }).syncTo("origin", "main");
    expect(calls).toEqual([
      ["git", "checkout", "-f", "main"],
      ["git", "fetch", "origin", "main"],
      ["git", "reset", "--hard", "origin/main"],
      ["git", "clean", "-fd"],
    ]);
  });
});
