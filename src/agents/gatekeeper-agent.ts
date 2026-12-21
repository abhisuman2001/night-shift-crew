import { type ModelProvider, runAgent } from "@future-agi/omega-core";

/** Facts the code computed for one fixed issue. The Gatekeeper words them; it never changes them or decides a merge. */
export interface PrFacts {
  readonly issueKey: string;
  readonly rule: string;
  /** The Sonar rule page for the rule key. */
  readonly ruleUrl: string;
  readonly file: string;
  readonly message: string;
  /** Changed lines the diff gate counted for the fix. */
  readonly lines: number;
}

/** Facts for a failed quality gate on the pull request. */
export interface GateFacts {
  readonly issueKey: string;
  readonly prNumber: number;
  readonly gate: string;
  readonly rule: string;
  readonly file: string;
}

export interface PrDraft {
  readonly title: string;
  readonly body: string;
}

export interface Gatekeeper {
  describePr(facts: PrFacts): Promise<PrDraft>;
  summarizeGateFailure(facts: GateFacts): Promise<string>;
}

const TITLE_LIMIT = 72;

/** The PR text the code writes without a model. Used when the Gatekeeper is off or its reply is unusable. */
export function deterministicDraft(facts: PrFacts): PrDraft {
  return {
    title: `Fix ${facts.rule} in ${facts.file}`,
    body: [
      `Automated fix for Sonar issue ${facts.issueKey} (${facts.rule}): ${facts.message}`,
      `What changed: ${String(facts.lines)} changed line(s) in ${facts.file}, nothing else.`,
      `Why it is safe: the diff gate, the checks and the Sonar quality gate decide the merge, not this text.`,
      `Sonar rule: ${facts.ruleUrl}`,
    ].join("\n\n"),
  };
}

const PR_INSTRUCTIONS = [
  "You are Gatekeeper, the agent that writes the pull request for one Sonar fix in the Civic_Track repository.",
  "You get a JSON object of facts computed by code: the issue, rule, file, message, changed line count and the Sonar rule link.",
  'Reply with only a JSON object: {"title": "<under 72 characters>", "body": "<markdown: what changed, why it is safe, and the Sonar rule link>"}.',
  "Use only the facts given. Do not invent links, numbers or claims. Do not say the change is approved or merged.",
].join("\n");

const GATE_INSTRUCTIONS = [
  "You are Gatekeeper. The Sonar quality gate failed on a pull request for one fix.",
  "You get a JSON object of facts computed by code. Reply with one or two plain sentences that tell the Fixer what to correct in that file for its single retry.",
  "Use only the facts given. Do not invent issues.",
].join("\n");

function textOf(content: unknown): string {
  return typeof content === "string" ? content : "";
}

/** Reads the model's PR reply. Anything but a JSON object with a title and a body falls back to the deterministic text. */
export function parseDraft(reply: string, facts: PrFacts): PrDraft {
  const fallback = deterministicDraft(facts);
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply);
  } catch {
    return fallback;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return fallback;
  }
  const { title, body } = parsed as Record<string, unknown>;
  if (typeof title !== "string" || typeof body !== "string" || title.trim() === "" || body.trim() === "") {
    return fallback;
  }
  return { title: title.trim().slice(0, TITLE_LIMIT), body: body.trim() };
}

/** A Gatekeeper backed by an Omega agent. A provider failure falls back to the deterministic text, with no change to the decision. */
export function createGatekeeper(provider: ModelProvider): Gatekeeper {
  return {
    async describePr(facts) {
      try {
        const result = await runAgent({ name: "Gatekeeper", instructions: PR_INSTRUCTIONS, model: provider.id }, JSON.stringify(facts), { providers: [provider] });
        return parseDraft(textOf(result.content), facts);
      } catch {
        return deterministicDraft(facts);
      }
    },
    async summarizeGateFailure(facts) {
      const fallback = `Sonar quality gate ${facts.gate} on PR ${String(facts.prNumber)}: fix what is still wrong in ${facts.file} for ${facts.rule}.`;
      try {
        const result = await runAgent({ name: "Gatekeeper", instructions: GATE_INSTRUCTIONS, model: provider.id }, JSON.stringify(facts), { providers: [provider] });
        const summary = textOf(result.content).trim();
        return summary === "" ? fallback : summary;
      } catch {
        return fallback;
      }
    },
  };
}

/** The fixture's scripted Gatekeeper: a fixed PR draft from the facts it is given, and a plain gate summary. */
export function fixtureGatekeeperReply(userText: string): string {
  const facts = JSON.parse(userText) as Record<string, unknown>;
  if (typeof facts["prNumber"] === "number") {
    return `Sonar quality gate ${String(facts["gate"])} on PR ${String(facts["prNumber"])}: fix what is still wrong in ${String(facts["file"])}.`;
  }
  return JSON.stringify({
    title: `Fix ${String(facts["rule"])} in ${String(facts["file"])}`,
    body: `Automated fix for Sonar issue ${String(facts["issueKey"])}. Sonar rule: ${String(facts["ruleUrl"])}`,
  });
}
