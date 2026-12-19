import { describe, expect, it } from "vitest";
import { type CommandResult, type RunFn } from "../src/clients/exec.js";
import { GitHubClient } from "../src/clients/github.js";

function fakeRun(respond: (args: readonly string[]) => CommandResult): { run: RunFn; calls: string[][] } {
  const calls: string[][] = [];
  const run: RunFn = (program, args) => {
    calls.push([program, ...args]);
    return Promise.resolve(respond(args));
  };
  return { run, calls };
}

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): CommandResult => ({ code: 1, stdout: "", stderr });
const REPO = "owner/repo";

describe("GitHubClient.prsForHead", () => {
  it("lists PRs in every state for the head branch, scoped to the repo", async () => {
    const fake = fakeRun(() => ok(JSON.stringify([{ number: 7, state: "OPEN", url: "https://x/7" }])));
    const prs = await new GitHubClient(fake.run, REPO, "/repo").prsForHead("nightshift/AX1");
    expect(prs).toEqual([{ number: 7, state: "OPEN", url: "https://x/7" }]);
    expect(fake.calls[0]).toEqual([
      "gh", "pr", "list", "--head", "nightshift/AX1", "--state", "all", "--json", "number,state,url", "--repo", REPO,
    ]);
  });

  it("returns an empty list when none match", async () => {
    expect(await new GitHubClient(fakeRun(() => ok("[]")).run, REPO, "/repo").prsForHead("b")).toEqual([]);
  });

  it("rejects a response that is not an array", async () => {
    await expect(new GitHubClient(fakeRun(() => ok("{}")).run, REPO, "/repo").prsForHead("b")).rejects.toThrow("not an array");
  });

  it("rejects a PR with a missing or unknown field", async () => {
    const bad = fakeRun(() => ok(JSON.stringify([{ number: 1, state: "DRAFT", url: "u" }])));
    await expect(new GitHubClient(bad.run, REPO, "/repo").prsForHead("b")).rejects.toThrow("fields are missing");
    const notObject = fakeRun(() => ok(JSON.stringify([null])));
    await expect(new GitHubClient(notObject.run, REPO, "/repo").prsForHead("b")).rejects.toThrow("not an object");
  });
});

describe("GitHubClient.createPr", () => {
  it("creates a draft when asked and reads the number from the URL", async () => {
    const fake = fakeRun(() => ok("https://github.com/owner/repo/pull/12\n"));
    const pr = await new GitHubClient(fake.run, REPO, "/repo").createPr({
      head: "nightshift/AX1", base: "main", title: "T", body: "B", draft: true,
    });
    expect(pr).toEqual({ number: 12, state: "OPEN", url: "https://github.com/owner/repo/pull/12" });
    expect(fake.calls[0]).toContain("--draft");
    expect(fake.calls[0]).toContain("--body");
  });

  it("omits --draft for a ready PR", async () => {
    const fake = fakeRun(() => ok("https://github.com/owner/repo/pull/3"));
    await new GitHubClient(fake.run, REPO, "/repo").createPr({ head: "h", base: "main", title: "T", body: "B", draft: false });
    expect(fake.calls[0]).not.toContain("--draft");
  });

  it("throws when the output has no PR number", async () => {
    const fake = fakeRun(() => ok("created, no url"));
    await expect(new GitHubClient(fake.run, REPO, "/repo").createPr({ head: "h", base: "m", title: "T", body: "B", draft: true })).rejects.toThrow("no PR number");
  });
});

describe("GitHubClient state and mutations", () => {
  it("reads one PR's state", async () => {
    const fake = fakeRun(() => ok(JSON.stringify({ number: 5, state: "MERGED", url: "u" })));
    expect((await new GitHubClient(fake.run, REPO, "/repo").prState(5)).state).toBe("MERGED");
  });

  it("squash-merges, closes with a comment, and labels", async () => {
    const fake = fakeRun(() => ok());
    const gh = new GitHubClient(fake.run, REPO, "/repo");
    await gh.squashMerge(5);
    await gh.closePr(5, "gate failed");
    await gh.addLabel(5, "needs-human");
    expect(fake.calls[0]).toEqual(["gh", "pr", "merge", "5", "--squash", "--repo", REPO]);
    expect(fake.calls[1]).toEqual(["gh", "pr", "close", "5", "--comment", "gate failed", "--repo", REPO]);
    expect(fake.calls[2]).toEqual(["gh", "pr", "edit", "5", "--add-label", "needs-human", "--repo", REPO]);
  });

  it("surfaces a gh failure with its stderr", async () => {
    const fake = fakeRun(() => fail("rate limit exceeded"));
    await expect(new GitHubClient(fake.run, REPO, "/repo").squashMerge(5)).rejects.toThrow("rate limit exceeded");
  });
});
