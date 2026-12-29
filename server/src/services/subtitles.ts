import fs from "node:fs";
import path from "node:path";
import type { SubtitleTrack } from "@chill/shared";
import { newId, type Ctx } from "../context.js";
import { isSidecarOf, stemOf } from "../domain/naming.js";
import { factsFromName, langName, listSubtitles, namesGroup, normalizeLang, originLabel, parseCues, pickSubtitle, toVtt, type Remembered } from "../domain/subtitles.js";
import { extractPcm, extractSubtitle, runProcess, type Probe } from "../media/ffmpeg.js";
import { OS_HASH_CHUNK, openSubtitlesHash, pickExternal, speechEnvelope, syncToSpeech } from "../domain/subsync.js";
import { cached } from "../db.js";
import { log } from "../log.js";
import { measuredAudioPlan } from "./audio.js";
import type { VariantRow } from "./storage.js";

// Subtitles per stored copy (see documentation/plans/phase-4-subtitles.md).
//  put.io copy → put.io's subtitle list for the file (one call), text on demand.
//  home copy   → sidecars next to the video + text tracks inside it.
// Raw WebVTT is cached on disk per track; each request applies its own time
// transform (compat offset, alignment to another copy).

interface Row {
  id: string;
  variant_id: string;
  source: "putio" | "sidecar" | "embedded" | "opensubtitles";
  ref: string;
  language: string | null;
  label: string;
  forced: number;
  sdh: number;
  codec: string | null;
  rank: number;
  name: string | null;
  origin: string | null;
  pos?: number;
  sync_scale?: number | null;
  sync_shift?: number | null;
  sync_state?: "synced" | "hash" | "unsure" | null;
  nudge_s?: number;
}

const SOURCE_RANK: Record<string, number> = { folder: 0, mkv: 1, opensubtitles: 2 };

function label(language: string | null, forced: boolean, sdh: boolean, hint?: string | null): string {
  const base = language ? langName(language) : hint?.trim() || "Unknown";
  return `${base}${forced ? " (forced)" : ""}${sdh ? " SDH" : ""}`;
}

function rowsFor(ctx: Ctx, variantId: string): Row[] {
  return ctx.db.prepare("SELECT * FROM subtitles WHERE variant_id = ? ORDER BY rank, pos, id").all(variantId) as Row[];
}

// The URL changes once an open-source file is synced, so the player fetches the synced text.
const toDto = (r: Row & { alternative: boolean }): SubtitleTrack => ({
  id: r.id, language: r.language, label: r.label, name: r.name, origin: originLabel(r.origin), alternative: r.alternative, forced: !!r.forced, sdh: !!r.sdh, nudgeS: r.nudge_s ?? 0,
  url: `/api/subtitles/${r.id}.vtt${r.source === "opensubtitles" && r.sync_state ? `?sync=${r.sync_state}` : ""}`,
});

export function tracksFor(ctx: Ctx, variantId: string): SubtitleTrack[] {
  const original = ctx.db.prepare("SELECT original_language FROM titles WHERE tmdb_id = (SELECT tmdb_id FROM variants WHERE id = ?)").pluck().get(variantId) as string | null | undefined;
  return listSubtitles(rowsFor(ctx, variantId), [PREFERRED_LANGUAGE, normalizeLang(original ?? null)]).map(toDto);
}

/** Find (and record) a copy's subtitle tracks. Runs once per copy. */
/**
 * An empty or failed answer from put.io isn't final: put.io finds subtitles for
 * a new file some time after it appears, and chill asks right as the download
 * finishes. Such a copy is asked again at these times after the first ask, and
 * whenever the player opens it (no more than every RECHECK_MS). DECISIONS D56.
 */
export const PUTIO_SUBS_RETRY_AT_MS = [5 * 60_000, 20 * 60_000, 60 * 60_000];
const RECHECK_MS = 5 * 60_000;

/** Should this copy's subtitles be looked for (again)? */
export function subtitlesNeedCheck(ctx: Ctx, variantId: string): boolean {
  const row = ctx.db
    .prepare("SELECT location, subs_checked_at AS checked, (SELECT COUNT(*) FROM subtitles WHERE variant_id = variants.id AND source != 'opensubtitles') AS n FROM variants WHERE id = ?")
    .get(variantId) as { location: string; checked: number | null; n: number } | undefined;
  if (!row) return false;
  if (!row.checked) return true;
  return row.location === "putio" && row.n === 0 && ctx.clock.now() - row.checked >= RECHECK_MS;
}

