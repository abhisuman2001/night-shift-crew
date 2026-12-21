import { describe, expect, it } from "vitest";
import type { GitClient } from "../src/clients/git.js";
import type { GitHubClient, PullRequest } from "../src/clients/github.js";
import { ensureBranch, ensureClosed, ensureMerged, ensurePr, ensurePushed, startFreshBranch } from "../src/probes.js";

type Calls = string[];

function fakeGit(opts: { local?: boolean; remote?: string; head?: string }): { git: GitClient; calls: Calls } {
  const calls: Calls = [];
  const git = {
    localBranchExists: () => Promise.resolve(opts.local ?? false),
    remoteBranchSha: () => Promise.resolve(opts.remote),
    createBranch: (b: string, base: string) => {
      calls.push(`create ${b} from ${base}`);
      return Promise.resolve();
    },
    checkout: (b: string) => {
      calls.push(`checkout ${b}`);
      return Promise.resolve();
    },
    headSha: () => Promise.resolve(opts.head ?? "abc"),
    push: (remote: string, b: string) => {
      calls.push(`push ${remote} ${b}`);
      return Promise.resolve();
    },
  } as unknown as GitClient;
  return { git, calls };
}

function fakeGh(prs: PullRequest[], state?: PullRequest["state"]): { gh: GitHubClient; calls: Calls } {
  const calls: Calls = [];
  const gh = {
    prsForHead: () => Promise.resolve(prs),
    createPr: (o: { head: string }) => {
      calls.push(`create ${o.head}`);
      return Promise.resolve({ number: 9, state: "OPEN" as const, url: "u9" });
    },
    prState: (n: number) => Promise.resolve({ number: n, state: state ?? "OPEN", url: "u" }),
    squashMerge: (n: number) => {
      calls.push(`merge ${String(n)}`);
      return Promise.resolve();
    },
    closePr: (n: number) => {
      calls.push(`close ${String(n)}`);
      return Promise.resolve();
    },
    addLabel: (n: number, label: string) => {
      calls.push(`label ${String(n)} ${label}`);
      return Promise.resolve();
    },
  } as unknown as GitHubClient;
  return { gh, calls };
}

const pr = (number: number, state: PullRequest["state"]): PullRequest => ({ number, state, url: `u${String(number)}` });

function fakeFresh(opts: { local?: boolean; remote?: string; localAhead?: number; remoteAhead?: number }): { git: GitClient; calls: Calls } {
  const calls: Calls = [];
  const git = {
    localBranchExists: () => Promise.resolve(opts.local ?? false),
    remoteBranchSha: () => Promise.resolve(opts.remote),
    fetch: (remote: string, ref: string) => {
      calls.push(`fetch ${remote} ${ref}`);
      return Promise.resolve();
    },
    commitsAhead: (_ref: string, rev: string) => Promise.resolve(rev === "nightshift/AX1" ? (opts.localAhead ?? 0) : (opts.remoteAhead ?? 0)),
    syncTo: (remote: string, base: string) => {
      calls.push(`sync ${remote} ${base}`);
      return Promise.resolve();
    },
    deleteBranch: (b: string) => {
      calls.push(`delete ${b}`);
      return Promise.resolve();
    },
    deleteRemoteBranch: (remote: string, b: string) => {
      calls.push(`delete-remote ${remote} ${b}`);
      return Promise.resolve();
    },
  } as unknown as GitClient;
  return { git, calls };
}

describe("ensureBranch", () => {
  it("reuses a local branch by checking it out", async () => {
    const fake = fakeGit({ local: true });
    expect(await ensureBranch(fake.git, "origin", "nightshift/AX1", "main")).toBe("reused");
    expect(fake.calls).toEqual(["checkout nightshift/AX1"]);
  });

  it("creates the branch from base when neither side has it", async () => {
    const fake = fakeGit({});
    expect(await ensureBranch(fake.git, "origin", "nightshift/AX1", "main")).toBe("created");
    expect(fake.calls).toEqual(["create nightshift/AX1 from main"]);
  });

  it("refuses when only origin has the branch", async () => {
    const fake = fakeGit({ remote: "deadbeef" });
    await expect(ensureBranch(fake.git, "origin", "nightshift/AX1", "main")).rejects.toThrow("refusing to overwrite");
    expect(fake.calls).toEqual([]);
  });
});

