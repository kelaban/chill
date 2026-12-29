import { describe, expect, it } from "vitest";
import { audioChoice, audioLang, isCommentary, isUnmistakable, pickAudio, planAudio, remuxOrder, remuxProblem, type AudioTrack, type FileFacts, type StreamFacts } from "../src/domain/audio.js";

/** "ita*" = tagged ita and default; "eng#" = an English commentary; "?" = untagged. */
const tracks = (...xs: string[]): AudioTrack[] =>
  xs.map((x, index) => {
    const language = x.replace(/[*#]/g, "");
    return { index, codec: "ac3", channels: 6, language: language === "?" ? null : language, title: null, default: x.includes("*"), commentary: x.includes("#") };
  });
const want = (original: string | null, languages = ["en"]) => ({ original, languages });
const plan = (xs: string[], original: string | null, languages?: string[]) => {
  const p = planAudio(tracks(...xs), want(original, languages));
  return [p.track?.index ?? null, p.reorder];
};

describe("which audio track plays (D70)", () => {
  it("The Invite: Italian first and default, then English, then the commentary → English", () => expect(plan(["ita*", "eng", "eng#"], "en")).toEqual([1, true]));
  it("the film's original language comes before the household's", () => {
    expect(plan(["eng*", "kor"], "ko")).toEqual([1, true]);
    expect(plan(["ita*", "eng", "jpn"], "ja")).toEqual([2, true]);
  });
  it("without the original, the household's languages in order", () => {
    expect(plan(["ita*", "eng"], "ko")).toEqual([1, true]);
    expect(plan(["ita*", "eng", "fre"], "ko", ["fr", "en"])).toEqual([2, true]);
    expect(plan(["ita*", "eng"], null)).toEqual([1, true]);
  });
  it("never a commentary, even the only English track", () => {
    expect(plan(["ita*", "eng#"], "en")).toEqual([0, false]);
    expect(plan(["eng#*", "eng"], "en")).toEqual([1, true]);
  });
  it("leaves a file alone that's right already", () => {
    expect(plan(["eng*", "ita"], "en")).toEqual([0, false]);
    expect(plan(["eng", "ita"], "en")).toEqual([0, false]); // nothing flagged: players take the first
    expect(plan(["eng*", "eng"], "en")).toEqual([0, false]);
    expect(plan(["eng*"], "en")).toEqual([0, false]);
  });
  it("needs it both first and default", () => {
    expect(plan(["ita", "eng*"], "en")).toEqual([1, true]);
    expect(plan(["eng", "ita*"], "en")).toEqual([0, true]);
  });
  it("leaves untagged files alone, and those without a wanted track", () => {
    expect(plan(["?*", "?"], "en")).toEqual([0, false]);
    expect(plan(["und*", "eng"], "ko")).toEqual([0, false]); // probably Korean: not to be traded for a dub
    expect(plan(["ita*", "fre"], "en")).toEqual([0, false]);
    expect(pickAudio([], want("en"))).toBeNull();
    expect(planAudio(undefined, want("en"))).toEqual({ track: null, reorder: false });
  });
  it.each([["per", "fa"], ["fas", "fa"], ["eng", "en"], ["en-US", "en"], ["cn", "zh"], ["yue", "zh"], ["chi", "zh"], ["nob", "no"], ["und", null], ["", null], [null, null], ["!!", null]])("language %s → %s", (tag, code) => expect(audioLang(tag)).toBe(code));
  it.each([["Commentary with the director", true], ["Commento del regista", true], ["Audio Description", true], ["English AD", true], ["Isolated Score", true], ["English DDP 5.1 Atmos", false], ["Dolby Digital", false], ["Bad quality ad", false], [null, false]])("title %s → commentary %s", (t, yes) =>
    expect(isCommentary(t)).toBe(yes));
  it("believes the file's own flags too", () => expect([isCommentary(null, { comment: 1 }), isCommentary(null, { visual_impaired: 1 }), isCommentary(null, { default: 1 })]).toEqual([true, true, false]));
});

describe("a track picked by hand (D74)", () => {
  /** Pick track `i` of `on`, then ask what plays from `copy`. */
  const picked = (on: string[], i: number, copy: string[], sameRelease: boolean, original = "en") => {
    const p = planAudio(tracks(...copy), { ...want(original), choice: { track: audioChoice(tracks(...on), i)!, sameRelease } });
    return [p.track?.index ?? null, p.reorder];
  };
  it("wins over the automatic pick, commentary included", () => {
    expect(picked(["rus*", "eng"], 0, ["rus*", "eng"], true)).toEqual([0, false]);
    expect(picked(["eng*", "eng#"], 1, ["eng*", "eng#"], false)).toEqual([1, true]);
  });
  it("rescues an untagged file, by the track's place", () => expect(picked(["?*", "?"], 1, ["?*", "?"], true)).toEqual([1, true]));
  it("finds the track again where the copy home put it", () => expect(picked(["rus*", "ger", "eng"], 1, ["eng*", "rus", "ger"], true)).toEqual([2, true]));
  it("on another release: the same language, or the automatic pick when it has none", () => {
    expect(picked(["rus*", "eng"], 1, ["eng", "rus*"], false)).toEqual([0, true]);
    expect(picked(["eng*", "ger"], 1, ["ita*", "eng"], false)).toEqual([1, true]);
    expect(picked(["?*", "?"], 1, ["eng*", "?"], false)).toEqual([0, false]); // an untagged track says nothing about another file
  });
  it("knows when a track can't be told from another", () => {
    const xs = tracks("rus*", "?", "?");
    expect(xs.map((t) => isUnmistakable(xs, t))).toEqual([true, false, false]);
    expect(audioChoice(xs, 9)).toBeNull();
  });
});

describe("checking a rewritten file before it replaces the original", () => {
  const s = (index: number, type: string, o: Partial<StreamFacts> = {}): StreamFacts => ({ index, type, codec: "x", language: null, title: null, flags: [], sideData: [], width: null, height: null, channels: null, startS: 0, fileName: null, mimeType: null, ...o });
  const before: FileFacts = {
    durationS: 7200, sizeBytes: 20e9,
    streams: [
      s(0, "video", { codec: "hevc", width: 3840, height: 2160, sideData: ["DOVI configuration record 8 1"] }), s(1, "audio", { language: "ita", flags: ["default", "original"] }), s(2, "audio", { language: "eng" }),
      s(3, "subtitle", { language: "ita", flags: ["forced"] }), s(4, "subtitle", { language: "eng" }), s(5, "data"), s(6, "attachment", { codec: "ttf" }),
    ],
  };
  const track = tracks("ita*", "eng")[1]!;
  const good = (): FileFacts => {
    const streams = remuxOrder(before.streams, track).map((x, index) => ({ ...x, index }));
    streams[1] = { ...streams[1]!, flags: ["default"] };
    streams[2] = { ...streams[2]!, flags: ["original"] };
    return { ...before, streams };
  };
  const broken = (f: (x: FileFacts) => void) => (((x) => (f(x), remuxProblem(before, x, track)))(structuredClone(good())));
  it("orders the streams: only the audio moves", () => expect(remuxOrder(before.streams, track).map((x) => x.index)).toEqual([0, 2, 1, 3, 4, 6]));
  it("accepts a faithful one", () => expect(remuxProblem(before, good(), track)).toBeNull());
  it.each<[string, (x: FileFacts) => void, RegExp]>([
    ["lost Dolby Vision", (x) => (x.streams[0]!.sideData = []), /HDR/],
    ["wrong track first", (x) => x.streams.splice(1, 2, x.streams[2]!, x.streams[1]!), /audio/],
    ["two defaults", (x) => x.streams[2]!.flags.push("default"), /audio/],
    ["a lost audio track", (x) => x.streams.splice(2, 1), /audio/],
    ["subtitles swapped", (x) => x.streams.splice(3, 2, x.streams[4]!, x.streams[3]!), /subtitle/],
    ["a lost font", (x) => x.streams.pop(), /attachments/],
    ["a shifted picture", (x) => (x.streams[0]!.startS = 0.1), /starts/],
    ["cut short", (x) => (x.durationS = 5000), /duration/],
    ["much smaller", (x) => (x.sizeBytes = 15e9), /size/],
  ])("refuses %s", (_, f, why) => expect(broken(f)).toMatch(why));
});
