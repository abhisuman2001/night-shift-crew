import type { CheckpointStore } from "./checkpoint-store.js";
import type { LogFields } from "./logger.js";
import type { SafeRules } from "./rules.js";
import type { ScoutReviewer } from "./agents/scout-agent.js";
import { type ScoutSkip, scoutCandidates, type SonarIssue } from "./scout.js";
import { type IssuePorts, runIssueWorkflow } from "./workflow/issue-workflow.js";

export interface ShiftLog {
  event(kind: string, fields: LogFields): Promise<void>;
}

export interface ShiftOptions {
  /** A fresh Sonar read of the open issues. Called before every pick, so new issues are seen. */
  readonly scan: () => Promise<readonly SonarIssue[]>;
  /** The ledger's keys, re-read before every pick so nothing is picked twice. */
  readonly attempted: () => Promise<ReadonlySet<string>>;
  /** Issue keys whose ledger entry allows a clean retry. Optional: when absent, no issue is a retry. */
  readonly retryable?: () => Promise<ReadonlySet<string>>;
  /** Persists one outcome the moment its issue finishes. */
  readonly recordOutcome: (outcome: IssueOutcome) => Promise<void>;
  readonly rules: SafeRules;
  /** Most issues the crew may start tonight. */
  readonly cap: number;
  /** Issues already started tonight by earlier runs of this shift, counted against the cap. */
  readonly startedBefore: number;
  /** Most spend the crew may reach tonight, in USD. */
  readonly spendCapUsd: number;
  /** Spend already recorded tonight by earlier runs. */
  readonly spentBeforeUsd: number;
  /** The spend one finished run reported, in USD, or undefined when it reported none. */
  readonly spendOf: (key: string) => Promise<number | undefined>;
  /** Minimum time between two issue starts. */
  readonly paceMs: number;
  /** How often the crew re-scans when it has nothing to start. */
  readonly watchMs: number;
  /** Ends the loop as soon as nothing can start, instead of watching until the deadline. The offline fixture uses it. */
  readonly stopWhenIdle?: boolean;
  /** How often a heartbeat line is logged. */
  readonly heartbeatMs: number;
  /** No new issue starts at or after this epoch time in milliseconds. */
  readonly deadlineMs: number;
  /** After a merge: resolves true once main-branch analysis has finished after the given time, false on timeout. */
  readonly awaitAnalysis: (sinceMs: number) => Promise<boolean>;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly store: CheckpointStore;
  readonly makePorts: (issue: SonarIssue) => IssuePorts;
  readonly log: ShiftLog;
  /** The Scout agent's risk review. Optional: when absent, the first deterministic candidate is picked. */
  readonly reviewCandidates?: ScoutReviewer;
}

export interface IssueOutcome {
  readonly key: string;
  /** succeeded, failed, already-finished, or crashed when the run threw before it could report. */
  readonly status: string;
  readonly terminal: string | undefined;
  readonly error: string | undefined;
  readonly resumed: boolean;
  /** Spend the run reported, in USD. Undefined when the run recorded none. */
  readonly costUsd?: number | undefined;
}

export interface ShiftSummary {
  readonly selected: readonly string[];
  readonly skipped: readonly ScoutSkip[];
  readonly outcomes: readonly IssueOutcome[];
  readonly stoppedAtDeadline: boolean;
}

/** The longest a wait goes without checking whether a heartbeat is due. */
const CHECK_MS = 60_000;

/** Most candidates the Scout rates in one scan, in severity order. */
const SCOUT_REVIEW_BATCH = 5;

/**
 * The night's loop, from shift start to deadline. Each pick re-scans Sonar and re-reads the ledger; starts are paced;
 * a merge waits for main-branch analysis before the next scan; with nothing to start it watches and re-scans on a
 * timer. A heartbeat line is logged on schedule, also during a long issue. No issue starts at or after the deadline,
 * and one in flight at the deadline finishes. A run that throws is recorded as crashed and the loop moves on.
 */
