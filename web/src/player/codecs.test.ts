import type { StreamInfo } from "@chill/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { needsCompat, picksAudio } from "./codecs";

describe("needsCompat", () => {
  afterEach(() => vi.unstubAllGlobals());
  const s = (o: Partial<StreamInfo> = {}) => ({ kind: "file", audioCodec: "aac", container: "mp4", needsAudioPick: false, ...o }) as StreamInfo;
  it("a file that starts in the wrong language goes through the server, even when this device plays everything (D70)", () => {
    vi.stubGlobal("document", { createElement: () => ({ canPlayType: () => "probably" }) });
    expect(needsCompat(s())).toBe(false);
    expect(needsCompat(s({ needsAudioPick: true }))).toBe(true);
    expect(needsCompat(s({ kind: "hls", needsAudioPick: true }))).toBe(false);
  });

  it("the TV switches tracks itself, if it lists them and can play the right one (D73)", () => {
    const pick = s({ needsAudioPick: true, audioTracks: [{ language: "it" }, { language: "en", current: true }] as never, container: "mkv", audioCodec: "eac3" });
    const on = (userAgent: string, video: object, truehd = "") => {
      vi.stubGlobal("navigator", { userAgent });
      vi.stubGlobal("document", { createElement: () => ({ canPlayType: (m: string) => (m.includes("mlpa") ? truehd : "probably"), ...video }) });
    };
    const tv = "Mozilla/5.0 (Web0S; Linux/SmartTV) Chrome/132.0.6834.207";
    on(tv, { audioTracks: [] });
    expect([picksAudio(pick), needsCompat(pick)]).toEqual([true, false]);
    expect(picksAudio(s())).toBe(false);
    expect(needsCompat({ ...pick, audioCodec: "truehd" })).toBe(true);
    expect(needsCompat({ ...pick, audioTracks: undefined as never })).toBe(true); // an older server
    on(tv, {});
    expect([picksAudio(pick), needsCompat(pick)]).toEqual([false, true]);
    on("Mozilla/5.0 (Macintosh) Chrome/143 Safari", { audioTracks: [] });
    expect([picksAudio(pick), needsCompat(pick)]).toEqual([false, true]);
  });
});
