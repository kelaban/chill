> Completed 2026-12-25 — shipped as below.

# Download queue

**Why.** Saving to My List started a download each time. Browsing on a phone saves many
films, so saving should only bookmark, and downloading should be a queue that has the next
films ready.

**What**
1. My List only bookmarks.
2. + Queue on the film page (TV too) and ↓ on My List posters (phones, laptops).
3. First in, first out, one at a time; the next 3 are kept ready (`QUEUE_READY`).
4. Failed or stuck films don't hold up the line. Failed ones can be tried again (back of the line).
5. Playing a film takes it out. Queued films survive Play's cache clearing.
6. Downloads shows the queue, progress and Remove.
