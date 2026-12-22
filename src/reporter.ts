import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  STALL_MS,
  clock,
  clockSeconds,
  ms,
  RESTART_WINDOW_MS,
  num,
  parseRunLog,
  plainReason,
  readCosts,
  segmentsOf,
  span,
  stepName,
  str,
  type RunEvent,
  type Segment,
} from "./report-events.js";

export { parseRunLog, type RunEvent } from "./report-events.js";

/** Matches MAX_FIXES_PER_NIGHT in config.ts (default 12). */
export const NIGHTLY_CAP = 12;

/** The ledger the live shifts write. Override with --ledger. */
export const DEFAULT_LEDGER = join("runs", "live-attempted.json");

/** One reported line. `count` is how many times the same issue and reason repeated. */
export interface Line {
  readonly text: string;
  readonly count: number;
  readonly raw?: string;
}

export interface ReportData {
  readonly date: string;
  readonly summary: {
    readonly merged: number;
    readonly drafted: number;
    readonly failed: number;
    readonly crashes: number;
    readonly needsYou: number;
  };
  readonly wentWrong: readonly Line[];
  readonly failed: readonly Line[];
  readonly fixed: readonly Line[];
  readonly restarts: readonly Line[];
  readonly resumes: readonly Line[];
  readonly sonar: { readonly before: number | undefined; readonly after: number | undefined };
  readonly scans: {
    readonly count: number;
    readonly first: { readonly open: number | undefined; readonly picked: number | undefined; readonly skipped: number | undefined } | undefined;
  };
  readonly cap: {
    readonly reached: boolean;
    readonly cap: number;
    readonly started: number;
    readonly stoppedAt: string | undefined;
    readonly deadline: string | undefined;
  };
  readonly active?: { readonly start: string; readonly end: string };
  readonly shift?: { readonly start: string; readonly end: string };
  readonly cost?: { readonly usd: number; readonly measured: number; readonly issues: number };
  readonly needsYou: readonly Line[];
  readonly malformedLines: number;
  readonly shiftEnded: boolean;
}

export interface BuildOptions {
  readonly costs?: ReadonlyMap<string, number>;
  readonly nightlyCap?: number;
  readonly malformedLines?: number;
}

interface Entry {
  readonly key: string;
  readonly text: string;
  readonly raw?: string;
}

/** Merges repeats of the same key, keeping first-seen order and the first text. */
function tally(entries: readonly Entry[]): Line[] {
  const rows = new Map<string, { text: string; count: number; raw?: string }>();
  for (const entry of entries) {
    const row = rows.get(entry.key);
    if (row === undefined) {
      rows.set(entry.key, { text: entry.text, count: 1, ...(entry.raw === undefined ? {} : { raw: entry.raw }) });
    } else {
      row.count += 1;
    }
  }
  return [...rows.values()];
}

function outcomeOf(finish: RunEvent | undefined): string {
  if (finish === undefined) {
    return "still open at the end of the log";
  }
  const status = str(finish, "status");
  if (status === "succeeded") {
    return str(finish, "terminal") === "merged" ? "merged" : "draft PR";
  }
  return status ?? "unknown";
}

/**
 * Stalls: a step that started and never finished in this process run, with only heartbeats for longer than STALL_MS.
 * Planned pacing between issues has no open step, so it is never a stall.
 */
function stallsIn(segment: Segment): Entry[] {
  const found: Entry[] = [];
  const meaningful = segment.events.filter((event) => event.kind !== "heartbeat");
  for (let index = 0; index < meaningful.length; index += 1) {
    const current = meaningful[index];
    if (current === undefined || current.kind !== "step.started") {
      continue;
    }
    const issue = str(current, "issue");
    const step = str(current, "step");
    const later = meaningful.slice(index + 1);
    const finished = later.some(
      (event) => (event.kind === "step.finished" || event.kind === "step.failed") && str(event, "issue") === issue && str(event, "step") === step,
    );
    if (finished) {
      continue;
    }
    const next = later[0] ?? segment.events.at(-1) ?? current;
    const gap = ms(next.ts) - ms(current.ts);
    if (gap > STALL_MS) {
      const text = `${issue ?? "an unnamed issue"} stalled for ${span(gap)} at ${stepName(step)}: never finished, only heartbeats from ${clockSeconds(current.ts)} to ${clockSeconds(next.ts)}`;
      found.push({ key: `stall|${current.ts}`, text });
    }
  }
  return found;
}