export async function discover(ctx: Ctx, v: VariantRow): Promise<void> {
  if (!subtitlesNeedCheck(ctx, v.id)) return;
  const found: Omit<Row, "id" | "variant_id">[] = [];

  if (v.location === "putio" && v.putio_file_id) {
    const list = await ctx.svc.putio.subtitles(v.putio_file_id).catch((err) => {
      log.warn("put.io subtitles unavailable", { variant: v.id, err });
      return [];
    });
    for (const s of list) {
      const named = factsFromName(s.name);
      const language = normalizeLang(s.language) ?? named.language;
      found.push({ source: "putio", ref: s.key, language, label: label(language, named.forced, named.sdh, s.language), forced: named.forced ? 1 : 0, sdh: named.sdh ? 1 : 0, codec: null, rank: SOURCE_RANK[s.source] ?? 3, name: s.name === s.key ? null : s.name.split("/").pop()!, origin: s.source });
    }
    // Timed for this very release, by the look of its name: ahead of others from the same source.
    const group = releaseFacts(ctx, v).group;
    const fits = (r: { name: string | null }) => (namesGroup(r.name, group) ? 0 : 1);
    found.sort((a, b) => a.rank - b.rank || fits(a) - fits(b));
  } else if (v.location === "local" && v.local_path) {
    const abs = path.join(ctx.cfg.libraryDir, v.local_path);
    const dir = path.dirname(abs);
    const stem = stemOf(path.basename(abs));
    for (const f of await fs.promises.readdir(dir).catch(() => [] as string[])) {
      if (!isSidecarOf(f, stem)) continue;
      const facts = factsFromName(f.slice(stem.length));
      const ref = path.relative(ctx.cfg.libraryDir, path.join(dir, f));
      const from = ctx.db.prepare("SELECT name, origin, pos FROM sidecar_origin WHERE path = ?").get(ref) as { name: string | null; origin: string | null; pos: number } | undefined;
      found.push({ source: "sidecar", ref, name: from?.name ?? null, origin: from?.origin ?? null, pos: from?.pos ?? -1, language: facts.language, label: label(facts.language, facts.forced, facts.sdh), forced: facts.forced ? 1 : 0, sdh: facts.sdh ? 1 : 0, codec: path.extname(f).slice(1).toLowerCase(), rank: 0 });
    }
    found.sort((a, b) => a.pos! - b.pos! || a.ref.localeCompare(b.ref, "en", { numeric: true }));
    const probe = v.probe_json ? (JSON.parse(v.probe_json) as Partial<Probe>) : null;
    for (const s of probe?.subtitles ?? []) {
      if (!s.text) continue; // image subtitles (PGS/VobSub) can't become WebVTT
      const language = normalizeLang(s.language);
      // Skip an embedded track that duplicates a sidecar we already have.
      if (found.some((x) => x.source === "sidecar" && x.language === language && !!x.forced === s.forced && !!x.sdh === s.sdh)) continue;
      found.push({ source: "embedded", ref: String(s.index), language, label: label(language, s.forced, s.sdh, s.title), forced: s.forced ? 1 : 0, sdh: s.sdh ? 1 : 0, codec: s.codec, rank: 1, name: s.title, origin: "mkv" });
    }
  }

  const own = found.length;
  // No English of its own: an open source (OpenSubtitles, keyless) fills in.
  let external: { url: string; hashMatch: boolean } | null = null;
  if (!found.some((f) => f.language === PREFERRED_LANGUAGE)) {
    external = await findExternal(ctx, v).catch((err) => (log.warn("open subtitles unavailable", { variant: v.id, err: String(err) }), null));
    if (external)
      found.push({ source: "opensubtitles", ref: external.url, language: PREFERRED_LANGUAGE, label: `${langName(PREFERRED_LANGUAGE)} · OpenSubtitles`, forced: 0, sdh: 0, codec: "srt", rank: 9, name: null, origin: "opensubtitles" });
  }

  const ids: { id: string; source: string }[] = [];
  const kept = new Map(rowsFor(ctx, v.id).map((r) => [`${r.source}:${r.ref}`, r.nudge_s ?? 0])); // asked again: same file, same timing
  ctx.db.transaction(() => {
    ctx.db.prepare("DELETE FROM subtitles WHERE variant_id = ?").run(v.id);
    const ins = ctx.db.prepare("INSERT INTO subtitles (id, variant_id, source, ref, language, label, forced, sdh, codec, rank, created_at, sync_state, sync_scale, sync_shift, nudge_s, name, origin, pos) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const [pos, f] of found.entries()) {
      const id = newId("s");
      const hash = f.source === "opensubtitles" && external?.hashMatch;
      ins.run(id, v.id, f.source, f.ref, f.language, f.label, f.forced, f.sdh, f.codec, f.rank, ctx.clock.now(), hash ? "hash" : null, hash ? 1 : null, hash ? 0 : null, kept.get(`${f.source}:${f.ref}`) ?? 0, f.name, f.origin, pos);
      ids.push({ id, source: f.source });
    }
    ctx.db.prepare("UPDATE variants SET subs_checked_at = ? WHERE id = ?").run(ctx.clock.now(), v.id);
  })();
  await inheritNudges(ctx, v.id);
  // Timed for another release, maybe: sync it to this copy's speech (home copies only — reading a put.io copy's audio would download it).
  for (const x of ids) if (x.source === "opensubtitles" && v.location === "local" && !external?.hashMatch) ctx.jobs.enqueue("subtitles.sync", { subtitleId: x.id }, { dedupeKey: `subs-sync:${x.id}` });
  if (found.length) {
    log.info("subtitles found", { variant: v.id, tracks: found.length, own, external: !!external });
    ctx.bus.publish({ type: "subtitles", tmdbId: v.tmdb_id, variantId: v.id });
  }
  if (!own && v.location === "putio") {
    // Nothing from put.io (yet): ask again later. One chain per copy.
    log.info("no subtitles from put.io yet; asking again later", { variant: v.id });
    ctx.jobs.enqueue("subtitles.recheck", { variantId: v.id, since: ctx.clock.now() }, { dedupeKey: `subs-recheck:${v.id}`, delayMs: PUTIO_SUBS_RETRY_AT_MS[0] });
  }
}

