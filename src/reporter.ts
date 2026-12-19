import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** One line of run.jsonl: a timestamp, a kind, and scalar fields written by RunLogger. */
export type RunEvent = { readonly ts: string; readonly kind: string } & Readonly<Record<string, unknown>>;

export interface IssueLine {
  readonly key: string;
  readonly detail: string;
}

export interface ReportData {
  readonly date: string;
  readonly selected: number | undefined;
  readonly skipped: number | undefined;
  readonly failed: readonly IssueLine[];
  readonly fixed: readonly IssueLine[];
  readonly crashed: readonly string[];
  readonly resumed: readonly IssueLine[];
  readonly sonarBefore: number | undefined;
  readonly sonarAfter: number | undefined;
  readonly needsYou: readonly string[];
  readonly malformedLines: number;
}

function isEvent(value: unknown): value is RunEvent {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record["ts"] === "string" && typeof record["kind"] === "string";
}

/** Parses run.jsonl. A line that is not a valid event is counted, not silently dropped. */
export function parseRunLog(text: string): { readonly events: RunEvent[]; readonly malformedLines: number } {
  const events: RunEvent[] = [];
  let malformedLines = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (isEvent(parsed)) {
        events.push(parsed);
      } else {
        malformedLines += 1;
      }
    } catch {
      malformedLines += 1;
    }
  }
  return { events, malformedLines };
}

function text(event: RunEvent, key: string): string | undefined {
  const value = event[key];
  return typeof value === "string" ? value : undefined;
}

function count(event: RunEvent, key: string): number | undefined {
  const value = event[key];
  return typeof value === "number" ? value : undefined;
}

/** Builds the report from events only, so the same run.jsonl always gives the same report. */
export function buildReport(events: readonly RunEvent[], date: string, malformedLines = 0): ReportData {
  const lastFailure = new Map<string, string>();
  for (const event of events) {
    const issue = text(event, "issue");
    const error = text(event, "error");
    if (event.kind === "step.failed" && issue !== undefined && error !== undefined) {
      lastFailure.set(issue, `${text(event, "step") ?? "step"}: ${error}`);
    }
  }
  const finished = events.filter((event) => event.kind === "issue.finished");
  const withStatus = (status: string): IssueLine[] =>
    finished
      .filter((event) => text(event, "status") === status)
      .map((event) => {
        const key = text(event, "issue") ?? "unknown";
        return { key, detail: lastFailure.get(key) ?? text(event, "terminal") ?? "no reason logged" };
      });
  const shiftEvent = [...events].reverse().find((event) => event.kind === "shift.selected");
  const sonar = events.filter((event) => event.kind === "sonar.open");
  const sonarCount = (phase: string): number | undefined => {
    const hit = [...sonar].reverse().find((event) => text(event, "phase") === phase);
    return hit === undefined ? undefined : count(hit, "count");
  };
  return {
    date,
    selected: shiftEvent === undefined ? undefined : count(shiftEvent, "count"),
    skipped: shiftEvent === undefined ? undefined : count(shiftEvent, "skipped"),
    failed: withStatus("failed"),
    fixed: withStatus("succeeded"),
    crashed: finished.filter((event) => text(event, "status") === "crashed").map((event) => text(event, "issue") ?? "unknown"),
    resumed: events
      .filter((event) => event.kind === "issue.resumed")
      .map((event) => ({ key: text(event, "issue") ?? "unknown", detail: `resumed at ${text(event, "step") ?? "?"}` })),
    sonarBefore: sonarCount("before"),
    sonarAfter: sonarCount("after"),
    needsYou: events.filter((event) => event.kind === "needs_you").map((event) => text(event, "text") ?? ""),
    malformedLines,
  };
}

function lines(items: readonly IssueLine[]): string[] {
  return items.length === 0 ? ["- none"] : items.map((item) => `- ${item.key}: ${item.detail}`);
}

function orNotRecorded(value: number | undefined): string {
  return value === undefined ? "not recorded" : String(value);
}