describe("startFreshBranch", () => {
  it("deletes an empty local branch and its empty remote copy, then syncs to base", async () => {
    const fake = fakeFresh({ local: true, remote: "old" });
    expect(await startFreshBranch(fake.git, "origin", "nightshift/AX1", "main")).toBe("deleted");
    expect(fake.calls).toEqual([
      "fetch origin main",
      "fetch origin nightshift/AX1",
      "sync origin main",
      "delete nightshift/AX1",
      "delete-remote origin nightshift/AX1",
    ]);
  });

  it("deletes an empty branch that exists only on origin, without a local delete", async () => {
    const fake = fakeFresh({ remote: "old" });
    expect(await startFreshBranch(fake.git, "origin", "nightshift/AX1", "main")).toBe("deleted");
    expect(fake.calls).toEqual([
      "fetch origin main",
      "fetch origin nightshift/AX1",
      "sync origin main",
      "delete-remote origin nightshift/AX1",
    ]);
  });

  it("keeps a local branch that has a commit ahead of base", async () => {
    const fake = fakeFresh({ local: true, localAhead: 1 });
    expect(await startFreshBranch(fake.git, "origin", "nightshift/AX1", "main")).toBe("kept");
    expect(fake.calls).toEqual(["fetch origin main"]);
  });

  it("keeps the branch when only origin has a commit ahead of base", async () => {
    const fake = fakeFresh({ remote: "deadbeef", remoteAhead: 2 });
    expect(await startFreshBranch(fake.git, "origin", "nightshift/AX1", "main")).toBe("kept");
    expect(fake.calls).toEqual(["fetch origin main", "fetch origin nightshift/AX1"]);
  });

  it("does nothing when neither side has the branch", async () => {
    const fake = fakeFresh({});
    expect(await startFreshBranch(fake.git, "origin", "nightshift/AX1", "main")).toBe("none");
    expect(fake.calls).toEqual([]);
  });
});

describe("ensurePushed", () => {
  it("skips the push when origin already matches HEAD", async () => {
    const fake = fakeGit({ remote: "abc", head: "abc" });
    expect(await ensurePushed(fake.git, "origin", "b")).toBe("up-to-date");
    expect(fake.calls).toEqual([]);
  });

  it("pushes when origin is missing or behind", async () => {
    const fake = fakeGit({ remote: "old", head: "abc" });
    expect(await ensurePushed(fake.git, "origin", "b")).toBe("pushed");
    expect(fake.calls).toEqual(["push origin b"]);
  });
});

describe("ensurePr", () => {
  const options = { head: "nightshift/AX1", base: "main", title: "T", body: "B", draft: false };

  it("reuses an open PR for the head", async () => {
    const fake = fakeGh([pr(4, "OPEN")]);
    const probe = await ensurePr(fake.gh, options);
    expect(probe.action).toBe("reused");
    expect(probe.pr.number).toBe(4);
    expect(fake.calls).toEqual([]);
  });

  it("reports a merged or closed PR without reopening or creating one", async () => {
    const fake = fakeGh([pr(5, "MERGED")]);
    const probe = await ensurePr(fake.gh, options);
    expect(probe).toEqual({ pr: pr(5, "MERGED"), action: "already-terminal" });
    expect(fake.calls).toEqual([]);
  });

  it("creates a PR when none exists", async () => {
    const fake = fakeGh([]);
    const probe = await ensurePr(fake.gh, options);
    expect(probe.action).toBe("created");
    expect(fake.calls).toEqual(["create nightshift/AX1"]);
  });
});

describe("ensureMerged and ensureClosed", () => {
  it("does not merge a PR GitHub already shows merged", async () => {
    const fake = fakeGh([], "MERGED");
    expect(await ensureMerged(fake.gh, 3)).toBe("already-merged");
    expect(fake.calls).toEqual([]);
  });

  it("squash-merges an open PR", async () => {
    const fake = fakeGh([], "OPEN");
    expect(await ensureMerged(fake.gh, 3)).toBe("merged");
    expect(fake.calls).toEqual(["merge 3"]);
  });

  it("closes and labels an open PR, and leaves a closed one alone", async () => {
    const open = fakeGh([], "OPEN");
    expect(await ensureClosed(open.gh, 3, "gate failed")).toBe("closed");
    expect(open.calls).toEqual(["close 3", "label 3 needs-human"]);
    const closed = fakeGh([], "CLOSED");
    expect(await ensureClosed(closed.gh, 3, "x")).toBe("already-closed");
    expect(closed.calls).toEqual([]);
  });
});