const cacheFile = (ctx: Ctx, id: string) => path.join(ctx.cfg.cacheDir, "subs", `${id}.vtt`);

/** A track's WebVTT in its copy's own timeline, cached on disk. */
async function rawVtt(ctx: Ctx, r: Row): Promise<string> {
  const file = cacheFile(ctx, r.id);
  if (fs.existsSync(file)) return fs.promises.readFile(file, "utf8");
  const v = ctx.db.prepare("SELECT * FROM variants WHERE id = ?").get(r.variant_id) as VariantRow | undefined;
  if (!v) throw Object.assign(new Error("copy is gone"), { status: 404 });
  let text: string;
  if (r.source === "opensubtitles") {
    const cues = parseCues(await externalText(ctx, r));
    const synced = r.sync_state === "synced" && r.sync_scale && r.sync_shift !== null && r.sync_shift !== undefined;
    text = synced ? toVtt(cues, { scale: r.sync_scale!, shift: r.sync_shift! }) : toVtt(cues);
  } else if (r.source === "putio") {
    text = await ctx.svc.putio.subtitleText(v.putio_file_id!, r.ref, "webvtt");
  } else if (r.source === "sidecar") {
    const abs = path.join(ctx.cfg.libraryDir, r.ref);
    if (/\.(ass|ssa)$/i.test(abs)) text = (await runProcess("ffmpeg", ["-v", "error", "-nostdin", "-i", abs, "-f", "webvtt", "pipe:1"], { timeoutMs: 60_000 })).stdout.toString("utf8");
    else text = await fs.promises.readFile(abs, "utf8");
  } else {
    text = await extractSubtitle(path.join(ctx.cfg.libraryDir, v.local_path!), Number(r.ref));
  }
  const vtt = toVtt(parseCues(text));
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, vtt);
  return vtt;
}

