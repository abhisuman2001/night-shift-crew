import { backoffMs, defaultSleep, parseRetryAfter, type SleepFn } from "../retry.js";
import type { SonarIssue } from "../scout.js";
import { trimTrailing } from "../trim.js";

/** The subset of an HTTP response the client reads. Tests supply fakes of this shape. */
export interface HttpResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type HttpFn = (url: string, headers: Readonly<Record<string, string>>) => Promise<HttpResponse>;

export interface SonarClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly http: HttpFn;
  readonly sleep?: SleepFn;
  readonly random?: () => number;
  readonly now?: () => number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
}

export class SonarError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status: number | undefined) {
    super(message);
    this.name = "SonarError";
    this.status = status;
  }
}

interface RawIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly component: string;
  readonly line: number | undefined;
  readonly message: string;
}

interface SearchPage {
  readonly issues: readonly RawIssue[];
  readonly total: number;
  readonly pageSize: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new SonarError(`unexpected Sonar response: ${field} is not a string`, undefined);
  }
  return value;
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new SonarError(`unexpected Sonar response: ${field} is not a number`, undefined);
  }
  return value;
}

function parseRawIssue(value: unknown): RawIssue {
  if (!isRecord(value)) {
    throw new SonarError("unexpected Sonar response: issue is not an object", undefined);
  }
  return {
    key: requireString(value["key"], "key"),
    rule: requireString(value["rule"], "rule"),
    severity: requireString(value["severity"], "severity"),
    type: requireString(value["type"], "type"),
    component: requireString(value["component"], "component"),
    line: typeof value["line"] === "number" ? value["line"] : undefined,
    message: requireString(value["message"], "message"),
  };
}

function parseSearchPage(body: unknown): SearchPage {
  if (!isRecord(body) || !Array.isArray(body["issues"]) || !isRecord(body["paging"])) {
    throw new SonarError("unexpected Sonar response: missing issues or paging", undefined);
  }
  const paging = body["paging"];
  return {
    issues: body["issues"].map(parseRawIssue),
    total: requireNumber(paging["total"], "paging.total"),
    pageSize: requireNumber(paging["pageSize"], "paging.pageSize"),
  };
}

/** Maps a Sonar component (`projectKey:path/to/file.ts`) to its repo-relative path. */
export function componentToPath(component: string): string {
  const colon = component.indexOf(":");
  return colon === -1 ? component : component.slice(colon + 1);
}

function issueFromRaw(raw: RawIssue): SonarIssue {
  return {
    key: raw.key,
    rule: raw.rule,
    severity: raw.severity,
    type: raw.type,
    file: componentToPath(raw.component),
    line: raw.line,
    message: raw.message,
  };
}

/**
 * Read-only SonarQube Cloud client. Retries 429, 5xx and network failures with backoff,
 * honouring Retry-After. Other 4xx responses fail at once.
 * Endpoint shapes are from general knowledge and are not yet verified against Sonar's docs.
 */
export class SonarClient {
  private readonly baseUrl: string;
  private readonly authorization: string;
  private readonly http: HttpFn;
  private readonly sleep: SleepFn;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;

  constructor(options: SonarClientOptions) {
    this.baseUrl = trimTrailing(options.baseUrl, "/");
    this.authorization = `Basic ${Buffer.from(`${options.token}:`).toString("base64")}`;
    this.http = options.http;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? ((): number => Math.random());
    this.now = options.now ?? Date.now;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.baseDelayMs = options.baseDelayMs ?? 1000;
  }

  /** Every open issue for the project, across all pages. */
  async searchOpenIssues(projectKey: string): Promise<SonarIssue[]> {
    const issues: SonarIssue[] = [];
    for (let page = 1; ; page += 1) {
      const body = parseSearchPage(
        await this.getJson("/api/issues/search", {
          componentKeys: projectKey,
          statuses: "OPEN,CONFIRMED,REOPENED",
          ps: "100",
          p: String(page),
        }),
      );
      issues.push(...body.issues.map(issueFromRaw));
      if (body.issues.length === 0 || page * body.pageSize >= body.total) {
        return issues;
      }
    }
  }

  /** Quality gate status for the project, or for one pull request when given. */
  async projectStatus(projectKey: string, pullRequest?: string): Promise<string> {
    const params: Record<string, string> = { projectKey };
    if (pullRequest !== undefined) {
      params["pullRequest"] = pullRequest;
    }
    const body = await this.getJson("/api/qualitygates/project_status", params);
    if (!isRecord(body) || !isRecord(body["projectStatus"])) {
      throw new SonarError("unexpected Sonar response: missing projectStatus", undefined);
    }
    return requireString(body["projectStatus"]["status"], "projectStatus.status");
  }

  /** Date of the project's newest analysis, or undefined when none has run. Compare it with the merge time. */
  async latestAnalysisDate(projectKey: string): Promise<string | undefined> {
    const body = await this.getJson("/api/project_analyses/search", { project: projectKey, ps: "1" });
    if (!isRecord(body) || !Array.isArray(body["analyses"])) {
      throw new SonarError("unexpected Sonar response: missing analyses", undefined);
    }
    const newest: unknown = (body["analyses"] as unknown[])[0];
    if (newest === undefined) {
      return undefined;
    }
    return requireString(isRecord(newest) ? newest["date"] : undefined, "analyses[0].date");
  }

  private async getJson(path: string, params: Readonly<Record<string, string>>): Promise<unknown> {
    const url = `${this.baseUrl}${path}?${new URLSearchParams(params).toString()}`;
    const headers = { Authorization: this.authorization, Accept: "application/json" };
    for (let attempt = 1; ; attempt += 1) {
      let response: HttpResponse;
      try {
        response = await this.http(url, headers);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt >= this.maxAttempts) {
          throw new SonarError(`network error after ${String(attempt)} attempts: ${message}`, undefined);
        }
        await this.sleep(backoffMs(attempt, this.baseDelayMs, this.random));
        continue;
      }
      if (response.status === 429 || response.status >= 500) {
        if (attempt >= this.maxAttempts) {
          throw new SonarError(`HTTP ${String(response.status)} after ${String(attempt)} attempts`, response.status);
        }
        const retryAfter = parseRetryAfter(response.headers.get("retry-after"), this.now());
        await this.sleep(retryAfter ?? backoffMs(attempt, this.baseDelayMs, this.random));
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        throw new SonarError(`HTTP ${String(response.status)} from ${path}`, response.status);
      }
      return response.json();
    }
  }
}
