import { describe, expect, it } from "vitest";
import { checkDiffGate, parseNumstat } from "../src/diff-gate.js";
import { loadSafeRules } from "../src/rules.js";

const rules = loadSafeRules(JSON.stringify({
  allowedRules: [],
  allowedIssueTypes: [],
  allowedSeverities: [],
  deniedPathPatterns: ["(^|/)package\\.json$"],
  maxFilesPerDiff: 1,
  maxDiffLines: 10,
}));

describe("parseNumstat", () => {
  it("parses added, deleted and path, treating binary dashes as zero", () => {
    expect(parseNumstat("3\t1\tsrc/a.ts\n-\t-\tlogo.png\n")).toEqual([
      { path: "src/a.ts", added: 3, deleted: 1 },
      { path: "logo.png", added: 0, deleted: 0 },
    ]);
  });

  it("keeps tabs inside a path", () => {
    expect(parseNumstat("1\t0\ta\tb.ts\n")[0]?.path).toBe("a\tb.ts");
  });

  it("rejects a line without the expected columns", () => {
    expect(() => parseNumstat("12\n")).toThrow("unparseable numstat line");
  });
});

describe("checkDiffGate", () => {
  it("passes one allowed file within the line limit", () => {
    expect(checkDiffGate([{ path: "src/a.ts", added: 4, deleted: 2 }], "src/a.ts", rules)).toEqual({ ok: true, lines: 6 });
  });

  it("rejects an empty diff", () => {
    expect(checkDiffGate([], "src/a.ts", rules)).toEqual({ ok: false, reasons: ["no change was made"] });
  });

  it("rejects a file other than the issue's file, normalizing separators", () => {
    const result = checkDiffGate([{ path: "src\\b.ts", added: 1, deleted: 0 }], "src/a.ts", rules);
    expect(result).toEqual({ ok: false, reasons: ["changed src/b.ts, expected only src/a.ts"] });
  });

  it("reports every failing reason at once", () => {
    const result = checkDiffGate(
      [
        { path: "src/a.ts", added: 9, deleted: 9 },
        { path: "package.json", added: 1, deleted: 0 },
      ],
      "src/a.ts",
      rules,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reasons).toEqual([
        "2 files changed, limit 1",
        "changed package.json, expected only src/a.ts",
        "denied path package.json",
        "19 changed lines, limit 10",
      ]);
    }
  });
});