/** WebVTT for a track with times mapped t' = scale·t + shift (compat offset, alignment). */
export async function vttFor(ctx: Ctx, id: string, transform: { scale?: number; shift?: number }): Promise<string> {
  const r = ctx.db.prepare("SELECT * FROM subtitles WHERE id = ?").get(id) as Row | undefined;
  if (!r) throw Object.assign(new Error("no such subtitle"), { status: 404 });
  const raw = await rawVtt(ctx, r);
  if ((transform.scale ?? 1) === 1 && (transform.shift ?? 0) === 0) return raw;
  return toVtt(parseCues(raw), transform);
}

/**
 * The viewer moved a track earlier or later: remember it, also for the same file
 * on other copies of this release. Returns every track it now applies to.
 */
export async function saveNudge(ctx: Ctx, id: string, nudgeS: number): Promise<string[]> {
  const r = ctx.db.prepare("SELECT * FROM subtitles WHERE id = ?").get(id) as Row | undefined;
  if (!r) throw Object.assign(new Error("no such subtitle"), { status: 404 });
  const s = Math.round(Math.max(-600, Math.min(600, nudgeS)) * 10) / 10;
  const set = ctx.db.prepare("UPDATE subtitles SET nudge_s = ? WHERE id = ?");
  set.run(s, id);
  const ids = [id];
  const mine = await timing(ctx, r);
  for (const o of sameRelease(ctx, r.variant_id)) {
    if (!mine || (await timing(ctx, o)) !== mine) continue;
    set.run(s, o.id);
    ids.push(o.id);
  }
  return ids;
}

/** A new copy of the same release (put.io → home) takes over the timing set on the old one. */
async function inheritNudges(ctx: Ctx, variantId: string): Promise<void> {
  const moved = sameRelease(ctx, variantId).filter((o) => o.nudge_s);
  for (const o of moved) {
    const theirs = await timing(ctx, o);
    for (const r of theirs ? rowsFor(ctx, variantId) : [])
      if (!r.nudge_s && (await timing(ctx, r)) === theirs) ctx.db.prepare("UPDATE subtitles SET nudge_s = ? WHERE id = ?").run(o.nudge_s, r.id);
  }
}

/** When each line starts: the same file saved in another format still matches. Only from text already here (never asks put.io). */
async function timing(ctx: Ctx, r: Row): Promise<string | null> {
  if (r.source !== "sidecar" && !fs.existsSync(cacheFile(ctx, r.id))) return null;
  const text = await rawVtt(ctx, r).catch(() => null);
  return text && parseCues(text).map((c) => c.start.toFixed(2)).join();
}

function sameRelease(ctx: Ctx, variantId: string): Row[] {
  return ctx.db
    .prepare(
      `SELECT s.* FROM subtitles s JOIN variants v ON v.id = s.variant_id JOIN variants me ON me.id = ?
       WHERE v.id != me.id AND v.tmdb_id = me.tmdb_id AND v.release_id = me.release_id`,
    )
    .all(variantId) as Row[];
}

/** The household's subtitle language: English for now (DECISIONS D38). */
export const PREFERRED_LANGUAGE = "en";

export function rememberedChoice(ctx: Ctx, profileId: number, tmdbId: number): Remembered | undefined {
  const r = ctx.db.prepare("SELECT language, forced, sdh, name FROM subtitle_choice WHERE profile_id = ? AND tmdb_id = ?").get(profileId, tmdbId) as
    | { language: string | null; forced: number; sdh: number; name: string | null }
    | undefined;
  if (!r) return undefined;
  return r.language || r.name ? { language: r.language, forced: !!r.forced, sdh: !!r.sdh, name: r.name } : null;
}

export function saveChoice(ctx: Ctx, profileId: number, tmdbId: number, choice: { language: string | null; forced?: boolean; sdh?: boolean; name?: string | null }) {
  ctx.db
    .prepare(
      `INSERT INTO subtitle_choice (profile_id, tmdb_id, language, forced, sdh, name, updated_at) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(profile_id, tmdb_id) DO UPDATE SET language = excluded.language, forced = excluded.forced, sdh = excluded.sdh, name = excluded.name, updated_at = excluded.updated_at`,
    )
    .run(profileId, tmdbId, normalizeLang(choice.language) ?? null, choice.forced ? 1 : 0, choice.sdh ? 1 : 0, choice.name ?? null, ctx.clock.now());
}

