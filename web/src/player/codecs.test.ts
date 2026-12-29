import type { StreamInfo } from "@chill/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { needsCompat } from "./codecs";

describe("needsCompat", () => {
  afterEach(() => vi.unstubAllGlobals());
  const s = (o: Partial<StreamInfo> = {}) => ({ kind: "file", audioCodec: "aac", container: "mp4", needsAudioPick: false, ...o }) as StreamInfo;
  it("a file that starts in the wrong language goes through the server, even when this device plays everything (D70)", () => {
    vi.stubGlobal("document", { createElement: () => ({ canPlayType: () => "probably" }) });
    expect(needsCompat(s())).toBe(false);
    expect(needsCompat(s({ needsAudioPick: true }))).toBe(true);
    expect(needsCompat(s({ kind: "hls", needsAudioPick: true }))).toBe(false);
  });
});
