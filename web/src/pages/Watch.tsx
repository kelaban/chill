import type { AudioTrackDto, PlayStatus, StreamInfo, SubtitleTrack, UpgradeReady } from "@chill/shared";
import { pause as pauseNav, resume as resumeNav } from "@noriginmedia/norigin-spatial-navigation";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, fmtTime, img, progress, reachable, record, telemetry } from "../api";
import { FreezeWatch, JUMP_S, type FreezeVerdict } from "../player/freeze";
import { StallWatch, type Stall } from "../player/stalls";
import { Spinner } from "../components/ui";
import { useServerEvents } from "../events";
import { isBack, isWebOs, KEY } from "../keys";
import { audioIsSilent, needsCompat, picksAudio, switchesAudio } from "../player/codecs";
import { HandoffEngine, matchSub } from "../player/handoff";
import { subDetail, visibleSubs } from "../player/subtitleRows";
import { TrackMenu, type MenuRow } from "../player/TrackMenu";
import { THUMB_SCALE, Thumb } from "../player/trickplay";
import type { TrickplayManifest } from "@chill/shared";

const STEPS: { phase: PlayStatus["phase"][]; label: string }[] = [
  { phase: ["searching"], label: "Finding the best copy" },
  { phase: ["queued"], label: "Sending to put.io" },
  { phase: ["transferring"], label: "Downloading" },
  { phase: ["ready"], label: "Starting" },
];

