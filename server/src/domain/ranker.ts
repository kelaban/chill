import type { DynamicRange } from "@chill/shared";
import { type AudioCodec, factsOf, normalizeTitle, type Release, type ReleaseFacts, type Source } from "./release.js";
import { W } from "./rankerWeights.js";

export interface TitleFacts {
  title: string;
  originalTitle?: string | null;
  year: number | null;
  imdbId?: string | null;
  /** ISO 639-1 or 639-2 code of the film's original language, when known. */
  originalLanguage?: string | null;
  runtimeMin?: number | null;
}

const LANG_ALIASES: Record<string, string[]> = {
  en: ["en", "eng", "english"], ja: ["ja", "jpn", "jap", "japanese"], ko: ["ko", "kor", "korean"], fr: ["fr", "fra", "fre", "french", "vff", "vfq", "vf"],
  es: ["es", "spa", "spanish", "esp", "lat"], de: ["de", "ger", "deu", "german"], it: ["it", "ita", "italian"], hi: ["hi", "hin", "hindi"],
  ru: ["ru", "rus", "russian"], zh: ["zh", "chi", "zho", "chinese", "cmn", "mandarin"], pt: ["pt", "por", "portuguese"],
};
const ACCEPT_ALWAYS = ["multi", "dual", "und"];

/** Does a release's language tag ("ita eng", "jpn", "Multi") include any wanted language? */
export function languageOk(tag: string | null, wanted: string[]): boolean {
  if (!tag) return true;
  const tokens = tag.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const accept = new Set([...ACCEPT_ALWAYS, ...wanted.flatMap((w) => LANG_ALIASES[w.toLowerCase()] ?? [w.toLowerCase()])]);
  return tokens.some((t) => accept.has(t));
}

/** Does the tag name a language outside `wanted`? "Multi" does; "dual" and "und" say too little. */
export function hasExtraLanguages(tag: string | null, wanted: string[]): boolean {
  const tokens = (tag ?? "").toLowerCase().split(/[^a-z]+/).filter(Boolean);
  return tokens.some((t) => t === "multi" || !languageOk(t, wanted));
}

export interface QualityProfile {
  target: {
    resolution: 2160 | 1080;
    /** Allowed dynamic ranges, most preferred first. */
    dynamicRanges: DynamicRange[];
    maxBytes: number;
    minSeeders: number;
    fallback: { resolution: 2160 | 1080 | 720; maxBytes: number };
  };
  instant: { sweetSpotBytes: [number, number]; maxBytes: number };
  /** ISO 639-1 codes; untagged and "multi" always pass. */
  languages: string[];
}

export interface DeviceCaps {
  /** Audio the TV cannot decode at all — releases with it are dropped. */
  unsupportedAudio: AudioCodec[];
  /** Audio the TV can't play itself (it gets the server's converted 5.1 stream) — penalized, not dropped. */
  riskyAudio: AudioCodec[];
  dolbyVision: boolean;
}

export const DEFAULT_PROFILE: QualityProfile = {
  target: {
    resolution: 2160,
    dynamicRanges: ["DV", "HDR10"],
    maxBytes: 35e9, // one film × 1.1 fits the 50 GB home budget, two fit put.io while racing (D63)
    minSeeders: 5,
    fallback: { resolution: 1080, maxBytes: 12e9 },
  },
  instant: { sweetSpotBytes: [2e9, 8e9], maxBytes: 15e9 },
  languages: ["en"],
};

/** LG OLED G3: DTS plays; TrueHD is silent (household + measured, 2026-12-23). */
export const DEFAULT_DEVICE: DeviceCaps = {
  unsupportedAudio: [],
  riskyAudio: ["truehd"],
  dolbyVision: true,
};

export interface Scored {
  release: Release;
  facts: ReleaseFacts;
  score: number;
}

export interface Ranking {
  instant: Scored[];
  target: Scored[];
  /** Why each dropped release was dropped (for the debug endpoint and tests). */
  dropped: { id: string; reason: string }[];
}

export function matchesTitle(t: TitleFacts, r: Release): boolean {
  if (t.imdbId && r.imdbId) return t.imdbId.toLowerCase() === r.imdbId.toLowerCase();
  const name = r.info?.title;
  if (!name) return false;
  const n = normalizeTitle(name);
  const ok = [t.title, t.originalTitle].some((x) => x && normalizeTitle(x) === n);
  if (!ok) return false;
  const y = r.info?.year;
  if (t.year && y && Math.abs(t.year - y) > 1) return false;
  return true;
}

