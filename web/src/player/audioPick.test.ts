import type { StreamInfo, UpgradeReady } from "@chill/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchTrack, Running, type AudioPick, type PickFailure, type PickReport } from "./audioPick";
import { HandoffEngine } from "./handoff";

const list = (...languages: string[]) => languages.map((language) => ({ language }));
const ask = (index: number, ...languages: (string | null)[]): AudioPick => ({ index, languages });

describe("matchTrack: the file's track in the TV's list", () => {
  it("finds it when the TV lists every track, also among several of one language", () => {
    expect(matchTrack(ask(1, "it", "en"), list("it", "en"))).toBe(1);
    expect(matchTrack(ask(1, "it", "en", "en"), list("it", "en", "en"))).toBe(1); // the last is a commentary
    expect(matchTrack(ask(2, "it", "en", "en"), list("it", "en", "en"))).toBe(2); // the first is one
  });
  it("finds it when the TV leaves out a track it can't decode", () => {
    expect(matchTrack(ask(2, "it", "it", "en"), list("it", "en"))).toBe(1);
    expect(matchTrack(ask(1, "it", "en", "en"), list("en", "en"))).toBe(0);
  });
  it("doesn't guess: the wanted track may be the one left out", () => {
    expect(matchTrack(ask(1, "it", "en"), list("it"))).toBeNull();
    expect(matchTrack(ask(1, "it", "en", "en"), list("it", "en"))).toBeNull(); // film or commentary?
    expect(matchTrack(ask(1, "it", "en"), [])).toBeNull();
  });
  it("untagged tracks count only when their place settles it", () => {
    expect(matchTrack(ask(1, null, "en"), list("", "en"))).toBe(1);
    expect(matchTrack(ask(1, "it", "en"), list("", ""))).toBe(1); // both there, in the file's order
    expect(matchTrack(ask(1, null, "en"), list("en"))).toBeNull();
    expect(matchTrack(ask(1, "it", "en"), list("und"))).toBeNull();
  });
  it("doesn't trust a list that isn't this file's", () => {
    expect(matchTrack(ask(1, "it", "en"), list("en", "it"))).toBeNull();
    expect(matchTrack(ask(1, "it", "en"), list("it", "en", "fr"))).toBeNull();
    expect(matchTrack(ask(5, "it", "en"), list("it", "en"))).toBeNull();
  });
  it("reads other ways of writing a language", () => {
    expect(matchTrack(ask(1, "fr", "de"), list("fre", "GER"))).toBe(1);
    expect(matchTrack(ask(1, "en", "zh"), list("en", "yue"))).toBe(1);
    expect(matchTrack(ask(1, "it", "en"), list("it", "en-US"))).toBe(1);
  });
});

describe("Running: has the film really been playing for 0.3 s?", () => {
  const run = (steps: [clock: number, steady?: boolean][]) => {
    const r = new Running();
    return steps.map(([clock, steady = true], i) => r.tick(i * 100, clock, steady));
  };
  it("after 0.3 s of moving film, not of waiting", () => {
    expect(run([[5], [5], [5], [5], [5.1], [5.2], [5.3]])).toEqual([false, false, false, false, false, false, true]);
  });
  it("starts again after a pause, a skip or a stop", () => {
    expect(run([[5], [5.1], [5.2], [5.3, false], [5.4], [5.5], [5.6], [5.7]]).at(-2)).toBe(false);
    expect(run([[5], [5.1], [5.2], [90], [90.1], [90.2], [90.3]]).slice(0, 6)).not.toContain(true);
    expect(run([[5], [5.1], [5.2], ...Array<[number]>(10).fill([5.2]), [5.3]]).at(-1)).toBe(false);
  });
});

type Tag = { id: string; language: string; enabled: boolean };

/**
 * A <video> on the G3 as measured on 2026-12-29: it starts with the file's first track, and
 * a track chosen before the film has run ~0.25 s gives no sound though `enabled` says so.
 */
