// Notices every time the film stands still while it should be moving, however
// short, so the record has no gap below what FreezeWatch acts on (DECISIONS D68).
// Only records; it never touches playback. Pure: the player feeds it facts.
import type { FreezeSample } from "./freeze";

export interface Stall {
  /** How long the clock stood still, to within a sample (0.5 s). */
  ms: number;
  positionS: number;
  /** Film loaded ahead when it stopped: near 0 means it ran out of data. */
  aheadAtStopS: number;
  /** Film that arrived while it stood still. */
  arrivedS: number;
  /** Stopped in the middle of playback, or was still getting going after a load or skip. */
  during: "playback" | "start";
  /** Moving again, or something else came first (a pause, a skip, a restart, leaving). */
  ended: "resumed" | "interrupted";
}

/** Timers stop while the TV sleeps or another app is open: that isn't a stall. */
const GAP_MS = 3_000;

export class StallWatch {
  private last: FreezeSample | null = null;
  private movedAt = 0;
  private started = false;
  private stop: FreezeSample | null = null;

  tick(s: FreezeSample): Stall | null {
    const p = this.last;
    this.last = s;
    if (!p || s.nowMs - p.nowMs > GAP_MS) {
      this.reset(s);
      return null;
    }
    if (!s.shouldMove || !p.shouldMove) {
      const out = p.shouldMove ? this.end(p, s.nowMs, "interrupted") : null;
      this.reset(s);
      return out;
    }
    const by = Math.abs(s.positionS - p.positionS);
    if (by <= 0.02) {
      this.stop ??= p;
      return null;
    }
    const jumped = by > 5;
    const out = this.end(p, s.nowMs, jumped ? "interrupted" : "resumed");
    this.stop = null;
    this.movedAt = s.nowMs;
    this.started = !jumped;
    return out;
  }

  /** The player is going away: report a stall still going on. */
  close(nowMs: number): Stall | null {
    const out = this.last ? this.end(this.last, nowMs, "interrupted") : null;
    this.last = this.stop = null;
    return out;
  }

  private reset(s: FreezeSample) {
    this.stop = null;
    this.movedAt = s.nowMs;
    this.started = false;
  }

  private end(p: FreezeSample, nowMs: number, ended: Stall["ended"]): Stall | null {
    const at = this.stop;
    if (!at) return null;
    const r = (x: number) => Math.round(x * 100) / 100;
    return {
      ms: Math.round(nowMs - this.movedAt),
      positionS: r(at.positionS),
      aheadAtStopS: r(at.bufferedEndS - at.positionS),
      arrivedS: r(p.bufferedEndS - at.bufferedEndS),
      during: this.started ? "playback" : "start",
      ended,
    };
  }
}
