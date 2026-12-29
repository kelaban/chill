import type { HandoffMode, StreamInfo, SubtitleTrack, UpgradeReady } from "@chill/shared";
import { askedTrack, pickTrack, type PickReport } from "./audioPick";
import { JUMP_S } from "./freeze";

// The playback engine behind the player: two stacked <video> elements so a
// better copy can take over without anyone noticing (ARCHITECTURE.md →
// Seamless upgrade). Framework-free so it can be reasoned about and tested.

export interface SwitchReport {
  mode: HandoffMode;
  fromVariantId: string;
  toVariantId: string;
  /** Timeline error at the moment of the switch, ms (0 = frame-exact). */
  gapMs: number;
  droppedFrames: number;
  atS: number;
}

export interface EngineEvents {
  onTime?(positionS: number, durationS: number): void;
  onPlaying?(playing: boolean): void;
  onSwitched?(r: SwitchReport, stream: StreamInfo): void;
  /** A copy can't switch in by itself: it waits for a pause or skip (null = no longer). */
  onWaiting?(up: UpgradeReady | null): void;
  /** No cuts left to switch on: have the server look for more from `positionS`. The answer comes back through `upgrade()`. */
  onNeedCuts?(up: UpgradeReady, positionS: number): void;
  onError?(err: MediaError | null, variantId: string): void;
  onEnded?(): void;
  /** The stream ran out long before the film did. */
  onEndedEarly?(positionS: number): void;
  /** The device paused the film by itself: nobody asked. */
  onSelfPaused?(): void;
  /** The right audio track was chosen, or couldn't be and the converted stream took over (`isCompat`). */
  onAudioPick?(r: PickReport & { variantId: string; positionS: number; manual: boolean }): void;
  /** The audio track that is really playing (`AudioTrackDto.index`); null while none is, or it isn't known. */
  onAudioTrack?(index: number | null): void;
  onDebug?(msg: string): void;
  /** The subtitle now showing changed (null = none). */
  onSubtitle?(track: SubtitleTrack | null): void;
  /** The cues on screen right now (text with <i>/<b>/<u> markup); [] = nothing to show. */
  onCues?(cues: string[]): void;
}

/** What the viewer asked for, independent of which copy is playing. */
export interface SubChoice {
  language: string | null;
  forced: boolean;
  sdh: boolean;
  /** The very file, when it has a name. */
  name?: string | null;
  /** It isn't the first of its kind: another file of that kind won't do. */
  alternative?: boolean;
}

/** A track plus the map from its copy's timeline to the playing copy's: t' = scale·t + shift. */
interface ActiveSub {
  track: SubtitleTrack;
  scale: number;
  shift: number;
}

/** Pure: the track on another copy equivalent to `choice` (same file, then same language and flags, then same language). */
export function matchSub(choice: SubChoice, tracks: SubtitleTrack[]): SubtitleTrack | null {
  return (
    sameSub(choice, tracks) ??
    tracks.find((t) => t.language === choice.language && t.forced === choice.forced && t.sdh === choice.sdh) ??
    tracks.find((t) => t.language === choice.language && t.forced === choice.forced) ??
    null
  );
}

const sameSub = (choice: SubChoice, tracks: SubtitleTrack[]): SubtitleTrack | undefined =>
  choice.name ? tracks.find((t) => t.name === choice.name && t.language === choice.language && t.forced === choice.forced && t.sdh === choice.sdh) : undefined;

/** Pure: the subtitle URL for an element whose clock is `offset` seconds behind film time. */
export function subtitleUrl(sub: ActiveSub, offset: number): string {
  return `${sub.track.url}${sub.track.url.includes("?") ? "&" : "?"}scale=${sub.scale}&shift=${(sub.shift - offset).toFixed(3)}`;
}

/** Pure: next cut at least `minLeadS` ahead. */
export function nextCut(cuts: number[], nowS: number, minLeadS: number): number | null {
  for (const c of cuts) if (c >= nowS + minLeadS) return c;
  return null;
}

/** Pure: would looking for cuts from `nowS` cover film that `up`'s last search didn't? */
export function needsRescan(up: UpgradeReady, nowS: number, durationS: number): boolean {
  if (!up.scanned) return false;
  if (durationS && nowS + LEAD_S >= durationS) return false; // nearly over: too late for any cut
  if (nowS < up.scanned.fromS - 1) return true;
  return nowS + RESCAN_LEAD_S >= up.scanned.toS && !(durationS && up.scanned.toS >= durationS);
}

/** Pure: playbackRate that closes a timeline error (s) over ~1 s, gently. */
export function correctionRate(errorS: number): number {
  return Math.min(1.08, Math.max(0.92, 1 - errorS));
}

/** Pure: which jump point a skip from `from` to `target` lands on: the nearest one that still moves the way that was asked. */
export function landing(target: number, from: number, k: Keyframes): number {
  const { before, after } = k;
  if (after === null) return before;
  const nearest = after - target < target - before ? after : before;
  if (target > from && nearest <= from + 0.5) return after;
  if (target < from && nearest >= from - 0.5) return before;
  return nearest;
}

/** Jump points either side of a moment; `after` is null when none is close. */
export interface Keyframes {
  before: number;
  after: number | null;
}