/** Builds the report from events only, so the same run.jsonl always gives the same report. */
export function buildReport(events: readonly RunEvent[], date: string, options: BuildOptions = {}): ReportData {
  const cap = options.nightlyCap ?? NIGHTLY_CAP;
  const segments = segmentsOf(events);

  const firstStart = new Map<string, string>();
  for (const event of events) {
    const issue = str(event, "issue");
    if (event.kind === "issue.started" && issue !== undefined && !firstStart.has(issue)) {
      firstStart.set(issue, event.ts);
    }
  }
  const issues = [...firstStart.keys()];

  const lastFinish = new Map<string, RunEvent>();
  const lastFailure = new Map<string, RunEvent>();
  const openSteps = new Map<string, RunEvent>();
  for (const event of events) {
    const issue = str(event, "issue");
    const step = str(event, "step");
    if (event.kind === "issue.finished" && issue !== undefined) {
      lastFinish.set(issue, event);
    }
    if (event.kind === "step.failed" && issue !== undefined) {
      lastFailure.set(issue, event);
    }
    if (issue !== undefined) {
      const key = `${issue}|${step ?? ""}`;
      if (event.kind === "step.started") {
        openSteps.set(key, event);
      } else if (event.kind === "step.finished" || event.kind === "step.failed") {
        openSteps.delete(key);
      }
    }
  }

  // What went wrong comes first: stalls, unexpected process ends, unfinished issues, open steps.
  const wrong: Entry[] = [];
  segments.forEach((segment, index) => {
    wrong.push(...stallsIn(segment));
    const next = segments[index + 1];
    const restarted = next !== undefined && ms(next.start) - ms(segment.end) <= RESTART_WINDOW_MS;
    if (!segment.clean && !restarted) {
      wrong.push({
        key: `unclean|${segment.end}`,
        text: `a process stopped at ${clockSeconds(segment.end)} without logging shift.ended, and nothing restarted within 30 minutes`,
      });
    }
  });
  for (const issue of issues) {
    const finish = lastFinish.get(issue);
    if (finish === undefined) {
      wrong.push({ key: `unfinished|${issue}`, text: `${issue} started at ${clock(firstStart.get(issue) ?? "")} and never finished` });
    } else if (str(finish, "status") === "crashed") {
      wrong.push({ key: `crashed|${issue}`, text: `${issue} ended as crashed` });
    }
  }
  for (const [key, event] of openSteps) {
    const issue = str(event, "issue") ?? "unknown issue";
    wrong.push({ key: `openstep|${key}`, text: `${issue} started ${stepName(str(event, "step"))} at ${clockSeconds(event.ts)} and never finished that step` });
  }

  const failedEntries: Entry[] = [];
  const fixedEntries: Entry[] = [];
  for (const issue of issues) {
    const finish = lastFinish.get(issue);
    if (finish === undefined) {
      continue;
    }
    const status = str(finish, "status");
    if (status === "failed") {
      const failure = lastFailure.get(issue);
      const error = failure === undefined ? undefined : str(failure, "error");
      const reason = error === undefined ? (str(finish, "terminal") ?? "no reason logged").replace(/-/g, " ") : plainReason(error);
      const failedStep = failure === undefined ? str(finish, "step") : str(failure, "step");
      failedEntries.push({
        key: `${issue}|${reason}`,
        text: `${issue} failed while ${stepName(failedStep)}: ${reason}`,
        ...(error === undefined ? {} : { raw: error }),
      });
    } else if (status === "succeeded") {
      const cost = options.costs?.get(issue);
      const suffix = cost === undefined ? "" : ` · $${cost.toFixed(4)}`;
      fixedEntries.push({ key: issue, text: `${issue} ${outcomeOf(finish)}${suffix}` });
    }
  }

  const restartEntries: Entry[] = [];
  for (let index = 1; index < segments.length; index += 1) {
    const previous = segments[index - 1];
    const current = segments[index];
    if (previous === undefined || current === undefined) {
      continue;
    }
    const resumed = current.events.filter((event) => event.kind === "issue.resumed");
    const resumedText =
      resumed.length === 0
        ? "nothing was in flight"
        : resumed
            .map((event) => {
              const issue = str(event, "issue") ?? "unknown issue";
              return `${issue} resumed at ${stepName(str(event, "step"))}, issue ${outcomeOf(lastFinish.get(issue))}`;
            })
            .join("; ");
    restartEntries.push({
      key: `restart|${current.start}`,
      text: `killed at ${clockSeconds(previous.end)} without shift.ended, restarted at ${clockSeconds(current.start)}; ${resumedText}`,
    });
  }

  const resumeEntries: Entry[] = events
    .filter((event) => event.kind === "issue.resumed")
    .map((event) => {
      const issue = str(event, "issue") ?? "unknown issue";
      const step = str(event, "step");
      return { key: `${issue}|${step ?? ""}`, text: `${issue} resumed at ${stepName(step)}` };
    });

  const needsEntries: Entry[] = events
    .filter((event) => event.kind === "needs_you")
    .map((event) => {
      const text = str(event, "text") ?? "";
      return { key: text, text };
    });

  const before = events.find((event) => event.kind === "sonar.open" && str(event, "phase") === "before");
  const after = events.filter((event) => event.kind === "sonar.open" && str(event, "phase") === "after").at(-1);

  const scanEvents = events.filter((event) => event.kind === "scan");
  const firstScan = scanEvents[0];

  const deadlineEvent = events.filter((event) => event.kind === "shift.deadline").at(-1);
  const startedEvent = events.find((event) => event.kind === "shift.started");
  const endedEvent = events.find((event) => event.kind === "shift.ended");
  const started = deadlineEvent === undefined ? issues.length : (num(deadlineEvent, "started") ?? issues.length);
  const capAt = issues.length >= cap ? firstStart.get(issues[cap - 1] ?? "") : undefined;

  let active: { start: string; end: string } | undefined;
  const starts = [...firstStart.values()].sort((a, b) => ms(a) - ms(b));
  const finishes = [...lastFinish.values()].map((event) => event.ts).sort((a, b) => ms(a) - ms(b));
  if (starts.length > 0 && finishes.length > 0) {
    active = { start: starts[0] ?? "", end: finishes.at(-1) ?? "" };
  }

  const cost =
    options.costs === undefined
      ? undefined
      : {
          usd: issues.reduce((sum, issue) => sum + (options.costs?.get(issue) ?? 0), 0),
          measured: issues.filter((issue) => options.costs?.has(issue)).length,
          issues: issues.length,
        };

  const failed = tally(failedEntries);
  const fixed = tally(fixedEntries);
  const needsYou = tally(needsEntries);
  const merged = fixed.filter((line) => line.text.endsWith("merged") || line.text.includes(" merged ")).length;

  return {
    date,
    summary: {
      merged,
      drafted: fixed.length - merged,
      failed: failed.length,
      crashes: Math.max(0, segments.length - 1),
      needsYou: needsYou.length,
    },
    wentWrong: tally(wrong),
    failed,
    fixed,
    restarts: tally(restartEntries),
    resumes: tally(resumeEntries),
    sonar: {
      before: before === undefined ? undefined : num(before, "count"),
      after: after === undefined ? undefined : num(after, "count"),
    },
    scans: {
      count: scanEvents.length,
      first:
        firstScan === undefined
          ? undefined
          : { open: num(firstScan, "open"), picked: num(firstScan, "picked"), skipped: num(firstScan, "skipped") },
    },
    cap: {
      reached: started >= cap,
      cap,
      started,
      stoppedAt: started >= cap ? capAt : undefined,
      deadline: startedEvent === undefined ? undefined : str(startedEvent, "deadline"),
    },
    ...(active === undefined ? {} : { active }),
    ...(startedEvent === undefined || endedEvent === undefined ? {} : { shift: { start: startedEvent.ts, end: endedEvent.ts } }),
    ...(cost === undefined ? {} : { cost }),
    needsYou,
    malformedLines: options.malformedLines ?? 0,
    shiftEnded: events.some((event) => event.kind === "shift.ended"),
  };
}

