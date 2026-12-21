import { describe, expect, it } from "vitest";
import { componentToPath, type HttpFn, type HttpResponse, SonarClient, SonarError } from "../src/clients/sonar.js";

interface Scripted {
  readonly status?: number;
  readonly body?: unknown;
  readonly retryAfter?: string;
  readonly throws?: string;
}

function fakeHttp(script: Scripted[]): { http: HttpFn; urls: string[]; headers: Record<string, string>[] } {
  const urls: string[] = [];
  const headers: Record<string, string>[] = [];
  const queue = [...script];
  const http: HttpFn = (url, requestHeaders) => {
    urls.push(url);
    headers.push({ ...requestHeaders });
    const next = queue.shift();
    if (next === undefined) {
      return Promise.reject(new Error("script exhausted"));
    }
    if (next.throws !== undefined) {
      return Promise.reject(new Error(next.throws));
    }
    const response: HttpResponse = {
      status: next.status ?? 200,
      headers: { get: (name) => (name.toLowerCase() === "retry-after" ? (next.retryAfter ?? null) : null) },
      json: () => Promise.resolve(next.body),
    };
    return Promise.resolve(response);
  };
  return { http, urls, headers };
}

function client(http: HttpFn, sleeps: number[], maxAttempts = 3): SonarClient {
  return new SonarClient({
    baseUrl: "https://sonar.example/",
    token: "tok",
    http,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    random: () => 0,
    now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    maxAttempts,
    baseDelayMs: 1000,
  });
}

const issuePage = (issues: unknown[], total: number, pageSize: number): unknown => ({
  issues,
  paging: { total, pageSize, pageIndex: 1 },
});

const rawIssue = (key: string): unknown => ({
  key,
  rule: "typescript:S1192",
  severity: "MAJOR",
  type: "CODE_SMELL",
  component: "proj:src/app.ts",
  line: 12,
  message: "Define a constant",
});

describe("componentToPath", () => {
  it("strips the project key prefix", () => {
    expect(componentToPath("proj:src/a.ts")).toBe("src/a.ts");
    expect(componentToPath("src/a.ts")).toBe("src/a.ts");
  });
});

describe("SonarClient.searchOpenIssues", () => {
  it("sends token auth and maps issues to the scout shape", async () => {
    const fake = fakeHttp([{ body: issuePage([rawIssue("AX1")], 1, 100) }]);
    const sleeps: number[] = [];
    const issues = await client(fake.http, sleeps).searchOpenIssues("proj");
    expect(issues).toEqual([
      { key: "AX1", rule: "typescript:S1192", severity: "MAJOR", type: "CODE_SMELL", file: "src/app.ts", line: 12, message: "Define a constant" },
    ]);
    expect(fake.headers[0]?.["Authorization"]).toBe(`Basic ${Buffer.from("tok:").toString("base64")}`);
    expect(fake.urls[0]).toContain("https://sonar.example/api/issues/search?");
    expect(fake.urls[0]).toContain("componentKeys=proj");
    expect(sleeps).toEqual([]);
  });

  it("follows pages until the total is reached", async () => {
    const fake = fakeHttp([
      { body: issuePage([rawIssue("A")], 2, 1) },
      { body: issuePage([rawIssue("B")], 2, 1) },
    ]);
    const issues = await client(fake.http, []).searchOpenIssues("proj");
    expect(issues.map((i) => i.key)).toEqual(["A", "B"]);
    expect(fake.urls[1]).toContain("p=2");
  });

  it("stops on an empty page even if the total says more", async () => {
    const fake = fakeHttp([{ body: issuePage([], 50, 100) }]);
    expect(await client(fake.http, []).searchOpenIssues("proj")).toEqual([]);
  });

  it("retries 429 honouring Retry-After, then succeeds", async () => {
    const fake = fakeHttp([{ status: 429, retryAfter: "3" }, { body: issuePage([], 0, 100) }]);
    const sleeps: number[] = [];
    await client(fake.http, sleeps).searchOpenIssues("proj");
    expect(sleeps).toEqual([3000]);
    expect(fake.urls).toHaveLength(2);
  });

  it("retries 5xx and network errors with exponential backoff", async () => {
    const fake = fakeHttp([{ status: 503 }, { throws: "ECONNRESET" }, { body: issuePage([], 0, 100) }]);
    const sleeps: number[] = [];
    await client(fake.http, sleeps).searchOpenIssues("proj");
    expect(sleeps).toEqual([500, 1000]);
  });

  it("gives up after the attempt limit with the last status", async () => {
    const fake = fakeHttp([{ status: 500 }, { status: 500 }, { status: 500 }]);
    const error = await client(fake.http, []).searchOpenIssues("proj").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SonarError);
    expect((error as SonarError).status).toBe(500);
    expect(fake.urls).toHaveLength(3);
  });

  it("gives up after repeated network errors", async () => {
    const fake = fakeHttp([{ throws: "down" }, { throws: "down" }]);
    const error = await client(fake.http, [], 2).searchOpenIssues("proj").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SonarError);
    expect((error as SonarError).message).toContain("network error after 2 attempts");
  });

  it("fails at once on a 4xx other than 429", async () => {
    const fake = fakeHttp([{ status: 401 }]);
    const error = await client(fake.http, []).searchOpenIssues("proj").catch((e: unknown) => e);
    expect((error as SonarError).status).toBe(401);
    expect(fake.urls).toHaveLength(1);
  });

  it("rejects a malformed body", async () => {
    const fake = fakeHttp([{ body: { issues: [{ key: 1 }], paging: {} } }]);
    await expect(client(fake.http, []).searchOpenIssues("proj")).rejects.toThrow("unexpected Sonar response");
  });

  it("rejects an issue that is not an object", async () => {
    const fake = fakeHttp([{ body: issuePage(["x"], 1, 100) }]);
    await expect(client(fake.http, []).searchOpenIssues("proj")).rejects.toThrow("issue is not an object");
  });

  it("rejects a body without an issues array", async () => {
    const fake = fakeHttp([{ body: { paging: {} } }]);
    await expect(client(fake.http, []).searchOpenIssues("proj")).rejects.toThrow("missing issues or paging");
  });

  it("rejects a paging field that is not a number", async () => {
    const fake = fakeHttp([{ body: { issues: [], paging: { total: "x", pageSize: 100 } } }]);
    await expect(client(fake.http, []).searchOpenIssues("proj")).rejects.toThrow("paging.total");
  });

  it("uses the default sleep and clock when none is injected", async () => {
    const fake = fakeHttp([{ status: 429, retryAfter: "0" }, { body: issuePage([], 0, 100) }]);
    const sonar = new SonarClient({ baseUrl: "https://sonar.example", token: "t", http: fake.http });
    await expect(sonar.searchOpenIssues("proj")).resolves.toEqual([]);
  });
});

