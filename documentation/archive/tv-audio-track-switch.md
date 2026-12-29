> Completed 2026-12-29 — built as planned; not yet tried in chill on the TV. The rewrite of home copies is still there.

# The TV switches audio tracks itself

A file that starts with a dub played through the converted stream until its home copy
had been rewritten: 5.1 without Atmos, and room for the film twice. The TV can switch
tracks (measured 2026-12-29), so let it play the original file.

1. The server says which track and what languages the file's tracks have (`StreamInfo.audioPick`).
2. The TV plays the file muted, chooses once the film really runs, then turns the sound on.
   Any doubt: the converted stream.
3. Every choice is recorded (`audio-pick`).
4. **Later, after a check on the TV:** remove the rewrite (`remuxAudioFirst`, `putAudioFirst`).

Done when matching and the player sequence are tested with a fake TV. DECISIONS D73.
