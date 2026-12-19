import { join } from "node:path";
import { writeReport } from "./reporter.js";

/** npm run report -- <date>: rebuilds runs/<date>/morning-report.md and .html from run.jsonl. */
async function main(): Promise<number> {
  const date = process.argv[2];
  if (date === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    console.error("usage: npm run report -- <YYYY-MM-DD>");
    return 2;
  }
  const paths = await writeReport(join("runs", date), date);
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
