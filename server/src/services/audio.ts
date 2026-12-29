import type { AudioPick } from "@chill/shared";
import type { Ctx } from "../context.js";
import { audioLang, planAudio, type AudioPlan, type WantedAudio } from "../domain/audio.js";
import { probe, type Probe } from "../media/ffmpeg.js";
import { log } from "../log.js";
import { mediaInput } from "./media.js";
import { qualityProfile } from "./releases.js";
import type { VariantRow } from "./storage.js";

// The audio track each stored copy should play (DECISIONS D70). The choice is made
// from the probe each time, never stored, so it follows the title's catalog data.

export function wantedAudio(ctx: Ctx, tmdbId: number): WantedAudio {
  const original = ctx.db.prepare("SELECT original_language FROM titles WHERE tmdb_id = ?").pluck().get(tmdbId) as string | null | undefined;
  return { original: original ?? null, languages: qualityProfile(ctx).languages ?? ["en"] };
}

const tracksOf = (v: Pick<VariantRow, "probe_json">) => (v.probe_json ? (JSON.parse(v.probe_json) as Partial<Probe>).audio : undefined);

/** From what's recorded about the copy; asks for a new look at one measured before tracks were recorded. */
export function audioPlan(ctx: Ctx, v: VariantRow): AudioPlan {
  const tracks = tracksOf(v);
  if (!tracks && v.probe_json) ctx.jobs.enqueue("variant.probe", { variantId: v.id }, { dedupeKey: `probe:${v.id}` });
  return planAudio(tracks, wantedAudio(ctx, v.tmdb_id));
}

/** What a player that switches tracks itself needs to find the right one (D73). */
export function audioPick(v: VariantRow, plan: AudioPlan): AudioPick | null {
  if (!plan.reorder || !plan.track) return null;
  return { index: plan.track.index, languages: tracksOf(v)!.map((t) => audioLang(t.language)) };
}

/** The same, measuring the copy first if its tracks aren't known. */
export async function measuredAudioPlan(ctx: Ctx, v: VariantRow): Promise<AudioPlan> {
  let tracks = tracksOf(v);
  if (!tracks)
    try {
      const p = await probe(await mediaInput(ctx, v));
      saveProbe(ctx, v, p);
      tracks = p.audio;
    } catch (err) {
      log.warn("audio tracks unknown", { variant: v.id, err });
    }
  return planAudio(tracks, wantedAudio(ctx, v.tmdb_id));
}

/** Record what a copy's file really is; the audio codec is the chosen track's. */
export function saveProbe(ctx: Ctx, v: Pick<VariantRow, "id" | "tmdb_id">, p: Probe): void {
  const audioCodec = planAudio(p.audio, wantedAudio(ctx, v.tmdb_id)).track?.codec ?? p.audioCodec;
  ctx.db
    .prepare("UPDATE variants SET duration_s = COALESCE(?, duration_s), video_codec = COALESCE(?, video_codec), audio_codec = COALESCE(?, audio_codec), container = ?, probe_json = ? WHERE id = ?")
    .run(p.durationS, p.videoCodec, audioCodec, p.container, JSON.stringify(p), v.id);
}

/** Home copies from before audio tracks were recorded: look at them once (at boot). */
export function backfillAudio(ctx: Ctx): number {
  const ids = ctx.db.prepare("SELECT id FROM variants WHERE location = 'local' AND probe_json IS NOT NULL AND json_type(probe_json, '$.audio') IS NULL").pluck().all() as string[];
  for (const variantId of ids) ctx.jobs.enqueue("variant.probe", { variantId }, { dedupeKey: `probe:${variantId}` });
  return ids.length;
}
