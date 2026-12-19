import { deniedPathReason } from "./scout.js";
import type { SafeRules } from "./rules.js";

/** One file's change from `git diff --numstat`. Binary files count as 0 lines. */
export interface NumstatEntry {
  readonly path: string;
  readonly added: number;
  readonly deleted: number;
}

export type DiffGateResult =
  | { readonly ok: true; readonly lines: number }
  | { readonly ok: false; readonly reasons: readonly string[] };

/** Parses `git diff --numstat` output: `added<TAB>deleted<TAB>path` per line. */
export function parseNumstat(text: string): NumstatEntry[] {
  const entries: NumstatEntry[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const [added, deleted, ...pathParts] = line.split("\t");
    const path = pathParts.join("\t");
    if (added === undefined || deleted === undefined || path === "") {
      throw new Error(`unparseable numstat line: ${line}`);
    }
    entries.push({
      path,
      added: added === "-" ? 0 : Number(added),
      deleted: deleted === "-" ? 0 : Number(deleted),
    });
  }
  return entries;
}

/**
 * The diff gate. The Fixer's change must touch exactly the issue's one file, stay within the line limit,
 * and touch no denied path. Any reason failing rejects the change. The model's view does not enter here.
 */
export function checkDiffGate(entries: readonly NumstatEntry[], expectedFile: string, rules: SafeRules): DiffGateResult {
  const reasons: string[] = [];
  if (entries.length === 0) {
    reasons.push("no change was made");
  }
  if (entries.length > rules.maxFilesPerDiff) {
    reasons.push(`${String(entries.length)} files changed, limit ${String(rules.maxFilesPerDiff)}`);
  }
  const expected = expectedFile.replaceAll("\\", "/");
  for (const entry of entries) {
    const path = entry.path.replaceAll("\\", "/");
    if (path !== expected) {
      reasons.push(`changed ${path}, expected only ${expected}`);
    }
    const denied = deniedPathReason(path, rules);
    if (denied !== undefined) {
      reasons.push(denied);
    }
  }
  const lines = entries.reduce((sum, entry) => sum + entry.added + entry.deleted, 0);
  if (lines > rules.maxDiffLines) {
    reasons.push(`${String(lines)} changed lines, limit ${String(rules.maxDiffLines)}`);
  }
  return reasons.length === 0 ? { ok: true, lines } : { ok: false, reasons };
}
