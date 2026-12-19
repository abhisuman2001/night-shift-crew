import { describe, expect, it } from "vitest";
import { CREW_NAME } from "../src/index.js";

describe("crew identity", () => {
  it("exposes the crew name", () => {
    expect(CREW_NAME).toBe("night-shift-crew");
  });
});
