import { createProviderFromModel, type ModelProvider, type ModelRequest } from "@future-agi/omega-core";

/** The CREW_MODEL value that selects the fake provider: no API call, scripted replies. */
export const FAKE_AGENT_MODEL = "fake";

/** The text of the newest user message, which is the input an agent was given. */
export function lastUserText(request: ModelRequest): string {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index];
    if (message?.role !== "user") {
      continue;
    }
    if (typeof message.content === "string") {
      return message.content;
    }
    return message.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
  }
  return "";
}

/** A provider that answers each call with reply(userText) and never reaches an API. Tests and fixture runs use it. */
export function fakeAgentProvider(reply: (userText: string) => string): ModelProvider {
  return {
    id: FAKE_AGENT_MODEL,
    supports: ["text"],
    generate: (request) =>
      Promise.resolve({
        content: reply(lastUserText(request)),
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      }),
  };
}

/**
 * The provider for one agent. "fake" gives the scripted fake; any other spec (CREW_MODEL, default
 * anthropic:claude-haiku-5-5) goes to Omega, which reads its key from the environment (ANTHROPIC_API_KEY).
 */
export function agentProvider(spec: string, fakeReply: (userText: string) => string): ModelProvider {
  return spec === FAKE_AGENT_MODEL ? fakeAgentProvider(fakeReply) : createProviderFromModel(spec);
}