export interface EngineOptions {
  /** Does this stream need the server's compat remux on this device? */
  needsCompat?: (s: StreamInfo) => boolean;
  /** Must this stream be switched to the right audio track once it runs (DECISIONS D73)? */
  picksAudio?: (s: StreamInfo) => boolean;
  /** Can this device switch this file between its audio tracks while it plays? */
  switchesAudio?: (s: StreamInfo) => boolean;
  /**
   * The LG TV (measured on the G3, DECISIONS D60): giving a second <video> a
   * source pauses the first, seeks land on the keyframe before the target, and
   * requestVideoFrameCallback exists but never fires.
   */
  tv?: boolean;
  /** The jump points around `t` in a copy (TV only). */
  keyframes?: (variantId: string, t: number) => Promise<Keyframes>;
}

type Frame = { mediaTime: number; presentedAt: number };
type RVFC = (cb: (now: number, meta: { mediaTime: number; presentedFrames: number }) => void) => number;

const PREROLL_S = 1.2;
const LEAD_S = 15;
/** Ask for more cuts this long before the searched stretch ends: the search itself takes a while. */
const RESCAN_LEAD_S = 60;
/** Searches in a row that may come back useless (too slow, or no cuts) before leaving it to a pause or skip. */
const MAX_RESCANS = 3;
/** A search not answered by then has failed. */
const RESCAN_WAIT_MS = 120_000;
/** "Ended" with more than this left isn't the end: files and their stated length differ by a few seconds at most. */
const EARLY_END_S = 30;
/** Skipping must stay quick: past this, let the TV land where it likes. */
const KEYFRAMES_WAIT_MS = 1500;

function once(el: HTMLMediaElement, ev: string, timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => (cleanup(), reject(new Error(`timeout waiting for ${ev}`))), timeoutMs);
    const ok = () => (cleanup(), resolve());
    const bad = () => (cleanup(), reject(new Error(`media error waiting for ${ev}`)));
    const cleanup = () => {
      clearTimeout(t);
      el.removeEventListener(ev, ok);
      el.removeEventListener("error", bad);
    };
    el.addEventListener(ev, ok);
    el.addEventListener("error", bad);
  });
}

function bufferedAhead(el: HTMLMediaElement): number {
  const t = el.currentTime;
  for (let i = 0; i < el.buffered.length; i++) if (el.buffered.start(i) <= t + 0.05 && el.buffered.end(i) >= t) return el.buffered.end(i) - t;
  return 0;
}

export class HandoffEngine {
  private els: [HTMLVideoElement, HTMLVideoElement];
  private ai = 0;
  private stream: StreamInfo | null = null;
  private pending: UpgradeReady | null = null;
  private generation = 0; // bumps on seek/load to cancel in-flight handoffs
  private busy = false;
  private atBreak: UpgradeReady | null = null;
  private announced: UpgradeReady | null = null;
  /** Searches for more cuts for copy `to`; `askedAt` is null when none is under way. */
  private rescans: { to: string; count: number; askedAt: number | null } = { to: "", count: 0, askedAt: null };
  private destroyed = false;
  private lastFrame: Frame | null = null;
  /** Compat streams start their clock at 0; this is where 0 sits in the film. */
  private offset = 0;
  private compat = false;
  private hls: { destroy(): void } | null = null;
  private choice: SubChoice | null = null;
  private sub: ActiveSub | null = null;
  private nudges = new Map<string, number>();
  /** Subtitle prepared on the standby element for a switch in progress. */
  private nextSub: ActiveSub | null | undefined = undefined;

  /** TV: where a skip is heading while its landing point is looked up. */
  private seekTarget: number | null = null;
  private seekSeq = 0;
  /** TV: a copy switch is under way; what was asked for meanwhile. */
  /** Loads in progress; positions hold at the target meanwhile. */
  private loads = 0;
  /** Does the viewer want it playing? */
  private wanted = false;
  /** Recent media events, for the record of a freeze: [ms, event, element clock]. */
  private trail: [number, string, number][] = [];
  private metaTimeoutMs = 60_000;
  private swap: { play: boolean; seek: number | null } | null = null;
  /** The film is muted until its audio track is chosen: stops the choosing. */
  private cancelPick: (() => void) | null = null;
  /** Copies whose track couldn't be chosen: they play converted from then on. */
  private unpickable = new Set<string>();
  /** The newest load wins: an older one, still waiting for something, must not touch the film. */
  private loadSeq = 0;
  private loadKind: "direct" | "compat" | "hls" = "direct";
  /** A better copy is taking over at a pause or skip. */
  private swapping = false;

  constructor(
    private container: HTMLElement,
    private ev: EngineEvents = {},
    private opts: EngineOptions = {},
  ) {
    this.els = [this.makeVideo(), this.makeVideo()];
    this.show(this.els[0]);
    this.hide(this.els[1]);
  }

  /** The copy waiting for the next pause or skip. */
  private get naturalBreak(): UpgradeReady | null {
    return this.atBreak;
  }
  private set naturalBreak(up: UpgradeReady | null) {
    if (up === this.atBreak) return;
    this.atBreak = up;
    this.announceWaiting();
  }
  /** Say a copy needs a pause, but not while a search for more cuts may let it in by itself. */
  private announceWaiting() {
    const up = this.atBreak;
    const waiting = up && !this.searching(up) ? up : null;
    if (waiting === this.announced) return;
    this.announced = waiting;
    this.ev.onWaiting?.(waiting);
  }

  /** Is a search for more cuts under way, or due now? */
  private searching(up: UpgradeReady): boolean {
    if (this.opts.tv || !this.ev.onNeedCuts || !up.scanned || this.compat || this.needsCompat(up.to)) return false;
    const r = this.rescans;
    if (r.to === up.to.variantId) {
      if (r.askedAt !== null) return performance.now() - r.askedAt < RESCAN_WAIT_MS;
      if (r.count >= MAX_RESCANS) return false;
    }
    return needsRescan(up, this.now(), this.duration());
  }

