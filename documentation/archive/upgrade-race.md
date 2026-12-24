> Completed 2026-12-23 — shipped as planned; added: the first pick may not be much smaller (< 80 %) than the safe one.

# Upgrade race: best copy first, the safe one as backup

**Why.** The upgrade pick weighs quality and seeders in one score, so a Dolby Vision +
Atmos copy with 83 seeders lost to a Dolby Vision one with 214 (Blade Runner 2049,
2026-12-23). put.io often has a release already, whatever its seeders: asking is cheap.

**What**
1. Target size limit 25 → 35 GB (one film must still fit the 50 GB home budget × 1.1;
   two must fit put.io's 100 GB).
2. `firstUpgrade()` (pure, in `ranker.ts`): the best target by quality alone; ties go
   to the higher full score. If the usual pick would switch seamlessly (same picture
   type as the fast copy), the gamble must too, and it
   may not be much smaller (< 80 %). Still needs `minSeeders` (5) and must beat the fast copy.
3. While that transfer runs: after `RACE_AFTER_S` (90 s), if it's under 50 % and put.io
   doesn't expect it within 10 min, start the pick with the best full score beside it.
   A pick with 50+ seeders that is already the best full score isn't raced.
   First to finish wins; the other is cancelled and its file deleted.
4. Never race two listings of the same file (sizes within 1 %).
5. A racer that fails drops out; when none is left, plan the next release as before.
6. Every transfer still goes through `storage.admit()`. Episodes: unchanged.

**Done when** unit + integration tests cover 2–5, the picks on the recorded searches are
reviewed, and typecheck / tests / e2e pass.
