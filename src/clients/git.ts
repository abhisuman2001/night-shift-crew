import { type RunFn, runOrThrow } from "./exec.js";

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

/**
 * Local git operations in the crew's own clone. Never force-pushes, never rewrites history,
 * and never writes .git/config: identity is passed per command with -c.
 */
export class GitClient {
  constructor(
    private readonly run: RunFn,
    private readonly cwd: string,
    private readonly identity: GitIdentity,
  ) {}

  private git(args: readonly string[]): Promise<string> {
    return runOrThrow(this.run, "git", args, this.cwd);
  }

  async headSha(): Promise<string> {
    return (await this.git(["rev-parse", "HEAD"])).trim();
  }

  /** True when the branch exists locally. */
  async localBranchExists(branch: string): Promise<boolean> {
    const result = await this.run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], this.cwd);
    return result.code === 0;
  }

  /** The SHA of refs/heads/<branch> on the remote, or undefined when the remote lacks it. */
  async remoteBranchSha(remote: string, branch: string): Promise<string | undefined> {
    const out = await this.git(["ls-remote", remote, `refs/heads/${branch}`]);
    const first = out.split("\n").find((line) => line.trim() !== "");
    return first === undefined ? undefined : first.split("\t")[0]?.trim();
  }

  /** Creates the branch from base. The caller must have checked the branch is absent. */
  async createBranch(branch: string, base: string): Promise<void> {
    await this.git(["checkout", "-b", branch, base]);
  }

  async checkout(branch: string): Promise<void> {
    await this.git(["checkout", branch]);
  }

  /** `git diff --numstat base...HEAD`, the raw text for the diff gate. */
  async numstat(base: string): Promise<string> {
    return this.git(["diff", "--numstat", `${base}...HEAD`]);
  }

  /** `git diff --numstat HEAD`: uncommitted changes to tracked files, for the diff gate. */
  async worktreeNumstat(): Promise<string> {
    return this.git(["diff", "--numstat", "HEAD"]);
  }

  /** Untracked files, which the diff gate treats as changes. */
  async untrackedFiles(): Promise<string[]> {
    const out = await this.git(["ls-files", "--others", "--exclude-standard"]);
    return out.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  }

  /** Stages exactly one path and commits it. Never uses `git add -A`. */
  async commitPath(path: string, message: string): Promise<string> {
    await this.git(["add", "--", path]);
    await this.git([
      "-c",
      `user.name=${this.identity.name}`,
      "-c",
      `user.email=${this.identity.email}`,
      "commit",
      "-m",
      message,
    ]);
    return this.headSha();
  }

  /** Fetches one ref from the remote so its commits exist locally. */
  async fetch(remote: string, ref: string): Promise<void> {
    await this.git(["fetch", remote, ref]);
  }

  /** The number of commits reachable from rev but not from ref. */
  async commitsAhead(ref: string, rev: string): Promise<number> {
    return Number((await this.git(["rev-list", "--count", `${ref}..${rev}`])).trim());
  }

  /** Deletes a local branch. Only the retry start calls it, after checking the branch has no commit ahead of base. */
  async deleteBranch(branch: string): Promise<void> {
    await this.git(["branch", "-D", branch]);
  }

  /** Deletes the branch on the remote. A plain push of a deletion, never forced. */
  async deleteRemoteBranch(remote: string, branch: string): Promise<void> {
    await this.git(["push", remote, "--delete", branch]);
  }

  /** Plain push, never forced. A rejected push throws. */
  async push(remote: string, branch: string): Promise<void> {
    await this.git(["push", remote, branch]);
  }

  /**
   * Makes the clone match origin/<base> exactly, for the start of a new issue. It discards whatever the last issue
   * left in the clone; the clone is the crew's own, never the user's checkout.
   */
  async syncTo(remote: string, base: string): Promise<void> {
    await this.git(["checkout", "-f", base]);
    await this.git(["fetch", remote, base]);
    await this.git(["reset", "--hard", `${remote}/${base}`]);
    await this.git(["clean", "-fd"]);
  }
}
