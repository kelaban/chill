import type { AudioTrackDto } from "@chill/shared";
import type { Ctx } from "../context.js";
import { audioChoice, audioLang, planAudio, type AudioChoice, type AudioPlan, type WantedAudio } from "../domain/audio.js";
import { langName } from "../domain/subtitles.js";
import { probe, type Probe } from "../media/ffmpeg.js";
import { log } from "../log.js";
import { mediaInput } from "./media.js";
import { qualityProfile } from "./releases.js";
import type { VariantRow } from "./storage.js";

// The audio track each stored copy should play (DECISIONS D70). The choice is made
// from the probe each time, never stored, so it follows the title's catalog data.

type Copy = Pick<VariantRow, "tmdb_id" | "release_id">;

export function wantedAudio(ctx: Ctx, v: Copy): WantedAudio {
  const original = ctx.db.prepare("SELECT original_language FROM titles WHERE tmdb_id = ?").pluck().get(v.tmdb_id) as string | null | undefined;
  const picked = ctx.db.prepare("SELECT release_id, json FROM audio_choice WHERE tmdb_id = ?").get(v.tmdb_id) as { release_id: string | null; json: string } | undefined;
  return {
    original: original ?? null,
    languages: qualityProfile(ctx).languages ?? ["en"],
    choice: picked ? { track: JSON.parse(picked.json) as AudioChoice, sameRelease: picked.release_id === v.release_id } : null,
  };
}

const tracksOf = (v: Pick<VariantRow, "probe_json">) => (v.probe_json ? (JSON.parse(v.probe_json) as Partial<Probe>).audio : undefined);

/** From what's recorded about the copy; asks for a new look at one measured before tracks were recorded. */
export function audioPlan(ctx: Ctx, v: VariantRow): AudioPlan {
  const tracks = tracksOf(v);
  if (!tracks && v.probe_json) ctx.jobs.enqueue("variant.probe", { variantId: v.id }, { dedupeKey: `probe:${v.id}` });
  return planAudio(tracks, wantedAudio(ctx, v));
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
  return planAudio(tracks, wantedAudio(ctx, v));
}

/** Record what a copy's file really is; the audio codec is the chosen track's. */
export function saveProbe(ctx: Ctx, v: Copy & Pick<VariantRow, "id">, p: Probe): void {
  const audioCodec = planAudio(p.audio, wantedAudio(ctx, v)).track?.codec ?? p.audioCodec;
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

/** The copy's tracks, as the player lists them. */
export function audioTracks(v: VariantRow, plan: AudioPlan): AudioTrackDto[] {
  return (tracksOf(v) ?? []).map((t) => {
    const code = audioLang(t.language);
    const name = code ? langName(code) : "Unknown language";
    // "English 5.1" in a file's own title already says it all.
    const title = t.title?.trim() || (t.commentary ? "Commentary" : null);
    return { index: t.index, label: title && title.toLowerCase() !== name.toLowerCase() ? `${name} · ${title}` : name, language: code, codec: t.codec, channels: t.channels, current: t.index === plan.track?.index };
  });
}

/** Play this track of this copy from now on, for everyone. False if the copy has no such track. */
export function saveAudioChoice(ctx: Ctx, v: VariantRow, index: number): boolean {
  const choice = audioChoice(tracksOf(v) ?? [], index);
  if (!choice) return false;
  ctx.db
    .prepare("INSERT OR REPLACE INTO audio_choice (tmdb_id, release_id, json, updated_at) VALUES (?, ?, ?, ?)")
    .run(v.tmdb_id, v.release_id, JSON.stringify(choice), ctx.clock.now());
  // Copies are lined up by the tracks that play: two that didn't match may do now.
  ctx.db.prepare("DELETE FROM variant_alignments WHERE aligned = 0 AND from_id IN (SELECT id FROM variants WHERE tmdb_id = ?)").run(v.tmdb_id);
  log.info("audio track picked", { tmdbId: v.tmdb_id, variant: v.id, index, language: choice.language });
  return true;
}
