> Completed 2026-12-23 — keyless OpenSubtitles fallback with auto-sync to speech shipped as below. Written after the fact (the plan was agreed in chat: "see what you can do without a new key"). DECISIONS D57.

# Open subtitles when a copy has none

**Problem:** some copies come with no English subtitles and put.io finds none
(YTS releases carry none of their own). Asked: use open-source options,
without a new key.

## What shipped

- **Source:** Stremio's public *OpenSubtitles v3* add-on (keyless, same family
  as Cinemeta): by IMDb id (episodes: show id + season/episode), and for home
  copies also by the file's OpenSubtitles hash. Used only when a copy has no
  English track of its own (put.io, sidecar or embedded). Lists cached 24 h.
- **Which file:** a hash match (timed for this exact file) first, then the same
  release group (from chill.institute's `release_info`), the same kind of
  source (Blu-ray / web / DVD) and frame rate, then the add-on's own order.
- **Sync to speech (home copies):** three windows of the soundtrack (20/50/80 %,
  up to 4 min each, voice band 200–3400 Hz) → speech envelope; cross-correlated
  with when subtitles are on screen, ±60 s, at three speeds (same, PAL 25 ↔
  23.976). Applied only when all windows agree within 0.6 s; otherwise the file
  is kept as published. ~0.3 s accuracy. Pure TypeScript (no new binary, no
  Docker change). put.io copies get the best file unsynced (syncing would pull
  their audio from put.io).
- Labelled "English · OpenSubtitles" in the menu; replaced as soon as put.io
  has English of its own; a newly synced file reloads in the player.

## Tests

Unit (sync on synthetic speech: offset, PAL speed, refusal; file choice;
OpenSubtitles hash vs a reference), real ffmpeg (offset found from generated
audio), integration (fallback, WebVTT, hash lookup, sync attempt, not used when
English exists, replaced by put.io's), live (keyless add-on: film + episode).
