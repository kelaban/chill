import { describe, expect, it } from "vitest";
import { FreezeWatch, type FreezeVerdict } from "./freeze";

/** Drive the watch at 2 samples a second; `pos`/`buf`/`on` take seconds since the start. */
function run(w: FreezeWatch, fromS: number, toS: number, pos: (t: number) => number, o: { buf?: (t: number) => number; on?: (t: number) => boolean } = {}) {
  const out: (FreezeVerdict & { t: number })[] = [];
  for (let t = fromS; t <= toS; t += 0.5) {
    const v = w.tick({ nowMs: t * 1000, positionS: pos(t), bufferedEndS: o.buf?.(t) ?? 1e4, shouldMove: o.on?.(t) ?? true });
    if (v) out.push({ ...v, t });
  }
  return out;
}

describe("FreezeWatch", () => {
  it("says nothing about normal playback, a pause, or a short stall", () => {
    expect(run(new FreezeWatch(), 0, 120, (t) => 100 + t)).toEqual([]);
    expect(run(new FreezeWatch(), 0, 120, (t) => Math.min(t, 10), { on: (t) => t < 10 })).toEqual([]);
    expect(run(new FreezeWatch(), 0, 60, (t) => (t < 10 ? t : t < 16 ? 10 : t - 6))).toEqual([]);
  });
  it("calls a freeze after 8 s without movement", () => {
    const [f] = run(new FreezeWatch(), 0, 20, (t) => 3000 + Math.min(t, 10));
    expect(f).toMatchObject({ type: "froze", step: 1, positionS: 3010, t: 18 });
  });
  it("gives a cold start 20 s, and a slow connection longer", () => {
    expect(run(new FreezeWatch(), 0, 19, () => 0)).toEqual([]);
    expect(run(new FreezeWatch(), 0, 21, () => 0)[0]).toMatchObject({ step: 1, t: 20 });
    const slow = run(new FreezeWatch(), 0, 60, (t) => Math.min(t, 5), { buf: (t) => 5 + t * 0.1 });
    expect(slow[0]).toMatchObject({ step: 1, t: 50 });
  });
  it("ignores time when the TV was asleep", () => {
    const w = new FreezeWatch();
    run(w, 0, 10, (t) => t);
    expect(run(w, 600, 605, () => 10)).toEqual([]);
  });
  it("reports recovery, and tries the next thing when the same spot freezes again", () => {
    const w = new FreezeWatch();
    // Freezes at 3010, reload plays 6 s from 3005, freezes at 3011, and so on.
    const steps: unknown[] = [];
    let t = 0;
    for (let i = 0; i < 4; i++) {
      const a = t;
      const v = run(w, a, a + 17, (x) => 3005 + Math.min(x - a, 5 + i));
      steps.push(...v.map((x) => `${x.type} ${x.step}`));
      t = a + 17.5;
    }
    expect(steps).toEqual(["froze 1", "recovered 1", "froze 2", "recovered 2", "froze 3", "recovered 3", "froze 4"]);
    expect(run(w, t, t + 60, () => 3013)).toEqual([]); // given up: no more attempts here
  });
  it("starts over at a different spot", () => {
    const w = new FreezeWatch();
    expect(run(w, 0, 20, (t) => Math.min(t, 10))[0]).toMatchObject({ step: 1 });
    expect(run(w, 20.5, 45, (t) => 500 + Math.min(t, 30)).filter((v) => v.type === "froze")[0]).toMatchObject({ step: 1 });
  });
  it("doesn't use up attempts while the server is unreachable", () => {
    const w = new FreezeWatch();
    run(w, 0, 18, (t) => Math.min(t, 10));
    w.outage();
    expect(run(w, 18.5, 45, () => 10)[0]).toMatchObject({ type: "froze", step: 1 });
  });
  it("moves on when an attempt fails outright", () => {
    const w = new FreezeWatch();
    run(w, 0, 18, (t) => Math.min(t, 10));
    expect(w.failed(30_000)).toMatchObject({ step: 2, positionS: 10 });
    expect(w.failed(40_000)).toMatchObject({ step: 3 });
    expect(w.failed(50_000)).toMatchObject({ step: 4 });
    expect(w.failed(60_000)).toBeNull();
  });
});
