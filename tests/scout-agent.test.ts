import { describe, expect, it } from "vitest";
import { fakeAgentProvider, FAKE_AGENT_MODEL, lastUserText } from "../src/agents/model.js";
import { createScoutReviewer, parseScoutReply } from "../src/agents/scout-agent.js";
import type { SonarIssue } from "../src/scout.js";

const issue = (key: string): SonarIssue => ({
  key,
  rule: "typescript:S1854",
  severity: "MINOR",
  type: "CODE_SMELL",
  file: "server/src/app.ts",
  line: 10,
  message: "Remove this useless assignment",
});

describe("parseScoutReply", () => {
  it("reads each rating and keeps the candidate order", () => {
    const reply = JSON.stringify([
      { key: "b", risk: "high", reason: "touches a loop", keep: true },
      { key: "a", risk: "low", reason: "unused variable", keep: true },
    ]);
    expect(parseScoutReply(reply, [issue("a"), issue("b")])).toEqual([
      { key: "a", risk: "low", reason: "unused variable", keep: true },
      { key: "b", risk: "high", reason: "touches a loop", keep: true },
    ]);
  });

  it("drops only when keep is false", () => {
    const reply = JSON.stringify([{ key: "a", risk: "high", reason: "shared state", keep: false }]);
    expect(parseScoutReply(reply, [issue("a")])[0]?.keep).toBe(false);
  });

  it("never adds a key that was not a candidate", () => {
    const reply = JSON.stringify([{ key: "made-up", risk: "low", reason: "x", keep: true }]);
    const ratings = parseScoutReply(reply, [issue("a")]);
    expect(ratings.map((rating) => rating.key)).toEqual(["a"]);
  });

  it("keeps an unrated or malformed candidate at medium risk", () => {
    const reply = JSON.stringify([{ key: "a", risk: "extreme", reason: "x", keep: false }]);
    expect(parseScoutReply(reply, [issue("a")])).toEqual([{ key: "a", risk: "medium", reason: "no rating from the model", keep: true }]);
  });

  it("keeps every candidate at medium risk when the reply is not JSON", () => {
    expect(parseScoutReply("not json", [issue("a")])).toEqual([{ key: "a", risk: "medium", reason: "unreadable model reply", keep: true }]);
  });
});

describe("createScoutReviewer with the fake model", () => {
  it("runs the Scout agent through Omega and reads its reply", async () => {
    const provider = fakeAgentProvider(() => JSON.stringify([{ key: "a", risk: "low", reason: "dead store", keep: true }]));
    const review = await createScoutReviewer(provider)([issue("a")]);
    expect(review.ratings).toEqual([{ key: "a", risk: "low", reason: "dead store", keep: true }]);
  });

  it("sends the candidates as the agent's input", async () => {
    let seen = "";
    const provider = fakeAgentProvider((text) => {
      seen = text;
      return "[]";
    });
    await createScoutReviewer(provider)([issue("a")]);
    expect(seen).toContain('"key":"a"');
    expect(seen).toContain('"file":"server/src/app.ts"');
  });

  it("keeps every candidate at medium risk when the model call fails", async () => {
    const provider = fakeAgentProvider(() => {
      throw new Error("provider down");
    });
    const review = await createScoutReviewer(provider)([issue("a")]);
    expect(review.ratings).toHaveLength(1);
    expect(review.ratings[0]).toMatchObject({ key: "a", risk: "medium", keep: true });
    expect(review.ratings[0]?.reason).toContain("scout model unavailable");
  });

  it("uses the fake model id for tests", () => {
    expect(fakeAgentProvider(() => "").id).toBe(FAKE_AGENT_MODEL);
  });
});

describe("lastUserText", () => {
  it("reads the newest user message as text", () => {
    const request = {
      messages: [
        { role: "system", content: "rules" },
        { role: "user", content: [{ type: "text", text: "hello " }, { type: "text", text: "world" }] },
      ],
    };
    expect(lastUserText(request as unknown as Parameters<typeof lastUserText>[0])).toBe("hello world");
  });
});