function dropReason(t: TitleFacts, r: Release, f: ReleaseFacts, p: QualityProfile, d: DeviceCaps): string | null {
  if (!matchesTitle(t, r)) return "title/year/imdb mismatch";
  if (f.source === "cam") return "cam/telesync";
  if (f.threeD) return "3D";
  if (isUpscaled(r)) return "AI upscale / frame interpolation";
  if (f.hardcoded) return "hardcoded subtitles";
  if (r.sizeBytes < W.minBytes) return "too small (sample?)";
  if (r.seeders < W.minSeeders) return "too few seeders";
  if (r.sizeBytes > Math.max(p.target.maxBytes, p.instant.maxBytes)) return "too large";
  if (d.unsupportedAudio.includes(f.audio)) return `unsupported audio ${f.audio}`;
  if (f.dynamicRange === "DV" && !d.dolbyVision) return "Dolby Vision unsupported";
  return null;
}

/**
 * The one thing read from a release name (DECISIONS D54, an agreed exception to
 * "never parse release names"): chill.institute's `release_info` has no field
 * for AI-upscaled or frame-interpolated copies, which otherwise pass as real 4K.
 * Those are never picked. Native high-frame-rate films ("60fps" alone) are fine.
 */
export function isUpscaled(r: Release): boolean {
  return /(^|[^a-z])(ai[\s._-]*)?upscal(e|ed|ing)([^a-z]|$)|interpolat|\d+fps[\s._-]*rife([^a-z]|$)/i.test(r.rawTitle); // RIFE: a frame interpolator
}

const log2p = (n: number) => Math.log2(1 + Math.max(0, n));

function sizeFit(bytes: number, [lo, hi]: [number, number]): number {
  if (bytes >= lo && bytes <= hi) return 0;
  const edge = bytes < lo ? lo : hi;
  return -W.instant.sizeOutsidePenalty * Math.abs(Math.log2(bytes / edge));
}

const INSTANT_RES: Record<number, number> = { 2160: W.instant.res2160, 1080: W.instant.res1080, 720: W.instant.res720, 480: 0 };
const INSTANT_SRC: Record<Source, number> = { webdl: 2, bluray: 1.5, webrip: 1, hdtv: 0, dvd: -1, remux: -3, cam: -99, unknown: 0.5 };
const TARGET_SRC: Record<Source, number> = { webdl: 3, bluray: 3, webrip: 1.5, hdtv: 0, dvd: -2, remux: 0, cam: -99, unknown: 0 };

/**
 * `preferredRanges`: the dynamic range of the expected upgrade (the top target
 * pick), so the later switch needs no picture-mode change.
 */
export function instantScore(r: Release, f: ReleaseFacts, p: QualityProfile, d: DeviceCaps, preferredRanges: DynamicRange[] = p.target.dynamicRanges): number {
  return (
    W.instant.seeders * log2p(Math.min(r.seeders, W.instant.seedersCap)) +
    sizeFit(r.sizeBytes, p.instant.sweetSpotBytes) +
    (f.resolution ? INSTANT_RES[f.resolution] ?? 0 : W.instant.resUnknown) +
    INSTANT_SRC[f.source] +
    (preferredRanges.includes(f.dynamicRange) && r.seeders >= W.instant.matchMinSeeders ? W.instant.matchesTargetRange : 0) -
    (d.riskyAudio.includes(f.audio) ? W.riskyAudioPenalty : 0) -
    (f.video === "other" ? W.instant.oddCodecPenalty : 0)
  );
}