  /** Out of cuts: ask the server for more once the film nears (or has left) the end of the searched stretch. */
  private rescanIfNeeded() {
    const up = this.atBreak;
    if (!up || this.busy) return;
    if (this.searching(up)) {
      if (this.rescans.to !== up.to.variantId) this.rescans = { to: up.to.variantId, count: 0, askedAt: null };
      if (this.rescans.askedAt === null) {
        this.rescans.count++;
        this.rescans.askedAt = performance.now();
        this.ev.onDebug?.(`out of cuts; asking for more from ${this.now().toFixed(1)} s`);
        this.ev.onNeedCuts?.(up, this.now());
      }
    }
    this.announceWaiting();
  }

  private needsCompat(s: StreamInfo): boolean {
    return this.unpickable.has(s.variantId) || (this.opts.needsCompat?.(s) ?? false);
  }

  /** Set the sound for `stream` before it plays on `v`: off if it starts with the wrong track. `pickAudio` turns it on. */
  private setSound(v: HTMLVideoElement, stream: StreamInfo) {
    this.stopPick();
    v.muted = !this.needsCompat(stream) && !!this.opts.picksAudio?.(stream);
    v.volume = 1;
  }
  private stopPick() {
    this.cancelPick?.();
    this.cancelPick = null;
  }
  /** Choose the right audio track of the copy playing directly now, if it needs that, and turn the sound on. */
  private pickAudio(manual = false) {
    const s = this.stream;
    const asked = s && askedTrack(s);
    if (!asked || this.compat || this.hls) return;
    const v = this.active;
    if (manual) {
      this.stopPick();
      if (v.paused) v.muted = true; // or the old track is heard for a moment when it plays on
    } else {
      this.setSound(v, s);
      if (!v.muted) return;
      this.ev.onAudioTrack?.(null);
    }
    this.cancelPick = pickTrack(v, asked, (r) => {
      const report = { ...r, manual, variantId: s.variantId, positionS: Math.round(this.now() * 100) / 100 };
      if (!r.failed) {
        this.cancelPick = null;
        v.muted = false;
        this.ev.onAudioTrack?.(this.askedIndex);
        this.ev.onAudioPick?.(report);
        return;
      }
      this.ev.onDebug?.(`audio track not chosen (${r.failed}): loading it another way`);
      this.busy = true; // a pause now mustn't start a copy switch halfway through
      if (s.needsAudioPick) this.unpickable.add(s.variantId);
      // The file starts with it: a plain reload will do. Otherwise the converted stream.
      void (s.needsAudioPick ? this.switchToCompat() : this.load(s, this.now(), !v.paused))
        .then(() => true, () => false)
        .then((ok) => {
          this.busy = false;
          if (this.destroyed) return;
          this.ev.onAudioPick?.(report);
          if (!ok) this.ev.onError?.(this.active.error, this.variantId);
        });
    });
  }
  private get askedIndex(): number | null {
    return this.stream?.audioTracks?.find((t) => t.current)?.index ?? null;
  }
  /** This copy plays converted because its tracks couldn't be switched here: choosing one again tries again. */
  get gaveUpOnTracks(): boolean {
    return this.unpickable.has(this.variantId);
  }
  /** Still waiting for the right audio track? */
  get pickingAudio(): boolean {
    return !!this.cancelPick;
  }

  get active() {
    return this.els[this.ai]!;
  }
  private get standby() {
    return this.els[1 - this.ai]!;
  }
  get variantId() {
    return this.stream?.variantId ?? "";
  }
  get current() {
    return this.stream;
  }
  /** Position in the film (not the element's clock). */
  now(): number {
    return this.swap?.seek ?? this.seekTarget ?? this.offset + this.active.currentTime;
  }
  duration(): number {
    return this.stream?.durationS || (this.active.duration ? this.offset + this.active.duration : 0);
  }
  get isCompat() {
    return this.compat;
  }

  private makeVideo(): HTMLVideoElement {
    const v = document.createElement("video");
    v.playsInline = true;
    v.preload = "auto";
    v.className = "absolute inset-0 h-full w-full bg-black object-contain";
    v.setAttribute("data-testid", "video");
    v.addEventListener("timeupdate", () => {
      if (v !== this.active) return;
      this.ev.onTime?.(this.now(), this.duration());
      this.rescanIfNeeded();
    });
    v.addEventListener("play", () => v === this.active && this.ev.onPlaying?.(true));
    v.addEventListener("pause", () => {
      if (v !== this.active || this.busy) return;
      if (this.wanted && !v.ended && !this.loads && !v.error) this.ev.onSelfPaused?.();
      this.ev.onPlaying?.(false);
      if (this.naturalBreak) void this.swapAtBreak();
    });
    for (const n of ["waiting", "stalled", "playing", "pause", "seeking", "seeked", "error", "emptied", "ended"])
      v.addEventListener(n, () => {
        this.trail.push([Math.round(performance.now()), v === this.active ? n : `standby ${n}`, Math.round(v.currentTime * 100) / 100]);
        if (this.trail.length > 40) this.trail.shift();
      });
    v.addEventListener("ended", () => {
      if (v !== this.active) return;
      const at = this.now();
      if (this.ev.onEndedEarly && this.duration() - at > EARLY_END_S) this.ev.onEndedEarly(at);
      else this.ev.onEnded?.();
    });
    v.addEventListener("error", () => v === this.active && !this.busy && this.ev.onError?.(v.error, this.variantId));
    this.container.appendChild(v);
    return v;
  }

