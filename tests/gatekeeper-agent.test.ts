import { describe, expect, it } from "vitest";
import { createGatekeeper, deterministicDraft, fixtureGatekeeperReply, type PrFacts, parseDraft } from "../src/agents/gatekeeper-agent.js";
import { fakeAgentProvider } from "../src/agents/model.js";

const facts: PrFacts = {
  issueKey: "FIX-1",
  rule: "typescript:S1854",
  ruleUrl: "https://sonarcloud.io/coding_rules?open=typescript%3AS1854",
  file: "server/src/app.ts",
  message: "Remove this useless assignment",
  lines: 2,
};

describe("parseDraft", () => {
  it("reads a title and body from a JSON reply", () => {
    const reply = JSON.stringify({ title: "Remove a useless assignment", body: "What changed: one line." });
    expect(parseDraft(reply, facts)).toEqual({ title: "Remove a useless assignment", body: "What changed: one line." });
  });

  it("falls back to the deterministic text on an unreadable reply", () => {
    expect(parseDraft("not json", facts)).toEqual(deterministicDraft(facts));
  });

  it("falls back when the title or body is missing or empty", () => {
    expect(parseDraft(JSON.stringify({ title: "only a title" }), facts)).toEqual(deterministicDraft(facts));
    expect(parseDraft(JSON.stringify({ title: " ", body: "x" }), facts)).toEqual(deterministicDraft(facts));
  });

  it("caps the title at 72 characters", () => {
    const reply = JSON.stringify({ title: "x".repeat(100), body: "b" });
    expect(parseDraft(reply, facts).title).toHaveLength(72);
  });
});

describe("deterministicDraft", () => {
  it("names the Sonar rule link and says the gates decide the merge", () => {
    const draft = deterministicDraft(facts);
    expect(draft.title).toBe("Fix typescript:S1854 in server/src/app.ts");
    expect(draft.body).toContain(facts.ruleUrl);
    expect(draft.body).toContain("the Sonar quality gate decide the merge");
  });
});

describe("createGatekeeper", () => {
  it("writes the PR draft from the model's reply", async () => {
    const gatekeeper = createGatekeeper(fakeAgentProvider(fixtureGatekeeperReply));
    const draft = await gatekeeper.describePr(facts);
    expect(draft.title).toBe("Fix typescript:S1854 in server/src/app.ts");
    expect(draft.body).toContain(facts.ruleUrl);
  });

  it("summarises a failed gate in one plain line from the model", async () => {
    const gatekeeper = createGatekeeper(fakeAgentProvider(() => "  Fix the unused assignment at line 10.  "));
    const summary = await gatekeeper.summarizeGateFailure({ issueKey: "FIX-1", prNumber: 7, gate: "ERROR", rule: facts.rule, file: facts.file });
    expect(summary).toBe("Fix the unused assignment at line 10.");
  });

  it("falls back to the deterministic PR text when the provider fails", async () => {
    const gatekeeper = createGatekeeper(
      fakeAgentProvider(() => {
        throw new Error("provider down");
      }),
    );
    expect(await gatekeeper.describePr(facts)).toEqual(deterministicDraft(facts));
  });

  it("falls back to a gate summary built from the facts when the provider fails", async () => {
    const gatekeeper = createGatekeeper(
      fakeAgentProvider(() => {
        throw new Error("provider down");
      }),
    );
    const summary = await gatekeeper.summarizeGateFailure({ issueKey: "FIX-1", prNumber: 7, gate: "ERROR", rule: facts.rule, file: facts.file });
    expect(summary).toBe("Sonar quality gate ERROR on PR 7: fix what is still wrong in server/src/app.ts for typescript:S1854.");
  });
});
