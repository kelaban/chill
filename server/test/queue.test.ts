import { describe, expect, it } from "vitest";
import { nextInQueue, type QueueFacts } from "../src/domain/queue.js";

const q = (...states: (QueueFacts["state"] | "stalled")[]): QueueFacts[] =>
  states.map((s, i) => (s === "stalled" ? { tmdbId: i + 1, state: "fetching", stalled: true } : { tmdbId: i + 1, state: s }));

describe("nextInQueue (first in, first out)", () => {
  it.each([
    ["the first one waiting", q("waiting", "waiting"), 1],
    ["nothing while one is fetching", q("fetching", "waiting"), null],
    ["the next once the first is ready", q("ready", "waiting", "waiting"), 2],
    ["nothing once enough are ready", q("ready", "ready", "ready", "waiting"), null],
    ["past a failed one, which takes no place", q("failed", "ready", "ready", "waiting"), 4],
    ["past a stuck one", q("stalled", "waiting"), 2],
    ["not past a stuck one when that would be too many", q("stalled", "ready", "ready", "waiting"), null],
    ["nothing when empty", [], null],
  ])("starts %s", (_name, queue, want) => expect(nextInQueue(queue, 3)).toBe(want));
});