  private show(v: HTMLVideoElement) {
    v.style.opacity = "1";
    v.style.zIndex = "2";
    v.dataset.active = "true";
  }
  private hide(v: HTMLVideoElement) {
    v.style.opacity = "0";
    v.style.zIndex = "1";
    delete v.dataset.active;
  }

  private trackFrames(v: HTMLVideoElement) {
    const rvfc = (v as unknown as { requestVideoFrameCallback?: RVFC }).requestVideoFrameCallback?.bind(v);
    if (!rvfc) return;
    const tick: Parameters<RVFC>[0] = (now, meta) => {
      if (this.destroyed || v !== this.active) return;
      this.lastFrame = { mediaTime: meta.mediaTime, presentedAt: now };
      rvfc(tick);
    };
    rvfc(tick);
  }

  /** Show `track` (one of the current copy's tracks), or none. Remembered across copy switches. */
  setSubtitle(track: SubtitleTrack | null) {
    this.choice = track ? { language: track.language, forced: track.forced, sdh: track.sdh, name: track.name, alternative: track.alternative } : null;
    this.sub = track ? { track, scale: 1, shift: track.nudgeS } : null;
    this.applySubtitle(this.active, this.sub, this.offset);
    this.ev.onSubtitle?.(this.sub?.track ?? null);
  }
  /** Move the subtitle on screen by `deltaS` (positive = later), at once: its cues are shifted in place. */
  nudgeSubtitle(deltaS: number) {
    if (!this.sub) return;
    const nudgeS = Math.round((this.sub.track.nudgeS + deltaS) * 10) / 10;
    this.sub = { ...this.sub, track: { ...this.sub.track, nudgeS }, shift: this.sub.shift + deltaS };
    this.nudged([this.sub.track.id], nudgeS);
    this.ev.onSubtitle?.(this.sub.track);
    const t = this.active.querySelector("track")?.track;
    if (!t?.cues?.length) return this.applySubtitle(this.active, this.sub, this.offset); // still loading: ask for the new timing
    // Later: move the last cues first, so none passes another and the order holds.
    const cues = Array.from(t.cues);
    for (const c of deltaS > 0 ? cues.reverse() : cues) {
      if (deltaS > 0) (c.endTime += deltaS), (c.startTime += deltaS);
      else (c.startTime += deltaS), (c.endTime += deltaS);
    }
    this.ev.onCues?.(Array.from(t.activeCues ?? []).map((c) => (c as VTTCue).text));
  }
  /** These tracks' timing changed after their streams were fetched: use it when one of those copies loads. */
  nudged(ids: string[], nudgeS: number) {
    for (const id of ids) this.nudges.set(id, nudgeS);
  }
  get subtitle(): SubtitleTrack | null {
    return this.sub?.track ?? null;
  }

  /** The subtitle to use on `stream`: its own matching track, else the current one mapped through the switch's alignment. */
  private subFor(stream: StreamInfo, up?: UpgradeReady): ActiveSub | null {
    if (!this.choice) return null;
    // Picked over the usual one, and this copy lacks it: keep showing it, re-timed, rather than the one passed over.
    const carry = !!up && !!this.sub && !!this.choice.alternative && !sameSub(this.choice, stream.subtitles ?? []);
    const own = carry ? null : matchSub(this.choice, stream.subtitles ?? []);
    if (own) {
      const nudgeS = this.nudges.get(own.id) ?? own.nudgeS;
      return { track: { ...own, nudgeS }, scale: 1, shift: nudgeS };
    }
    if (up && this.sub) return { track: this.sub.track, scale: up.a * this.sub.scale, shift: up.a * this.sub.shift + up.b };
    return null;
  }

  /**
   * Attach a subtitle track to `el`. The browser parses and times the cues
   * ("hidden" mode); the player draws them itself so it can size them for the
   * TV and lift them above the controls.
   */
  private applySubtitle(el: HTMLVideoElement, sub: ActiveSub | null, offset: number) {
    for (const t of Array.from(el.querySelectorAll("track"))) t.remove();
    if (el === this.active) this.ev.onCues?.([]);
    if (!sub) return;
    const tr = document.createElement("track");
    tr.kind = "subtitles";
    tr.label = sub.track.label;
    if (sub.track.language) tr.srclang = sub.track.language;
    tr.src = subtitleUrl(sub, offset);
    el.appendChild(tr);
    tr.track.mode = "hidden";
    tr.track.addEventListener("cuechange", () => {
      if (el !== this.active) return;
      const cues = Array.from(tr.track.activeCues ?? []) as VTTCue[];
      this.ev.onCues?.(cues.map((c) => c.text));
    });
  }

  /** Run a load; the film's position reads `atS` until it's there (never a passing 0, which would be saved as progress). */
  private async loading(kind: "direct" | "compat", atS: number, autoplay: boolean, run: (stale: () => boolean) => Promise<void>): Promise<void> {
    const load = ++this.loadSeq;
    this.loadKind = kind;
    this.generation++;
    this.cancelPick?.(); // that film is going; `setSound` clears it once the new one is set
    this.ev.onAudioTrack?.(null);
    this.dropSeek();
    const seq = this.seekSeq;
    this.seekTarget = atS;
    this.wanted = autoplay;
    this.loads++;
    try {
      await run(() => load !== this.loadSeq);
      if (seq === this.seekSeq) this.seekTarget = null;
    } finally {
      this.loads--;
    }
  }

