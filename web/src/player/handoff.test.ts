import { describe, expect, it } from "vitest";
import { landing } from "./handoff";

// Keyframes measured in the 4K American Graffiti: up to 10.4 s apart.
describe("landing: where a skip ends up on a TV that only jumps to keyframes", () => {
  it("takes the nearest keyframe", () => {
    expect(landing(3020, 2000, { before: 3010.67, after: 3021.1 })).toBe(3021.1);
    expect(landing(600, 2000, { before: 595.39, after: 600.43 })).toBe(600.43);
    expect(landing(6000, 2000, { before: 5998.41, after: 6002.66 })).toBe(5998.41);
  });
  it("always moves the way that was asked", () => {
    expect(landing(3010, 3000, { before: 3000, after: 3010.43 })).toBe(3010.43);
    expect(landing(3008, 2998.1, { before: 2998.08, after: 3018 })).toBe(3018); // nearest is where we are
    expect(landing(3018, 3020, { before: 3010.67, after: 3021.1 })).toBe(3010.67);
  });
  it("stays before the target when no keyframe follows", () => {
    expect(landing(6745, 6700, { before: 6740, after: null })).toBe(6740);
  });
});
