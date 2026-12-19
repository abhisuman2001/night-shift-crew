import { type RunFn, runOrThrow } from "./exec.js";

export interface PullRequest {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly url: string;
}

export interface CreatePrOptions {
  readonly head: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
}

function parsePr(value: unknown): PullRequest {
  if (typeof value !== "object" || value === null) {
    throw new Error("unexpected gh response: pull request is not an object");
  }
  const record = value as Record<string, unknown>;
  const number = record["number"];
  const state = record["state"];
  const url = record["url"];
  if (typeof number !== "number" || typeof url !== "string" || (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED")) {
    throw new Error("unexpected gh response: pull request fields are missing or wrong");
  }
  return { number, state, url };
}

/**
 * GitHub operations through the gh CLI, scoped to one repo (owner/name).
 * Merge is always a squash merge. Nothing here merges unless the caller asks for it.
 */
export class GitHubClient {
  constructor(
    private readonly run: RunFn,
    private readonly repo: string,
    private readonly cwd: string,
  ) {}

  private gh(args: readonly string[]): Promise<string> {
    return runOrThrow(this.run, "gh", [...args, "--repo", this.repo], this.cwd);
  }

  /** Every PR, any state, whose head branch is the given name. */
  async prsForHead(head: string): Promise<PullRequest[]> {
    const out = await this.gh(["pr", "list", "--head", head, "--state", "all", "--json", "number,state,url"]);
    const parsed = JSON.parse(out) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error("unexpected gh response: pr list is not an array");
    }
    return parsed.map(parsePr);
  }

  async createPr(options: CreatePrOptions): Promise<PullRequest> {
    const args = ["pr", "create", "--head", options.head, "--base", options.base, "--title", options.title, "--body", options.body];
    if (options.draft) {
      args.push("--draft");
    }
    const url = (await this.gh(args)).trim().split("\n").pop() ?? "";
    const number = Number(url.split("/").pop());
    if (!Number.isInteger(number)) {
      throw new Error(`gh pr create returned no PR number: ${url}`);
    }
    return { number, state: "OPEN", url };
  }

  async prState(number: number): Promise<PullRequest> {
    const out = await this.gh(["pr", "view", String(number), "--json", "number,state,url"]);
    return parsePr(JSON.parse(out) as unknown);
  }

  async squashMerge(number: number): Promise<void> {
    await this.gh(["pr", "merge", String(number), "--squash"]);
  }

  async closePr(number: number, comment: string): Promise<void> {
    await this.gh(["pr", "close", String(number), "--comment", comment]);
  }

  async addLabel(number: number, label: string): Promise<void> {
    await this.gh(["pr", "edit", String(number), "--add-label", label]);
  }
}
