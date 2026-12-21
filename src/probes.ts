import type { GitClient } from "./clients/git.js";
import type { CreatePrOptions, GitHubClient, PullRequest } from "./clients/github.js";

/**
 * Idempotency probes. Each one looks at the real world before it acts, so a step that is re-run after a crash
 * does nothing twice. Nothing here overwrites work it did not create.
 */

export type BranchAction = "reused" | "created";

/** Reuses a local branch, or creates it from base. Refuses when only origin has the branch, to avoid clobbering it. */
export async function ensureBranch(
  git: Pick<GitClient, "localBranchExists" | "remoteBranchSha" | "createBranch" | "checkout">,
  remote: string,
  branch: string,
  base: string,
): Promise<BranchAction> {
  if (await git.localBranchExists(branch)) {
    await git.checkout(branch);
    return "reused";
  }
  if ((await git.remoteBranchSha(remote, branch)) !== undefined) {
    throw new Error(`branch ${branch} exists on ${remote} but not locally; refusing to overwrite it`);
  }
  await git.createBranch(branch, base);
  return "created";
}

export type PushAction = "up-to-date" | "pushed";

/** Pushes only when origin's branch differs from local HEAD. Never forces. */
export async function ensurePushed(
  git: Pick<GitClient, "headSha" | "remoteBranchSha" | "push">,
  remote: string,
  branch: string,
): Promise<PushAction> {
  const head = await git.headSha();
  if ((await git.remoteBranchSha(remote, branch)) === head) {
    return "up-to-date";
  }
  await git.push(remote, branch);
  return "pushed";
}

export interface PrProbe {
  readonly pr: PullRequest;
  readonly action: "reused" | "created" | "already-terminal";
}

/** Reuses an open PR for the head, reports a closed or merged one without reopening it, else creates one. */
export async function ensurePr(
  gh: Pick<GitHubClient, "prsForHead" | "createPr">,
  options: Omit<CreatePrOptions, "head"> & { readonly head: string },
): Promise<PrProbe> {
  const prs = await gh.prsForHead(options.head);
  const open = prs.find((pr) => pr.state === "OPEN");
  if (open !== undefined) {
    return { pr: open, action: "reused" };
  }
  const done = prs.find((pr) => pr.state !== "OPEN");
  if (done !== undefined) {
    return { pr: done, action: "already-terminal" };
  }
  return { pr: await gh.createPr(options), action: "created" };
}

export type MergeAction = "merged" | "already-merged";

/** Squash-merges unless GitHub already shows the PR merged. */
export async function ensureMerged(gh: Pick<GitHubClient, "prState" | "squashMerge">, number: number): Promise<MergeAction> {
  if ((await gh.prState(number)).state === "MERGED") {
    return "already-merged";
  }
  await gh.squashMerge(number);
  return "merged";
}

export type FreshAction = "none" | "kept" | "deleted";

/**
 * Retry start: removes the issue's branch, locally and on origin, when it holds no commit beyond origin/base, so the
 * retry branches from the current base. A branch with a commit ahead is kept for the resume probes to judge.
 */
export async function startFreshBranch(
  git: Pick<GitClient, "localBranchExists" | "remoteBranchSha" | "fetch" | "commitsAhead" | "syncTo" | "deleteBranch" | "deleteRemoteBranch">,
  remote: string,
  branch: string,
  base: string,
): Promise<FreshAction> {
  const baseRef = `${remote}/${base}`;
  const local = await git.localBranchExists(branch);
  const remoteSha = await git.remoteBranchSha(remote, branch);
  if (!local && remoteSha === undefined) {
    return "none";
  }
  await git.fetch(remote, base);
  if (remoteSha !== undefined) {
    await git.fetch(remote, branch);
  }
  const localAhead = local ? await git.commitsAhead(baseRef, branch) : 0;
  const remoteAhead = remoteSha === undefined ? 0 : await git.commitsAhead(baseRef, remoteSha);
  if (localAhead > 0 || remoteAhead > 0) {
    return "kept";
  }
  await git.syncTo(remote, base);
  if (local) {
    await git.deleteBranch(branch);
  }
  if (remoteSha !== undefined) {
    await git.deleteRemoteBranch(remote, branch);
  }
  return "deleted";
}

export type CloseAction = "closed" | "already-closed";

/** Closes with a comment and the needs-human label unless the PR is already closed or merged. */
export async function ensureClosed(
  gh: Pick<GitHubClient, "prState" | "closePr" | "addLabel">,
  number: number,
  comment: string,
): Promise<CloseAction> {
  if ((await gh.prState(number)).state !== "OPEN") {
    return "already-closed";
  }
  await gh.closePr(number, comment);
  await gh.addLabel(number, "needs-human");
  return "closed";
}
