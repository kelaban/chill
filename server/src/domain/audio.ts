import { normalizeLang } from "./subtitles.js";

// Which audio track to play, pure. A release can carry several: "ITA ENG MULTI"
// starts in Italian unless somebody picks the English one (DECISIONS D70).

export interface AudioTrack {
  /** N in `-map 0:a:N`. */
  index: number;
  codec: string;
  channels: number | null;
  /** As tagged in the file ("eng", "it", …), or null. */
  language: string | null;
  title: string | null;
  default: boolean;
  /** Commentary, audio description, isolated score: never the film's own sound. */
  commentary: boolean;
}

export interface WantedAudio {
  /** The film's original language, as the catalog gives it. */
  original: string | null;
  /** The household's languages, best first. */
  languages: string[];
  /** Picked by hand for this film (DECISIONS D74): wins over both. */
  choice?: { track: AudioChoice; sameRelease: boolean } | null;
}

/** A track picked by hand, described so it can be found again: a copy at home may hold it in another place. */
export interface AudioChoice {
  language: string | null;
  title: string | null;
  codec: string;
  channels: number | null;
  commentary: boolean;
  /** Its place among tracks that are otherwise alike. */
  nth: number;
}

export interface AudioPlan {
  /** The track to use, or null when nothing is known about the file's audio. */
  track: AudioTrack | null;
  /** Played as it is, the file starts with (or may start with) another track. */
  reorder: boolean;
}

const COMMENTARY = /comment(ary|aries|aire|o\b)|comentári|comentari|kommentar|audio ?descri|descriptive|described|isolated (score|music)|music only|\bdvs\b/i;

export function isCommentary(title: string | null, disposition: Record<string, number> = {}): boolean {
  if (disposition.comment || disposition.visual_impaired || disposition.descriptions) return true;
  return !!title && (COMMENTARY.test(title) || /\bAD\b/.test(title)); // upper case only: "ad" is a word
}

/** One code per language, however it's written ("per", "fas" → "fa"; Cantonese and Mandarin → "zh"). null: untagged. */
export function audioLang(tag: string | null | undefined): string | null {
  const t = tag?.trim().toLowerCase();
  if (!t || /^(und|unknown|mul|mis|zxx|q[a-t][a-z])$/.test(t)) return null;
  let code = normalizeLang(t);
  if (!code)
    try {
      code = Intl.getCanonicalLocales(t)[0]!.split("-")[0]!;
    } catch {
      return null;
    }
  if (code === "cn" || code === "yue" || code === "cmn") return "zh"; // TMDB calls Cantonese "cn"
  return code === "nb" || code === "nn" ? "no" : code;
}

/** The track players start with: the first one flagged default, else the first. */
export const defaultAudio = (tracks: AudioTrack[]): AudioTrack | null => tracks.find((t) => t.default) ?? tracks[0] ?? null;

const alike = (tracks: AudioTrack[], t: Omit<AudioChoice, "nth">): AudioTrack[] =>
  tracks.filter((x) => x.codec === t.codec && x.channels === t.channels && x.title === t.title && audioLang(x.language) === audioLang(t.language));

/** Can this track be told apart by what's said about it? If not, its place in the file matters. */
export const isUnmistakable = (tracks: AudioTrack[], t: AudioTrack): boolean => alike(tracks, t).length === 1;

export function audioChoice(tracks: AudioTrack[], index: number): AudioChoice | null {
  const t = tracks.find((x) => x.index === index);
  if (!t) return null;
  return { language: t.language, title: t.title, codec: t.codec, channels: t.channels, commentary: t.commentary, nth: alike(tracks, t).indexOf(t) };
}

/**
 * The track picked by hand, in this copy. On the same release, that very track;
 * on another one, a track in the same language. null: this copy has none.
 */
export function chosenAudio(tracks: AudioTrack[], { track: c, sameRelease }: NonNullable<WantedAudio["choice"]>): AudioTrack | null {
  if (sameRelease) {
    const exact = alike(tracks, c)[c.nth];
    if (exact) return exact;
  }
  const code = audioLang(c.language);
  const xs = code ? tracks.filter((t) => audioLang(t.language) === code && t.commentary === c.commentary) : [];
  return defaultAudio(xs);
}

/**
 * The film's original language, else the household's, never a commentary. null
 * leaves the file alone: no such track, or the one it starts with is untagged
 * (it may well be the original, and swapping it could put a dub in its place).
 */
