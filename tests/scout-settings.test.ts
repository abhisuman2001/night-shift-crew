import { describe, expect, it } from "vitest";
import { loadConfig, missingSonarSettings } from "../src/config.js";

describe("missingSonarSettings", () => {
  it("needs only the Sonar token and project key, not GitHub or the target repo", () => {
    expect(missingSonarSettings(loadConfig({}))).toEqual(["SONAR_TOKEN", "SONAR_PROJECT_KEY"]);
    expect(
      missingSonarSettings(loadConfig({ SONAR_TOKEN: "t", SONAR_PROJECT_KEY: "k" })),
    ).toEqual([]);
  });
});