  async load(stream: StreamInfo, startAtS: number, autoplay = true): Promise<void> {
    if (this.needsCompat(stream)) return this.loadCompat(stream, startAtS, autoplay);
    return this.loadDirect(stream, startAtS, autoplay);
  }

  private loadDirect(stream: StreamInfo, startAtS: number, autoplay: boolean): Promise<void> {
    return this.loading("direct", startAtS, autoplay, async (stale) => {
    this.stream = stream;
    this.dropHls();
    this.offset = 0;
    this.compat = false;
    const v = this.active;
    this.setSound(v, stream);
    v.src = stream.url;
    this.pickAudio();
    await once(v, "loadedmetadata", this.metaTimeoutMs);
    if (stale()) return;
    if (startAtS > 0) {
      v.currentTime = startAtS;
      await once(v, "seeked", Math.min(20_000, this.metaTimeoutMs)).catch((err) => {
        if (this.metaTimeoutMs < 60_000) throw err; // recovering: this copy doesn't play here, try the next thing
      });
    }
    if (stale()) return;
    this.trackFrames(v);
    this.applySubtitle(v, this.sub, 0);
    if (!this.cancelPick) this.ev.onAudioTrack?.(this.askedIndex);
    if (autoplay && this.wanted) await v.play().catch(() => this.ev.onPlaying?.(false));
    });
  }

  /**
   * Play `stream` through the server's compat remux (AAC audio, fragmented MP4)
   * from `atS`. The server starts at the keyframe at or before `atS` and tells
   * us where, so positions stay exact.
   */
  async loadCompat(stream: StreamInfo, atS: number, autoplay = true): Promise<void> {
    return this.loading("compat", atS, autoplay, async (stale) => {
    this.stream = stream;
    this.dropHls();
    const v = this.active;
    const from = await fetch(`/api/stream/${encodeURIComponent(stream.variantId)}/compat-start?t=${Math.max(0, atS).toFixed(3)}${this.opts.tv ? "&format=ts" : ""}`)
      .then((res) => res.json() as Promise<{ start: number; url: string }>)
      .catch((err) => {
        if (stale()) return null;
        this.stopPick();
        v.muted = false; // the film may play on without it: never in silence
        throw err;
      });
    if (!from || stale() || this.destroyed) return;
    const { start, url } = from;
    this.offset = start;
    this.compat = true;
    this.setSound(v, stream);
    v.muted = false; // it carries the right track
    v.src = url;
    await once(v, "loadedmetadata", this.metaTimeoutMs);
    if (stale()) return;
    const into = atS - start;
    if (into > 0.2 && !this.opts.tv) {
      v.currentTime = into;
      await once(v, "seeked").catch(() => {});
    }
    this.ev.onDebug?.(`compat stream from ${start.toFixed(2)} s`);
    if (stale()) return;
    this.applySubtitle(v, this.sub, start); // cue times shifted onto the compat clock
    this.ev.onAudioTrack?.(this.askedIndex);
    if (autoplay && this.wanted) await v.play().catch(() => this.ev.onPlaying?.(false));
    });
  }

  /** The viewer hasn't paused it. */
  get wantsPlay(): boolean {
    return this.wanted && !this.destroyed;
  }
  /** Should the film be moving right now? */
  get shouldMove(): boolean {
    return this.wanted && !this.active.paused && !this.active.ended && !this.loads && !this.swap && !document.hidden;
  }
  get bufferedEndS(): number {
    return this.offset + this.active.currentTime + bufferedAhead(this.active);
  }

  /** What the player knows about itself, for the record of a freeze. */
  snapshot() {
    const v = this.active;
    const r = (x: number) => Math.round(x * 100) / 100;
    return {
      variantId: this.variantId,
      path: this.compat ? "compat" : this.hls ? "hls" : "direct",
      positionS: r(this.now()),
      clockS: r(v.currentTime),
      aheadS: r(bufferedAhead(v)),
      readyState: v.readyState,
      networkState: v.networkState,
      seeking: v.seeking,
      error: v.error ? `${v.error.code} ${v.error.message}`.slice(0, 200) : null,
      subtitle: this.sub?.track.id ?? null,
      upgradeWaiting: !!this.naturalBreak,
      pickingAudio: this.pickingAudio,
      nowMs: Math.round(performance.now()),
      trail: this.trail.slice(),
    };
  }

  /** The film stopped by itself: 1 = reload this copy where it is, 2 = the server's converted stream, 3 = reload past the spot. */
  async recover(step: 1 | 2 | 3): Promise<void> {
    const s = this.stream;
    if (!s) return;
    const at = this.now();
    if (this.hls) {
      this.active.currentTime = at + (step === 3 ? JUMP_S : 0.1); // hls.js refetches from there
      return;
    }
    this.busy = true; // an error now is this attempt failing, not a new problem
    this.metaTimeoutMs = 10_000;
    try {
      const play = this.wanted; // it may have been paused while waiting for the server
      if (step === 2) await this.loadCompat(s, at, play);
      else await this.load(s, step === 3 ? Math.min(at + JUMP_S, Math.max(at, (this.duration() || Infinity) - 1)) : at, play);
    } finally {
      this.metaTimeoutMs = 60_000;
      this.busy = false;
    }
  }

  /** The current copy plays without sound here: same copy, same moment, via compat. */
  async switchToCompat(): Promise<void> {
    if (!this.stream || this.compat) return;
    const at = this.now();
    const playing = !this.active.paused;
    await this.loadCompat(this.stream, at, playing);
  }

