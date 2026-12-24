// Notices when a film stops by itself and decides what to try. The LG TV's clock
// stops when its player stops (measured, DECISIONS D61), so the clock is the
// signal; its frame counters always read 0. Pure: the player feeds it facts.

export interface FreezeSample {
  /** Wall clock, ms. */
  nowMs: number;
  /** Position in the film, s. */
  positionS: number;
  /** End of what's buffered: still growing means slow, not stuck. */
  bufferedEndS: number;
  /** Playing is what the viewer wants, and nothing (a load, a switch, a scrub) is in the way. */
  shouldMove: boolean;
}

/** 1 = reload at the same spot, 2 = the server's converted stream, 3 = jump past the spot, 4 = give up. */
export type FreezeStep = 1 | 2 | 3 | 4;

export type FreezeVerdict =
  | { type: "froze"; step: FreezeStep; positionS: number; stuckMs: number }
  /** Playing again after `step`. */
  | { type: "recovered"; step: FreezeStep; afterMs: number };

/** Stuck this long in the middle of playback. */
const STUCK_MS = 8_000;
/** Before the first movement after a load or skip: a cold start on the TV took up to 9 s. */
const START_MS = 20_000;
/** The same, for an attempt to get going again. */
const RETRY_START_MS = 12_000;
/** While data still trickles in. */
const SLOW_MS = 45_000;
/** Freezing again within this much film is the same bad spot: try the next thing. */
const SAME_SPOT_S = 60;
/** Timers stop while the TV sleeps or another app is open: don't call that a freeze. */
const GAP_MS = 3_000;
export const JUMP_S = 30;

export class FreezeWatch {
  private last: FreezeSample | null = null;
  private movedAt = 0;
  private grewAt = 0;
  private started = false;
  private spot: { positionS: number; step: FreezeStep; atMs: number; resumedS: number | null; recovering: boolean } | null = null;

  tick(s: FreezeSample): FreezeVerdict | null {
    const p = this.last;
    this.last = s;
    if (!p || !s.shouldMove || !p.shouldMove || s.nowMs - p.nowMs > GAP_MS) {
      this.movedAt = this.grewAt = s.nowMs;
      if (!s.shouldMove) this.started = false;
      return null;
    }
    if (Math.abs(s.positionS - p.positionS) > 0.02) {
      const jumped = Math.abs(s.positionS - p.positionS) > 5;
      this.movedAt = s.nowMs;
      this.started = !jumped;
      return jumped ? null : this.moving(s);
    }
    if (s.bufferedEndS > p.bufferedEndS + 0.02) this.grewAt = s.nowMs;
    const stuckMs = s.nowMs - this.movedAt;
    const limit = s.nowMs - this.grewAt < STUCK_MS && stuckMs > 0 && this.grewAt > this.movedAt ? SLOW_MS : this.started ? STUCK_MS : this.spot?.recovering ? RETRY_START_MS : START_MS;
    if (stuckMs < limit) return null;
    return this.freeze(s.nowMs, s.positionS, stuckMs);
  }

  get isMoving(): boolean {
    return this.started;
  }

  /** A recovery attempt failed outright: what next? */
  failed(nowMs: number): FreezeVerdict | null {
    return this.spot ? this.freeze(nowMs, this.spot.positionS, nowMs - this.spot.atMs) : null;
  }

  /** The stream ended long before the film: no need to wait to call it. */
  endedEarly(nowMs: number, positionS: number): FreezeVerdict | null {
    return this.freeze(nowMs, positionS, 0);
  }

  /** The server can't be reached: trying other copies or skipping film won't help, so don't count this one. */
  outage(): void {
    if (this.spot && this.spot.step > 1) this.spot.step = (this.spot.step - 1) as FreezeStep;
    else this.spot = null;
  }

  private freeze(nowMs: number, positionS: number, stuckMs: number): FreezeVerdict | null {
    const same = this.spot && Math.abs(positionS - this.spot.positionS) < SAME_SPOT_S;
    if (same && this.spot!.step === 4) return null; // given up here
    const step = (same ? this.spot!.step + 1 : 1) as FreezeStep;
    this.spot = { positionS: same ? this.spot!.positionS : positionS, step, atMs: nowMs, resumedS: null, recovering: step < 4 };
    this.movedAt = this.grewAt = nowMs;
    this.started = false;
    return { type: "froze", step, positionS, stuckMs };
  }

  private moving(s: FreezeSample): FreezeVerdict | null {
    const spot = this.spot;
    if (!spot?.recovering) return null;
    spot.resumedS ??= s.positionS;
    if (s.positionS - spot.resumedS < 3) return null;
    spot.recovering = false;
    return { type: "recovered", step: spot.step, afterMs: s.nowMs - spot.atMs };
  }
}
