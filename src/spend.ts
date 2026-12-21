import { readFile } from "node:fs/promises";

/**
 * Tirion's spend for one run, read from its result file at usage.turn.estimated_usd_micros and converted to USD.
 * Undefined when the file is missing, unreadable or has no such field: a run that reports no spend counts as zero.
 */
export async function tirionSpendUsd(resultFile: string): Promise<number | undefined> {
  try {
    const parsed = JSON.parse(await readFile(resultFile, "utf8")) as { usage?: { turn?: { estimated_usd_micros?: unknown } } };
    const micros = parsed.usage?.turn?.estimated_usd_micros;
    return typeof micros === "number" ? micros / 1_000_000 : undefined;
  } catch {
    return undefined;
  }
}