describe("SonarClient.latestAnalysisDate", () => {
  it("returns the date of the newest analysis", async () => {
    const fake = fakeHttp([{ body: { analyses: [{ date: "2026-05-01T10:00:00+0000" }] } }]);
    expect(await client(fake.http, []).latestAnalysisDate("proj")).toBe("2026-05-01T10:00:00+0000");
    expect(fake.urls[0]).toContain("project=proj");
  });

  it("returns undefined when the project has no analysis yet", async () => {
    const fake = fakeHttp([{ body: { analyses: [] } }]);
    expect(await client(fake.http, []).latestAnalysisDate("proj")).toBeUndefined();
  });

  it("rejects a body without analyses", async () => {
    const fake = fakeHttp([{ body: { paging: {} } }]);
    await expect(client(fake.http, []).latestAnalysisDate("proj")).rejects.toThrow("missing analyses");
  });
});

describe("SonarClient base URL", () => {
  it("trims every trailing slash from the base URL before building a request", async () => {
    const fake = fakeHttp([{ body: { analyses: [] } }]);
    const sonar = new SonarClient({ baseUrl: "https://sonar.example///", token: "tok", http: fake.http, sleep: () => Promise.resolve() });
    await sonar.latestAnalysisDate("proj");
    expect(fake.urls[0]?.startsWith("https://sonar.example/api/")).toBe(true);
  });
});

describe("SonarClient.projectStatus", () => {
  it("returns the gate status for a pull request", async () => {
    const fake = fakeHttp([{ body: { projectStatus: { status: "OK" } } }]);
    expect(await client(fake.http, []).projectStatus("proj", "42")).toBe("OK");
    expect(fake.urls[0]).toContain("pullRequest=42");
  });

  it("omits pullRequest for the branch status", async () => {
    const fake = fakeHttp([{ body: { projectStatus: { status: "ERROR" } } }]);
    expect(await client(fake.http, []).projectStatus("proj")).toBe("ERROR");
    expect(fake.urls[0]).not.toContain("pullRequest");
  });

  it("rejects a body without projectStatus", async () => {
    const fake = fakeHttp([{ body: {} }]);
    await expect(client(fake.http, []).projectStatus("proj")).rejects.toThrow("missing projectStatus");
  });

  it("rejects a status that is not a string", async () => {
    const fake = fakeHttp([{ body: { projectStatus: { status: 1 } } }]);
    await expect(client(fake.http, []).projectStatus("proj")).rejects.toThrow("projectStatus.status");
  });
});
