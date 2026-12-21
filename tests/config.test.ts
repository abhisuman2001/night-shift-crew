import { describe, expect, it } from "vitest";
import { loadConfig, missingLiveSettings } from "../src/config.js";

describe("config", () => {
  it("applies defaults when the environment is empty", () => {
    const config = loadConfig({});
    expect(config.sonarUrl).toBe("https://sonarcloud.io");
    expect(config.maxFixesPerNight).toBe(12);
    expect(config.paceMinutes).toBe(25);
    expect(config.maxDiffLines).toBe(200);
    expect(config.shiftHours).toBe(7);
    expect(config.maxSpendUsd).toBe(3);
    expect(config.crewModel).toBe("anthropic:claude-haiku-5-5");
    expect(config.discordWebhookUrl).toBeUndefined();
  });

  it("reads numeric overrides and trims blank strings to undefined", () => {
    const config = loadConfig({ MAX_FIXES_PER_NIGHT: "2", SONAR_TOKEN: "   ", SONAR_URL: "https://sonar.example" });
    expect(config.maxFixesPerNight).toBe(2);
    expect(config.sonarToken).toBeUndefined();
    expect(config.sonarUrl).toBe("https://sonar.example");
  });

  it("rejects a non-positive or non-numeric value and names the key", () => {
    expect(() => loadConfig({ MAX_SPEND_USD: "0" })).toThrow("MAX_SPEND_USD");
    expect(() => loadConfig({ SHIFT_HOURS: "seven" })).toThrow("SHIFT_HOURS");
  });

  it("lists the live settings that are missing", () => {
    expect(missingLiveSettings(loadConfig({}))).toEqual(["SONAR_TOKEN", "SONAR_PROJECT_KEY", "TARGET_REPO"]);
    // GITHUB_TOKEN is not required: gh uses the user's own login.
    const full = loadConfig({
      SONAR_TOKEN: "t",
      SONAR_PROJECT_KEY: "k",
      TARGET_REPO: "o/r",
    });
    expect(missingLiveSettings(full)).toEqual([]);
  });
});
