> Completed 2026-12-29 — both shipped as planned. Tried in demo mode only: not on the TV, a phone, or with real put.io files.

# An audio picker, and a subtitle list you can choose from

Asked for by the household on 2026-12-29, after a film played in Russian.

**1. Audio picker.** D70 picks a track automatically and can be wrong (untagged or mistagged
files). ↑ in the player lists the copy's audio tracks. The choice is saved per film, for the
whole household, and everything that asks "which track?" (`planAudio`) follows it: the converted
stream, the copy home, alignment and subtitle sync. On the same release it means that very track;
on another release, a track in the same language. DECISIONS D74.

**2. Subtitle list.** put.io lists every track inside the file, every file beside it and every
OpenSubtitles match, each with a name and a source. chill kept only the language, so ten
different files all read "English", in random order. Keep name and source, put the likeliest one
first, show one entry per kind (English, English SDH, English forced…) and fold the rest under
"Other versions", numbered, each saying where it came from. Remember the exact file chosen.
DECISIONS D75.

**Both** open from the controls too (click or tap): the phone had no way into the subtitle menu.

Out of scope: rejecting a release that only has the wrong language.

Done when: unit tests cover the choice and the grouping, integration tests show the chosen track
is what's served and copied home, and e2e drives both menus with the remote.
