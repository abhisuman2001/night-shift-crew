import { describe, expect, it } from "vitest";
import { buildReport, parseRunLog, renderHtml, renderMarkdown } from "../src/reporter.js";

const lines = [
  { ts: "t1", kind: "shift.selected", count: 3, skipped: 7 },
  { ts: "t2", kind: "sonar.open", phase: "before", count: 12 },
  { ts: "t3", kind: "needs_you", text: "AX9 jssecurity:S3649 server/a.js:4 (BLOCKER VULNERABILITY): security issue, reported only" },
  { ts: "t4", kind: "issue.started", issue: "AX1" },
  { ts: "t5", kind: "issue.resumed", issue: "AX1", step: "branch" },
  { ts: "t6", kind: "step.failed", issue: "AX2", step: "checks", error: "npx tsc exited 2" },
  { ts: "t7", kind: "issue.finished", issue: "AX1", status: "succeeded", terminal: "draft-opened", resumed: true },
  { ts: "t8", kind: "issue.finished", issue: "AX2", status: "failed", terminal: "checks-failed", resumed: false },
  { ts: "t9", kind: "issue.finished", issue: "AX3", status: "crashed", terminal: null, resumed: false },
  { ts: "t10", kind: "sonar.open", phase: "after", count: 10 },
];

describe("Reporter", () => {
  it("parses run.jsonl and counts lines that are not events", () => {
    const text = `${lines.map((line) => JSON.stringify(line)).join("\n")}\nnot json\n{"no":"kind"}\n`;
    const parsed = parseRunLog(text);
    expect(parsed.events).toHaveLength(lines.length);
    expect(parsed.malformedLines).toBe(2);
  });

  it("builds the counts, failures with reasons, crashes, resumes and Sonar before/after", () => {
    const data = buildReport(lines, "2026-05-14");
    expect(data.selected).toBe(3);
    expect(data.skipped).toBe(7);
    expect(data.failed).toEqual([{ key: "AX2", detail: "checks: npx tsc exited 2" }]);
    expect(data.fixed).toEqual([{ key: "AX1", detail: "draft-opened" }]);
    expect(data.crashed).toEqual(["AX3"]);
    expect(data.resumed).toEqual([{ key: "AX1", detail: "resumed at branch" }]);
    expect(data.sonarBefore).toBe(12);
    expect(data.sonarAfter).toBe(10);
  });

  it("puts failed first and marks missing numbers as not recorded", () => {
    const markdown = renderMarkdown(buildReport([], "2026-05-14"));
    expect(markdown.indexOf("## Failed")).toBeLessThan(markdown.indexOf("## Fixed"));
    expect(markdown).toContain("Selected not recorded");
    expect(markdown).toContain("- before: not recorded");
    expect(markdown).toContain("## Tirion runs and cost\n- not recorded in run.jsonl");
    expect(markdown).toContain("## Needs you\n- none");
  });

  it("renders Needs you and failures in Markdown and escapes HTML", () => {
    const data = buildReport(
      [...lines, { ts: "t11", kind: "needs_you", text: "<script>x</script>" }] as never,
      "2026-05-14",
    );
    expect(renderMarkdown(data)).toContain("- AX2: checks: npx tsc exited 2");
    const html = renderHtml(data);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
  });
});