  /** The playing copy's tracks are known by now. If it starts with the right one, that's what is playing. */
  learnTracks(stream: StreamInfo) {
    if (stream.variantId !== this.variantId || stream.needsAudioPick || this.loadKind !== "direct" || !this.stream) return;
    this.stream = { ...this.stream, audioTracks: stream.audioTracks };
    this.ev.onAudioTrack?.(this.askedIndex);
  }

  /**
   * Same copy, same moment, with the audio track picked by hand: `stream` is the copy as it
   * now plays. Where the device can, it switches in the playing file (once that runs: see
   * `onAudioTrack`); elsewhere the copy loads again. False: another copy plays by now.
   */
  async changeAudio(stream: StreamInfo): Promise<boolean> {
    while (this.swapping && !this.destroyed) await new Promise((r) => setTimeout(r, 50));
    if (this.destroyed || stream.variantId !== this.variantId) return false;
    this.pending = this.naturalBreak = null; // described with the old track: ask again
    this.unpickable.delete(stream.variantId);
    if (this.loadKind === "direct" && !this.needsCompat(stream) && this.opts.switchesAudio?.(stream)) {
      this.stream = stream;
      this.pickAudio(true);
      return true;
    }
    await this.load(stream, this.now(), this.wanted);
    return this.variantId === stream.variantId;
  }

  /** Last resort: put.io's HLS (converted by put.io) at the current moment. */
  async attachHls(url: string, atS: number): Promise<void> {
    this.generation++;
    this.loadSeq++;
    this.loadKind = "hls";
    this.dropSeek();
    this.dropHls();
    const v = this.active;
    this.stopPick();
    this.ev.onAudioTrack?.(null); // put.io chose it
    v.muted = false;
    this.offset = 0;
    this.compat = false;
    this.wanted = true;
    if (v.canPlayType("application/vnd.apple.mpegurl") && !/Chrome|Chromium/.test(navigator.userAgent)) {
      v.src = url;
      await once(v, "loadedmetadata", 60_000);
    } else {
      const { default: Hls } = await import("hls.js");
      const h = new Hls();
      this.hls = h;
      h.loadSource(url);
      h.attachMedia(v);
      await new Promise<void>((resolve) => h.once(Hls.Events.MANIFEST_PARSED, () => resolve()));
    }
    if (atS > 0) v.currentTime = atS;
    this.applySubtitle(v, this.sub, 0);
    await v.play().catch(() => this.ev.onPlaying?.(false));
  }

  private dropHls() {
    this.hls?.destroy();
    this.hls = null;
  }

  private dropSeek() {
    this.seekSeq++;
    this.seekTarget = null;
  }

  play() {
    this.wanted = true;
    if (this.swap) this.swap.play = true;
    else void this.active.play();
  }
  pause() {
    this.wanted = false;
    if (this.swap) this.swap.play = false;
    else this.active.pause();
  }
  toggle() {
    if (this.swap ? !this.swap.play : this.active.paused) this.play();
    else this.pause();
  }
  seekBy(deltaS: number) {
    this.seekTo(this.now() + deltaS);
  }
  seekTo(t: number) {
    if (this.swap) {
      this.swap.seek = Math.max(0, t); // done on the new copy, once it's in
      return;
    }
    const from = this.now();
    this.generation++; // any handoff in preparation is now stale
    const v = this.active;
    const target = Math.max(0, Math.min(t, (this.duration() || Infinity) - 1));
    if (this.compat && this.stream && this.opts.tv) {
      if (this.naturalBreak) void this.swapAtBreak(target, from);
      else void this.seekOnTv(target, from); // the TV can't seek in a piped stream at all: restart it there
      return;
    }
    if (this.compat && this.stream) {
      // A piped stream can't seek outside what it has buffered: restart it there.
      const inBuffer = target >= this.offset && Array.from({ length: v.buffered.length }, (_, i) => [v.buffered.start(i), v.buffered.end(i)]).some(([s, e]) => target - this.offset >= s! && target - this.offset <= e!);
      if (inBuffer) v.currentTime = target - this.offset;
      else void this.loadCompat(this.stream, target, !v.paused);
      if (this.naturalBreak) void this.swapAtBreak();
      return;
    }
    if (this.opts.tv) {
      if (this.naturalBreak) void this.swapAtBreak(target, from);
      else void this.seekOnTv(target, from);
      return;
    }
    v.currentTime = target;
    if (this.naturalBreak) void this.swapAtBreak();
    else if (this.pending) void this.upgrade(this.pending);
  }

  private async seekOnTv(target: number, from: number): Promise<void> {
    const seq = ++this.seekSeq;
    this.seekTarget = target;
    const at = await this.landOn(this.variantId, target, from);
    if (seq !== this.seekSeq || this.destroyed) return;
    if (this.compat && this.stream) return this.loadCompat(this.stream, at, this.wanted).catch(() => this.ev.onError?.(this.active.error, this.variantId));
    this.active.currentTime = at;
    this.seekTarget = null;
  }

