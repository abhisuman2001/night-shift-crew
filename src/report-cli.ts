import { join } from "node:path";
import { DEFAULT_LEDGER, writeReport } from "./reporter.js";

/**
 * npm run report -- <shift id> [--ledger <path>]: rebuilds runs/<shift id>/morning-report.md and .html from run.jsonl.
 * A shift id is 2026-12-21T0630Z; fixture shifts take fixture-<id>. Older date folders still work.
 * Cost comes from the ledger (default runs/live-attempted.json); a missing ledger is reported, not guessed.
 */
async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const ledgerAt = args.indexOf("--ledger");
  const ledgerPath = ledgerAt === -1 ? DEFAULT_LEDGER : args[ledgerAt + 1];
  const id = args.find((arg, index) => !arg.startsWith("--") && (ledgerAt === -1 || index !== ledgerAt + 1));
  if (id === undefined || ledgerPath === undefined || !/^(fixture-)?\d{4}-\d{2}-\d{2}(T\d{4}Z)?$/.test(id)) {
    console.error("usage: npm run report -- <shift id, e.g. 2026-12-21T0630Z> [--ledger <path to live-attempted.json>]");
    return 2;
  }
  const paths = await writeReport(join("runs", id), id, { ledgerPath });
  console.log(`wrote ${paths.markdown}\nwrote ${paths.html}`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  },
);