/** The report as Markdown. Failed comes first, then fixed, then the rest. Missing numbers say "not recorded". */
export function renderMarkdown(data: ReportData): string {
  const out: string[] = [];
  out.push(`# Night shift report ${data.date}`, "");
  out.push(
    `Selected ${orNotRecorded(data.selected)}, fixed ${String(data.fixed.length)}, failed ${String(data.failed.length)}, ` +
      `crashed ${String(data.crashed.length)}, resumed ${String(data.resumed.length)}, skipped ${orNotRecorded(data.skipped)}.`,
    "",
  );
  out.push("## Failed", ...lines(data.failed), "");
  out.push("## Fixed (draft PR or merged)", ...lines(data.fixed), "");
  out.push("## Crashes and resumes");
  out.push(...(data.crashed.length === 0 ? ["- no crashes"] : data.crashed.map((key) => `- crashed: ${key}`)));
  out.push(...lines(data.resumed), "");
  out.push(
    "## Sonar open issues",
    `- before: ${orNotRecorded(data.sonarBefore)}`,
    `- after: ${orNotRecorded(data.sonarAfter)}`,
    "",
  );
  out.push("## Tirion runs and cost", "- not recorded in run.jsonl", "");
  out.push("## Needs you", ...(data.needsYou.length === 0 ? ["- none"] : data.needsYou.map((line) => `- ${line}`)));
  if (data.malformedLines > 0) {
    out.push("", `Note: ${String(data.malformedLines)} line(s) of run.jsonl were not valid events and were skipped.`);
  }
  return `${out.join("\n")}\n`;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The same report as a standalone HTML page. Every value is escaped. */
export function renderHtml(data: ReportData): string {
  const list = (items: readonly string[]): string =>
    items.length === 0 ? "<p>none</p>" : `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
  const issues = (items: readonly IssueLine[]): string => list(items.map((item) => `${item.key}: ${item.detail}`));
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><title>Night shift report ' + escapeHtml(data.date) + "</title></head>",
    "<body>",
    `<h1>Night shift report ${escapeHtml(data.date)}</h1>`,
    `<p>Selected ${escapeHtml(orNotRecorded(data.selected))}, fixed ${String(data.fixed.length)}, failed ${String(data.failed.length)}, crashed ${String(data.crashed.length)}, resumed ${String(data.resumed.length)}, skipped ${escapeHtml(orNotRecorded(data.skipped))}.</p>`,
    "<h2>Failed</h2>",
    issues(data.failed),
    "<h2>Fixed (draft PR or merged)</h2>",
    issues(data.fixed),
    "<h2>Crashes and resumes</h2>",
    list(data.crashed.map((key) => `crashed: ${key}`)),
    issues(data.resumed),
    "<h2>Sonar open issues</h2>",
    `<p>before: ${escapeHtml(orNotRecorded(data.sonarBefore))}, after: ${escapeHtml(orNotRecorded(data.sonarAfter))}</p>`,
    "<h2>Tirion runs and cost</h2>",
    "<p>not recorded in run.jsonl</p>",
    "<h2>Needs you</h2>",
    list(data.needsYou),
    data.malformedLines > 0 ? `<p>${String(data.malformedLines)} line(s) of run.jsonl were not valid events and were skipped.</p>` : "",
    "</body></html>",
    "",
  ].join("\n");
}

/** Reads runs/<date>/run.jsonl and writes morning-report.md and morning-report.html beside it. */
export async function writeReport(runDir: string, date: string): Promise<{ readonly markdown: string; readonly html: string }> {
  const { events, malformedLines } = parseRunLog(await readFile(join(runDir, "run.jsonl"), "utf8"));
  const data = buildReport(events, date, malformedLines);
  const markdown = join(runDir, "morning-report.md");
  const html = join(runDir, "morning-report.html");
  await writeFile(markdown, renderMarkdown(data), "utf8");
  await writeFile(html, renderHtml(data), "utf8");
  return { markdown, html };
}
