import { describe, expect, it } from "vitest";
import { trimEdges, trimTrailing } from "../src/trim.js";

describe("trimTrailing", () => {
  it("removes every trailing copy of the character", () => {
    expect(trimTrailing("https://sonar.example//", "/")).toBe("https://sonar.example");
    expect(trimTrailing("C:/work/target///", "/")).toBe("C:/work/target");
  });

  it("leaves text without a trailing copy, and leading or inner copies, alone", () => {
    expect(trimTrailing("a/b", "/")).toBe("a/b");
    expect(trimTrailing("/a/b", "/")).toBe("/a/b");
  });

  it("returns empty text for empty input and for input made only of the character", () => {
    expect(trimTrailing("", "/")).toBe("");
    expect(trimTrailing("/", "/")).toBe("");
    expect(trimTrailing("///", "/")).toBe("");
  });

  it("finishes at once on a long run followed by another character", () => {
    const text = `${"/".repeat(200_000)}x`;
    expect(trimTrailing(text, "/")).toBe(text);
  });
});

describe("trimEdges", () => {
  it("removes leading and trailing copies together", () => {
    expect(trimEdges("--target--", "-")).toBe("target");
    expect(trimEdges("-a-b-", "-")).toBe("a-b");
  });

  it("returns empty text when the input is only the character, or empty", () => {
    expect(trimEdges("---", "-")).toBe("");
    expect(trimEdges("", "-")).toBe("");
  });

  it("finishes at once on a long run of the character", () => {
    const text = `${"-".repeat(200_000)}a${"-".repeat(200_000)}`;
    expect(trimEdges(text, "-")).toBe("a");
  });
});
