import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildReport, parseRunLog, renderHtml, renderMarkdown } from "../src/reporter.js";
import { readCosts } from "../src/report-events.js";

const fixture = (name: string): string => readFileSync(fileURLToPath(new URL(`./fixtures/reporter/${name}`, import.meta.url)), "utf8");
const shift1 = parseRunLog(fixture("shift-1/run.jsonl")).events;
const shift2 = parseRunLog(fixture("shift-2/run.jsonl")).events;
const costs = await readCosts(fileURLToPath(new URL("./fixtures/reporter/live-attempted.json", import.meta.url)));

describe("Reporter", () => {
  it("parses run.jsonl and counts lines that are not events", () => {
    const parsed = parseRunLog('{"ts":"t1","kind":"shift.started"}\nnot json\n{"no":"kind"}\n');
    expect(parsed.events).toHaveLength(1);
    expect(parsed.malformedLines).toBe(2);
  });

  it("shift 2: reports the merged fixes, the one failure with its plain reason, and two survived kills", () => {
    const data = buildReport(shift2, "2026-12-21T1513Z", costs === undefined ? {} : { costs });
    expect(data.summary).toEqual({ merged: 11, drafted: 0, failed: 1, crashes: 2, needsYou: 1 });
    expect(data.failed).toHaveLength(1);
    expect(data.failed[0]?.text).toContain("GitHub didn't answer in time (TLS handshake timeout)");
    expect(data.failed[0]?.raw).toContain("TLS handshake timeout");
    expect(data.restarts).toHaveLength(2);
    expect(data.resumes.map((line) => line.text)).toEqual([
      "AaKMyGAmzAHrD9iMiHDt resumed at the Tirion fix",
      "AaKMyGArzAHrD9iMiHDw resumed at the Tirion fix",
    ]);
    expect(data.sonar).toEqual({ before: 66, after: 51 });
  });

  it("shift 2: planned pacing is not a stall, and each kill is reported as killed and restarted, not unexpected", () => {
    const data = buildReport(shift2, "2026-12-21T1513Z");
    const wrong = data.wentWrong.map((line) => line.text);
    expect(wrong.some((text) => text.includes("stalled"))).toBe(false);
    expect(wrong.some((text) => text.includes("nothing restarted"))).toBe(false);
    expect(data.restarts[0]?.text).toContain("killed at 17:19:09Z without shift.ended, restarted at 17:19:49Z");
    expect(data.restarts[1]?.text).toContain("killed at 17:45:28Z without shift.ended, restarted at 17:45:45Z");
    const markdown = renderMarkdown(data);
    expect(markdown).toContain("Shift ran 15:13Z to 22:13Z (7h 00m); issues worked 15:13Z to 19:53Z (4h 40m active)");
  });

  it("shift 2: says the cap of 12 was reached and when new work stopped, and never says no crashes", () => {
    const data = buildReport(shift2, "2026-12-21T1513Z");
    expect(data.cap.reached).toBe(true);
    expect(data.cap.started).toBe(12);
    expect(data.cap.stoppedAt).toBe("2026-12-21T19:51:19.993Z");
    const markdown = renderMarkdown(data);
    expect(markdown).toContain("stopped picking new work at 19:51Z because the nightly cap of 12 was reached");
    expect(markdown).not.toContain("no crashes");
    expect(markdown).toContain("11 fixes merged · 1 failed · 2 crashes survived · 1 thing needs you");
  });

  it("shift 1: finds the 2h 24m push stall, the unexpected stop, and the issue that never finished", () => {
    const data = buildReport(shift1, "2026-12-21T0624Z");
    const wrong = data.wentWrong.map((line) => line.text);
    expect(wrong.some((text) => text.includes("AaKMyGAfzAHrD9iMiHDn stalled for 2h 24m at pushing the branch"))).toBe(true);
    expect(wrong.some((text) => text.includes("a process stopped at 11:45:54Z without logging shift.ended"))).toBe(true);
    expect(wrong.some((text) => text.includes("AaKMyGAfzAHrD9iMiHDn started pushing the branch at 09:21:29Z and never finished that step"))).toBe(true);
    // First phase=before of the shift is 204 (06:34Z); the next one, 71 at 06:44Z, is a sharp drop the report does not explain.
    expect(data.sonar.before).toBe(204);
    expect(data.shiftEnded).toBe(true);
    expect(renderMarkdown(data).indexOf("## What went wrong")).toBeLessThan(renderMarkdown(data).indexOf("## Failed"));
  });

  it("deduplicates repeated Needs-you lines with a count", () => {
    const data = buildReport(shift2, "2026-12-21T1513Z");
    expect(data.needsYou).toHaveLength(1);
    expect(data.needsYou[0]?.count).toBe(3);
    expect(renderMarkdown(data)).toContain("(×3)");
  });

  it("puts raw errors only in the HTML details and escapes every value", () => {
    const data = buildReport(shift2, "2026-12-21T1513Z");
    const markdown = renderMarkdown(data);
    expect(markdown).not.toContain("raw error");
    const html = renderHtml(buildReport([...shift2, { ts: "2026-12-21T23:00:00.000Z", kind: "needs_you", text: "<script>x</script>" }], "2026-12-21T1513Z"));
    expect(html).toContain("<details><summary>raw error</summary>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
  });

  it("reports the cost from the ledger for this shift's issues, and says so when there is no ledger", () => {
    const measured = buildReport(shift2, "2026-12-21T1513Z", costs === undefined ? {} : { costs });
    if (costs !== undefined) {
      expect(measured.cost?.measured).toBeGreaterThan(0);
      expect(renderMarkdown(measured)).toContain("Tirion cost tonight $");
    }
    expect(renderMarkdown(buildReport(shift2, "2026-12-21T1513Z"))).toContain("not measured: the ledger was not found");
  });
});
