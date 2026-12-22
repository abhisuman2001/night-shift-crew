import { readFile } from "node:fs/promises";

/** One run.jsonl line: a timestamp and a kind, plus the fields RunLogger wrote beside them. */
export type RunEvent = { readonly ts: string; readonly kind: string } & Readonly<Record<string, unknown>>;

/** A step that starts and never finishes, with only heartbeats for longer than this, is a stall. */
export const STALL_MS = 20 * 60_000;

/** A process that stops without shift.ended and a new process starts within this long was killed and resumed. */
export const RESTART_WINDOW_MS = 30 * 60_000;

/** One process run: from process.started to the next process.started, or to the end of the log. */
export interface Segment {
  readonly events: readonly RunEvent[];
  readonly start: string;
  readonly end: string;
  readonly clean: boolean;
}

const STEP_NAMES = new Map<string, string>([
  ["branch", "creating the branch"],
  ["fix", "the Tirion fix"],
  ["checks", "the local checks"],
  ["push", "pushing the branch"],
  ["open_pr", "opening the pull request"],
  ["gate", "waiting for the SonarQube gate"],
  ["merge_or_close", "merging or closing the pull request"],
]);

export function stepName(step: string | undefined): string {
  if (step === undefined) {
    return "an unnamed step";
  }
  return STEP_NAMES.get(step) ?? step;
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

export function str(event: RunEvent, key: string): string | undefined {
  const value = event[key];
  return typeof value === "string" ? value : undefined;
}

export function num(event: RunEvent, key: string): number | undefined {
  const value = event[key];
  return typeof value === "number" ? value : undefined;
}

export function ms(ts: string): number {
  return Date.parse(ts);
}

/** HH:MMZ, for the summary and the cap line. */
export function clock(ts: string): string {
  return `${ts.slice(11, 16)}Z`;
}

/** HH:MM:SSZ, for process stops and stalls, where the second matters. */
export function clockSeconds(ts: string): string {
  return `${ts.slice(11, 19)}Z`;
}

/** 2h 24m from a duration in milliseconds. */
export function span(durationMs: number): string {
  const minutes = Math.round(durationMs / 60_000);
  const rest = `${String(minutes % 60).padStart(2, "0")}m`;
  return minutes < 60 ? `${String(minutes)}m` : `${String(Math.floor(minutes / 60))}h ${rest}`;
}

/** Turns a raw command error into a plain reason. The raw text stays in the HTML details only. */
export function plainReason(error: string): string {
  const host = /github/i.test(error) ? "GitHub" : "The server";
  if (/TLS handshake timeout/i.test(error)) {
    return `${host} didn't answer in time (TLS handshake timeout)`;
  }
  if (/Client\.Timeout|i\/o timeout|ETIMEDOUT/i.test(error)) {
    return `${host} didn't answer in time`;
  }
  if (/timed out after/i.test(error)) {
    return "a command ran past its time limit and was stopped";
  }
  if (/ECONNRESET/i.test(error)) {
    return "the connection was reset";
  }
  if (/\b50[234]\b/.test(error)) {
    return "a service returned a server error (HTTP 5xx)";
  }
  if (/could not read Username|terminal prompts disabled/i.test(error)) {
    return "git asked for a login it could not get";
  }
  const tirion = /Tirion failed with exit (\d+)/.exec(error);
  if (tirion !== null) {
    return `Tirion failed (exit ${String(tirion[1])}) after its retries`;
  }
  if (/already exists/i.test(error)) {
    return "a pull request already exists for this branch";
  }
  return "the step failed (raw error in the details)";
}

/** Splits events into process runs. Each process.started begins a new run. */
export function segmentsOf(events: readonly RunEvent[]): Segment[] {
  const groups: RunEvent[][] = [];
  for (const event of events) {
    const current = groups.at(-1);
    if (current === undefined || event.kind === "process.started") {
      groups.push([event]);
    } else {
      current.push(event);
    }
  }
  return groups.map((group) => ({
    events: group,
    start: group[0]?.ts ?? "",
    end: group.at(-1)?.ts ?? "",
    clean: group.some((event) => event.kind === "shift.ended"),
  }));
}

/** Reads the ledger into issue key to costUsd. Undefined when the file does not exist. */
export async function readCosts(ledgerPath: string): Promise<Map<string, number> | undefined> {
  let raw: string;
  try {
    raw = await readFile(ledgerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const costs = new Map<string, number>();
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) {
    return costs;
  }
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof entry === "object" && entry !== null) {
      const cost = (entry as { costUsd?: unknown }).costUsd;
      if (typeof cost === "number") {
        costs.set(key, cost);
      }
    }
  }
  return costs;
}
