import type { PlayStatus, StreamInfo } from "@chill/shared";
import type { PutioFile } from "../adapters/types.js";
import { newId, putioFolder, type Ctx } from "../context.js";
import { compareCopies, mapPosition, selectVariant, type PlayableVariant } from "../domain/playback.js";
import { isUpscaled, needsUpgrade, planUpgradeRace, type Scored } from "../domain/ranker.js";
import { factsOf, releaseLabel, type Release } from "../domain/release.js";
import { releaseService } from "../domain/services.js";
import { PermanentError } from "../jobs.js";
import { log } from "../log.js";
import { audioPlan, audioTracks, saveProbe } from "./audio.js";
import { ensureTitle, watchState } from "./catalog.js";
import { deviceCaps, qualityProfile, ranking, releaseById, searchReleases } from "./releases.js";
import { defaultSubtitle, discover as discoverSubtitles, subtitlesNeedCheck, tracksFor } from "./subtitles.js";
import { admitAndMakeRoom, clearLocalCache, isPlaying, publishStorage, variant, variantsFor, type VariantRow } from "./storage.js";

export interface AcqRow {
  id: number;
  tmdb_id: number;
  tier: "instant" | "target";
  release_id: string | null;
  state: "searching" | "queued" | "transferring" | "ready" | "failed" | "cancelled";
  putio_transfer_id: number | null;
  putio_file_id: number | null;
  percent: number | null;
  eta_s: number | null;
  message: string | null;
  races: number | null;
  attempts: number;
  /** When `percent` last went up. */
  progress_at?: number | null;
  created_at: number;
  updated_at: number;
}

const ACTIVE = "('searching','queued','transferring')";
const MAX_CANDIDATES = 3;
/** How many releases an upgrade may try per film per day. */
const MAX_UPGRADE_TRIES = 5;
/** A failed release may be tried again after this. */
const FAILED_FOR_MS = 24 * 3_600_000;
/** An upgrade that hasn't started, or hasn't moved 1 %, for this long gives way to the next release, if there is one. */
export const UPGRADE_STALL_MS = { notStarted: 15 * 60_000, moving: 45 * 60_000 };
/** An upgrade put.io expects within this isn't raced: the better copy is worth the wait. */
const UPGRADE_SOON_S = 10 * 60;
/** Older than this, a search's `https` download links may have died: search again first. */
const LINKS_FRESH_MS = 10 * 60_000;

const acq = (ctx: Ctx, id: number) => ctx.db.prepare("SELECT * FROM acquisitions WHERE id = ?").get(id) as AcqRow | undefined;

function update(ctx: Ctx, id: number, f: Partial<Omit<AcqRow, "id">>) {
  const keys = Object.keys(f);
  if (!keys.length) return;
  ctx.db.prepare(`UPDATE acquisitions SET ${keys.map((k) => `${k} = @${k}`).join(", ")}, updated_at = @__now WHERE id = @__id`).run({ ...f, __now: ctx.clock.now(), __id: id });
}