export function pickAudio(tracks: AudioTrack[], want: WantedAudio): AudioTrack | null {
  const usual = defaultAudio(tracks);
  const inLanguage = (code: string | null): AudioTrack | null => {
    const xs = code ? tracks.filter((t) => !t.commentary && audioLang(t.language) === code) : [];
    return xs.find((t) => t === usual) ?? defaultAudio(xs);
  };
  const original = inLanguage(audioLang(want.original));
  if (original) return original;
  if (!usual || (!usual.commentary && !audioLang(usual.language))) return null;
  for (const l of want.languages) {
    const t = inLanguage(audioLang(l));
    if (t) return t;
  }
  return null;
}

/** `tracks` is undefined for copies measured before tracks were recorded. */
export function planAudio(tracks: AudioTrack[] | undefined, want: WantedAudio): AudioPlan {
  if (!tracks?.length) return { track: null, reorder: false };
  const usual = defaultAudio(tracks);
  const pick = (want.choice && chosenAudio(tracks, want.choice)) || pickAudio(tracks, want);
  return { track: pick ?? usual, reorder: !!pick && (pick !== tracks[0] || pick !== usual) };
}

// ---------------------------------------------------------------- the remux

/** One stream of a file, with what must survive a remux. */
export interface StreamFacts {
  index: number;
  type: string;
  codec: string;
  language: string | null;
  title: string | null;
  /** Flags that are set: default, forced, attached_pic, … */
  flags: string[];
  /** HDR and Dolby Vision data attached to the stream. */
  sideData: string[];
  width: number | null;
  height: number | null;
  channels: number | null;
  startS: number;
  fileName: string | null;
  mimeType: string | null;
}

export interface FileFacts {
  durationS: number | null;
  sizeBytes: number;
  streams: StreamFacts[];
}

const KEPT = new Set(["video", "audio", "subtitle", "attachment"]);

/** Streams for the new file, in order: `track` takes the first audio slot, everything else keeps its order. */
export function remuxOrder(streams: StreamFacts[], track: AudioTrack): StreamFacts[] {
  const audio = streams.filter((s) => s.type === "audio");
  const chosen = audio[track.index];
  const queue = chosen ? [chosen, ...audio.filter((s) => s !== chosen)] : audio;
  return streams.filter((s) => KEPT.has(s.type)).map((s) => (s.type === "audio" ? queue.shift()! : s));
}

/** Flags for an audio stream in the new file: only the chosen one is the default. */
export const audioFlags = (s: StreamFacts, chosen: boolean): string[] => [...(chosen ? ["default"] : []), ...s.flags.filter((f) => f !== "default")];

const isCover = (s: StreamFacts) => s.flags.includes("attached_pic");

/** Why the remuxed file can't replace the original, or null when nothing but the audio order changed. */
export function remuxProblem(before: FileFacts, after: FileFacts, track: AudioTrack): string | null {
  const want = remuxOrder(before.streams, track);
  const films = (xs: StreamFacts[], type: string) => xs.filter((s) => s.type === type && !isCover(s));
  const extras = (xs: StreamFacts[]) => xs.filter((s) => s.type === "attachment" || isCover(s)).map((s) => `${s.type} ${s.codec}`).sort().join();
  const same = (type: string, facts: (s: StreamFacts, i: number, original: boolean) => unknown): boolean => {
    const list = (xs: StreamFacts[], original: boolean) => JSON.stringify(films(xs, type).map((s, i) => facts(s, i, original)));
    return list(want, true) === list(after.streams, false);
  };
  if (!same("video", (s) => [s.codec, s.width, s.height, [...s.sideData].sort()])) return "video streams or HDR data differ";
  if (!same("audio", (s, i, original) => [s.codec, s.channels, audioLang(s.language), s.title, (original ? audioFlags(s, i === 0) : [...s.flags]).sort()])) return "audio streams differ";
  if (!same("subtitle", (s) => [s.codec, audioLang(s.language), s.title, s.flags.includes("forced")])) return "subtitle streams differ";
  if (extras(want) !== extras(after.streams)) return "attachments differ";
  const [v0, v1] = [films(want, "video")[0], films(after.streams, "video")[0]];
  if (!v0 || !v1 || Math.abs(v0.startS - v1.startS) > 0.02) return "the picture starts at another time";
  if (!before.durationS || !after.durationS || Math.abs(before.durationS - after.durationS) > 1) return `duration ${after.durationS} vs ${before.durationS}`;
  if (after.sizeBytes < before.sizeBytes * 0.97) return `size ${after.sizeBytes} vs ${before.sizeBytes}`;
  return null;
}