/** null when the release isn't a target candidate at all. */
export function targetScore(r: Release, f: ReleaseFacts, p: QualityProfile, d: DeviceCaps, runtimeMin?: number | null): number | null {
  const t = p.target;
  if (r.seeders < t.minSeeders) return null;
  // A starved 4K encode is not an upgrade.
  if (f.resolution && f.resolution >= 2160 && r.sizeBytes < (runtimeMin ? runtimeMin * W.uhdMinBytesPerMinute : W.uhdMinBytes)) return null;
  let res: number;
  if (f.resolution === t.resolution && r.sizeBytes <= t.maxBytes) res = W.target.resMatch;
  else if (f.resolution === t.fallback.resolution && r.sizeBytes <= t.fallback.maxBytes) res = W.target.resFallback;
  else return null;
  const drIndex = t.dynamicRanges.indexOf(f.dynamicRange);
  const dr = drIndex === 0 ? W.target.drFirst : drIndex > 0 ? W.target.drOther : f.resolution === t.resolution ? -W.target.sdrAtTargetPenalty : 0;
  const codec = f.resolution && f.resolution >= 2160 && (f.video === "hevc" || f.video === "av1") ? 1 : 0;
  return res + dr + TARGET_SRC[f.source] + codec + W.target.seeders * log2p(r.seeders) + (isStreamingAtmos(r, f) ? W.target.atmos : 0) - (d.riskyAudio.includes(f.audio) ? W.riskyAudioPenalty : 0);
}

/** Atmos carried in Dolby Digital Plus, which the TV plays; inside TrueHD it's silent there and gets converted to plain 5.1. */
const isStreamingAtmos = (r: Release, f: ReleaseFacts) => f.audio === "eac3" && /atmos/i.test(r.info?.audio ?? "");

const bySCore = (a: Scored, b: Scored) => b.score - a.score || b.release.seeders - a.release.seeders || a.release.id.localeCompare(b.release.id);

export function rank(
  title: TitleFacts,
  releases: Release[],
  profile: QualityProfile = DEFAULT_PROFILE,
  device: DeviceCaps = DEFAULT_DEVICE,
  prefer?: { releaseId?: string | null; edition?: string | null },
): Ranking {
  const kept: { r: Release; f: ReleaseFacts; bonus: number; extra: boolean }[] = [];
  const welcome = [...profile.languages, ...(title.originalLanguage ? [title.originalLanguage] : [])];
  const dropped: Ranking["dropped"] = [];
  const seen = new Set<string>();
  for (const r of releases) {
    if (seen.has(r.id)) continue; // same release from several indexers
    seen.add(r.id);
    const f = factsOf(r);
    const why = dropReason(title, r, f, profile, device);
    if (why) {
      dropped.push({ id: r.id, reason: why });
      continue;
    }
    // Wanted languages pass; the film's own original language passes with a small
    // penalty (subtitles); anything else is dropped.
    const wanted = languageOk(f.language, profile.languages);
    const original = !wanted && !!title.originalLanguage && languageOk(f.language, [title.originalLanguage]);
    if (!wanted && !original) {
      dropped.push({ id: r.id, reason: `language ${f.language}` });
      continue;
    }
    const bonus =
      (original ? -W.originalLanguageOnly : 0) +
      (prefer?.releaseId === r.id ? W.preferSameRelease : 0) +
      (prefer?.edition !== undefined && (prefer.edition ?? null) === f.edition ? W.preferSameEdition : 0);
    kept.push({ r, f, bonus, extra: hasExtraLanguages(f.language, welcome) });
  }
  // Target first: the instant pick prefers the dynamic range it will upgrade to.
  const target: Scored[] = [];
  for (const { r, f, bonus, extra } of kept) {
    const ts = targetScore(r, f, profile, device, title.runtimeMin);
    if (ts !== null) target.push({ release: r, facts: f, score: ts + bonus - (extra ? W.extraLanguages.target : 0) });
  }
  target.sort(bySCore);
  const ranges = target[0] ? [target[0].facts.dynamicRange] : profile.target.dynamicRanges;
  const instant: Scored[] = kept
    .filter(({ r }) => r.sizeBytes <= profile.instant.maxBytes)
    .map(({ r, f, bonus, extra }) => ({ release: r, facts: f, score: instantScore(r, f, profile, device, ranges) + bonus - (extra ? W.extraLanguages.instant : 0) }));
  instant.sort(bySCore);
  return { instant, target, dropped };
}

/** Does this pick already satisfy the target profile (so no upgrade is needed)? */
export function meetsTarget(s: Scored, p: QualityProfile = DEFAULT_PROFILE, d: DeviceCaps = DEFAULT_DEVICE, runtimeMin?: number | null): boolean {
  return (
    s.facts.resolution === p.target.resolution &&
    p.target.dynamicRanges.includes(s.facts.dynamicRange) &&
    targetScore(s.release, s.facts, p, d, runtimeMin) !== null
  );
}

