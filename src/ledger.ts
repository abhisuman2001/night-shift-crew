import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { NETWORK_REASON } from "./clients/network.js";
import { PERMISSION_FAIL } from "./tirion.js";

/** Where the attempted ledger lives. It spans nights, so it sits above the per-date run folders. */
export const LEDGER_PATH = join("runs", "attempted.json");

/** One issue the crew finished with, kept so a restart or a later night never picks it again. */
export interface LedgerEntry {
  readonly status: string;
  readonly terminal: string | undefined;
  readonly at: string;
  /** Spend the run reported, in USD, when it reported any. */
  readonly costUsd?: number | undefined;
  /** Why the run failed, when the retry rule reads it: permission_fail. */
  readonly reason?: string | undefined;
  /** Attempts on this issue so far; an entry written before this field existed counts as one. */
  readonly attempts?: number | undefined;
}

/** A permission_fail issue may be attempted this many times in all, then it stays in the ledger for good. */
export const PERMISSION_FAIL_ATTEMPTS = 2;

/** A network failure may be attempted this many times in all, then it stays in the ledger for good. */
export const NETWORK_ATTEMPTS = 3;

/** True when the entry is a permission_fail or network failure that still has an attempt left. */
export function isRetryable(entry: LedgerEntry): boolean {
  const attempts = entry.attempts ?? 1;
  if (entry.reason === NETWORK_REASON) {
    return attempts < NETWORK_ATTEMPTS;
  }
  return entry.reason === PERMISSION_FAIL && attempts < PERMISSION_FAIL_ATTEMPTS;
}

export type Ledger = Readonly<Record<string, LedgerEntry>>;

/** Reads the ledger. A missing file is an empty ledger; a corrupt file throws rather than being skipped. */
export async function readLedger(path: string): Promise<Ledger> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Ledger;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

/** The issue keys whose entry may be retried now. A retry starts clean, so the run treats it as a fresh attempt. */
export function retryableKeys(ledger: Ledger): Set<string> {
  return new Set(Object.entries(ledger).filter(([, entry]) => isRetryable(entry)).map(([key]) => key));
}

/** The issue keys the ledger already holds, in the form Scout's filter takes. */
export function attemptedKeys(ledger: Ledger): Set<string> {
  return new Set(Object.entries(ledger).filter(([, entry]) => !isRetryable(entry)).map(([key]) => key));
}

/** Adds one entry and writes the file through a temp file and a rename, so a crash leaves the old ledger intact. */
export async function recordAttempt(path: string, key: string, entry: LedgerEntry): Promise<void> {
  const ledger = await readLedger(path);
  const prior: LedgerEntry | undefined = ledger[key];
  const attempts = (prior === undefined ? 0 : (prior.attempts ?? 1)) + 1;
  const next = { ...ledger, [key]: { ...entry, attempts } };
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await rename(temp, path);
}
