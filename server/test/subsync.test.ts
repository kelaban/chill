import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ExternalSubtitle } from "../src/adapters/types.js";
import { OS_HASH_CHUNK, SYNC_FRAME_S, formatFamily, openSubtitlesHash, pickExternal, syncToSpeech, type SyncWindow } from "../src/domain/subsync.js";
import type { Cue } from "../src/domain/subtitles.js";

// A deterministic "film": speech in bursts of 1–4 s with 0.5–6 s gaps.
function rng(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}
function speech(durS: number, seed = 3): { start: number; end: number }[] {
  const r = rng(seed);
  const out: { start: number; end: number }[] = [];
  for (let t = 2; t < durS - 5; ) {
    const len = 1 + r() * 3;
    out.push({ start: t, end: t + len });
    t += len + 0.5 + r() * 5.5;
  }
  return out;
}
/** The copy's speech envelope over [startS, startS + lenS): voice where people talk, plus noise (music, effects). */
function windowOf(spans: { start: number; end: number }[], startS: number, lenS: number, seed = 9): SyncWindow {
  const r = rng(seed);
  const n = Math.round(lenS / SYNC_FRAME_S);
  const env = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = startS + i * SYNC_FRAME_S;
    env[i] = (spans.some((s) => t >= s.start && t < s.end) ? 1 : 0) + (r() - 0.5) * 1.2;
  }
  return { startS, envelope: env };
}
/** Subtitles for the same lines, published for another release: subtitle time u = (t − shift) / scale. */
const cuesFor = (spans: { start: number; end: number }[], scale: number, shift: number): Cue[] =>
  spans.map((s, i) => ({ start: (s.start - shift) / scale, end: (s.end - shift) / scale + 0.3, text: `line ${i}` }));

describe("syncing subtitles to the copy's speech", () => {
  const film = speech(3600);
  const windows = [600, 1700, 2800].map((s, i) => windowOf(film, s, 240, 11 + i));

  it("finds a constant offset (a different release's lead-in)", () => {
    const r = syncToSpeech(cuesFor(film, 1, 2.3), windows);
    expect(r.confident).toBe(true);
    expect(r.scale).toBe(1);
    expect(r.shift).toBeCloseTo(2.3, 0);
    expect(Math.abs(r.shift - 2.3)).toBeLessThanOrEqual(0.35); // ~3 frames: subtitles linger after the line ends
  });

  it("finds a PAL-speed file (25 fps subtitles on a 23.976 fps copy) and its offset", () => {
    const k = 25 / 23.976;
    const r = syncToSpeech(cuesFor(film, k, -4.1), windows);
    expect(r.confident).toBe(true);
    expect(r.scale).toBeCloseTo(k, 6);
    expect(Math.abs(r.shift - -4.1)).toBeLessThanOrEqual(0.35); // ~3 frames: subtitles linger after the line ends
  });

  it("leaves subtitles for a different film (or cut) alone: not confident", () => {
    const r = syncToSpeech(cuesFor(speech(3600, 77), 1, 0), windows);
    expect(r.confident).toBe(false);
  });
});

describe("choosing an open subtitle file", () => {
  const s = (o: Partial<ExternalSubtitle>, order: number): ExternalSubtitle => ({ id: String(order), url: `https://x/${order}`, lang: "eng", releaseGroup: null, releaseFormat: null, fps: null, hashMatch: false, order, ...o });
  it("prefers a hash match, then the same group, then the same source and frame rate", () => {
    const cands = [s({}, 0), s({ releaseFormat: "BluRay", fps: 23.976 }, 1), s({ releaseGroup: "AMIABLE" }, 2), s({ lang: "spa", hashMatch: true }, 3)];
    expect(pickExternal(cands, "en", { group: "AMIABLE", quality: "BluRay", fps: 23.976 })!.id).toBe("2");
    expect(pickExternal(cands, "en", { group: null, quality: "BluRay", fps: 23.976 })!.id).toBe("1");
    expect(pickExternal([...cands, s({ hashMatch: true }, 4)], "en", { group: "AMIABLE", quality: "BluRay", fps: 23.976 })!.id).toBe("4");
    expect(pickExternal(cands, "en", { group: null, quality: null, fps: null })!.id).toBe("0"); // the source's own order
    expect(pickExternal(cands, "fr", { group: null, quality: null, fps: null })).toBeNull();
  });
  it("speaks one vocabulary for release formats", () => {
    expect(["BluRay", "BDRip", "WEB-DL", "WEBRip", "DVDRip", "HDTV"].map(formatFamily)).toEqual(["bluray", "bluray", "web", "web", "dvd", "tv"]);
  });
});

describe("OpenSubtitles hash", () => {
  it("matches the reference implementation", () => {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/bin/oshash-300000.bin");
    const buf = fs.readFileSync(file);
    expect(openSubtitlesHash(buf.length, buf.subarray(0, OS_HASH_CHUNK), buf.subarray(buf.length - OS_HASH_CHUNK))).toBe("dff33bc22bf94df4");
  });
});