class TvVideo extends EventTarget {
  static all: TvVideo[] = [];
  /** url → languages the TV lists; undefined: no `audioTracks` at all. */
  static files: Record<string, string[] | undefined> = {};
  static broken: "throws" | "ignores" | null = null;
  static wontLoad = new Set<string>();
  style = {};
  dataset = {};
  paused = true;
  ended = false;
  seeking = false;
  error = null;
  muted = false;
  volume = 1;
  duration = 7200;
  textTracks = [];
  buffered = { length: 1, start: () => 0, end: () => 7200 };
  audioTracks: Tag[] | undefined;
  /** What came out of the speakers, one entry per 50 ms: a language, or "-" for silence while playing. */
  heard: string[] = [];
  /** Buffering: playing, but the clock stands still. */
  stuck = false;
  private at = 0;
  private ran = 0;
  private dead = false;
  private url: string | null = null;
  private timer = setInterval(() => this.step(), 50);
  constructor() {
    super();
    TvVideo.all.push(this);
  }
  private step() {
    if (this.paused || this.stuck || !this.url) return;
    this.at += 0.05;
    this.ran += 50;
    const on = this.audioTracks?.find((t) => t.enabled)?.language ?? (this.url.includes("compat") ? "converted" : "en");
    this.heard.push(this.muted || this.dead ? "-" : on);
    this.dispatchEvent(new Event("timeupdate"));
  }
  get src() {
    return this.url ?? "";
  }
  set src(u: string) {
    for (const v of TvVideo.all) if (v !== this && v.url && !v.paused) v.pause(); // one decoder
    this.url = u;
    this.paused = true;
    this.at = this.ran = 0;
    this.dead = false;
    const langs = TvVideo.files[u];
    this.audioTracks = langs?.map((language, i) => this.track(String(i + 1), language, i === 0));
    setTimeout(() => this.dispatchEvent(new Event(TvVideo.wontLoad.has(u) ? "error" : "loadedmetadata")), 20);
  }
  private track(id: string, language: string, enabled: boolean): Tag {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const v = this;
    return {
      id,
      language,
      get enabled() {
        return enabled;
      },
      set enabled(on: boolean) {
        if (TvVideo.broken === "throws") throw new Error("not supported");
        if (TvVideo.broken === "ignores") return;
        if (v.ran < 250) v.dead = true;
        enabled = on;
      },
    };
  }
  get currentTime() {
    return this.at;
  }
  set currentTime(t: number) {
    this.at = t;
    this.seeking = true;
    setTimeout(() => ((this.seeking = false), this.dispatchEvent(new Event("seeked"))), 30);
  }
  async play() {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    setTimeout(() => this.dispatchEvent(new Event("pause")));
  }
  load() {}
  remove() {
    clearInterval(this.timer);
  }
  setAttribute() {}
  getAttribute() {
    return this.url;
  }
  removeAttribute() {
    this.url = null;
    this.audioTracks = undefined;
  }
  querySelectorAll() {
    return [];
  }
}

const film = (variantId: string, audioPick: AudioPick | null = ask(1, "it", "en"), needsAudioPick = !!audioPick) =>
  ({ variantId, url: `/${variantId}`, label: variantId, durationS: 7200, subtitles: [], needsAudioPick, audioTracks: audioPick?.languages.map((language, index) => ({ index, language, current: index === audioPick.index })) ?? [] }) as unknown as StreamInfo;
const upgradeTo = (to: StreamInfo): UpgradeReady => ({ tmdbId: 1, fromVariantId: "fast", to, a: 1, b: 0, cutsFrom: [], scanned: null, mode: "natural-break", better: true });