export async function runShift(options: ShiftOptions): Promise<ShiftSummary> {
  const { now, sleep, log } = options;
  const outcomes: IssueOutcome[] = [];
  const selected: string[] = [];
  let skipped: readonly ScoutSkip[] = [];
  let started = options.startedBefore;
  let spent = options.spentBeforeUsd;
  let lastStartAt = Number.NEGATIVE_INFINITY;
  let nextActionAt = now();
  let nextBeatAt = now() + options.heartbeatMs;
  /** Crashed issues stay out of the ledger so a restart resumes them, but this run must not loop on one. */
  const crashedThisRun = new Set<string>();

  const beatIfDue = async (): Promise<void> => {
    if (now() < nextBeatAt) {
      return;
    }
    const fixed = outcomes.filter((outcome) => outcome.status === "succeeded").length;
    const failed = outcomes.length - fixed;
    const next = hhmm(nextActionAt);
    nextBeatAt = now() + options.heartbeatMs;
    await log.event("heartbeat", {
      fixed,
      failed,
      nextActionAt: next,
      message: `heartbeat: ${String(fixed)} fixed, ${String(failed)} failed, next action at ${next}`,
    });
  };

  /** Waits until the target, logging heartbeats on the way. */
  const waitUntil = async (target: number): Promise<void> => {
    nextActionAt = target;
    while (now() < target) {
      await beatIfDue();
      await sleep(Math.max(1, Math.min(target, nextBeatAt) - now()));
    }
  };

  /** Runs one piece of work, logging heartbeats while it is in flight. */
  const monitored = async <T>(work: Promise<T>): Promise<T> => {
    const state = { finished: false };
    const done = work.then((value) => {
      state.finished = true;
      return value;
    });
    while (!state.finished) {
      await beatIfDue();
      const step = Math.max(1, Math.min(nextBeatAt, now() + CHECK_MS) - now());
      await Promise.race([done.then(() => undefined), sleep(step)]);
    }
    return done;
  };

  /** Picks the next issue, or undefined when the cap, budget or queue leaves nothing to start. */
  const pickNext = async (): Promise<SonarIssue | undefined> => {
    if (started >= options.cap) {
      await log.event("watch", { message: "watch: cap reached, no new issue started", started, cap: options.cap });
      return undefined;
    }
    if (spent >= options.spendCapUsd) {
      await log.event("watch", { message: "watch: spend cap reached, no new issue started", spentUsd: spent });
      return undefined;
    }
    const issues = await options.scan();
    const skip = new Set([...(await options.attempted()), ...crashedThisRun]);
    // The cap limits starts, checked above, so the whole deterministic queue is ranked here.
    const scout = scoutCandidates(issues, options.rules, Number.MAX_SAFE_INTEGER, skip);
    skipped = scout.skipped;
    await log.event("scan", { open: issues.length, picked: scout.selected.length, skipped: scout.skipped.length });
    const next = await chooseNext(scout.selected);
    if (next === undefined) {
      await log.event("watch", { message: "watch: no new safe issues" });
    }
    return next;
  };

  /**
   * The first candidate the Scout keeps. The Scout can drop an issue but never add one; a dropped issue is logged.
   * The handoff line names the issue the Fixer receives and the Scout's rating for it.
   */
  const chooseNext = async (eligible: readonly SonarIssue[]): Promise<SonarIssue | undefined> => {
    if (options.reviewCandidates === undefined || eligible.length === 0) {
      return eligible[0];
    }
    const batch = eligible.slice(0, SCOUT_REVIEW_BATCH);
    const review = await options.reviewCandidates(batch);
    const ratings = new Map(review.ratings.map((rating) => [rating.key, rating]));
    for (const issue of batch) {
      const rating = ratings.get(issue.key);
      if (rating !== undefined && !rating.keep) {
        await log.event("scout.dropped", { issue: issue.key, risk: rating.risk, reason: rating.reason, message: `scout dropped issue=${issue.key} reason=${rating.reason}` });
        continue;
      }
      const risk = rating?.risk ?? "medium";
      const reason = rating?.reason ?? "no rating";
      await log.event("handoff", {
        from: "scout",
        to: "fixer",
        issue: issue.key,
        risk,
        reason,
        message: `handoff scout->fixer issue=${issue.key} risk=${risk} reason=${reason}`,
      });
      return issue;
    }
    return undefined;
  };

  await log.event("shift.loop", { deadline: new Date(options.deadlineMs).toISOString() });
  for (;;) {
    if (now() >= options.deadlineMs) {
      break;
    }
    const paceUntil = lastStartAt + options.paceMs;
    if (now() < paceUntil) {
      await waitUntil(Math.min(paceUntil, options.deadlineMs));
      continue;
    }
    const issue = await pickNext();
    if (issue === undefined) {
      if (options.stopWhenIdle === true) {
        break;
      }
      await waitUntil(Math.min(now() + options.watchMs, options.deadlineMs));
      continue;
    }
    lastStartAt = now();
    started += 1;
    selected.push(issue.key);
    await log.event("issue.started", { issue: issue.key, index: started, cap: options.cap });
    const finished = await monitored(runOne(options, issue));
    const outcome: IssueOutcome = { ...finished, costUsd: await options.spendOf(issue.key) };
    spent += outcome.costUsd ?? 0;
    outcomes.push(outcome);
    if (outcome.status === "crashed") {
      crashedThisRun.add(issue.key);
    }
    await options.recordOutcome(outcome);
    await log.event("issue.finished", {
      issue: issue.key,
      status: outcome.status,
      terminal: outcome.terminal ?? null,
      resumed: outcome.resumed,
    });
    if (outcome.terminal === "merged") {
      const sinceMs = now();
      const idle = await monitored(options.awaitAnalysis(sinceMs));
      await log.event("analysis.checked", { after: issue.key, analysisFinished: idle });
    }
  }
  await log.event("shift.deadline", { started, outcomes: outcomes.length });
  return { selected, skipped, outcomes, stoppedAtDeadline: now() >= options.deadlineMs };
}

async function runOne(options: ShiftOptions, issue: SonarIssue): Promise<IssueOutcome> {
  try {
    const retry = (await options.retryable?.())?.has(issue.key) === true;
    const result = await runIssueWorkflow({
      issueKey: issue.key,
      ports: options.makePorts(issue),
      store: options.store,
      retry,
      onResume: (step) => options.log.event("issue.resumed", { issue: issue.key, step }),
    });
    return { key: issue.key, status: result.status, terminal: result.terminal, error: result.error, resumed: result.resumed };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { key: issue.key, status: "crashed", terminal: undefined, error: message, resumed: false };
  }
}

function hhmm(epochMs: number): string {
  const date = new Date(epochMs);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