/**
 * Should `target` be fetched after `instant`? Yes when it's higher resolution or
 * a better picture type, or when the instant copy is a starved 4K encode and the
 * target is a proper one with the same picture. An AI upscale on hand gives way to
 * any real target, and a 1080p WEBRip or HDTV copy to a 1080p Blu-ray that isn't
 * smaller. Otherwise never a sideways or downward move.
 */
export function needsUpgrade(instant: Scored, target: Scored, p: QualityProfile = DEFAULT_PROFILE, d: DeviceCaps = DEFAULT_DEVICE, runtimeMin?: number | null): boolean {
  if (instant.release.id === target.release.id) return false;
  if (isUpscaled(instant.release)) return true;
  if (meetsTarget(instant, p, d, runtimeMin)) return false;
  if (isBetter(instant.facts, target.facts)) return true;
  const sameTier = !isBetter(target.facts, instant.facts);
  const { source, resolution } = instant.facts;
  const betterSource = resolution === 1080 && (source === "webrip" || source === "hdtv") && target.facts.source === "bluray";
  if (sameTier && betterSource && target.release.sizeBytes >= instant.release.sizeBytes * 0.9) return true;
  const starved4k = (instant.facts.resolution ?? 0) >= 2160 && targetScore(instant.release, instant.facts, p, d, runtimeMin) === null;
  return sameTier && starved4k;
}

/** The best target that's an upgrade over `instant` (any target when `instant` is unknown). */
export function pickUpgrade(instant: Scored | null, targets: Scored[], p: QualityProfile = DEFAULT_PROFILE, d: DeviceCaps = DEFAULT_DEVICE, runtimeMin?: number | null): Scored | null {
  return targets.find((t) => !instant || needsUpgrade(instant, t, p, d, runtimeMin)) ?? null;
}

/** Two listings of (almost certainly) the same file: racing them proves nothing. */
const sameFile = (a: Release, b: Release) => a.id === b.id || Math.abs(a.sizeBytes - b.sizeBytes) <= Math.max(a.sizeBytes, b.sizeBytes) * 0.01;

/**
 * Which upgrade to ask put.io for first, and which to race it with if that turns
 * out slow (DECISIONS D63). `targets` are those worth having, best score first:
 * the first is the safe pick, since the score counts seeders. The best copy by
 * quality alone goes first, because put.io may well have it already. It must not
 * cost a seamless switch: if the safe pick has the picture type being watched
 * (`watching`), so must the gamble. Nor may it be much smaller than the safe pick:
 * an Atmos track doesn't make up for a starved picture.
 */
export function planUpgradeRace(targets: Scored[], watching: DynamicRange | null = null): { first: Scored; backup: Scored | null } | null {
  const safe = targets[0];
  if (!safe) return null;
  const quality = (s: Scored) => s.score - W.target.seeders * log2p(s.release.seeders);
  let first = safe;
  const seamless = safe.facts.dynamicRange === watching;
  const worthIt = (t: Scored) => (!seamless || t.facts.dynamicRange === watching) && t.release.sizeBytes >= safe.release.sizeBytes * 0.8;
  for (const t of targets) if (worthIt(t) && quality(t) > quality(first) + 1e-6) first = t;
  // The same file listed twice (tags differ a little): take the better-seeded listing.
  const pick = first;
  first = targets.find((t) => sameFile(t.release, pick.release) && t.facts.dynamicRange === pick.facts.dynamicRange && quality(t) > quality(pick) - 1.01) ?? pick;
  if (first !== safe && !sameFile(first.release, safe.release)) return { first, backup: safe };
  if (first.release.seeders >= W.target.enoughSeeders) return { first, backup: null };
  return { first, backup: targets.find((t) => !sameFile(t.release, first.release)) ?? null };
}

/** Is `b` a real upgrade over `a`? */
export function isBetter(a: ReleaseFacts, b: ReleaseFacts): boolean {
  const ra = a.resolution ?? 0;
  const rb = b.resolution ?? 0;
  if (rb !== ra) return rb > ra;
  const dr = { SDR: 0, HDR10: 1, DV: 2 } as const;
  return dr[b.dynamicRange] > dr[a.dynamicRange];
}
