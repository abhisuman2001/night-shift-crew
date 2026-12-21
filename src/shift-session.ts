import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Where every shift's folder and pointer live. The ledger stays at runs/attempted.json, shared across shifts. */
export const RUNS_DIR = "runs";

/** A shift id is its UTC start time to the minute, e.g. 2026-12-21T0630Z. It is safe in Windows paths. */
const SHIFT_ID = /^\d{4}-\d{2}-\d{2}T\d{4}Z$/;

export interface ShiftRun {
  readonly id: string;
  readonly runDir: string;
  /** True when the pointed-at shift has not logged shift.ended, so this start continues it. */
  readonly resumed: boolean;
}

/** The shift id for a start time. The live and fixture runs use the same id format. */
export function shiftIdFor(startMs: number): string {
  const iso = new Date(startMs).toISOString();
  return `${iso.slice(0, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}Z`;
}

/** runs/current-shift.json for a live night, runs/fixture-current-shift.json for a fixture run. */
export function pointerPathFor(fixture: boolean, runsDir: string = RUNS_DIR): string {
  return join(runsDir, fixture ? "fixture-current-shift.json" : "current-shift.json");
}

/** The folder for a shift id. Fixture folders carry a fixture- prefix so they never share a name with a live one. */
export function shiftDirFor(id: string, fixture: boolean, runsDir: string = RUNS_DIR): string {
  return join(runsDir, fixture ? `fixture-${id}` : id);
}

/** True once the shift's run log has its shift.ended event. */
export async function shiftEnded(runDir: string): Promise<boolean> {
  const path = join(runDir, "run.jsonl");
  if (!existsSync(path)) {
    return false;
  }
  return (await readFile(path, "utf8")).split("\n").some((line) => line.includes('"kind":"shift.ended"'));
}

/**
 * Chooses the shift this start runs. If the pointer names a shift that has not ended, that shift is resumed: same
 * folder, same clock. Otherwise a new shift starts with id = its start time. forceNew refuses to skip an unended shift.
 */
export async function resolveShiftRun(options: {
  readonly fixture: boolean;
  readonly nowMs: number;
  readonly forceNew: boolean;
  readonly runsDir?: string;
}): Promise<ShiftRun> {
  const runsDir = options.runsDir ?? RUNS_DIR;
  const pointer = pointerPathFor(options.fixture, runsDir);
  if (existsSync(pointer)) {
    const id = parsePointer(await readFile(pointer, "utf8"), pointer);
    const runDir = shiftDirFor(id, options.fixture, runsDir);
    if (!existsSync(join(runDir, "shift.json"))) {
      throw new Error(`${pointer} names ${runDir}, which has no shift.json; remove the pointer to start a new shift`);
    }
    if (!(await shiftEnded(runDir))) {
      if (options.forceNew) {
        throw new Error(`shift ${id} has not ended; resume it instead of passing --new-shift`);
      }
      return { id, runDir, resumed: true };
    }
  }
  const id = shiftIdFor(options.nowMs);
  const runDir = shiftDirFor(id, options.fixture, runsDir);
  if (existsSync(runDir)) {
    throw new Error(`${runDir} already exists; wait a minute so the new shift gets its own id`);
  }
  return { id, runDir, resumed: false };
}

/** Points the pointer at a shift. Called once the new shift's clock is saved, so the folder is complete. */
export async function pointTo(id: string, fixture: boolean, runsDir: string = RUNS_DIR): Promise<void> {
  await mkdir(runsDir, { recursive: true });
  await writeFile(pointerPathFor(fixture, runsDir), `${JSON.stringify({ shiftId: id }, null, 2)}\n`, "utf8");
}

function parsePointer(text: string, path: string): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON; fix or remove it before restarting`);
  }
  const id = typeof value === "object" && value !== null ? (value as Record<string, unknown>)["shiftId"] : undefined;
  if (typeof id !== "string" || !SHIFT_ID.test(id)) {
    throw new Error(`${path} needs a shiftId such as 2026-12-21T0630Z`);
  }
  return id;
}
