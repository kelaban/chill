import type { StreamInfo } from "@chill/shared";

// Switching the audio track on the TV (DECISIONS D73). A film that would start with a
// dub plays muted until it is really running, then the right track is chosen and the
// sound comes on. Measured on the G3: chosen before playback starts, E-AC3 stayed
// silent in 2 of 4 openings although `enabled` said otherwise; ~300 ms after `playing`
// it always worked.

/** The track that should play, with what it takes to find it in the TV's own list. */
export interface AudioPick {
  /** Its place among the file's audio tracks. */
  index: number;
  /** The language of each of them, in file order (null: untagged). */
  languages: (string | null)[];
}

export function askedTrack(s: StreamInfo): AudioPick | null {
  const tracks = s.audioTracks ?? []; // an older server doesn't say
  const index = tracks.findIndex((t) => t.current);
  return index < 0 ? null : { index, languages: tracks.map((t) => t.language) };
}

/** What the TV gives for a track: `language` is two letters there ("it"), label and kind are empty. */
export interface ListedTrack {
  id: string;
  language: string;
  enabled: boolean;
}
type TrackList = ArrayLike<ListedTrack>;

export type PickFailure = "no-track-list" | "uncertain" | "threw" | "did-not-stick" | "too-slow";

/** For the record: what was asked for, what the TV listed, and what came of it. */
export interface PickReport {
  asked: AudioPick;
  listed: { id: string; language: string }[];
  /** Place in the TV's list, or null if none was chosen. */
  chosen: number | null;
  failed: PickFailure | null;
  detail?: string;
  /** From loading the film to sound (or giving up), and how much of it played muted. */
  tookMs: number;
  mutedFilmS: number;
}

/** The server's codes (`audioLang`), from whatever a device writes; null: it doesn't say. */
function language(tag: string | null): string | null {
  const t = tag?.trim().toLowerCase();
  if (!t || t === "und") return null;
  try {
    const code = Intl.getCanonicalLocales(t)[0]!.split("-")[0]!;
    if (code === "cn" || code === "yue" || code === "cmn") return "zh";
    return code === "nb" || code === "nn" ? "no" : code;
  } catch {
    return null;
  }
}

/**
 * Pure: where the wanted track is in the device's list, or null when that isn't certain.
 * The list keeps the file's order but leaves out tracks the device can't decode (TrueHD),
 * so consider every way it can fit the file: the answer counts only if all of them agree.
 */
export function matchTrack(asked: AudioPick, listed: { language: string }[]): number | null {
  const file = asked.languages;
  const list = listed.map((t) => language(t.language));
  const [n, m] = [file.length, list.length];
  const same = (i: number, j: number) => file[i] === null || list[j] === null || file[i] === list[j];
  const grid = () => Array.from({ length: n + 2 }, () => new Array<boolean>(m + 2).fill(false));
  // before[i][j]: the first j listed fit within the first i of the file. after[i][j]: the rest fit within the rest.
  const [before, after] = [grid(), grid()];
  for (let i = 0; i <= n; i++) for (let j = 0; j <= m; j++) before[i]![j] = j === 0 || (i > 0 && (before[i - 1]![j]! || (before[i - 1]![j - 1]! && same(i - 1, j - 1))));
  for (let i = n; i >= 0; i--) for (let j = m; j >= 0; j--) after[i]![j] = j === m || (i < n && (after[i + 1]![j]! || (after[i + 1]![j + 1]! && same(i, j))));
  const p = asked.index;
  if (p < 0 || p >= n) return null;
  const places: number[] = [];
  for (let j = 0; j <= m; j++) {
    if (before[p]![j] && after[p + 1]![j]) return null; // it may be one the device left out
    if (j < m && before[p]![j] && same(p, j) && after[p + 1]![j + 1]) places.push(j);
  }
  return places.length === 1 ? places[0]! : null;
}

const POLL_MS = 100;
/** The film must have run this long, without a break, before touching its tracks. */
const RUNNING_MS = 300;
/** Running, but the list is empty or doesn't fit: it may still be filling. */
const LIST_WAIT_S = 1.5;
/** The most film anyone watches without sound. */
const MAX_MUTED_S = 5;

/** Pure: is the film really running? A pause, a skip or a stop starts the count again. */
export class Running {
  private from: { ms: number; clock: number } | null = null;
  private last: { ms: number; clock: number } | null = null;
  private movedMs = 0;
  /** Film that has gone by, skips left out. */
  playedS = 0;

  tick(ms: number, clock: number, steady: boolean): boolean {
    const last = this.last;
    this.last = { ms, clock };
    const step = last ? clock - last.clock : 0;
    const jumped = !!last && (step < 0 || step > (ms - last.ms) / 1000 + 0.7);
    if (!steady || !last || jumped) {
      this.from = null;
      return false;
    }
    if (step > 0) (this.playedS += step), (this.movedMs = ms);
    if (!this.from || ms - this.movedMs > 700) {
      this.from = { ms, clock };
      this.movedMs = ms;
      return false;
    }
    return ms - this.from.ms >= RUNNING_MS && clock - this.from.clock >= RUNNING_MS / 1000 - 0.01;
  }
  /** Count again from here. */
  restart() {
    this.from = null;
  }
}

/**
 * Choose `asked` on a muted `v` once it's running, check that the film runs on with it, then
 * report. The caller owns the sound. Returns a cancel function, after which nothing is reported.
 */
export function pickTrack(v: HTMLVideoElement, asked: AudioPick, done: (r: PickReport) => void): () => void {
  const t0 = performance.now();
  const running = new Running();
  const tracks = () => (v as unknown as { audioTracks?: TrackList }).audioTracks;
  let chosen: number | null = null;
  let runningAt: number | null = null; // film played when it first counted as running
  const finish = (failed: PickFailure | null, detail?: string) => {
    clearInterval(timer);
    done({
      asked,
      listed: Array.from(tracks() ?? [], (t) => ({ id: t.id, language: t.language })),
      chosen,
      failed,
      ...(detail ? { detail } : {}),
      tookMs: Math.round(performance.now() - t0),
      mutedFilmS: Math.round(running.playedS * 100) / 100,
    });
  };
  const tick = () => {
    const ok = running.tick(performance.now(), v.currentTime, !v.paused && !v.seeking && !v.ended);
    if (!ok) return running.playedS > MAX_MUTED_S ? finish("too-slow") : undefined;
    const list = Array.from(tracks() ?? []);
    if (chosen !== null) {
      const stuck = list.length > 0 && list.every((t, i) => t.enabled === (i === chosen));
      return finish(stuck ? null : "did-not-stick");
    }
    if (!tracks()) return finish("no-track-list");
    runningAt ??= running.playedS;
    const at = matchTrack(asked, list);
    if (at === null) return running.playedS - runningAt >= LIST_WAIT_S ? finish("uncertain") : undefined;
    chosen = at;
    list[at]!.enabled = true; // first, so there's never a moment with none
    list.forEach((t, i) => i !== at && (t.enabled = false));
    running.restart();
  };
  const timer = setInterval(() => {
    try {
      tick();
    } catch (err) {
      finish("threw", String((err as Error)?.message ?? err).slice(0, 200));
    }
  }, POLL_MS);
  return () => clearInterval(timer);
}
