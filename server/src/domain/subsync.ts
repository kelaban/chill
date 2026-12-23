// Open-source subtitles for a copy that has none: which file to take, the
// OpenSubtitles hash that finds files timed for this exact copy, and syncing a
// file to the copy's speech when it was timed for another release. Pure.

import type { ExternalSubtitle } from "../adapters/types.js";
import { crossCorrelate } from "./align.js";
import { normalizeLang, type Cue } from "./subtitles.js";

// ---- which file

const FORMAT: [RegExp, string][] = [
  [/blu-?ray|bdrip|brrip|bd/i, "bluray"],
  [/web/i, "web"],
  [/dvd/i, "dvd"],
  [/hdtv|tv/i, "tv"],
];
/** chill.institute's `release_info.quality` and the source's `releaseFormat`, in one vocabulary. */
export function formatFamily(q: string | null | undefined): string | null {
  if (!q) return null;
  for (const [re, f] of FORMAT) if (re.test(q)) return f;
  return null;
}

export interface CopyFacts {
  /** Release group and quality from chill.institute's parsed `release_info`. */
  group: string | null;
  quality: string | null;
  fps: number | null;
}

/**
 * The best file in `language` for this copy: a hash match (timed for this very
 * file) first, then the same release group, the same kind of source (Blu-ray,
 * web, DVD), the same frame rate, and finally the source's own order.
 */
export function pickExternal(cands: ExternalSubtitle[], language: string, copy: CopyFacts): ExternalSubtitle | null {
  const fam = formatFamily(copy.quality);
  let best: { s: ExternalSubtitle; score: number } | null = null;
  for (const s of cands) {
    if (normalizeLang(s.lang) !== language) continue;
    const score =
      (s.hashMatch ? 100 : 0) +
      (copy.group && s.releaseGroup && s.releaseGroup.toLowerCase() === copy.group.toLowerCase() ? 7 : 0) + // same group: almost always the same timing; outweighs format + frame rate
      (fam && formatFamily(s.releaseFormat) === fam ? 3 : 0) +
      (copy.fps && s.fps && Math.abs(copy.fps - s.fps) < 0.05 ? 3 : 0) -
      s.order * 0.01;
    if (!best || score > best.score) best = { s, score };
  }
  return best?.s ?? null;
}

// ---- OpenSubtitles hash: size + the 64-bit little-endian word sums of the first and last 64 KiB

export const OS_HASH_CHUNK = 65536;

export function openSubtitlesHash(size: number, head: Uint8Array, tail: Uint8Array): string {
  let h = BigInt(size);
  const add = (buf: Uint8Array) => {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength - (buf.byteLength % 8));
    for (let i = 0; i + 8 <= dv.byteLength; i += 8) h = (h + dv.getBigUint64(i, true)) & 0xffffffffffffffffn;
  };
  add(head);
  add(tail);
  return h.toString(16).padStart(16, "0");
}

// ---- syncing to speech

/** Frame length of the speech and cue signals. */
export const SYNC_FRAME_S = 0.1;
/** How far a file may be off, either way. */
export const SYNC_MAX_SHIFT_S = 60;
/** Frame-rate mismatches seen in the wild: same rate, PAL (25) vs film (23.976), and back. */
export const SYNC_SCALES = [1, 25 / 23.976, 23.976 / 25];

/**
 * Speech envelope of a window of audio (mono PCM, band-passed to the voice
 * range): log energy per frame, normalized to zero mean and unit spread, so
 * loud scenes don't dominate.
 */
export function speechEnvelope(pcm: Float32Array, sampleRate: number): Float32Array {
  const n = Math.round(SYNC_FRAME_S * sampleRate);
  const frames = Math.floor(pcm.length / n);
  const out = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let e = 0;
    for (let i = f * n; i < (f + 1) * n; i++) e += pcm[i]! * pcm[i]!;
    out[f] = Math.log10(1e-9 + e / n);
  }
  return zscore(out);
}

function zscore(x: Float32Array): Float32Array {
  if (!x.length) return x;
  let m = 0;
  for (const v of x) m += v;
  m /= x.length;
  let s = 0;
  for (const v of x) s += (v - m) * (v - m);
  s = Math.sqrt(s / x.length) || 1;
  return x.map((v) => (v - m) / s);
}

/** Is a subtitle on screen at subtitle-time `u`? Cues sorted by start. */
function activeAt(cues: Cue[], u: number): boolean {
  let lo = 0, hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cues[mid]!;
    if (u < c.start) hi = mid - 1;
    else if (u >= c.end) lo = mid + 1;
    else return true;
  }
  return false;
}

export interface SyncWindow {
  /** Copy time where the window starts. */
  startS: number;
  envelope: Float32Array;
}

export interface SyncResult {
  scale: number;
  shift: number;
  /** All windows agree (within `SYNC_AGREE_S`) and correlate at least `SYNC_MIN_PEAK`. */
  confident: boolean;
  peak: number;
  reason: string;
}

export const SYNC_MIN_PEAK = 0.15;
export const SYNC_AGREE_S = 0.6;

/**
 * Find copy time = scale · subtitle time + shift, by matching where subtitles
 * are on screen against where people speak, in a few windows of the copy.
 */
export function syncToSpeech(cues: Cue[], windows: SyncWindow[]): SyncResult {
  const sorted = [...cues].sort((a, b) => a.start - b.start);
  const margin = Math.round(SYNC_MAX_SHIFT_S / SYNC_FRAME_S);
  let best: SyncResult = { scale: 1, shift: 0, confident: false, peak: 0, reason: "no windows" };
  for (const scale of SYNC_SCALES) {
    const per: { shift: number; peak: number }[] = [];
    for (const w of windows) {
      if (w.envelope.length < 300) continue; // < 30 s of audio
      // The cue signal over the window ± the search margin, on the copy's clock, assuming shift 0.
      const len = w.envelope.length + 2 * margin;
      const hay = new Float32Array(len);
      for (let j = 0; j < len; j++) hay[j] = activeAt(sorted, (w.startS - SYNC_MAX_SHIFT_S + j * SYNC_FRAME_S) / scale) ? 1 : 0;
      const c = crossCorrelate(w.envelope, zscore(hay));
      // Envelope frame 0 (copy time startS) lines up with cue frame `lag` (subtitle on screen at startS − M + lag·Δ under shift 0).
      per.push({ shift: SYNC_MAX_SHIFT_S - c.lag * SYNC_FRAME_S, peak: c.peak });
    }
    if (!per.length) continue;
    const shifts = per.map((p) => p.shift).sort((a, b) => a - b);
    const median = shifts[Math.floor(shifts.length / 2)]!;
    const spread = shifts[shifts.length - 1]! - shifts[0]!;
    const peak = Math.min(...per.map((p) => p.peak));
    const confident = per.length >= 2 && spread <= SYNC_AGREE_S && peak >= SYNC_MIN_PEAK;
    const score = (confident ? 10 : 0) + peak;
    const bestScore = (best.confident ? 10 : 0) + best.peak;
    if (score > bestScore)
      best = { scale, shift: Math.round(median * 1000) / 1000, confident, peak, reason: confident ? "windows agree" : `windows disagree by ${spread.toFixed(1)} s or match weakly (${peak.toFixed(2)})` };
  }
  return best;
}