/** Which track starts on for this profile and copy (null = off). */
export function defaultSubtitle(ctx: Ctx, profileId: number, v: Pick<VariantRow, "id" | "tmdb_id">): string | null {
  const rows = rowsFor(ctx, v.id);
  if (!rows.length) return null;
  const original = ctx.db.prepare("SELECT original_language FROM titles WHERE tmdb_id = ?").pluck().get(v.tmdb_id) as string | null | undefined;
  const pick = pickSubtitle(
    rows.map((r, i) => ({ id: r.id, language: r.language, forced: !!r.forced, sdh: !!r.sdh, rank: i, name: r.name })),
    { originalLanguage: normalizeLang(original ?? null), preferred: PREFERRED_LANGUAGE, remembered: rememberedChoice(ctx, profileId, v.tmdb_id) },
  );
  return pick?.id ?? null;
}

const SIDECARS_PER_KIND = 3;
const MAX_SIDECARS = 8;

/**
 * Before a put.io copy is cleaned up, save its useful subtitles next to the
 * home copy as Plex-style sidecars (`<video stem>.<lang>[.forced][.sdh].srt`).
 * Only the household's language and the film's original language — a handful
 * of small requests, not the whole list: the likeliest few of each kind, and any
 * a viewer picked.
 */
export async function saveSidecars(ctx: Ctx, putioVariant: VariantRow, localRelPath: string): Promise<number> {
  await discover(ctx, putioVariant).catch(() => {});
  const original = normalizeLang((ctx.db.prepare("SELECT original_language FROM titles WHERE tmdb_id = ?").pluck().get(putioVariant.tmdb_id) as string | null) ?? null);
  const wanted = new Set([PREFERRED_LANGUAGE, original].filter(Boolean));
  const rows = rowsFor(ctx, putioVariant.id).filter((r) => r.source === "putio" && r.language && wanted.has(r.language));
  const picked = new Set(ctx.db.prepare("SELECT name FROM subtitle_choice WHERE tmdb_id = ? AND name IS NOT NULL").pluck().all(putioVariant.tmdb_id) as string[]);
  const isPicked = (r: Row) => r.name !== null && picked.has(r.name);
  const kinds = new Map<string, number>();
  const keep = rows
    .filter((r) => {
      const n = (kinds.get(r.label) ?? 0) + 1;
      kinds.set(r.label, n);
      return n <= SIDECARS_PER_KIND || isPicked(r);
    })
    .sort((a, b) => Number(isPicked(b)) - Number(isPicked(a)))
    .slice(0, MAX_SIDECARS);
  const abs = path.join(ctx.cfg.libraryDir, localRelPath);
  const stem = stemOf(abs);
  const used = new Set<string>();
  let saved = 0;
  for (const r of keep) {
    let name = `${stem}.${r.language}${r.forced ? ".forced" : ""}${r.sdh ? ".sdh" : ""}`;
    for (let i = 2; used.has(name); i++) name = `${stem}.${r.language}${r.forced ? ".forced" : ""}${r.sdh ? ".sdh" : ""}.${i}`;
    used.add(name);
    try {
      const srt = await ctx.svc.putio.subtitleText(putioVariant.putio_file_id!, r.ref, "srt");
      await fs.promises.writeFile(`${name}.srt`, srt);
      ctx.db.prepare("INSERT OR REPLACE INTO sidecar_origin (path, name, origin, pos) VALUES (?,?,?,?)").run(path.relative(ctx.cfg.libraryDir, `${name}.srt`), r.name, r.origin, r.pos ?? 0);
      saved++;
    } catch (err) {
      log.warn("could not save subtitle home", { variant: putioVariant.id, err });
    }
  }
  return saved;
}

/** Forget a copy's tracks (on eviction). */
export async function forgetSubtitles(ctx: Ctx, variantId: string): Promise<void> {
  for (const r of rowsFor(ctx, variantId)) await fs.promises.rm(cacheFile(ctx, r.id), { force: true });
  ctx.db.prepare("DELETE FROM sidecar_origin WHERE path IN (SELECT ref FROM subtitles WHERE variant_id = ? AND source = 'sidecar')").run(variantId);
  ctx.db.prepare("DELETE FROM subtitles WHERE variant_id = ?").run(variantId);
}

