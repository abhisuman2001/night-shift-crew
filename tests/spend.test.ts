import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tirionSpendUsd } from "../src/spend.js";

describe("tirionSpendUsd", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "spend-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads the turn's estimated micro-dollars as USD", async () => {
    const file = join(dir, "run.json");
    await writeFile(file, JSON.stringify({ usage: { turn: { estimated_usd_micros: 5372 } } }), "utf8");
    expect(await tirionSpendUsd(file)).toBeCloseTo(0.005372);
  });

  it("is undefined when the file is missing or has no spend field", async () => {
    expect(await tirionSpendUsd(join(dir, "absent.json"))).toBeUndefined();
    const file = join(dir, "no-usage.json");
    await writeFile(file, "{}", "utf8");
    expect(await tirionSpendUsd(file)).toBeUndefined();
  });
});