  /** The TV can only jump to keyframes: the best one for this skip (or `target` itself if we can't find out quickly). */
  private async landOn(variantId: string, target: number, from: number): Promise<number> {
    if (!this.opts.keyframes || target <= 0) return target;
    const k = await Promise.race([this.opts.keyframes(variantId, target).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), KEYFRAMES_WAIT_MS))]);
    // Just past it, so rounding can't drop to the keyframe before.
    return k ? landing(target, from, k) + 0.05 : target;
  }

  /** A better copy is ready. Never asks; picks the least visible way in. */
  async upgrade(up: UpgradeReady): Promise<void> {
    if (up.fromVariantId !== this.variantId || up.to.variantId === this.variantId) return;
    this.pending = up;
    if (this.rescans.to === up.to.variantId) this.rescans.askedAt = null; // answered
    this.ev.onDebug?.(`upgrade ${up.mode} → ${up.to.label}`);
    // Frame-exact handoffs need the element clock to be the film clock; compat
    // streams (either side) switch at the next pause or seek instead.
    if (up.mode === "natural-break" || this.compat || this.needsCompat(up.to)) {
      this.naturalBreak = up;
      return;
    }
    // The TV can't hold a second copy ready behind the film without pausing it.
    if (this.opts.tv && up.mode === "seamless") {
      this.naturalBreak = up;
      if (this.active.paused) void this.swapAtBreak();
      return;
    }
    if (this.busy) return;
    this.naturalBreak = null; // an earlier copy may have been waiting; this one switches by itself
    const gen = this.generation;
    for (;;) {
      const c = nextCut(up.cutsFrom, this.active.currentTime, up.mode === "seamless" ? LEAD_S : 5);
      if (c === null) {
        // No cut planned far enough ahead: fall back to the next natural break.
        this.naturalBreak = up;
        return;
      }
      try {
        const ok = up.mode === "seamless" ? await this.seamlessAt(up, c, gen) : await this.blackSegmentAt(up, c, gen);
        if (ok) return;
        if (gen !== this.generation) {
          // Skipped or reloaded meanwhile: plan again from there (seekTo couldn't, this was still busy).
          if (this.pending && !this.destroyed) void this.upgrade(this.pending);
          return;
        }
      } catch (err) {
        this.ev.onDebug?.(`handoff failed: ${(err as Error).message}`);
        this.resetStandby();
        this.rescans = { to: up.to.variantId, count: MAX_RESCANS, askedAt: null }; // more cuts wouldn't help
        this.naturalBreak = up;
        return;
      }
    }
  }

  /** Wait until the active element's media time reaches `t` (frame-accurate where supported). */
  private waitFor(t: number, gen: number): Promise<boolean> {
    const v = this.active;
    const rvfc = this.opts.tv ? undefined : (v as unknown as { requestVideoFrameCallback?: RVFC }).requestVideoFrameCallback?.bind(v);
    return new Promise((resolve) => {
      const check = (mt: number) => {
        if (gen !== this.generation || this.destroyed) return resolve(false);
        if (mt >= t) return resolve(true);
        if (v.paused && !v.seeking) {
          // Paused before the cut: keep waiting without spinning.
          setTimeout(() => (rvfc ? rvfc((_n, m) => check(m.mediaTime)) : check(v.currentTime)), 250);
          return;
        }
        if (rvfc) rvfc((_n, m) => check(m.mediaTime));
        else setTimeout(() => check(v.currentTime), 10);
      };
      check(v.currentTime);
    });
  }

  private async prepareStandby(up: UpgradeReady, toAt: number, gen = this.generation) {
    const s = this.standby;
    s.muted = true;
    s.volume = 0;
    if (s.getAttribute("src") !== up.to.url) {
      s.src = up.to.url;
      await once(s, "loadedmetadata", 60_000);
    }
    s.currentTime = Math.max(0, toAt);
    await once(s, "seeked");
    if (this.opts.tv) return; // nothing plays meanwhile on the TV: don't add to the wait
    // Let it buffer a few seconds before we commit.
    const t0 = performance.now();
    while (gen === this.generation && bufferedAhead(s) < 4 && performance.now() - t0 < 15_000) await new Promise((r) => setTimeout(r, 100));
  }

  private async seamlessAt(up: UpgradeReady, c: number, gen: number): Promise<boolean> {
    this.busy = true;
    try {
      const map = (t: number) => up.a * t + up.b;
      const prerollAt = c - PREROLL_S;
      await this.prepareStandby(up, map(prerollAt), gen);
      this.nextSub = this.subFor(up.to, up);
      this.applySubtitle(this.standby, this.nextSub, 0);
      if (gen !== this.generation || this.active.currentTime > prerollAt) return false; // too late for this cut
      if (!(await this.waitFor(prerollAt, gen))) return false;

      // Both decoders run for ~1 s; nudge the hidden one onto the active timeline.
      const a = this.active;
      const s = this.standby;
      s.currentTime = map(a.currentTime) + 0.02;
      await s.play();
      const fixDrift = () => {
        const err = s.currentTime - map(a.currentTime);
        if (Math.abs(err) > 0.3) s.currentTime = map(a.currentTime);
        else s.playbackRate = correctionRate(err);
      };
      const drift = setInterval(fixDrift, 50);
      const reached = await this.waitFor(c, gen);
      clearInterval(drift);
      if (!reached) {
        s.pause();
        return false;
      }
      // The cut: swap pictures, cross-fade audio over ~120 ms.
      const err = s.currentTime - map(a.currentTime);
      s.playbackRate = 1;
      this.show(s);
      this.hide(a);
      s.muted = false;
      const steps = 6;
      for (let i = 1; i <= steps; i++) {
        s.volume = i / steps;
        a.volume = 1 - i / steps;
        await new Promise((r) => setTimeout(r, 20));
      }
      this.finishSwitch(up, "seamless", Math.abs(err) * 1000, c);
      return true;
    } finally {
      this.busy = false;
    }
  }

  private async blackSegmentAt(up: UpgradeReady, c: number, gen: number): Promise<boolean> {
    if (!(await this.waitFor(c, gen))) return false;
    this.busy = true;
    try {
      const at = up.a * this.active.currentTime + up.b;
      const v = this.active;
      this.setSound(v, up.to);
      v.src = up.to.url;
      await once(v, "loadedmetadata");
      v.currentTime = at;
      await once(v, "seeked");
      await v.play();
      this.sub = this.subFor(up.to, up);
      this.applySubtitle(v, this.sub, 0);
      this.ev.onSubtitle?.(this.sub?.track ?? null);
      this.stream = up.to;
      this.pending = null;
      this.pickAudio();
      this.ev.onSwitched?.({ mode: "black-segment", fromVariantId: up.fromVariantId, toVariantId: up.to.variantId, gapMs: 0, droppedFrames: 0, atS: c }, up.to);
      return true;
    } finally {
      this.busy = false;
    }
  }

  /** Paused or seeked: the screen is static anyway, so switch now. TV skips pass where they're going (and from). */
  private async swapAtBreak(target?: number, cameFrom?: number) {
    const up = this.naturalBreak;
    if (!up || this.busy || up.fromVariantId !== this.variantId) return;
    this.busy = this.swapping = true;
    this.stopPick(); // it stays muted; if this fails, the choosing starts again
    const before = this.active;
    if (this.opts.tv) {
      this.dropSeek();
      this.swap = { play: !before.paused, seek: null };
    }
    try {
      const a = this.active;
      const wasPlaying = !a.paused;
      const from = target ?? this.now();
      let at = up.a * from + up.b;
      if (target !== undefined && cameFrom !== undefined && !this.needsCompat(up.to)) at = await this.landOn(up.to.variantId, at, up.a * cameFrom + up.b);
      if (this.needsCompat(up.to)) {
        this.sub = this.subFor(up.to, up);
        await this.loadCompat(up.to, at, wasPlaying);
        this.ev.onSubtitle?.(this.sub?.track ?? null);
        this.pending = null;
        this.naturalBreak = null;
        this.ev.onSwitched?.({ mode: "natural-break", fromVariantId: up.fromVariantId, toVariantId: up.to.variantId, gapMs: 0, droppedFrames: 0, atS: from }, up.to);
        return;
      }
      await this.prepareStandby(up, at);
      this.nextSub = this.subFor(up.to, up);
      this.applySubtitle(this.standby, this.nextSub, 0);
      const s = this.standby;
      this.setSound(s, up.to);
      this.show(s);
      this.hide(a);
      const play = this.swap?.play ?? wasPlaying;
      if (play) await s.play();
      this.naturalBreak = null;
      this.offset = 0;
      this.compat = false;
      this.dropHls();
      this.finishSwitch(up, "natural-break", 0, from);
      this.pickAudio();
      if (play !== wasPlaying) this.ev.onPlaying?.(play);
    } catch (err) {
      this.ev.onDebug?.(`natural-break swap failed: ${(err as Error).message}`);
      this.resetStandby();
      // The TV paused the film when the other copy started loading: carry on with it.
      // Play first, then do the skip (below): it ignores a jump while handing the video back.
      if (this.swap && !this.destroyed) {
        this.naturalBreak = this.pending = null; // don't interrupt again for a copy that won't load
        this.swap.seek ??= target ?? null;
        if (this.swap.play) await before.play().catch(() => this.ev.onPlaying?.(false));
      }
      // The film gave up the TV's player and got it back: its track may be the first one again.
      if (!this.destroyed && this.active === before) this.pickAudio();
    } finally {
      this.busy = this.swapping = false;
      const seek = this.swap?.seek ?? null;
      this.swap = null;
      if (seek !== null && !this.destroyed) this.seekTo(this.variantId === up.to.variantId ? up.a * seek + up.b : seek);
    }
  }

  private finishSwitch(up: UpgradeReady, mode: HandoffMode, gapMs: number, atS: number) {
    const old = this.active;
    this.ai = 1 - this.ai;
    const dropped = (this.active as HTMLVideoElement & { getVideoPlaybackQuality?: () => VideoPlaybackQuality }).getVideoPlaybackQuality?.().droppedVideoFrames ?? 0;
    old.pause();
    for (const t of Array.from(old.querySelectorAll("track"))) t.remove();
    old.removeAttribute("src");
    old.load();
    this.stream = up.to;
    this.loadKind = "direct";
    this.pending = null;
    this.naturalBreak = null;
    if (this.nextSub !== undefined) {
      this.sub = this.nextSub;
      this.nextSub = undefined;
      this.ev.onSubtitle?.(this.sub?.track ?? null);
    }
    const t = Array.from(this.active.textTracks).find((x) => x.mode === "hidden");
    this.ev.onCues?.(Array.from(t?.activeCues ?? []).map((c) => (c as VTTCue).text));
    this.trackFrames(this.active);
    this.ev.onSwitched?.({ mode, fromVariantId: up.fromVariantId, toVariantId: up.to.variantId, gapMs: Math.round(gapMs * 10) / 10, droppedFrames: dropped, atS }, up.to);
    this.ev.onAudioTrack?.(this.active.muted ? null : this.askedIndex); // muted: its track is still to be chosen
  }

  private resetStandby() {
    const s = this.standby;
    this.nextSub = undefined;
    for (const t of Array.from(s.querySelectorAll("track"))) t.remove();
    s.pause();
    s.playbackRate = 1;
    if (this.opts.tv && s.getAttribute("src")) {
      s.removeAttribute("src"); // or it keeps the TV's only video slot
      s.load();
    }
    this.hide(s);
  }

  destroy() {
    this.destroyed = true;
    this.stopPick();
    this.generation++;
    this.dropHls();
    for (const v of this.els) {
      v.pause();
      v.removeAttribute("src");
      v.load();
      v.remove();
    }
  }
}