export function Watch() {
  const id = Number(useParams().id);
  const [params] = useSearchParams();
  const fromStart = params.get("from") === "0";
  const nav = useNavigate();
  const title = useQuery({ queryKey: ["title", id], queryFn: () => api.title(id) });
  const [status, setStatus] = useState<PlayStatus | null>(null);

  // Press Play; then follow progress over SSE, with polling as a safety net.
  useEffect(() => {
    let alive = true;
    void api.play(id).then((s) => alive && setStatus(s));
    const t = setInterval(() => void api.playStatus(id).then((s) => alive && setStatus((cur) => (cur?.phase === "ready" ? cur : s))), 2000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [id]);
  useServerEvents((e) => {
    if (e.type === "play" && e.status.tmdbId === id && status?.phase !== "ready") {
      if (e.status.phase === "ready") void api.playStatus(id).then(setStatus); // re-fetch with our profile's resume point
      else setStatus(e.status);
    }
  });

  useEffect(() => {
    pauseNav();
    const onKey = (e: KeyboardEvent) => {
      if (isBack(e) && status?.phase !== "ready") {
        e.preventDefault();
        nav(-1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      resumeNav();
    };
  }, [nav, status?.phase]);

  if (status?.phase === "ready" && status.stream) {
    return (
      <Player
        tmdbId={id}
        title={title.data?.title ?? ""}
        subtitleLine={id < 0 ? (title.data?.tagline ?? null) : null}
        stream={status.stream}
        startAtS={fromStart ? 0 : status.stream.startAtS}
        onExit={() => nav(-1)}
        onNext={(next) => nav(`/watch/${next}`, { replace: true })}
      />
    );
  }

  const t = title.data;
  const stepIndex = Math.max(0, STEPS.findIndex((s) => status && s.phase.includes(status.phase)));
  const failed = status?.phase === "failed";
  return (
    <div className="relative flex h-screen items-center overflow-hidden bg-black" data-testid="preparing">
      {t?.backdropPath && <img src={img("w1280", t.backdropPath)} alt="" className="absolute inset-0 h-full w-full object-cover opacity-40" />}
      <div className="hero-scrim absolute inset-0" />
      <div className="relative px-24">
        <div className="mb-2 text-2xl text-white/60">{failed ? "Can't play this yet" : "Getting it ready"}</div>
        <h1 className="mb-10 text-7xl font-black">{t?.title ?? ""}</h1>
        {failed ? (
          <div className="max-w-[44rem] text-2xl text-yellow-300" data-testid="play-failed">
            {status?.message ?? "Something went wrong."} Press Back to choose something else.
          </div>
        ) : (
          <ol className="space-y-5">
            {STEPS.map((s, i) => (
              <li key={s.label} className={`flex items-center gap-5 text-3xl ${i < stepIndex ? "text-white/50" : i === stepIndex ? "font-semibold text-white" : "text-white/25"}`}>
                <span className="flex h-10 w-10 items-center justify-center">{i < stepIndex ? "✓" : i === stepIndex ? <Spinner className="h-8 w-8" /> : "•"}</span>
                <span>
                  {s.label}
                  {i === stepIndex && status?.phase === "transferring" && status.percent !== undefined && (
                    <span className="ml-4 font-normal text-white/70" data-testid="percent">
                      {status.percent}%{status.etaSeconds ? ` · about ${fmtTime(status.etaSeconds)} left` : ""}
                    </span>
                  )}
                  {i === stepIndex && status?.phase === "queued" && status.message && <span className="ml-4 text-xl font-normal text-yellow-300">{status.message}</span>}
                </span>
              </li>
            ))}
          </ol>
        )}
        {status?.releaseLabel && !failed && <div className="mt-10 text-xl text-white/50">{status.releaseLabel}</div>}
      </div>
    </div>
  );
}

type NextEp = { tmdbId: number; season: number; episode: number; name: string };

function Player({ tmdbId, title, subtitleLine, stream, startAtS, onExit, onNext }: { tmdbId: number; title: string; subtitleLine: string | null; stream: StreamInfo; startAtS: number; onExit: () => void; onNext: (tmdbId: number) => void }) {
  // Episodes: what plays next, prefetched halfway through; an "Up next" card at the end.
  const nextRef = useRef<NextEp | null>(null);
  const prefetched = useRef(false);
  const [upNext, setUpNext] = useState<{ ep: NextEp; left: number } | null>(null);
  const upNextRef = useRef(upNext);
  upNextRef.current = upNext;
  useEffect(() => {
    if (tmdbId < 0) void api.next(tmdbId).then((n) => (nextRef.current = n)).catch(() => {});
  }, [tmdbId]);
  useEffect(() => {
    if (!upNext) return;
    if (upNext.left <= 0) return onNext(upNext.ep.tmdbId);
    const t = setTimeout(() => setUpNext((u) => (u ? { ...u, left: u.left - 1 } : u)), 1000);
    return () => clearTimeout(t);
  }, [upNext, onNext]);
  const box = useRef<HTMLDivElement>(null);
  const engine = useRef<HandoffEngine | null>(null);
  const [pos, setPos] = useState(startAtS);
  const [dur, setDur] = useState(stream.durationS ?? 0);
  const [playing, setPlaying] = useState(false);
  const [osd, setOsd] = useState(true);
  const [label, setLabel] = useState(stream.label);
  // Scrub previews for the copy playing now (re-fetched after a switch; retried each minute until a home copy has them).
  const [variantId, setVariantId] = useState(stream.variantId);
  const thumbs = useQuery({
    queryKey: ["trickplay", variantId],
    queryFn: () => api.trickplay(variantId),
    refetchInterval: (q) => (q.state.data ? false : 60_000),
  });
  useServerEvents((ev) => {
    if (ev.type === "trickplay" && ev.tmdbId === tmdbId && !thumbs.data) void thumbs.refetch();
    // put.io can find subtitles well after the film starts: list them, and switch on
    // the default (e.g. English for a foreign film) unless the menu was already used.
    if (ev.type === "subtitles" && ev.tmdbId === tmdbId && ev.variantId === engine.current?.variantId)
      void api.playStatus(tmdbId).then((st) => {
        const s = st.stream;
        if (!s || s.variantId !== engine.current?.variantId) return;
        setSubs(s.subtitles ?? []);
        // The track on screen was just synced (its URL changes): reload it with the new timing.
        const cur = engine.current?.subtitle;
        const resynced = cur && s.subtitles?.find((x) => x.id === cur.id && x.url !== cur.url);
        // Or the list was made anew, and the same track has another id.
        const renewed = cur && !s.subtitles?.some((x) => x.id === cur.id) ? matchSub(cur, s.subtitles ?? []) : null;
        if (resynced ?? renewed) engine.current?.setSubtitle((resynced ?? renewed)!);
        const def = s.subtitles?.find((x) => x.id === s.subtitleId);
        if (def && !pickedSub.current && !engine.current?.subtitle) engine.current?.setSubtitle(def);
      });
  });
  /** The subtitle menu was used this session: don't override the choice. */
  const pickedSub = useRef(false);
  /** Remote scrubbing: Left/Right add up to a target, shown with its preview; the seek happens once, 0.7 s after the last press. */
  const [pending, setPending] = useState<number | null>(null);
  const pendingRef = useRef<{ t: number; presses: number; timer?: ReturnType<typeof setTimeout> } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  /** A better copy that can't switch in by itself: say so for 8 s, then only with the controls. */
  const [betterWaiting, setBetterWaiting] = useState(false);
  const [notice, setNotice] = useState<"off" | "announce" | "controls">("off");
  useEffect(() => {
    if (!betterWaiting) return;
    // Not at once: a failed automatic switch may be about to get another go.
    const show = setTimeout(() => setNotice("announce"), 3000);
    const settle = setTimeout(() => setNotice("controls"), 11_000);
    return () => {
      clearTimeout(show);
      clearTimeout(settle);
      setNotice("off");
    };
  }, [betterWaiting]);
  const osdTimer = useRef<ReturnType<typeof setTimeout>>();
  // Subtitles + audio
  const [subs, setSubs] = useState<SubtitleTrack[]>(stream.subtitles ?? []);
  const [curSub, setCurSub] = useState<SubtitleTrack | null>(null);
  const [cues, setCues] = useState<string[]>([]);
  const [audio, setAudio] = useState({ codec: stream.audioCodec, channels: stream.audioChannels });
  const [path, setPath] = useState<PlaybackPath>("direct");
  const [audioTracks, setAudioTracks] = useState<AudioTrackDto[]>(stream.audioTracks ?? []);
  /** The track that is really playing, by the player's word; `audioTracks` says which one should. */
  const [audioOn, setAudioOn] = useState<number | null>(null);
  const audioWanted = audioTracks.find((t) => t.current);
  /** Chosen, but not playing yet. put.io's own stream has a sound of its own. */
  const audioPending = !!audioWanted && audioOn !== audioWanted.index && path !== "hls" && !!engine.current?.current?.audioTracks?.length;
  const audioPicks = useRef(0);
  /** The menu that's open: `at` is the highlighted row, `all` unfolds the other versions. */
  const [menu, setMenu] = useState<{ kind: "audio" | "subtitles"; at: number; all: boolean } | null>(null);
  const { shown, hidden } = visibleSubs(subs, curSub?.id ?? null, menu?.all ?? false);
  const rows: MenuRow[] =
    menu?.kind === "audio"
      ? audioTracks.map((t) => ({ key: String(t.index), testId: `audio-option-${t.index}`, label: t.label, detail: describeAudio(t.codec, t.channels, "direct") + (audioPending && t.current ? (playing ? " · switching…" : " · when it plays on") : ""), current: t.index === audioOn, choose: () => void chooseAudio(t) }))
      : [
          { key: "off", testId: "subtitle-option-off", label: "Off", current: !curSub, choose: () => chooseSub(null) },
          ...shown.map((t) => ({ key: t.id, testId: `subtitle-option-${t.id}`, label: t.label, detail: subDetail(t), current: curSub?.id === t.id, choose: () => chooseSub(t) })),
          ...(hidden ? [{ key: "more", testId: "subtitle-more", label: `Other versions (${hidden})`, detail: "If these are out of step or incomplete", choose: () => setMenu((m) => m && { ...m, all: true }) }] : []),
        ];
  const menuRef = useRef({ menu, rows });
  menuRef.current = { menu, rows };
  const subHold = useRef<{ at: number; presses: number; timer?: ReturnType<typeof setTimeout> }>({ at: 0, presses: 0 });

  const report = useCallback(
    (event: "heartbeat" | "pause" | "seek" | "stop" | "end") => {
      const e = engine.current;
      if (!e?.variantId) return;
      void progress({ tmdbId, variantId: e.variantId, positionS: e.now(), durationS: e.duration(), event });
    },
    [tmdbId],
  );

  /** Play or pause because someone asked, and note what asked: a key, or a click. */
  const press = useCallback(
    (act: "toggle" | "play" | "pause", by: string) => {
      const e = engine.current;
      if (!e) return;
      const { trail: _trail, ...was } = e.snapshot();
      e[act]();
      void record({ kind: e.wantsPlay ? "resume" : "pause", tmdbId, by, ...was });
    },
    [tmdbId],
  );

  const poke = useCallback(() => {
    setOsd(true);
    if (osdTimer.current) clearTimeout(osdTimer.current);
    osdTimer.current = setTimeout(() => setOsd(false), 4000);
  }, []);

  useEffect(() => {
    const e = new HandoffEngine(box.current!, {
      onTime: (p, d) => {
        setPos(p);
        if (d) setDur(d);
        const n = nextRef.current;
        if (n && !prefetched.current && d && p / d > 0.5) {
          prefetched.current = true;
          void api.prefetch(n.tmdbId).catch(() => {});
        }
      },
      onPlaying: (p) => {
        setPlaying(p);
        if (!p) report("pause");
      },
      onEnded: () => {
        report("end");
        const n = nextRef.current;
        if (n) setUpNext({ ep: n, left: 5 });
        else onExit();
      },
      onSubtitle: (t) => setCurSub(t),
      onCues: (c) => setCues(c),
      onNeedCuts: (up, positionS) =>
        void api.refreshUpgrade(tmdbId, { fromVariantId: up.fromVariantId, toVariantId: up.to.variantId, positionS }).catch(() => undefined), // unanswered: the engine gives up on it
      onWaiting: (up) => setBetterWaiting(!!up?.better),
      onSwitched: (r, to) => {
        setLabel(to.label);
        setVariantId(to.variantId);
        setSubs(to.subtitles ?? []);
        setAudio({ codec: to.audioCodec, channels: to.audioChannels });
        setAudioTracks(to.audioTracks ?? []);
        setPath(engine.current?.isCompat ? "compat" : "direct");
        report("heartbeat");
        void telemetry({ kind: "handoff", tmdbId, ...r });
        (window as unknown as { __chillHandoff?: unknown[] }).__chillHandoff?.push(r);
      },
      onError: async () => {
        const e = engine.current;
        if (!e || handling) return; // a restart is under way (or waiting for the server): it deals with this
        // The server went away: nothing is wrong with the copy, so wait and pick up where it stopped.
        handling = true;
        try {
          if (!(await reachable())) {
            void record({ kind: "freeze", tmdbId, step: 1, stuckMs: 0, serverReachable: false, ...e.snapshot() });
            if (!(await serverBack()) || (await restart(1))) return;
          }
        } finally {
          handling = false;
        }
        if (engine.current !== e) return;
        // 1) The server's compat remux (same copy, AAC audio, MP4) — instant.
        if (!e.isCompat) {
          setNote(null);
          await e.switchToCompat().catch(() => undefined);
          if (e.isCompat) return setPath("compat");
        }
        // 2) Last resort: put.io's own HLS conversion, retried while busy or converting.
        await hlsFallback();
      },
      onEndedEarly: (at) => {
        const v = watch.endedEarly(performance.now(), at);
        if (v && !handling) void onFreeze(v);
      },
      onAudioTrack: (index) => setAudioOn(index),
      onAudioPick: (r) => {
        setPath(engine.current?.isCompat ? "compat" : "direct");
        void record({ kind: "audio-pick", tmdbId, ...r });
      },
      onSelfPaused: () => void record({ kind: "self-paused", tmdbId, ...engine.current?.snapshot() }),
      onDebug: (m) => console.debug("[handoff]", m),
    }, { needsCompat, picksAudio, switchesAudio, tv: isWebOs(), keyframes: api.keyframes });
    engine.current = e;
    (window as unknown as { __chillEngine?: HandoffEngine }).__chillEngine = e;
    (window as unknown as { __chillHandoff?: unknown[] }).__chillHandoff ??= [];
    const hlsFallback = async () => {
      const at = engine.current?.now() ?? startAtS;
      for (let attempt = 0; attempt < 12 && engine.current; attempt++) {
        const fb = await api.fallback(engine.current.variantId).catch(() => null);
        if (fb?.state === "ready" && fb.url) {
          setNote(null);
          await engine.current?.attachHls(fb.url, at);
          setPath("hls");
          return;
        }
        if (fb?.state !== "pending" && fb?.state !== "busy") break;
        setNote(fb.state === "pending" ? "put.io is preparing a version this device can play…" : "Waiting for put.io…");
        await new Promise((r) => setTimeout(r, Math.min(60_000, 10_000 * (attempt + 1))));
      }
      setNote("This file can't be played on this device.");
    };
    // Safety net: picture decoding but no sound (a codec canPlayType didn't
    // warn about) → same copy, same moment, via the compat remux.
    const silenceCheck = setInterval(() => {
      const cur = engine.current;
      if (!cur || cur.isCompat || cur.pickingAudio || cur.active.paused || cur.active.currentTime < 3) return;
      clearInterval(silenceCheck); // judge once, after 3 s of real playback
      if (audioIsSilent(cur.active)) {
        console.debug("[handoff] no audio decoded: switching to compat stream");
        void cur.switchToCompat().then(() => setPath("compat"));
      }
    }, 1000);
    // The film stopped by itself: record what the player was doing, then get it going again.
    const watch = new FreezeWatch();
    void record({}); // anything left from last time
    let handling = false;
    let noted = false; // a freeze message is up: clear it once the film moves
    /** False if the viewer left meanwhile. */
    const serverBack = async (): Promise<boolean> => {
      noted = true;
      setNote("Can't reach the home server. Playback continues when it's back.");
      while (engine.current === e && !(await reachable())) await new Promise((r) => setTimeout(r, 3000));
      return engine.current === e;
    };
    /** True when there's nothing more to do: it loaded, or the viewer left. */
    const restart = async (step: 1 | 2 | 3): Promise<boolean> => {
      const ok = await e.recover(step).then(() => true, () => false);
      if (engine.current !== e) return true;
      if (ok) setPath(e.isCompat ? "compat" : "direct");
      if (ok && !e.wantsPlay) setNote(null); // paused meanwhile: nothing will move to clear it
      return ok;
    };
    const onFreeze = async (first: FreezeVerdict) => {
      handling = noted = true;
      try {
        for (let v: FreezeVerdict | null = first; v?.type === "froze" && engine.current === e; ) {
          const snap = e.snapshot();
          const up = await reachable();
          void record({ kind: "freeze", tmdbId, step: v.step, stuckMs: v.stuckMs, serverReachable: up, ...snap });
          if (engine.current !== e || !e.wantsPlay || Math.abs(snap.positionS - e.now()) > 0.5) return; // left, paused, or moving again
          if (!up) {
            watch.outage();
            if (!(await serverBack()) || (await restart(1))) return;
            v = watch.endedEarly(performance.now(), e.now()); // back, but still not playing: take the usual steps
            continue;
          }
          if (v.step === 4) return setNote("The film keeps stopping here. Try skipping ahead.");
          setNote(v.step === 3 ? `This part won't play. Skipping ${JUMP_S} seconds…` : "Playback stopped. Restarting…");
          if (await restart(v.step)) return;
          v = watch.failed(performance.now());
        }
      } finally {
        handling = false;
      }
    };
    const stalls = new StallWatch();
    const recordStall = (s: Stall | null) => s && void record({ kind: "stall", tmdbId, ...e.snapshot(), ...s });
    const freezeTimer = setInterval(() => {
      const sample = { nowMs: performance.now(), positionS: e.now(), bufferedEndS: e.bufferedEndS, shouldMove: e.shouldMove };
      recordStall(stalls.tick(sample)); // every stop, also the ones too short to act on
      if (handling) return;
      const v = watch.tick(sample);
      if (v?.type === "froze") void onFreeze(v);
      else if (v?.type === "recovered") void record({ kind: "freeze-recovered", tmdbId, variantId: e.variantId, step: v.step, afterMs: v.afterMs, positionS: e.now() });
      if (noted && watch.isMoving) (noted = false), setNote(null);
    }, 500);
    void e.load(stream, startAtS).then(async () => {
      poke();
      report("heartbeat");
      e.setSubtitle(stream.subtitles?.find((t) => t.id === stream.subtitleId) ?? null);
      const p: PlaybackPath = e.isCompat ? "compat" : "direct";
      setPath(p);
      void telemetry({ kind: "playback", tmdbId, variantId: stream.variantId, path: p, audioCodec: stream.audioCodec, audioChannels: stream.audioChannels, subtitle: stream.subtitleId ? "on" : "off" });
      const up = await api.upgrade(tmdbId, e.variantId).catch(() => null);
      if (up) void e.upgrade(up);
    });
    const hb = setInterval(() => report("heartbeat"), 10_000);
    return () => {
      clearInterval(hb);
      clearInterval(silenceCheck);
      clearInterval(freezeTimer);
      recordStall(stalls.close(performance.now()));
      report("stop");
      e.destroy();
      engine.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useServerEvents((ev) => {
    if (ev.type === "upgrade" && ev.upgrade.tmdbId === tmdbId && engine.current) void engine.current.upgrade(ev.upgrade as UpgradeReady);
  });

  useEffect(() => {
    const onKey = (k: KeyboardEvent) => {
      const e = engine.current;
      if (!e) return;
      poke();
      const key = `key ${k.key} (${k.keyCode})${k.repeat ? " held" : ""}`;
      const un = upNextRef.current;
      if (un) {
        // "Up next" card: OK plays it now, Back leaves.
        if (k.key === "Enter" || k.key === " ") onNext(un.ep.tmdbId);
        else if (isBack(k)) onExit();
        else return;
        k.preventDefault();
        return;
      }
      const { menu: m, rows } = menuRef.current;
      if (m) {
        // Up/Down to move, OK to choose, Back to close; Left/Right shift the subtitles' timing.
        const n = Math.max(1, rows.length);
        if (k.key === "ArrowDown") setMenu({ ...m, at: (m.at + 1) % n });
        else if (k.key === "ArrowUp") setMenu({ ...m, at: (m.at - 1 + n) % n });
        else if (k.key === "Enter" || k.key === " ") rows[m.at]?.choose();
        else if (k.key === "ArrowLeft") m.kind === "subtitles" && moveSub(-1);
        else if (k.key === "ArrowRight") m.kind === "subtitles" && moveSub(1);
        else if (isBack(k)) setMenu(null);
        else return;
        k.preventDefault();
        return;
      }
      if (k.key === "ArrowDown") openMenu.current("subtitles");
      else if (k.key === "ArrowUp") openMenu.current("audio");
      else if (pendingRef.current && isBack(k)) cancelScrub();
      else if (pendingRef.current && (k.key === "Enter" || k.key === " ")) commitScrub();
      else if (isBack(k) || k.keyCode === KEY.STOP) {
        k.preventDefault();
        onExit();
      } else if (k.key === "Enter" || k.key === " " || k.keyCode === KEY.PLAY_PAUSE) press("toggle", key);
      else if (k.keyCode === KEY.PLAY) press("play", key);
      else if (k.keyCode === KEY.PAUSE) press("pause", key);
      else if (k.key === "ArrowRight") nudge(1, 10);
      else if (k.key === "ArrowLeft") nudge(-1, 10);
      else if (k.keyCode === KEY.FF) nudge(1, 60);
      else if (k.keyCode === KEY.RW) nudge(-1, 60);
      else return;
      k.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onExit, poke, press, report]);

  /** One remote press while scrubbing: steps grow when held (10 s, then 30 s, then 60 s). */
  function nudge(dir: 1 | -1, base: number) {
    const e = engine.current;
    if (!e) return;
    const p = pendingRef.current ?? { t: e.now(), presses: 0 };
    p.presses++;
    const step = base >= 60 ? base : p.presses > 15 ? 60 : p.presses > 5 ? 30 : base;
    const d = e.duration() || dur;
    p.t = Math.min(Math.max(0, p.t + dir * step), d ? Math.max(0, d - 1) : Infinity);
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(commitScrub, 700);
    pendingRef.current = p;
    setPending(p.t);
  }
  function commitScrub() {
    const p = pendingRef.current;
    if (!p) return;
    if (p.timer) clearTimeout(p.timer);
    pendingRef.current = null;
    setPending(null);
    engine.current?.seekTo(p.t);
    setPos(p.t);
    report("seek");
  }
  function cancelScrub() {
    const p = pendingRef.current;
    if (p?.timer) clearTimeout(p.timer);
    pendingRef.current = null;
    setPending(null);
  }

  /** Opens on what's playing now. */
  const openMenu = useRef<(kind: "audio" | "subtitles") => void>(() => {});
  openMenu.current = (kind) => {
    const { shown } = visibleSubs(subs, curSub?.id ?? null, false);
    const at = kind === "audio" ? audioTracks.findIndex((t) => t.current) : curSub ? shown.findIndex((t) => t.id === curSub.id) + 1 : 0;
    setMenu({ kind, at: Math.max(0, at), all: false });
    // The tracks may have been measured since the film started.
    if (kind === "audio" && !audioTracks.length)
      void api.streamInfo(variantId).then((s) => {
        if (s.variantId !== engine.current?.variantId) return;
        setAudioTracks(s.audioTracks);
        engine.current.learnTracks(s);
      }, () => {});
  };

  /** Play this audio track, here and from now on. The newest choice wins. */
  async function chooseAudio(t: AudioTrackDto) {
    setMenu(null);
    const e = engine.current;
    if (!e || (t.current && t.index === audioOn && !e.gaveUpOnTracks)) return;
    const n = ++audioPicks.current;
    const current = () => n === audioPicks.current && engine.current === e;
    const slow = setTimeout(() => current() && setNote("Switching audio…"), 400);
    try {
      let to = await api.setAudio(tmdbId, e.variantId, t.index);
      for (let tries = 0; current(); tries++) {
        setAudioTracks(to.audioTracks);
        setAudio({ codec: to.audioCodec, channels: to.audioChannels });
        if ((await e.changeAudio(to)) || tries === 3) break;
        if (current()) to = await api.streamInfo(e.variantId); // another copy took over meanwhile
      }
      if (!current()) return;
      setPath(e.isCompat ? "compat" : "direct");
      const up = await api.upgrade(tmdbId, e.variantId).catch(() => null);
      if (up && current()) void e.upgrade(up);
    } catch {
      clearTimeout(slow);
      if (!current()) return;
      setNote("Couldn't switch the audio.");
      await new Promise((r) => setTimeout(r, 3000));
    } finally {
      clearTimeout(slow);
      if (current()) setNote(null);
    }
  }

  /** Show this subtitle (null = off), and remember it for this title. */
  function chooseSub(t: SubtitleTrack | null) {
    pickedSub.current = true;
    engine.current?.setSubtitle(t);
    setMenu(null);
    void api.setSubtitle(tmdbId, t ? { language: t.language, forced: t.forced, sdh: t.sdh, name: t.name } : { language: null }).catch(() => {});
  }

  /** Subtitles earlier (-1) or later (1): 0.2 s a press, faster while held. Saved for this copy once the presses stop. */
  function moveSub(dir: 1 | -1) {
    const e = engine.current;
    if (!e?.subtitle) return;
    const h = subHold.current;
    const now = performance.now();
    h.presses = now - h.at < 250 ? h.presses + 1 : 1;
    h.at = now;
    e.nudgeSubtitle(dir * (h.presses > 20 ? 5 : h.presses > 5 ? 1 : 0.2));
    const { id, nudgeS } = e.subtitle;
    setSubs((all) => all.map((t) => (t.id === id ? { ...t, nudgeS } : t)));
    clearTimeout(h.timer);
    h.timer = setTimeout(() => {
      void api.nudgeSubtitle(id, nudgeS).then((r) => e.nudged(r.ids, nudgeS), () => {});
    }, 500);
  }

  return (
    <div className="fixed inset-0 bg-black" onMouseMove={poke} onClick={() => press("toggle", "click")} data-testid="player">
      <div ref={box} className="absolute inset-0" />
      <div data-testid="osd" className={`pointer-events-none absolute inset-0 z-10 transition-opacity duration-300 ${osd || !playing ? "opacity-100" : "opacity-0"}`}>
        <div className="absolute inset-x-0 top-0 bg-gradient-to-b from-black/80 to-transparent px-16 pb-16 pt-10">
          <div className="text-4xl font-bold">{title}</div>
          {subtitleLine && <div className="mt-1 text-2xl text-white/80">{subtitleLine}</div>}
          <div className="mt-2 text-xl text-white/60" data-testid="quality-label">
            {label}
          </div>
          <div className="mt-1 text-lg text-white/50" data-testid="audio-label">
            {describeAudio(audio.codec, audio.channels, path)}
          </div>
        </div>
        <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 to-transparent px-16 pb-12 pt-24">
          <div className="mb-3 flex justify-between text-xl text-white/80">
            <span data-testid="position">{fmtTime(pos)}</span>
            <span>-{fmtTime(Math.max(0, dur - pos))}</span>
          </div>
          <Scrubber
            pos={pos}
            dur={dur}
            pending={pending}
            thumbs={thumbs.data ?? null}
            active={osd || !playing}
            onActivity={poke}
            onSeek={(t) => {
              engine.current?.seekTo(t);
              setPos(t);
              report("seek");
            }}
          />
          <div className="mt-5 flex gap-8 text-xl text-white/70">
            {(["audio", "subtitles"] as const).map((kind) => (
              <button
                key={kind}
                data-testid={kind === "audio" ? "audio-button" : "subtitle-label"}
                className={osd || !playing ? "pointer-events-auto hover:text-white" : ""}
                tabIndex={-1}
                onClick={(ev) => {
                  ev.stopPropagation();
                  ev.currentTarget.blur(); // or OK would press it again
                  if (menu?.kind === kind) setMenu(null);
                  else openMenu.current(kind);
                }}
              >
                {kind === "audio" ? `Audio: ${audioPending ? `${audioWanted.label}…` : (audioTracks.find((t) => t.index === audioOn)?.label ?? "Default")}` : `Subtitles: ${curSub ? curSub.label : "Off"}`}
              </button>
            ))}
            <span className="hidden text-white/40 lg:inline">↑ audio · ↓ subtitles · OK pause · Back exit</span>
          </div>
        </div>
      </div>
      {notice !== "off" && (
        <div
          data-testid="better-waiting"
          className={`pointer-events-none absolute right-4 top-2 z-20 rounded-lg bg-black/70 px-3 py-1 text-sm text-white/90 transition-opacity duration-300 lg:right-16 lg:top-10 lg:px-6 lg:py-3 lg:text-2xl ${playing && (osd || notice === "announce") ? "opacity-100" : "opacity-0"}`}
        >
          Higher quality version available · Pause to switch
        </div>
      )}
      {cues.length > 0 && (
        <div
          data-testid="subtitle-text"
          className={`pointer-events-none absolute inset-x-0 z-20 flex flex-col items-center gap-1 px-[10%] text-center transition-[bottom] duration-300 ${osd || !playing || menu !== null ? "bottom-[22%]" : "bottom-[7%]"}`}
        >
          {cues.map((c, i) => (
            <div
              key={i}
              className="whitespace-pre-line rounded-md bg-black/60 px-4 py-1 text-[2.6rem] font-medium leading-tight text-white"
              style={{ textShadow: "0 0 0.35rem rgba(0,0,0,0.9)" }}
              dangerouslySetInnerHTML={{ __html: cueHtml(c) }}
            />
          ))}
        </div>
      )}
      {upNext && (
        <div className="absolute bottom-24 right-16 z-30 w-[32rem] rounded-xl bg-black/85 p-6" data-testid="up-next" onClick={(ev) => ev.stopPropagation()}>
          <div className="text-lg uppercase tracking-wider text-white/50">Up next</div>
          <div className="mt-1 text-3xl font-bold">
            S{upNext.ep.season} E{upNext.ep.episode}
            {upNext.ep.name ? ` · ${upNext.ep.name}` : ""}
          </div>
          <div className="mt-4 h-1.5 overflow-hidden rounded-full bg-white/20">
            <div className="h-full bg-white transition-[width] duration-1000 ease-linear" style={{ width: `${((5 - upNext.left) / 5) * 100}%` }} />
          </div>
          <div className="mt-4 flex gap-4 text-xl">
            <button className="rounded-md bg-white px-6 py-2 font-semibold text-black" onClick={() => onNext(upNext.ep.tmdbId)}>
              Play now · {upNext.left}
            </button>
            <button className="rounded-md bg-white/20 px-6 py-2" onClick={onExit}>
              Back
            </button>
          </div>
        </div>
      )}
      {menu && (
        <TrackMenu
          title={menu.kind === "audio" ? "Audio" : "Subtitles"}
          testId={menu.kind === "audio" ? "audio-menu" : "subtitle-menu"}
          rows={rows}
          at={menu.at}
          onHover={(at) => setMenu((m) => m && { ...m, at })}
          empty={menu.kind === "audio" ? (audioTracks.length ? null : "This copy's audio tracks aren't known yet.") : subs.length ? null : "No subtitles found for this copy."}
        >
          {menu.kind === "subtitles" && curSub && (
            <div className="mt-1 flex items-center justify-between border-t border-white/15 px-2 pt-2 text-base lg:mt-3 lg:pt-3 lg:text-xl">
              <button className="rounded-lg bg-white/15 px-3 py-1 lg:px-4 lg:py-2" onClick={() => moveSub(-1)} data-testid="subtitle-earlier">
                ‹ Earlier
              </button>
              <span data-testid="subtitle-nudge" className="text-white/70">
                {curSub.nudgeS ? `${curSub.nudgeS > 0 ? "+" : "−"}${Math.abs(curSub.nudgeS).toFixed(1)} s` : "In time"}
              </span>
              <button className="rounded-lg bg-white/15 px-3 py-1 lg:px-4 lg:py-2" onClick={() => moveSub(1)} data-testid="subtitle-later">
                Later ›
              </button>
            </div>
          )}
        </TrackMenu>
      )}
      {note && <div className="absolute left-1/2 top-1/2 z-20 -translate-x-1/2 -translate-y-1/2 rounded-lg bg-black/80 px-8 py-5 text-2xl">{note}</div>}
    </div>
  );
}

type PlaybackPath = "direct" | "compat" | "hls";

const CODEC_NAMES: Record<string, string> = {
  eac3: "Dolby Digital Plus", ac3: "Dolby Digital", truehd: "Dolby TrueHD", dts: "DTS", aac: "AAC", opus: "Opus", flac: "FLAC", mp3: "MP3",
};

/** "Dolby Digital Plus 5.1", or what the converted streams deliver. */
export function describeAudio(codec: string | null, channels: number | null, path: PlaybackPath): string {
  if (path === "compat" && isWebOs()) return "Dolby Digital Plus · converted for this TV";
  if (path === "compat") return "Stereo · converted for this device";
  if (path === "hls") return "Stereo · put.io stream";
  const name = codec ? (CODEC_NAMES[codec] ?? codec.toUpperCase()) : "Audio";
  const layout = channels === 8 ? "7.1" : channels === 6 ? "5.1" : channels === 2 ? "Stereo" : channels === 1 ? "Mono" : channels ? `${channels} ch` : "";
  return [name, layout].filter(Boolean).join(" ");
}

/** Cue text → safe HTML: escape everything, then re-allow only <i>, <b>, <u>. */
export function cueHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/&lt;(\/?)(i|b|u)&gt;/g, "<$1$2>");
}

/**
 * The progress bar, as a pointer target (mouse, Magic Remote): click to jump,
 * drag to scrub with a time preview. Inert while the controls are hidden so a
 * stray click on the picture never seeks.
 */
function Scrubber({
  pos, dur, pending, thumbs, active, onSeek, onActivity,
}: { pos: number; dur: number; pending: number | null; thumbs: TrickplayManifest | null; active: boolean; onSeek: (t: number) => void; onActivity: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const frac = (clientX: number) => {
    const r = ref.current?.getBoundingClientRect();
    return r && r.width > 0 ? Math.min(1, Math.max(0, (clientX - r.left) / r.width)) : 0;
  };
  const remote = pending !== null && dur ? pending / dur : null;
  const shown = drag ?? remote ?? (dur ? pos / dur : 0);
  const tip = drag ?? remote ?? hover;
  return (
    <div
      ref={ref}
      data-testid="scrubber"
      role="slider"
      aria-label="Seek"
      aria-valuemin={0}
      aria-valuemax={Math.round(dur)}
      aria-valuenow={Math.round(pos)}
      className={`group relative -my-4 py-4 ${active ? "pointer-events-auto cursor-pointer" : "pointer-events-none"}`}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        if (!dur) return;
        e.stopPropagation();
        (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
        setDrag(frac(e.clientX));
        onActivity();
      }}
      onPointerMove={(e) => {
        setHover(frac(e.clientX));
        if (drag !== null) setDrag(frac(e.clientX));
        onActivity();
      }}
      onPointerUp={(e) => {
        if (drag === null) return;
        e.stopPropagation();
        onSeek(frac(e.clientX) * dur);
        setDrag(null);
      }}
      onPointerCancel={() => setDrag(null)}
      onPointerLeave={() => setHover(null)}
    >
      <div className={`relative overflow-visible rounded-full bg-white/25 transition-[height] ${tip !== null ? "h-3" : "h-2"}`}>
        <div className="h-full rounded-full bg-accent" style={{ width: `${shown * 100}%` }} />
        <div
          className={`absolute top-1/2 h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent shadow-lg transition-opacity ${tip !== null ? "opacity-100" : "opacity-0"}`}
          style={{ left: `${shown * 100}%` }}
        />
      </div>
      {tip !== null && dur > 0 && (
        // The preview stays inside the bar's width at the ends.
        <div
          className="pointer-events-none absolute bottom-full mb-3 flex -translate-x-1/2 flex-col items-center gap-2"
          style={{ left: thumbs ? `clamp(${(thumbs.width * THUMB_SCALE) / 2}px, ${tip * 100}%, calc(100% - ${(thumbs.width * THUMB_SCALE) / 2}px))` : `${tip * 100}%` }}
        >
          {thumbs && <Thumb m={thumbs} t={tip * dur} />}
          <div className="rounded bg-black/85 px-3 py-1 text-xl tabular-nums" data-testid="scrub-time">
            {fmtTime(tip * dur)}
          </div>
        </div>
      )}
    </div>
  );
}
