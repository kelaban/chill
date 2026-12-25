> Completed 2026-12-25 — shipped as below; Google Cast and the phone player's layout are left for the rest of Phase 5.

# Phase 5a — Browse and save on a phone

**Why.** The owner mainly wants to browse on a phone and save to My List. The TV layout
didn't fit: the on-screen keyboard covered the search results, and pages jumped on tap.

**What**
1. Below 1024 px: bottom tabs, slim header with Back, 3-column grids, stacked detail page.
   From 1024 px up the layout is unchanged.
2. Touch: no focus highlight, focus never scrolls, new pages open at the top, Back returns
   to the same place, Movies loads more as you scroll.
3. + / ✓ on every film poster on phones and laptops (not the TV). It shows at once, and is
   undone with a message if the save fails.
4. Touchscreen laptops: larger base size, 44 px save buttons.
5. Home Screen icon and full-screen mode.
6. TV shows hidden (`CHILL_SHOWS`, D65).

**Not included:** My List for shows, Google Cast, a phone layout for the player.
