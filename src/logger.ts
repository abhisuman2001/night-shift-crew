import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

export type LogScalar = string | number | boolean | null;
export type LogFields = Readonly<Record<string, LogScalar | readonly string[]>>;

/**
 * Appends each event to run.jsonl (machine record, read by the Reporter) and run.log (human text).
 * Callers must not pass secrets as fields.
 */
export class RunLogger {
  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  async event(kind: string, fields: LogFields = {}): Promise<void> {
    const ts = this.now().toISOString();
    const record = { ts, kind, ...fields };
    await appendFile(join(this.dir, "run.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
    const text = Object.entries(fields)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(" ");
    await appendFile(join(this.dir, "run.log"), `${ts} ${kind} ${text}\n`, "utf8");
  }
}
