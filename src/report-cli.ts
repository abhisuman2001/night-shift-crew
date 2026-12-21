import { join } from "node:path";
import { writeReport } from "./reporter.js";

/**
 * npm run report -- <shift id>: rebuilds runs/<shift id>/morning-report.md and .html from run.jsonl.
 * A shift id is 2026-12-21T0630Z; fixture shifts take fixture-<id>. Older date folders still work.
 */
async function main(): Promise<number> {
  const id = process.argv[2];
  if (id === undefined || !/^(fixture-)?\d{4}-\d{2}-\d{2}(T\d{4}Z)?$/.test(id)) {
    console.error("usage: npm run report -- <shift id, e.g. 2026-12-21T0630Z or fixture-2026-12-21T0630Z>");
    return 2;
  }
  const paths = await writeReport(join("runs", id), id);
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
