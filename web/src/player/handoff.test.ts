import type { StreamInfo, UpgradeReady } from "@chill/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HandoffEngine, landing, needsRescan } from "./handoff";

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

const stream = (variantId: string) => ({ variantId, url: `/${variantId}`, label: variantId, durationS: 7200, subtitles: [] }) as unknown as StreamInfo;
const ready = (over: Partial<UpgradeReady> = {}): UpgradeReady => ({
  tmdbId: 1, fromVariantId: "fast", to: stream("best"), a: 1, b: 0, cutsFrom: [], scanned: { fromS: 1200, toS: 1500 }, mode: "natural-break", better: true, ...over,
});

describe("needsRescan: is there unsearched film to look for cuts in?", () => {
  it("only near the end of the searched stretch, or outside it", () => {
    expect(needsRescan(ready(), 1300, 7200)).toBe(false);
    expect(needsRescan(ready(), 1445, 7200)).toBe(true);
    expect(needsRescan(ready(), 2400, 7200)).toBe(true); // skipped ahead
    expect(needsRescan(ready(), 600, 7200)).toBe(true); // skipped back
  });
  it("never when cuts can't help, or the rest of the film was searched", () => {
    expect(needsRescan(ready({ scanned: null }), 2400, 7200)).toBe(false);
    expect(needsRescan(ready({ scanned: { fromS: 7000, toS: 7300 } }), 7150, 7200)).toBe(false);
    expect(needsRescan(ready(), 7190, 7200)).toBe(false);
  });
});

/** Just enough of a <video> for the engine: loads and seeks at once, and plays only when told where it is. */
class FakeVideo extends EventTarget {
  style = {} as CSSStyleDeclaration;
  dataset = {} as DOMStringMap;
  paused = true;
  ended = false;
  error = null;
  duration = 7200;
  textTracks = [];
  buffered = { length: 1, start: () => 0, end: () => 7200 };
  private at = 0;
  private url: string | null = null;
  set src(u: string) {
    this.url = u;
    setTimeout(() => this.dispatchEvent(new Event("loadedmetadata")));
  }
  get currentTime() {
    return this.at;
  }
  set currentTime(t: number) {
    this.at = t;
    setTimeout(() => this.dispatchEvent(new Event("seeked")));
  }
  playTo(t: number) {
    this.at = t;
    this.dispatchEvent(new Event("timeupdate"));
  }
  async play() {
    this.paused = false;
  }
  pause() {
    this.paused = true;
  }
  load() {}
  remove() {}
  setAttribute() {}
  getAttribute() {
    return this.url;
  }
  removeAttribute() {
    this.url = null;
  }
  querySelectorAll() {
    return [];
  }
}

describe("running out of cuts", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
    vi.stubGlobal("document", { createElement: () => new FakeVideo(), hidden: false });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function playing(atS: number, tv = false) {
    const asked: number[] = [];
    const waiting: boolean[] = [];
    const switched: number[] = [];
    const e = new HandoffEngine({ appendChild() {} } as unknown as HTMLElement, {
      onNeedCuts: (_up, at) => asked.push(at),
      onWaiting: (up) => waiting.push(!!up),
      onSwitched: (r) => switched.push(r.atS),
    }, { tv });
    const loaded = e.load(stream("fast"), atS);
    await vi.advanceTimersByTimeAsync(10);
    await loaded;
    return { e, asked, waiting, switched, video: e.active as unknown as FakeVideo };
  }

  it("asks for more from where the film is, once, and switches on what comes back", async () => {
    const { e, asked, waiting, switched, video } = await playing(2400);
    void e.upgrade(ready({ mode: "seamless", cutsFrom: [1250] }));
    video.playTo(2401);
    video.playTo(2402);
    expect(asked).toEqual([2401]);
    expect(waiting).toEqual([]); // it may still switch by itself: no notice
    void e.upgrade(ready({ mode: "seamless", cutsFrom: [2430], scanned: { fromS: 2401, toS: 2701 } }));
    await vi.advanceTimersByTimeAsync(200);
    video.playTo(2429);
    await vi.advanceTimersByTimeAsync(300);
    video.playTo(2430);
    await vi.advanceTimersByTimeAsync(500);
    expect(switched).toEqual([2430]);
    expect(asked).toHaveLength(1);
  });

  it("a new audio track restarts the copy where it is, and drops the upgrade described with the old one", async () => {
    const { e, waiting, video } = await playing(1200);
    void e.upgrade(ready());
    video.playTo(1210);
    const done = e.changeAudio({ ...stream("fast"), needsAudioPick: true });
    await vi.advanceTimersByTimeAsync(50);
    await done;
    expect([e.now(), e.current?.needsAudioPick, e.wantsPlay]).toEqual([1210, true, true]);
    expect(waiting.at(-1)).toBe(false);
  });

  it("plans again after a skip while it was waiting for a cut", async () => {
    const { e, asked, video } = await playing(1200);
    void e.upgrade(ready({ mode: "seamless", cutsFrom: [1250] }));
    await vi.advanceTimersByTimeAsync(200);
    e.seekTo(2400);
    await vi.advanceTimersByTimeAsync(500);
    video.playTo(2401);
    expect(asked).toEqual([2401]);
  });

  it("leaves it to a pause, and says so, when searches don't help or aren't answered", async () => {
    const { e, asked, waiting, video } = await playing(2400);
    void e.upgrade(ready());
    for (let i = 0; i < 5; i++) {
      video.playTo(video.currentTime + 1);
      void e.upgrade(ready()); // too late every time
    }
    video.playTo(video.currentTime + 1);
    expect(asked).toHaveLength(3);
    expect(new Set(waiting)).toEqual(new Set([true])); // no flicker

    const silent = await playing(2400);
    void silent.e.upgrade(ready());
    silent.video.playTo(2401);
    await vi.advanceTimersByTimeAsync(121_000);
    silent.video.playTo(2522);
    expect(silent.asked).toHaveLength(1);
    expect(silent.waiting).toEqual([true]);
  });

  it("never asks on the TV, which can't use the cuts", async () => {
    const { e, asked, waiting, video } = await playing(2400, true);
    void e.upgrade(ready({ mode: "seamless", cutsFrom: [1250] }));
    video.playTo(2401);
    expect(asked).toEqual([]);
    expect(waiting).toEqual([true]);
  });
});
