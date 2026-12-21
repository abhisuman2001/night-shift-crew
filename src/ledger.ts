import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Where the attempted ledger lives. It spans nights, so it sits above the per-date run folders. */
export const LEDGER_PATH = join("runs", "attempted.json");

/** One issue the crew finished with, kept so a restart or a later night never picks it again. */
export interface LedgerEntry {
  readonly status: string;
  readonly terminal: string | undefined;
  readonly at: string;
  /** Spend the run reported, in USD, when it reported any. */
  readonly costUsd?: number | undefined;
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

/** The issue keys the ledger already holds, in the form Scout's filter takes. */
export function attemptedKeys(ledger: Ledger): Set<string> {
  return new Set(Object.keys(ledger));
}

/** Adds one entry and writes the file through a temp file and a rename, so a crash leaves the old ledger intact. */
export async function recordAttempt(path: string, key: string, entry: LedgerEntry): Promise<void> {
  const ledger = { ...(await readLedger(path)), [key]: entry };
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  await writeFile(temp, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
  await rename(temp, path);
}