function create(ctx: Ctx, tmdbId: number, tier: "instant" | "target", state: AcqRow["state"], extra: Partial<AcqRow> = {}): number {
  const now = ctx.clock.now();
  const r = ctx.db
    .prepare("INSERT INTO acquisitions (tmdb_id, tier, state, release_id, races, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(tmdbId, tier, state, extra.release_id ?? null, extra.races ?? null, now, now);
  return Number(r.lastInsertRowid);
}

const toPlayable = (v: VariantRow): PlayableVariant => ({
  id: v.id, tier: v.location, quality: v.quality, resolution: v.resolution, dynamicRange: v.dynamic_range,
  durationS: v.duration_s, ready: !!v.ready, superseded: !!v.superseded_by,
});

export function streamInfo(ctx: Ctx, v: VariantRow, profileId: number): StreamInfo {
  // Copies from before subtitles existed (or whose check failed) get looked at in the background.
  if (subtitlesNeedCheck(ctx, v.id)) ctx.jobs.enqueue("subtitles.discover", { variantId: v.id }, { dedupeKey: `subs:${v.id}` });
  const audio = audioPlan(ctx, v);
  const ws = watchState(ctx, profileId, v.tmdb_id);
  let startAtS = 0;
  if (ws && !ws.watched && ws.position_s > 30) {
    const from = ws.last_variant_id ? variant(ctx, ws.last_variant_id) : undefined;
    const al = from && from.id !== v.id
      ? (ctx.db.prepare("SELECT a, b FROM variant_alignments WHERE from_id = ? AND to_id = ? AND aligned = 1").get(from.id, v.id) as { a: number; b: number } | undefined)
      : from?.id === v.id ? { a: 1, b: 0 } : undefined;
    startAtS = mapPosition(ws.position_s, from ? { durationS: from.duration_s } : { durationS: ws.duration_s }, { durationS: v.duration_s }, al ?? null);
  }
  return {
    variantId: v.id,
    url: `/api/stream/${v.id}`,
    kind: "file",
    label: `${v.label}${v.location === "local" ? " · Home" : " · put.io"}`,
    dynamicRange: v.dynamic_range,
    startAtS,
    durationS: v.duration_s,
    audioCodec: normalizeCodec(audio.track?.codec ?? v.audio_codec),
    videoCodec: normalizeCodec(v.video_codec),
    container: normalizeContainer(v.container),
    needsAudioPick: audio.reorder,
    audioTracks: audioTracks(v, audio),
    audioChannels: audio.track ? audio.track.channels : v.probe_json ? ((JSON.parse(v.probe_json) as { audioChannels?: number | null }).audioChannels ?? null) : null,
    subtitles: tracksFor(ctx, v.id),
    subtitleId: defaultSubtitle(ctx, profileId, v),
  };
}

/** ffprobe and release-fact codec names → one vocabulary the player checks with canPlayType. */
export function normalizeCodec(c: string | null): string | null {
  if (!c) return null;
  const s = c.toLowerCase();
  if (s === "unknown" || s === "other") return null;
  if (s === "h265" || s === "hevc") return "hevc";
  if (s === "h264" || s === "avc" || s === "avc1") return "h264";
  if (s.startsWith("dts")) return "dts";
  return s; // aac, ac3, eac3, truehd, opus, mp3, flac, av1, vp9 …
}

export function normalizeContainer(c: string | null): string | null {
  if (!c) return null;
  const s = c.toLowerCase();
  if (s.includes("matroska") || s.includes("mkv") || s.includes("webm")) return "mkv";
  if (s.includes("mp4") || s.includes("mov")) return "mp4";
  return s.split(",")[0] ?? null;
}

function bestVariant(ctx: Ctx, tmdbId: number): VariantRow | null {
  const vs = variantsFor(ctx, tmdbId);
  const pick = selectVariant(vs.map(toPlayable));
  return pick ? (vs.find((v) => v.id === pick.id) ?? null) : null;
}

export function playStatus(ctx: Ctx, tmdbId: number, profileId: number): PlayStatus {
  const best = bestVariant(ctx, tmdbId);
  if (best) return { tmdbId, phase: "ready", stream: streamInfo(ctx, best, profileId), releaseLabel: best.label };
  const a = ctx.db
    .prepare(`SELECT * FROM acquisitions WHERE tmdb_id = ? AND tier = 'instant' ORDER BY (state IN ${ACTIVE}) DESC, (races IS NULL) DESC, id DESC LIMIT 1`)
    .get(tmdbId) as AcqRow | undefined;
  // A finished acquisition whose copies have since been cleaned up is just idle (Play fetches again).
  if (!a || a.state === "cancelled" || a.state === "ready" || (a.state === "failed" && ctx.clock.now() - a.updated_at > 10 * 60_000)) return { tmdbId, phase: "idle" };
  // When a race is on, report whichever transfer is ahead.
  const racers = ctx.db.prepare(`SELECT * FROM acquisitions WHERE (id = ? OR races = ?) AND state IN ${ACTIVE}`).all(a.id, a.id) as AcqRow[];
  const lead = racers.sort((x, y) => (y.percent ?? 0) - (x.percent ?? 0))[0] ?? a;
  const rel = lead.release_id ? releaseById(ctx, tmdbId, lead.release_id) : null;
  return {
    tmdbId,
    phase: a.state,
    percent: lead.percent ?? undefined,
    etaSeconds: lead.eta_s,
    releaseLabel: rel ? releaseLabel(rel) : undefined,
    message: a.message ?? undefined,
  };
}

function publish(ctx: Ctx, tmdbId: number) {
  // Watch state is per profile; the event carries the status for the default
  // profile and clients re-fetch with their own profile when it's "ready".
  const status = playStatus(ctx, tmdbId, 1);
  ctx.bus.publish({ type: "play", status });
  // One film done (or given up on): the queue moves on.
  if (["ready", "failed", "idle"].includes(status.phase)) ctx.jobs.enqueue("queue.next", {}, { dedupeKey: "queue.next" });
}

/** Press Play (or, with `prefetch`, fetch ahead: the queue, the next episode). Idempotent. */
export async function play(ctx: Ctx, tmdbId: number, profileId: number, opts: { prefetch?: boolean } = {}): Promise<PlayStatus> {
  if (!opts.prefetch) {
    // Its turn has come: from here on it's treated like anything else that's played.
    if (ctx.db.prepare("DELETE FROM download_queue WHERE tmdb_id = ?").run(tmdbId).changes) ctx.jobs.enqueue("queue.next", {}, { dedupeKey: "queue.next" });
    // The home library is a cache of what's on now: make room before anything else.
    await clearLocalCache(ctx, tmdbId).catch((err) => log.warn("clearing the home cache failed", { tmdbId, err: String(err) }));
  }
  if (bestVariant(ctx, tmdbId)) {
    if (!opts.prefetch) ensureUpgradeQueued(ctx, tmdbId);
    return playStatus(ctx, tmdbId, profileId);
  }
  const active = ctx.db.prepare(`SELECT id FROM acquisitions WHERE tmdb_id = ? AND tier = 'instant' AND state IN ${ACTIVE}`).get(tmdbId);
  if (!active) {
    await ensureTitle(ctx, tmdbId);
    const id = create(ctx, tmdbId, "instant", "searching");
    ctx.jobs.enqueue("acquire.search", { acqId: id, prefetch: !!opts.prefetch });
  }
  return playStatus(ctx, tmdbId, profileId);
}

/** A title that's already playable may still deserve its target copy. */
function ensureUpgradeQueued(ctx: Ctx, tmdbId: number) {
  if (hasUpgrade(ctx, tmdbId)) return;
  ctx.jobs.enqueue("acquire.plan-target", { tmdbId }, { dedupeKey: `plan-target:${tmdbId}` });
  startUpgradeSearch(ctx, tmdbId);
}

/** Is this copy an AI upscale (fetched before those were ruled out, D58)? */
function upscaledCopy(ctx: Ctx, v: VariantRow): boolean {
  const rel = v.release_id ? releaseById(ctx, v.tmdb_id, v.release_id) : null;
  return !!rel && isUpscaled(rel);
}

/** Above 0 when `a` is the better copy of the film, below when `b` is. */
function compare(ctx: Ctx, a: VariantRow, b: VariantRow): number {
  const facts = (v: VariantRow) => ({ quality: v.quality, resolution: v.resolution, dynamicRange: v.dynamic_range, upscaled: upscaledCopy(ctx, v) });
  return compareCopies(facts(a), facts(b));
}

/** A better copy that's ready, on put.io or at home: then `v` isn't worth copying home (D72). */
export const betterCopy = (ctx: Ctx, v: VariantRow): VariantRow | undefined => variantsFor(ctx, v.tmdb_id).find((o) => o.id !== v.id && o.ready && compare(ctx, o, v) > 0);

/** May `to` be offered to someone watching `from`? Never a lower-quality copy. */
export const mayReplace = (ctx: Ctx, from: VariantRow, to: VariantRow): boolean => compare(ctx, to, from) >= 0;

const activeTarget = (ctx: Ctx, tmdbId: number) =>
  ctx.db.prepare(`SELECT * FROM acquisitions WHERE tmdb_id = ? AND tier = 'target' AND state IN ${ACTIVE}`).get(tmdbId) as AcqRow | undefined;

/**
 * An upgrade at the wanted resolution is downloading, or already here. A 1080p
 * one (Blu-ray over WEBRip, D59) doesn't end the search for 4K, and an AI
 * upscale doesn't count.
 */
function hasUpgrade(ctx: Ctx, tmdbId: number): boolean {
  const want = qualityProfile(ctx).target.resolution;
  const a = activeTarget(ctx, tmdbId);
  if (a) {
    const rel = a.release_id ? releaseById(ctx, tmdbId, a.release_id) : null;
    if (!rel || (factsOf(rel).resolution ?? 0) >= want) return true;
  }
  const targets = ctx.db.prepare("SELECT * FROM variants WHERE tmdb_id = ? AND quality = 'target'").all(tmdbId) as VariantRow[];
  return targets.some((v) => (v.resolution ?? 0) >= want && !upscaledCopy(ctx, v));
}

/** The copy an upgrade has to beat: the one on hand, or the fast copy on its way. */
function copyToBeat(ctx: Ctx, tmdbId: number): { found: boolean; pick: Scored | null } {
  const best = bestVariant(ctx, tmdbId);
  const coming = ctx.db.prepare(`SELECT release_id FROM acquisitions WHERE tmdb_id = ? AND tier = 'instant' AND state IN ${ACTIVE} ORDER BY id DESC LIMIT 1`).pluck().get(tmdbId) as string | undefined;
  const id = best?.release_id ?? coming;
  const rel = id ? releaseById(ctx, tmdbId, id) : null;
  return { found: !!best || !!coming, pick: rel ? { release: rel, facts: factsOf(rel), score: 0 } : null };
}

const MIN = 60_000;
/**
 * When to look for the upgrade again after Play, counted from the first look
 * (DECISIONS D55). chill.institute's search is slow and may not have every copy
 * the first time; the job is durable, so closing the app or restarting the
 * server doesn't lose it.
 */
export const UPGRADE_SEARCH_AT_MS = [3 * MIN, 15 * MIN, 45 * MIN, 120 * MIN];
/** A search younger than this is reused rather than repeated. */
const FRESH_SEARCH_MS = 2 * MIN; // under the first look (3 min), so every look asks again

export function startUpgradeSearch(ctx: Ctx, tmdbId: number) {
  if (tmdbId < 0 || hasUpgrade(ctx, tmdbId)) return; // episodes: one copy each (D42)
  ctx.jobs.enqueue("releases.upgrade-search", { tmdbId, since: ctx.clock.now() }, { dedupeKey: `upgrade-search:${tmdbId}`, delayMs: UPGRADE_SEARCH_AT_MS[0] });
}

export async function cancel(ctx: Ctx, tmdbId: number): Promise<void> {
  const rows = ctx.db.prepare(`SELECT * FROM acquisitions WHERE tmdb_id = ? AND state IN ${ACTIVE}`).all(tmdbId) as AcqRow[];
  for (const a of rows) await abandon(ctx, a, "cancelled");
  publish(ctx, tmdbId);
  publishStorage(ctx);
}

/** Stop an acquisition and clean up whatever it put on put.io. */
async function abandon(ctx: Ctx, a: AcqRow, state: "cancelled" | "failed", message?: string) {
  if (a.putio_transfer_id) await ctx.svc.putio.cancelTransfers([a.putio_transfer_id]).catch(() => {});
  const t = a.putio_transfer_id ? await ctx.svc.putio.getTransfer(a.putio_transfer_id).catch(() => null) : null;
  if (t?.fileId) await ctx.svc.putio.deleteFiles([t.fileId]).catch(() => {});
  update(ctx, a.id, { state, message: message ?? null });
}

function excludedReleases(ctx: Ctx, tmdbId: number): Set<string> {
  return new Set(
    ctx.db.prepare("SELECT release_id FROM acquisitions WHERE tmdb_id = ? AND state = 'failed' AND release_id IS NOT NULL AND updated_at > ?").pluck().all(tmdbId, ctx.clock.now() - FAILED_FOR_MS) as string[],
  );
}

async function preferredFor(ctx: Ctx, tmdbId: number) {
  const ws = ctx.db.prepare("SELECT last_release_id, last_edition FROM watch_state WHERE tmdb_id = ? ORDER BY updated_at DESC LIMIT 1").get(tmdbId) as
    | { last_release_id: string | null; last_edition: string | null }
    | undefined;
  return ws ? { releaseId: ws.last_release_id, edition: ws.last_edition } : undefined;
}

/**
 * The ranking every upgrade decision uses, so scores can be compared. Prefers the
 * same edition (so resume positions line up), but never "the same release": that
 * bonus is for the fast copy, and here it would pin the upgrade to the 1080p copy
 * watched last time.
 */
async function upgradeRanking(ctx: Ctx, tmdbId: number) {
  const prefer = await preferredFor(ctx, tmdbId);
  return ranking(ctx, tmdbId, prefer ? { edition: prefer.edition } : undefined);
}

/** Releases worth fetching as the upgrade, best score first, without those that failed lately or are already coming. */
async function upgradeCandidates(ctx: Ctx, tmdbId: number, instantPick: Scored | null, skip?: string | null): Promise<Scored[]> {
  const tries = ctx.db
    .prepare("SELECT COUNT(DISTINCT release_id) FROM acquisitions WHERE tmdb_id = ? AND tier = 'target' AND state = 'failed' AND updated_at > ?")
    .pluck()
    .get(tmdbId, ctx.clock.now() - FAILED_FOR_MS) as number;
  if (tries + (skip ? 1 : 0) >= MAX_UPGRADE_TRIES) return [];
  const r = await upgradeRanking(ctx, tmdbId);
  const excluded = excludedReleases(ctx, tmdbId);
  if (skip) excluded.add(skip);
  for (const id of ctx.db.prepare(`SELECT release_id FROM acquisitions WHERE tmdb_id = ? AND tier = 'target' AND state IN ${ACTIVE} AND release_id IS NOT NULL`).pluck().all(tmdbId) as string[]) excluded.add(id);
  for (const v of variantsFor(ctx, tmdbId)) if (v.release_id) excluded.add(v.release_id);
  const runtime = ctx.db.prepare("SELECT runtime_min FROM titles WHERE tmdb_id = ?").pluck().get(tmdbId) as number | null;
  return r.target.filter((s) => !excluded.has(s.release.id) && (!instantPick || needsUpgrade(instantPick, s, qualityProfile(ctx), deviceCaps(ctx), runtime)));
}

/** Plan the target acquisition for a title given the copy we have/will have. */
async function planTarget(ctx: Ctx, tmdbId: number, instantPick: Scored | null) {
  if (tmdbId < 0 || activeTarget(ctx, tmdbId)) return; // episodes: one copy each, no 4K upgrade (DECISIONS D42)
  const target = planUpgradeRace(await upgradeCandidates(ctx, tmdbId, instantPick), instantPick?.facts.dynamicRange)?.first;
  if (!target || activeTarget(ctx, tmdbId)) return;
  const id = create(ctx, tmdbId, "target", "queued", { release_id: target.release.id });
  ctx.jobs.enqueue("acquire.start", { acqId: id });
}

async function pickVideo(ctx: Ctx, fileId: number): Promise<PutioFile | null> {
  const f = await ctx.svc.putio.getFile(fileId);
  if (f.fileType === "VIDEO") return f;
  if (f.fileType !== "FOLDER") return null;
  // Bounded walk: two levels, largest video wins (samples are tiny).
  const level1 = await ctx.svc.putio.listFiles(f.id);
  const vids = level1.filter((x) => x.fileType === "VIDEO");
  for (const sub of level1.filter((x) => x.fileType === "FOLDER").slice(0, 5)) vids.push(...(await ctx.svc.putio.listFiles(sub.id)).filter((x) => x.fileType === "VIDEO"));
  return vids.sort((a, b) => b.size - a.size)[0] ?? null;
}

export function registerAcquireJobs(ctx: Ctx) {
  // Gentle on put.io: it rate-limits (and flagged our dev IP during testing).
  const pollMs = ctx.cfg.fake ? 1000 : 5000;

  ctx.jobs.register("acquire.search", async ({ acqId, prefetch }: { acqId: number; prefetch?: boolean }) => {
    const a = acq(ctx, acqId);
    if (!a || a.state !== "searching") return;
    const r = await ranking(ctx, a.tmdb_id, await preferredFor(ctx, a.tmdb_id));
    const excluded = excludedReleases(ctx, a.tmdb_id);
    const pick = r.instant.find((s) => !excluded.has(s.release.id));
    if (!pick) {
      update(ctx, acqId, { state: "failed", message: r.instant.length ? "Every release failed to download" : "No releases found" });
      publish(ctx, a.tmdb_id);
      return;
    }
    update(ctx, acqId, { state: "queued", release_id: pick.release.id, message: null });
    publish(ctx, a.tmdb_id);
    ctx.jobs.enqueue("acquire.start", { acqId });
    await planTarget(ctx, a.tmdb_id, pick);
    // Nothing better yet? Keep looking while it plays (and after, until it's found).
    startUpgradeSearch(ctx, a.tmdb_id);
    void prefetch;
  });

  ctx.jobs.register("releases.upgrade-search", async ({ tmdbId, since }: { tmdbId: number; since: number }) => {
    if (hasUpgrade(ctx, tmdbId)) return;
    if (!copyToBeat(ctx, tmdbId).found) return; // nothing here, nothing coming: no upgrade to look for
    const last = ctx.db.prepare("SELECT searched_at FROM searches WHERE tmdb_id = ?").pluck().get(tmdbId) as number | undefined;
    if (!last || ctx.clock.now() - last >= FRESH_SEARCH_MS) await searchReleases(ctx, tmdbId, { force: true }).catch((err) => log.warn("upgrade search failed", { tmdbId, err: String(err) }));
    await planTarget(ctx, tmdbId, copyToBeat(ctx, tmdbId).pick);
    if (hasUpgrade(ctx, tmdbId)) {
      log.info("upgrade found by the background search", { tmdbId, afterMin: Math.round((ctx.clock.now() - since) / MIN) });
      return;
    }
    const elapsed = ctx.clock.now() - since;
    const next = UPGRADE_SEARCH_AT_MS.find((at) => at > elapsed + 1000);
    return next ? { againInMs: next - elapsed } : undefined;
  });

  ctx.jobs.register("acquire.plan-target", async ({ tmdbId }: { tmdbId: number }) => {
    const beat = copyToBeat(ctx, tmdbId);
    if (beat.found) await planTarget(ctx, tmdbId, beat.pick);
  });

  ctx.jobs.register("acquire.start", async ({ acqId }: { acqId: number }) => {
    const a = acq(ctx, acqId);
    if (!a || a.state !== "queued" || !a.release_id) return;
    let rel = releaseById(ctx, a.tmdb_id, a.release_id);
    if (!rel) throw new PermanentError(`release ${a.release_id} vanished`);
    const room = await admitAndMakeRoom(ctx, "putio", rel.sizeBytes, a.tmdb_id);
    if (!room.ok) {
      update(ctx, acqId, { message: room.reason });
      publish(ctx, a.tmdb_id);
      publishStorage(ctx);
      return { againInMs: 30_000 };
    }
    if (a.tier === "target" && /^https?:/i.test(rel.link)) {
      const searched = ctx.db.prepare("SELECT searched_at FROM searches WHERE tmdb_id = ?").pluck().get(a.tmdb_id) as number | undefined;
      if (!searched || ctx.clock.now() - searched > LINKS_FRESH_MS) {
        await searchReleases(ctx, a.tmdb_id, { force: true }).catch((err) => log.warn("refreshing links failed", { acqId, err: String(err) }));
        rel = releaseById(ctx, a.tmdb_id, a.release_id) ?? rel;
      }
    }
    const folder = await putioFolder(ctx);
    let t;
    try {
      t = await ctx.svc.putio.addTransfer(rel.link, folder);
    } catch (err) {
      // put.io refuses this link outright: asking again won't help, another release might.
      if (![400, 404, 422].includes((err as { status?: number }).status ?? 0)) throw err;
      log.warn("transfer refused", { acqId, status: (err as { status?: number }).status });
      await abandon(ctx, a, "failed", "put.io refused the link");
      await retryOrFail(ctx, a);
      return;
    }
    update(ctx, acqId, { state: "transferring", putio_transfer_id: t.id, percent: t.percentDone, eta_s: t.etaS, message: null, progress_at: ctx.clock.now() });
    publish(ctx, a.tmdb_id);
    publishStorage(ctx);
    ctx.jobs.enqueue("acquire.poll", { acqId }, { delayMs: 500 });
  });

  ctx.jobs.register("acquire.poll", async ({ acqId }: { acqId: number }, job) => {
    const a = acq(ctx, acqId);
    if (!a || a.state !== "transferring" || !a.putio_transfer_id) return;
    const t = await ctx.svc.putio.getTransfer(a.putio_transfer_id);
    const title = ctx.db.prepare("SELECT title FROM titles WHERE tmdb_id = ?").pluck().get(a.tmdb_id) as string | undefined;
    job.progress({ title: title ?? null, detail: `${a.tier === "instant" ? "Fast copy" : "Upgrade"} on put.io`, percent: t.percentDone });

    if (t.status === "ERROR") {
      log.warn("transfer failed", { acqId, error: t.error });
      await abandon(ctx, a, "failed", t.error ?? "Transfer failed");
      await retryOrFail(ctx, a);
      return;
    }
    const done = t.status === "COMPLETED" || t.status === "SEEDING" || (t.percentDone >= 100 && t.fileId);
    if (!done) {
      const moved = t.percentDone > (a.percent ?? 0);
      update(ctx, acqId, { percent: t.percentDone, eta_s: t.etaS, ...(moved ? { progress_at: ctx.clock.now() } : {}) });
      if (a.tier === "target" && !moved) {
        const idle = ctx.clock.now() - (a.progress_at ?? a.created_at);
        const stalled = idle >= (t.percentDone > 0 ? UPGRADE_STALL_MS.moving : UPGRADE_STALL_MS.notStarted);
        // Only for something else worth having; otherwise keep waiting for this one.
        if (stalled && (await upgradeCandidates(ctx, a.tmdb_id, copyToBeat(ctx, a.tmdb_id).pick, a.release_id)).length) {
          log.info("upgrade stalled; trying the next release", { acqId, percent: t.percentDone, idleMin: Math.round(idle / 60_000) });
          await abandon(ctx, a, "failed", "Stalled");
          await retryOrFail(ctx, a);
          return;
        }
      }
      if (a.tier === "instant") publish(ctx, a.tmdb_id);
      maybeRace(ctx, a, t.percentDone, t.etaS);
      const age = ctx.clock.now() - a.created_at;
      return { againInMs: age < 60_000 ? pollMs : pollMs * 4 };
    }
    if (!t.fileId) return { againInMs: pollMs };
    const file = await pickVideo(ctx, t.fileId);
    if (!file) {
      await abandon(ctx, a, "failed", "Transfer contained no video");
      await retryOrFail(ctx, a);
      return;
    }
    const rel = releaseById(ctx, a.tmdb_id, a.release_id!);
    const f = rel ? factsOf(rel) : null;
    const runtime = ctx.db.prepare("SELECT runtime_min FROM titles WHERE tmdb_id = ?").pluck().get(a.tmdb_id) as number | null;
    const vid = newId("v");
    // Not playable until its audio tracks are known: whoever polled in between would get the file's own first track.
    ctx.db.prepare("DELETE FROM variants WHERE acquisition_id = ? AND ready = 0").run(a.id); // left by a restart right here
    ctx.db
      .prepare(
        `INSERT INTO variants (id, tmdb_id, location, quality, release_id, acquisition_id, putio_file_id, size_bytes, resolution, dynamic_range,
           video_codec, audio_codec, duration_s, label, edition, ready, created_at)
         VALUES (?, ?, 'putio', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(vid, a.tmdb_id, a.tier, a.release_id, a.id, file.id, file.size, f?.resolution ?? null, f?.dynamicRange ?? "SDR", f?.video ?? null, f?.audio ?? null,
        runtime ? runtime * 60 : null, rel ? withService(releaseLabel(rel), rel) : file.name, f?.edition ?? null, ctx.clock.now());
    // Measure the file before anyone plays it: the player needs the real audio
    // codec to decide whether this device can decode it (bounded; falls back to
    // release facts and the background probe).
    try {
      const { mediaInput } = await import("./media.js");
      const { probe } = await import("../media/ffmpeg.js");
      const p = await Promise.race([probe(await mediaInput(ctx, variant(ctx, vid)!)), new Promise<null>((r) => setTimeout(() => r(null), 15_000))]);
      if (p) saveProbe(ctx, { id: vid, tmdb_id: a.tmdb_id, release_id: a.release_id }, p);
    } catch (err) {
      log.warn("probe before ready failed", { variant: vid, err });
    }
    await discoverSubtitles(ctx, variant(ctx, vid)!).catch((err) => log.warn("subtitle discovery failed", { variant: vid, err }));
    ctx.db.prepare("UPDATE variants SET ready = 1 WHERE id = ?").run(vid);
    update(ctx, acqId, { state: "ready", putio_file_id: file.id, percent: 100, eta_s: 0 });
    ctx.db.prepare("UPDATE acquisitions SET ready_at = ? WHERE id = ?").run(ctx.clock.now(), acqId);
    log.info("ready on put.io", { tmdbId: a.tmdb_id, tier: a.tier, variant: vid });

    // Won the race? Cancel the other runner(s) and delete what they downloaded.
    {
      const root = a.races ?? a.id;
      const rivals = ctx.db.prepare(`SELECT * FROM acquisitions WHERE state IN ${ACTIVE} AND id != ? AND (id = ? OR races = ?)`).all(a.id, root, root) as AcqRow[];
      for (const r of rivals) await abandon(ctx, r, "cancelled", "Lost the race");
    }

    ctx.jobs.enqueue("variant.probe", { variantId: vid });
    if (a.tier === "target") {
      // An upgrade arrived: supersede lower copies, prepare a live switch, mirror home.
      supersedeLower(ctx, a.tmdb_id, vid);
      queueUpgradeIfPlaying(ctx, a.tmdb_id, vid);
      ctx.jobs.enqueue("mirror.download", { variantId: vid }, { dedupeKey: `mirror:${vid}` });
    } else {
      const better = betterCopy(ctx, variant(ctx, vid)!);
      if (better) {
        // The upgrade got here first: this copy has nothing left to do.
        supersedeLower(ctx, a.tmdb_id, better.id);
        ctx.jobs.enqueue("storage.cleanup", {}, { dedupeKey: "storage.cleanup", delayMs: 1000 });
      }
      // No upgrade here or coming? Then this copy is the keeper: mirror it home.
      else if (!activeTarget(ctx, a.tmdb_id)) ctx.jobs.enqueue("mirror.download", { variantId: vid }, { dedupeKey: `mirror:${vid}` });
    }
    publish(ctx, a.tmdb_id);
    publishStorage(ctx);
  });

  ctx.jobs.register("variant.probe", async ({ variantId }: { variantId: string }) => {
    const v = variant(ctx, variantId);
    if (!v) return;
    const { mediaInput } = await import("./media.js");
    const input = await mediaInput(ctx, v);
    const { probe } = await import("../media/ffmpeg.js");
    saveProbe(ctx, v, await probe(input));
  });
}

async function retryOrFail(ctx: Ctx, a: AcqRow) {
  if (a.races && a.tier === "instant") return; // a failed runner-up just drops out
  if (a.tier === "target") {
    if (activeTarget(ctx, a.tmdb_id)) return; // the other one in the race goes on
    // The failed row keeps this release out; plan the next one now, and keep looking in case there's none.
    ctx.jobs.enqueue("acquire.plan-target", { tmdbId: a.tmdb_id }, { dedupeKey: `plan-target:${a.tmdb_id}` });
    startUpgradeSearch(ctx, a.tmdb_id);
    publish(ctx, a.tmdb_id);
    return;
  }
  if (a.attempts + 1 >= MAX_CANDIDATES) {
    update(ctx, a.id, { state: "failed", message: "Couldn't download any release" });
    publish(ctx, a.tmdb_id);
    return;
  }
  // Try the next candidate under the same acquisition so the client keeps watching one id.
  update(ctx, a.id, { state: "searching", attempts: a.attempts + 1, putio_transfer_id: null, percent: null, eta_s: null });
  ctx.db.prepare("INSERT INTO acquisitions (tmdb_id, tier, state, release_id, created_at, updated_at) VALUES (?, ?, 'failed', ?, ?, ?)").run(a.tmdb_id, a.tier, a.release_id, ctx.clock.now(), ctx.clock.now());
  ctx.jobs.enqueue("acquire.search", { acqId: a.id });
  publish(ctx, a.tmdb_id);
}

/** A slow transfer gets company: the next fast copy, or the upgrade's backup. First to finish wins. */
function maybeRace(ctx: Ctx, a: AcqRow, percent: number, etaS: number | null) {
  if (a.races || percent >= 50 || ctx.clock.now() - a.created_at < ctx.cfg.raceAfterMs) return;
  const already = ctx.db.prepare("SELECT 1 FROM acquisitions WHERE races = ?").get(a.id);
  if (already) return;
  if (a.tier === "target" && etaS !== null && etaS <= UPGRADE_SOON_S) return;
  void (async () => {
    const runnerUp = a.tier === "target" ? await upgradeBackup(ctx, a) : await instantRunnerUp(ctx, a);
    if (!runnerUp || acq(ctx, a.id)?.state !== "transferring" || ctx.db.prepare("SELECT 1 FROM acquisitions WHERE races = ?").get(a.id)) return;
    const id = create(ctx, a.tmdb_id, a.tier, "queued", { release_id: runnerUp.release.id, races: a.id });
    log.info("racing runner-up", { acqId: a.id, runnerUp: runnerUp.release.id });
    ctx.jobs.enqueue("acquire.start", { acqId: id });
  })().catch((err) => log.warn("race setup failed", { err }));
}

async function instantRunnerUp(ctx: Ctx, a: AcqRow): Promise<Scored | undefined> {
  const r = await ranking(ctx, a.tmdb_id);
  const excluded = excludedReleases(ctx, a.tmdb_id);
  return r.instant.find((s) => s.release.id !== a.release_id && !excluded.has(s.release.id));
}

/** What to race a slow upgrade with, if anything: only when it was a gamble on few seeders (D63). */
async function upgradeBackup(ctx: Ctx, a: AcqRow): Promise<Scored | null> {
  const rel = a.release_id ? releaseById(ctx, a.tmdb_id, a.release_id) : null;
  if (!rel) return null;
  const beat = copyToBeat(ctx, a.tmdb_id).pick;
  const others = await upgradeCandidates(ctx, a.tmdb_id, beat);
  const mine = (await upgradeRanking(ctx, a.tmdb_id)).target.find((s) => s.release.id === rel.id);
  if (!mine) return others[0] ?? null;
  const all = [...others, mine].sort((x, y) => y.score - x.score);
  const plan = planUpgradeRace(all, beat?.facts.dynamicRange);
  if (!plan) return null;
  return plan.first === mine ? plan.backup : plan.first;
}

/** Mark every lower-quality copy of the title as superseded by `vid`. */
export function supersedeLower(ctx: Ctx, tmdbId: number, vid: string) {
  const nv = variant(ctx, vid);
  if (!nv) return;
  for (const v of variantsFor(ctx, tmdbId)) {
    if (v.id === vid || v.superseded_by) continue;
    const d = compare(ctx, nv, v);
    const lower = d > 0 || (d === 0 && v.release_id === nv.release_id && v.location === "putio" && nv.location === "local");
    if (lower) ctx.db.prepare("UPDATE variants SET superseded_by = ? WHERE id = ?").run(vid, v.id);
  }
}

/** If someone is watching this title right now, prepare a seamless switch to `toVariantId`. */
export function queueUpgradeIfPlaying(ctx: Ctx, tmdbId: number, toVariantId: string) {
  const playing = variantsFor(ctx, tmdbId).find((v) => v.id !== toVariantId && isPlaying(ctx, v));
  const to = variant(ctx, toVariantId);
  if (playing && to && mayReplace(ctx, playing, to)) ctx.jobs.enqueue("upgrade.prepare", { fromVariantId: playing.id, toVariantId }, { dedupeKey: `upgrade:${playing.id}:${toVariantId}` });
}

/** "2160p HDR10 WEB-DL · 16.4 GB" → "2160p HDR10 WEB-DL · 16.4 GB · Netflix" when the release names its service. */
function withService(label: string, rel: Release): string {
  const svc = releaseService(rel);
  return svc ? `${label} · ${svc.name}` : label;
}