// ---- open-source subtitles (OpenSubtitles via Stremio's keyless add-on; DECISIONS D57)

/** The file as published, cached next to the WebVTT (sync re-times it from this). */
async function externalText(ctx: Ctx, r: Row): Promise<string> {
  const file = path.join(ctx.cfg.cacheDir, "subs", `${r.id}.src.srt`);
  if (fs.existsSync(file)) return fs.promises.readFile(file, "utf8");
  if (!ctx.svc.subs) throw Object.assign(new Error("no open subtitle source"), { status: 404 });
  const text = await ctx.svc.subs.text(r.ref);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, text);
  return text;
}

/** The best English file from the open source for this copy, or null. */
async function findExternal(ctx: Ctx, v: VariantRow): Promise<{ url: string; hashMatch: boolean } | null> {
  const subs = ctx.svc.subs;
  if (!subs) return null;
  let q: Parameters<typeof subs.list>[0] | null = null;
  if (v.tmdb_id < 0) {
    const e = ctx.db.prepare("SELECT show_imdb, season, episode FROM episodes WHERE id = ?").get(-v.tmdb_id) as { show_imdb: string; season: number; episode: number } | undefined;
    if (e) q = { imdbId: e.show_imdb, episode: { season: e.season, episode: e.episode } };
  } else {
    const imdb = ctx.db.prepare("SELECT imdb_id FROM titles WHERE tmdb_id = ?").pluck().get(v.tmdb_id) as string | null | undefined;
    if (imdb) q = { imdbId: imdb };
  }
  if (!q) return null;
  // A home copy can be fingerprinted cheaply: files timed for exactly it come first.
  if (v.location === "local" && v.local_path) q.hash = await fileHash(path.join(ctx.cfg.libraryDir, v.local_path)).catch(() => undefined);
  const key = `subs:list:${q.imdbId}:${q.episode ? `${q.episode.season}x${q.episode.episode}` : ""}:${q.hash?.hash ?? ""}`;
  const list = await cached(ctx.db, key, 24 * 3_600_000, ctx.clock.now(), () => subs.list(q!));
  const info = releaseFacts(ctx, v);
  const probe = v.probe_json ? (JSON.parse(v.probe_json) as Partial<Probe>) : null;
  const pick = pickExternal(list, PREFERRED_LANGUAGE, { group: info.group ?? null, quality: info.quality ?? null, fps: probe?.fps ?? null });
  return pick ? { url: pick.url, hashMatch: pick.hashMatch } : null;
}

/** The copy's release group and source, as chill.institute parsed them. */
function releaseFacts(ctx: Ctx, v: VariantRow): { group?: string; quality?: string } {
  const rel = v.release_id ? (ctx.db.prepare("SELECT info_json FROM releases WHERE id = ? AND tmdb_id = ?").pluck().get(v.release_id, v.tmdb_id) as string | null | undefined) : null;
  return rel ? (JSON.parse(rel) as { group?: string; quality?: string }) : {};
}

async function fileHash(abs: string): Promise<{ hash: string; size: number }> {
  const fh = await fs.promises.open(abs, "r");
  try {
    const { size } = await fh.stat();
    const n = Math.min(OS_HASH_CHUNK, size);
    const head = Buffer.alloc(n), tail = Buffer.alloc(n);
    await fh.read(head, 0, n, 0);
    await fh.read(tail, 0, n, Math.max(0, size - n));
    return { hash: openSubtitlesHash(size, head, tail), size };
  } finally {
    await fh.close();
  }
}

