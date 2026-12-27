import { describe, expect, it } from "vitest";
import { StallWatch, type Stall } from "./stalls";

/** Two samples a second, like the player. */
function run(w: StallWatch, fromS: number, toS: number, pos: (t: number) => number, o: { buf?: (t: number) => number; on?: (t: number) => boolean } = {}) {
  const out: Stall[] = [];
  for (let t = fromS; t <= toS; t += 0.5) {
    const v = w.tick({ nowMs: t * 1000, positionS: pos(t), bufferedEndS: o.buf?.(t) ?? 1e4, shouldMove: o.on?.(t) ?? true });
    if (v) out.push(v);
  }
  return out;
}

describe("StallWatch", () => {
  it("says nothing about normal playback or a pause", () => {
    expect(run(new StallWatch(), 0, 120, (t) => 100 + t)).toEqual([]);
    expect(run(new StallWatch(), 0, 60, (t) => Math.min(t, 10), { on: (t) => t < 10 })).toEqual([]);
  });
  it("reports a short stall that ran out of data, once, when it ends", () => {
    const w = new StallWatch();
    const out = run(w, 0, 30, (t) => (t < 10 ? t : t < 13 ? 10 : t - 3), { buf: (t) => (t < 10 ? 10.1 : 10.1 + (t - 10) * 2) });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ positionS: 10, aheadAtStopS: 0.1, during: "playback", ended: "resumed" });
    expect(out[0]!.ms).toBeGreaterThanOrEqual(3000);
    expect(out[0]!.ms).toBeLessThanOrEqual(3500);
    expect(out[0]!.arrivedS).toBeGreaterThan(4);
  });
  it("tells getting going after a load or a skip from stopping in the middle", () => {
    expect(run(new StallWatch(), 0, 10, (t) => Math.max(0, t - 4))).toMatchObject([{ during: "start", ended: "resumed" }]);
    const skip = run(new StallWatch(), 0, 30, (t) => (t < 10 ? t : t < 12 ? 600 : 588 + t));
    expect(skip).toMatchObject([{ positionS: 600, during: "start", ended: "resumed" }]);
  });
  it("reports a stall the viewer (or a restart) cut short", () => {
    expect(run(new StallWatch(), 0, 30, (t) => Math.min(t, 10), { on: (t) => t < 15 })).toMatchObject([{ positionS: 10, during: "playback", ended: "interrupted" }]);
    const w = new StallWatch();
    run(w, 0, 14, (t) => Math.min(t, 10));
    expect(w.close(14_500)).toMatchObject({ ms: 4500, ended: "interrupted" });
  });
  it("ignores time when the TV was asleep", () => {
    const w = new StallWatch();
    run(w, 0, 10, (t) => t);
    expect(run(w, 600, 610, (t) => t - 590)).toEqual([]);
  });
});
