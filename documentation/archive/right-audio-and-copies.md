> Completed 2026-12-28 — all three shipped as planned. Not tried on the TV, with real put.io files, or with the server's ffmpeg 5.1.

# The right audio, and copies that don't get in each other's way

On 2026-12-28 *The Invite* (English) played in Italian on the TV. Three faults, one commit each:

1. **Language.** Nothing chose the audio track. Record every track, choose one
   (`domain/audio.ts`), put it first when copying home, play it through the converted
   stream until then, use it for alignment and subtitle sync, and rank releases with
   extra languages a little lower. DECISIONS D70.
2. **Overwriting.** Two copies with the same resolution got the same path at home. Give
   each its own, keep subtitles with the right file, and never delete a file another copy
   still uses. DECISIONS D71.
3. **Needless copy.** The fast copy was copied home after the better one had arrived, and
   was offered as an upgrade. DECISIONS D72.

Done when each has tests that fail without its fix, including a real file that starts in
a foreign language and has an English track.
