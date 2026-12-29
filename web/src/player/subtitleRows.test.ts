import type { SubtitleTrack } from "@chill/shared";
import { describe, expect, it } from "vitest";
import { matchSub } from "./handoff";
import { subDetail, visibleSubs } from "./subtitleRows";

const t = (id: string, o: Partial<SubtitleTrack> = {}): SubtitleTrack => ({ id, language: "en", label: "English", name: null, origin: null, alternative: false, forced: false, sdh: false, nudgeS: 0, url: `/${id}`, ...o });

describe("the subtitle menu", () => {
  const subs = [t("a"), t("sdh", { sdh: true }), t("b", { alternative: true }), t("c", { alternative: true })];
  const ids = (xs: SubtitleTrack[]) => xs.map((x) => x.id);
  it("folds other versions away, except the one that's on", () => {
    expect(ids(visibleSubs(subs, "a", false).shown)).toEqual(["a", "sdh"]);
    expect(visibleSubs(subs, "a", false).hidden).toBe(2);
    expect(ids(visibleSubs(subs, "c", false).shown)).toEqual(["a", "sdh", "c"]);
    expect(visibleSubs(subs, null, true).hidden).toBe(0);
  });
  it("says where one came from", () => {
    expect(subDetail(t("x", { origin: "OpenSubtitles", name: "Film.WEB.srt" }))).toBe("OpenSubtitles · Film.WEB.srt");
    expect(subDetail(t("x"))).toBeNull();
  });
});

describe("matchSub: the same subtitle on another copy", () => {
  const tracks = [t("first", { name: "A.srt" }), t("second", { name: "B.srt", alternative: true })];
  const choice = { language: "en", forced: false, sdh: false };
  it("is the same file when that copy has it, else the same kind", () => {
    expect(matchSub({ ...choice, name: "B.srt" }, tracks)?.id).toBe("second");
    expect(matchSub({ ...choice, name: "gone.srt" }, tracks)?.id).toBe("first");
    expect(matchSub({ ...choice, name: null }, tracks)?.id).toBe("first");
  });
});