function count(line: Line): string {
  return line.count > 1 ? ` (×${String(line.count)})` : "";
}

function lines(items: readonly Line[], empty: string): string[] {
  return items.length === 0 ? [`- ${empty}`] : items.map((item) => `- ${item.text}${count(item)}`);
}

function orNotRecorded(value: number | undefined): string {
  return value === undefined ? "not recorded" : String(value);
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** The three summary lines at the top of both reports. */
function summaryLines(data: ReportData): string[] {
  const s = data.summary;
  const parts = [`${String(s.merged)} ${plural(s.merged, "fix", "fixes")} merged`];
  if (s.drafted > 0) {
    parts.push(`${String(s.drafted)} draft ${plural(s.drafted, "PR", "PRs")}`);
  }
  parts.push(`${String(s.failed)} failed`);
  parts.push(`${String(s.crashes)} ${plural(s.crashes, "crash", "crashes")} survived`);
  parts.push(`${String(s.needsYou)} ${plural(s.needsYou, "thing needs", "things need")} you`);
  const sonar = `Sonar open issues ${orNotRecorded(data.sonar.before)} → ${orNotRecorded(data.sonar.after)}`;
  const cost =
    data.cost === undefined
      ? "Tirion cost tonight not measured (ledger missing)"
      : `Tirion cost tonight $${data.cost.usd.toFixed(4)} (measured)`;
  const shift =
    data.shift === undefined
      ? "Shift length not recorded"
      : `Shift ran ${clock(data.shift.start)} to ${clock(data.shift.end)} (${span(ms(data.shift.end) - ms(data.shift.start))})`;
  const worked =
    data.active === undefined
      ? "active time not recorded"
      : `issues worked ${clock(data.active.start)} to ${clock(data.active.end)} (${span(ms(data.active.end) - ms(data.active.start))} active)`;
  return [parts.join(" · "), `${sonar} · ${cost}`, `${shift}; ${worked}`];
}

function capLine(data: ReportData): string {
  if (!data.cap.reached) {
    return `${String(data.cap.started)} issues started; the nightly cap of ${String(data.cap.cap)} was not reached`;
  }
  const stopped = data.cap.stoppedAt === undefined ? "the cap was reached" : `stopped picking new work at ${clock(data.cap.stoppedAt)} because the nightly cap of ${String(data.cap.cap)} was reached`;
  const deadline = data.cap.deadline === undefined ? "" : `; the shift stayed open to its deadline at ${clock(data.cap.deadline)}`;
  return `${stopped}${deadline}`;
}

/** The report as Markdown. Failures and what went wrong come first. Missing numbers say "not recorded". */
export function renderMarkdown(data: ReportData): string {
  const out: string[] = [`# Night shift report ${data.date}`, "", ...summaryLines(data), ""];
  out.push("## What went wrong", ...lines(data.wentWrong, "nothing unusual recorded"), "");
  out.push("## Failed", ...lines(data.failed, "none"), "");
  out.push("## Fixed (draft PR or merged)", ...lines(data.fixed, "none"), "");
  out.push("## Crashes and restarts", ...lines(data.restarts, "no process restarted"), "");
  out.push("## Resumes", ...lines(data.resumes, "none"), "");
  out.push("## Sonar open issues", `- before: ${orNotRecorded(data.sonar.before)}`, `- after: ${orNotRecorded(data.sonar.after)}`, "");
  out.push(
    "## Scans and the nightly cap",
    `- scans: ${String(data.scans.count)}`,
    ...(data.scans.first === undefined
      ? ["- first scan: not recorded"]
      : [
          `- first scan: ${orNotRecorded(data.scans.first.open)} open, ${orNotRecorded(data.scans.first.picked)} selected, ${orNotRecorded(data.scans.first.skipped)} skipped`,
        ]),
    `- ${capLine(data)}`,
    "",
  );
  out.push(
    "## Tirion runs and cost",
    data.cost === undefined
      ? "- not measured: the ledger was not found"
      : `- Tirion cost tonight $${data.cost.usd.toFixed(4)} (measured, ${String(data.cost.measured)} of ${String(data.cost.issues)} issues in the ledger)`,
    "",
  );
  out.push("## Needs you", ...lines(data.needsYou, "none"));
  if (!data.shiftEnded) {
    out.push("", "Note: this log has no shift.ended, so the shift did not finish cleanly.");
  }
  if (data.malformedLines > 0) {
    out.push("", `Note: ${String(data.malformedLines)} line(s) of run.jsonl were not valid events and were skipped.`);
  }
  return `${out.join("\n")}\n`;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function htmlItems(items: readonly Line[], empty: string): string {
  if (items.length === 0) {
    return `<p>${escapeHtml(empty)}</p>`;
  }
  const rendered = items.map((item) => {
    const raw = item.raw === undefined ? "" : `<details><summary>raw error</summary><pre>${escapeHtml(item.raw)}</pre></details>`;
    return `<li>${escapeHtml(item.text)}${escapeHtml(count(item))}${raw}</li>`;
  });
  return `<ul>${rendered.join("")}</ul>`;
}

/** The same report as a standalone HTML page. Every value is escaped; raw errors sit in collapsed details. */
export function renderHtml(data: ReportData): string {
  const summary = summaryLines(data).map((line) => `<p>${escapeHtml(line)}</p>`);
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><title>Night shift report ' + escapeHtml(data.date) + "</title></head>",
    "<body>",
    `<h1>Night shift report ${escapeHtml(data.date)}</h1>`,
    ...summary,
    "<h2>What went wrong</h2>",
    htmlItems(data.wentWrong, "nothing unusual recorded"),
    "<h2>Failed</h2>",
    htmlItems(data.failed, "none"),
    "<h2>Fixed (draft PR or merged)</h2>",
    htmlItems(data.fixed, "none"),
    "<h2>Crashes and restarts</h2>",
    htmlItems(data.restarts, "no process restarted"),
    "<h2>Resumes</h2>",
    htmlItems(data.resumes, "none"),
    "<h2>Sonar open issues</h2>",
    `<p>before: ${escapeHtml(orNotRecorded(data.sonar.before))}, after: ${escapeHtml(orNotRecorded(data.sonar.after))}</p>`,
    "<h2>Scans and the nightly cap</h2>",
    `<p>scans: ${String(data.scans.count)}; ${escapeHtml(capLine(data))}</p>`,
    "<h2>Tirion runs and cost</h2>",
    `<p>${escapeHtml(data.cost === undefined ? "not measured: the ledger was not found" : `Tirion cost tonight $${data.cost.usd.toFixed(4)} (measured)`)}</p>`,
    "<h2>Needs you</h2>",
    htmlItems(data.needsYou, "none"),
    data.shiftEnded ? "" : "<p>This log has no shift.ended, so the shift did not finish cleanly.</p>",
    data.malformedLines > 0 ? `<p>${String(data.malformedLines)} line(s) of run.jsonl were not valid events and were skipped.</p>` : "",
    "</body></html>",
    "",
  ].join("\n");
}

export interface WriteOptions {
  readonly ledgerPath?: string;
}

/** Reads runs/<date>/run.jsonl and writes morning-report.md and morning-report.html beside it. */
export async function writeReport(runDir: string, date: string, options: WriteOptions = {}): Promise<{ readonly markdown: string; readonly html: string }> {
  const { events, malformedLines } = parseRunLog(await readFile(join(runDir, "run.jsonl"), "utf8"));
  const costs = await readCosts(options.ledgerPath ?? DEFAULT_LEDGER);
  const data = buildReport(events, date, {
    malformedLines,
    ...(costs === undefined ? {} : { costs }),
  });
  const markdown = join(runDir, "morning-report.md");
  const html = join(runDir, "morning-report.html");
  await writeFile(markdown, renderMarkdown(data), "utf8");
  await writeFile(html, renderHtml(data), "utf8");
  return { markdown, html };
}