describe("the player on the TV, with a film that starts in the wrong language", () => {
  let picks: (PickReport & { variantId: string })[];
  let errors: number;
  /** What the menu is told is playing. */
  let on: (number | null)[];
  let engine: HandoffEngine;
  let compatUp: boolean;
  const v = (): TvVideo => engine.active as unknown as TvVideo;
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const heard = (): string[] => [...new Set(v().heard)];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
    Object.assign(TvVideo, { all: [], broken: null, wontLoad: new Set(), files: { "/fast": ["it", "en"], "/best": ["it", "en"], "/plain": ["en"] } });
    vi.stubGlobal("document", { createElement: () => new TvVideo(), hidden: false });
    compatUp = true;
    vi.stubGlobal("fetch", async (u: string) => {
      if (!compatUp) throw new Error("no server");
      const t = Number(/t=([\d.]+)/.exec(u)![1]);
      return { json: async () => ({ start: t, url: `/compat${t}` }) };
    });
    picks = [];
    errors = 0;
    on = [];
    engine = new HandoffEngine({ appendChild() {} } as unknown as HTMLElement, { onAudioPick: (r) => picks.push(r), onError: () => errors++, onAudioTrack: (i) => on.push(i) }, { tv: true, picksAudio: (s) => s.needsAudioPick, switchesAudio: () => true, needsCompat: (s) => s.label === "truehd" });
  });
  afterEach(() => {
    engine.destroy();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  async function open(s = film("fast"), at = 0, autoplay = true) {
    void engine.load(s, at, autoplay);
    await wait(100);
  }

  it("plays the file itself: silent until English is chosen, then English, in about a second", async () => {
    await open();
    expect(v().muted).toBe(true);
    expect(engine.pickingAudio).toBe(true);
    await wait(2000);
    expect(heard()).toEqual(["-", "en"]); // never Italian, and not the silent track an early choice gives
    expect(v().heard.filter((x) => x === "-").length * 50).toBeLessThan(1200);
    expect(engine.isCompat).toBe(false);
    expect(engine.pickingAudio).toBe(false);
    expect(picks).toEqual([expect.objectContaining({ variantId: "fast", failed: null, chosen: 1, asked: ask(1, "it", "en"), listed: [{ id: "1", language: "it" }, { id: "2", language: "en" }] })]);
  });

  it("a film that starts right is never muted", async () => {
    await open(film("plain", null));
    await wait(1000);
    expect(heard()).toEqual(["en"]);
    expect(picks).toEqual([]);
  });

  it("resuming, slow to start: the choice waits for the film, however long", async () => {
    await open(film("fast"), 3000);
    v().stuck = true;
    await wait(20_000);
    expect(v().audioTracks!.map((t) => t.enabled)).toEqual([true, false]);
    v().stuck = false;
    await wait(2000);
    expect(heard()).toEqual(["-", "en"]);
    expect(engine.now()).toBeGreaterThan(3001);
  });

  it("opened paused, paused halfway, or skipped: still muted, and chosen once it runs", async () => {
    await open(film("fast"), 0, false);
    await wait(5000);
    expect(picks).toEqual([]);
    engine.play();
    await wait(250);
    engine.pause();
    await wait(5000);
    expect(picks).toEqual([]);
    engine.play();
    await wait(200);
    engine.seekTo(600);
    await wait(300);
    engine.seekTo(900);
    await wait(2000);
    expect(heard()).toEqual(["-", "en"]);
    expect(picks).toHaveLength(1);
  });

  it("paused right after the switch: sound comes on when it plays again", async () => {
    await open();
    for (let i = 0; i < 40 && !v().audioTracks![1]!.enabled; i++) await wait(50);
    engine.pause();
    await wait(3000);
    expect(v().muted).toBe(true);
    engine.play();
    await wait(1000);
    expect(heard()).toEqual(["-", "en"]);
  });

  const failures: [string, () => void, PickFailure][] = [
    ["no track list", () => void (TvVideo.files["/fast"] = undefined), "no-track-list"],
    ["an empty list", () => void (TvVideo.files["/fast"] = []), "uncertain"],
    ["the track is missing (TrueHD)", () => void (TvVideo.files["/fast"] = ["it"]), "uncertain"],
    ["choosing throws", () => void (TvVideo.broken = "throws"), "threw"],
    ["the choice doesn't stick", () => void (TvVideo.broken = "ignores"), "did-not-stick"],
  ];
  it.each(failures)("%s: the converted stream takes over at the same spot, and stays", async (_name, set, failed) => {
    set();
    await open(film("fast"), 1000);
    await wait(5000);
    expect(heard()).toEqual(["-", "converted"]);
    expect(engine.isCompat).toBe(true);
    expect(engine.now()).toBeGreaterThan(1004);
    expect(engine.now()).toBeLessThan(1006);
    expect(picks.map((p) => p.failed)).toEqual([failed]);
    await Promise.all([engine.recover(1), wait(100)]); // reloading doesn't try the TV's tracks again
    expect(engine.isCompat).toBe(true);
    expect(v().muted).toBe(false);
  });

  it("a clock that never settles: given up after about 5 s of film", async () => {
    await open();
    const film = v() as unknown as { at: number };
    const jitter = setInterval(() => (film.at -= 0.2), 250);
    await wait(30_000);
    clearInterval(jitter);
    expect(picks).toEqual([expect.objectContaining({ failed: "too-slow", chosen: null })]);
    expect(heard()).toEqual(["-", "converted"]);
  });

  it("the converted stream is out of reach too: not left muted, and the page is told", async () => {
    TvVideo.files["/fast"] = ["it"];
    compatUp = false;
    await open();
    await wait(4000);
    expect(v().muted).toBe(false);
    expect(engine.pickingAudio).toBe(false);
    expect(errors).toBe(1);
  });

  it("paused while the converted stream loads: it stays paused", async () => {
    TvVideo.files["/fast"] = undefined;
    vi.stubGlobal("fetch", async () => (await new Promise((r) => setTimeout(r, 500)), { json: async () => ({ start: 0, url: "/compat0" }) }));
    await open();
    await wait(400);
    engine.pause();
    await wait(3000);
    expect(engine.isCompat).toBe(true);
    expect(v().paused).toBe(true);
    expect(v().muted).toBe(false);
  });

  it("a better copy (or the same one at home) chooses again, whether it switches at a pause or a skip", async () => {
    for (const act of ["pause", "skip"]) {
      picks = [];
      await open();
      await wait(1500);
      void engine.upgrade(upgradeTo(film("best")));
      if (act === "pause") engine.pause();
      else engine.seekTo(600);
      await wait(1000);
      if (act === "pause") engine.play();
      v().heard = v().heard.filter((x) => x !== "converted");
      await wait(2000);
      expect(engine.variantId).toBe("best");
      expect(engine.isCompat).toBe(false);
      expect(heard()).toContain("en");
      expect(heard()).not.toContain("it");
      expect(v().muted).toBe(false);
      expect(picks.map((p) => [p.variantId, p.failed])).toEqual([["fast", null], ["best", null]]);
      engine.destroy();
      engine = new HandoffEngine({ appendChild() {} } as unknown as HTMLElement, { onAudioPick: (r) => picks.push(r) }, { tv: true, picksAudio: (s) => s.needsAudioPick });
    }
  });

  it("switching before the first choice was made; and to a copy that starts right", async () => {
    await open();
    await wait(200);
    void engine.upgrade(upgradeTo(film("plain", null)));
    engine.seekTo(600);
    await wait(2000);
    expect(engine.variantId).toBe("plain");
    expect(heard()).toEqual(["en"]);
    expect(picks).toEqual([]);
    expect(engine.pickingAudio).toBe(false);
  });

  it("a better copy that won't load: the film goes on, and its track is chosen again", async () => {
    TvVideo.wontLoad.add("/best");
    await open();
    await wait(1500);
    void engine.upgrade(upgradeTo(film("best")));
    engine.seekTo(600);
    await wait(3000);
    expect(engine.variantId).toBe("fast");
    expect(v().paused).toBe(false);
    expect(v().muted).toBe(false);
    expect(heard()).toEqual(["-", "en"]);
    expect(picks.map((p) => p.variantId)).toEqual(["fast", "fast"]);
  });

  it("reloading after a freeze chooses again; the second step is the converted stream", async () => {
    await open();
    await wait(1500);
    await Promise.all([engine.recover(1), wait(100)]);
    expect(v().muted).toBe(true);
    await wait(1500);
    expect(v().muted).toBe(false);
    expect(picks).toHaveLength(2);
    await Promise.all([engine.recover(1), wait(100)]);
    await Promise.all([engine.recover(2), wait(100)]); // before the choice was made
    await wait(2000);
    expect(engine.isCompat).toBe(true);
    expect(v().muted).toBe(false);
    expect(picks).toHaveLength(2);
    expect(heard()).not.toContain("it");
  });

  it("leaving, or put.io's stream taking over, ends the wait", async () => {
    await open();
    engine.destroy();
    await wait(3000);
    expect(picks).toEqual([]);
    engine = new HandoffEngine({ appendChild() {} } as unknown as HTMLElement, { onAudioPick: (r) => picks.push(r) }, { tv: true, picksAudio: (s) => s.needsAudioPick });
    await open();
    vi.stubGlobal("navigator", { userAgent: "Web0S" });
    (v() as unknown as { canPlayType(): string }).canPlayType = () => "maybe";
    void engine.attachHls("/hls", 100);
    await wait(2000);
    expect(v().muted).toBe(false);
    expect(picks).toEqual([]);
  });

  describe("a track picked by hand (D74)", () => {
    const italian = film("fast", ask(0, "it", "en"), false); // what the file starts with
    const english = film("fast");
    const since = async (ms: number) => {
      v().heard = [];
      await wait(ms);
      return heard();
    };

    it("switches in the playing film, without loading it again; and back to the file's own", async () => {
      await open(italian, 1000);
      await wait(1000);
      const el = v();
      const loads = vi.spyOn(el, "src", "set");
      expect(on.at(-1)).toBe(0);
      void engine.changeAudio(english);
      await wait(0);
      expect(loads).not.toHaveBeenCalled();
      expect(on.at(-1)).toBe(0); // not yet
      expect(await since(1500)).toEqual(["it", "en"]); // no silence either: the sound was fine
      expect(on.at(-1)).toBe(1);
      void engine.changeAudio(italian);
      expect(await since(1500)).toEqual(["en", "it"]);
      expect(on.at(-1)).toBe(0);
      expect(loads).not.toHaveBeenCalled();
      expect(engine.isCompat).toBe(false);
      expect(picks.map((p) => [p.failed, p.chosen])).toEqual([[null, 1], [null, 0]]);
    });

    it("while the automatic choice is still being made: only the picked one is ever heard", async () => {
      for (const at of [150, 450, 650]) {
        engine.destroy();
        engine = new HandoffEngine({ appendChild() {} } as unknown as HTMLElement, { onAudioTrack: (i) => on.push(i) }, { tv: true, picksAudio: (s) => s.needsAudioPick, switchesAudio: () => true });
        TvVideo.files["/fast"] = ["it", "en", "fr"];
        void engine.load(film("fast", ask(1, "it", "en", "fr")), 0);
        await wait(at);
        expect(v().muted).toBe(true);
        await engine.changeAudio(film("fast", ask(2, "it", "en", "fr")));
        await wait(2000);
        expect(heard()).toEqual(["-", "fr"]);
        expect(on.at(-1)).toBe(2);
      }
    });

    it("while paused: it's what plays on, and only then what the menu shows", async () => {
      await open(italian);
      await wait(1000);
      engine.pause();
      await wait(100);
      await engine.changeAudio(english);
      await wait(5000);
      expect(on.at(-1)).toBe(0);
      engine.play();
      expect(await since(1500)).toEqual(["-", "en"]);
      expect(on.at(-1)).toBe(1);
    });

    it("the last of several quick choices wins", async () => {
      await open(italian);
      await wait(1000);
      void engine.changeAudio(english);
      await wait(200);
      void engine.changeAudio(italian);
      await wait(100);
      void engine.changeAudio(english);
      await wait(2000);
      expect(await since(500)).toEqual(["en"]);
      expect(v().audioTracks!.map((t) => t.enabled)).toEqual([false, true]);
    });

    it("while a better copy takes over: says so, and is then made on that copy", async () => {
      await open(italian);
      await wait(1000);
      void engine.upgrade(upgradeTo(film("best", ask(0, "it", "en"), false)));
      engine.seekTo(600);
      await wait(10);
      const done = engine.changeAudio(english);
      await wait(1000);
      expect(await done).toBe(false);
      expect(engine.variantId).toBe("best");
      expect(await engine.changeAudio(film("best"))).toBe(true);
      expect(await since(2000)).toEqual(["it", "en"]);
      expect(v().muted).toBe(false);
    });

    it("a waiting better copy, described with the old track, is dropped", async () => {
      await open(italian);
      await wait(1000);
      void engine.upgrade(upgradeTo(film("best", ask(0, "it", "en"), false)));
      await engine.changeAudio(english);
      engine.pause();
      await wait(1000);
      expect(engine.variantId).toBe("fast");
    });

    it("not certain, or not playable here: the converted stream, at the same spot", async () => {
      TvVideo.files["/fast"] = ["it"];
      await open(italian, 1000);
      await wait(1000);
      await engine.changeAudio(english);
      await wait(5000);
      expect(engine.isCompat).toBe(true);
      expect(engine.now()).toBeGreaterThan(1005);
      expect(engine.now()).toBeLessThan(1007);
      expect(on.at(-1)).toBe(1);
      expect(v().muted).toBe(false);
      expect(await since(500)).toEqual(["converted"]);

      TvVideo.files["/fast"] = ["it", "en"];
      await Promise.all([engine.changeAudio({ ...english, label: "truehd" }), wait(200)]);
      expect(engine.isCompat).toBe(true);
      expect(engine.gaveUpOnTracks).toBe(false);
    });

    it("can't get back to the file's own track: loading the file again does it", async () => {
      await open();
      await wait(1500);
      TvVideo.broken = "ignores";
      await engine.changeAudio(italian);
      await wait(3000);
      expect(engine.isCompat).toBe(false);
      expect(await since(500)).toEqual(["it"]);
      expect(on.at(-1)).toBe(0);
    });

    it("tries a copy again whose tracks couldn't be switched before", async () => {
      TvVideo.broken = "throws";
      await open(film("fast"), 1000);
      await wait(3000);
      expect(engine.gaveUpOnTracks).toBe(true);
      TvVideo.broken = null;
      await Promise.all([engine.changeAudio(english), wait(200)]);
      expect(engine.isCompat).toBe(false);
      expect(await since(2000)).toEqual(["-", "en"]);
      expect(engine.now()).toBeGreaterThan(1004);
    });

    it("while the converted stream is still being fetched: the choice wins, and the old stream never lands on it", async () => {
      TvVideo.broken = "throws";
      vi.stubGlobal("fetch", async () => (await new Promise((r) => setTimeout(r, 1000)), { json: async () => ({ start: 0, url: "/compat0" }) }));
      await open();
      await wait(500); // given up, and fetching
      expect(engine.gaveUpOnTracks).toBe(true);
      TvVideo.broken = null;
      void engine.changeAudio(italian);
      await wait(3000);
      expect(engine.isCompat).toBe(false);
      expect(await since(500)).toEqual(["it"]);
      expect([on.at(-1), errors]).toEqual([0, 0]);
    });

    it("on a device that can't switch, the copy loads again, converted", async () => {
      engine.destroy();
      engine = new HandoffEngine({ appendChild() {} } as unknown as HTMLElement, { onAudioTrack: (i) => on.push(i) }, { needsCompat: (s) => s.needsAudioPick });
      await open(italian);
      await wait(1000);
      await Promise.all([engine.changeAudio(english), wait(200)]);
      expect(engine.isCompat).toBe(true);
      expect(on.at(-1)).toBe(1);
      await Promise.all([engine.changeAudio(italian), wait(200)]);
      expect(engine.isCompat).toBe(false);
      expect(on.at(-1)).toBe(0);
    });
  });
});