/** Re-time an open-source file to a home copy's speech: three windows, voice band only. */
async function syncExternal(ctx: Ctx, subtitleId: string): Promise<void> {
  const r = ctx.db.prepare("SELECT * FROM subtitles WHERE id = ?").get(subtitleId) as Row | undefined;
  if (!r || r.source !== "opensubtitles" || r.sync_state) return;
  const v = ctx.db.prepare("SELECT * FROM variants WHERE id = ?").get(r.variant_id) as VariantRow | undefined;
  if (!v || v.location !== "local" || !v.local_path) return;
  const abs = path.join(ctx.cfg.libraryDir, v.local_path);
  const dur = v.duration_s ?? (v.probe_json ? (JSON.parse(v.probe_json) as Partial<Probe>).durationS : null) ?? null;
  if (!dur || dur < 120) {
    // Too short to judge (needs three windows of 30 s+): keep the published timing.
    ctx.db.prepare("UPDATE subtitles SET sync_state = 'unsure' WHERE id = ?").run(r.id);
    return;
  }
  const len = Math.min(240, dur / 5);
  const rate = 8000;
  const { track } = await measuredAudioPlan(ctx, v);
  const windows = [];
  for (const at of [0.2, 0.5, 0.8]) {
    const startS = Math.max(0, dur * at - len / 2);
    const pcm = await extractPcm(abs, startS, len, rate, "highpass=f=200,lowpass=f=3400", track?.index ?? null);
    windows.push({ startS, envelope: speechEnvelope(pcm, rate) });
  }
  const cues = parseCues(await externalText(ctx, r));
  const res = syncToSpeech(cues, windows);
  ctx.db
    .prepare("UPDATE subtitles SET sync_state = ?, sync_scale = ?, sync_shift = ? WHERE id = ?")
    .run(res.confident ? "synced" : "unsure", res.confident ? res.scale : null, res.confident ? res.shift : null, r.id);
  await fs.promises.rm(cacheFile(ctx, r.id), { force: true }); // rebuilt with the new timing
  if (res.confident) ctx.db.prepare("UPDATE subtitles SET nudge_s = 0 WHERE id = ?").run(r.id); // it was set against the old timing
  log.info(res.confident ? "open subtitles synced to speech" : "open subtitles left as published", { subtitle: r.id, scale: res.scale, shift: res.shift, peak: Number(res.peak.toFixed(2)), reason: res.reason });
  ctx.bus.publish({ type: "subtitles", tmdbId: v.tmdb_id, variantId: v.id });
}

export function registerSubtitleJobs(ctx: Ctx) {
  ctx.jobs.register("subtitles.sync", async ({ subtitleId }: { subtitleId: string }) => syncExternal(ctx, subtitleId));
  ctx.jobs.register("subtitles.discover", async ({ variantId }: { variantId: string }) => {
    const v = ctx.db.prepare("SELECT * FROM variants WHERE id = ?").get(variantId) as VariantRow | undefined;
    if (v) await discover(ctx, v);
  });
  ctx.jobs.register("subtitles.recheck", async ({ variantId, since }: { variantId: string; since: number }) => {
    const v = ctx.db.prepare("SELECT * FROM variants WHERE id = ?").get(variantId) as VariantRow | undefined;
    const ownTracks = (id: string) => !!ctx.db.prepare("SELECT 1 FROM subtitles WHERE variant_id = ? AND source != 'opensubtitles'").get(id);
    if (!v || ownTracks(v.id)) return; // gone, or found meanwhile
    ctx.db.prepare("UPDATE variants SET subs_checked_at = NULL WHERE id = ?").run(v.id); // this ask is due: don't wait for RECHECK_MS
    await discover(ctx, v);
    if (ownTracks(v.id)) {
      // The home copy of the same release was copied before put.io had these: give it them too.
      const home = ctx.db
        .prepare("SELECT * FROM variants WHERE tmdb_id = ? AND location = 'local' AND release_id IS ? AND NOT EXISTS (SELECT 1 FROM subtitles WHERE variant_id = variants.id)")
        .get(v.tmdb_id, v.release_id) as VariantRow | undefined;
      if (home?.local_path && (await saveSidecars(ctx, v, home.local_path).catch(() => 0))) {
        ctx.db.prepare("UPDATE variants SET subs_checked_at = NULL WHERE id = ?").run(home.id);
        await discover(ctx, { ...home, subs_checked_at: null });
      }
      return;
    }
    const elapsed = ctx.clock.now() - since;
    const next = PUTIO_SUBS_RETRY_AT_MS.find((at) => at > elapsed + 1000);
    return next ? { againInMs: next - elapsed } : undefined;
  });
}
