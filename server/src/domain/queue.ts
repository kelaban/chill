/** One film in the download queue, in order, as the server finds it. */
export interface QueueFacts {
  tmdbId: number;
  state: "waiting" | "fetching" | "ready" | "failed";
  /** Fetching, but nothing has moved for a long time. */
  stalled?: boolean;
}

/**
 * Which film to start now, if any: first in, first out, one at a time, until
 * `keepReady` films are ready (playing one makes room for the next). A failed
 * film, or one that's stuck, doesn't hold up the rest.
 */
export function nextInQueue(queue: QueueFacts[], keepReady: number): number | null {
  if (queue.some((q) => q.state === "fetching" && !q.stalled)) return null;
  // A stuck one may still arrive, so it counts towards what's kept.
  const held = queue.filter((q) => q.state === "ready" || q.state === "fetching").length;
  if (held >= keepReady) return null;
  return queue.find((q) => q.state === "waiting")?.tmdbId ?? null;
}
