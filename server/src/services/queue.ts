import type { QueueItem } from "@chill/shared";
import type { Ctx } from "../context.js";
import { nextInQueue, type QueueFacts } from "../domain/queue.js";
import { log } from "../log.js";
import { type AcqRow, cancel, play, playStatus } from "./acquirer.js";
import { ensureTitle } from "./catalog.js";
import { publishStorage, variantsFor } from "./storage.js";

/** A fetch that hasn't moved for this long lets the next film go. */
const STALLED_MS = 30 * 60_000;
/** A fetch whose job died (it ran out of retries) is given up on after this. */
const ORPHANED_MS = 2 * 60_000;
const CHECK_MS = 10_000;

interface Row {
  id: number;
  tmdb_id: number;
  acq_id: number | null;
  failed: string | null;
}

const rows = (ctx: Ctx) => ctx.db.prepare("SELECT * FROM download_queue ORDER BY id").all() as Row[];
const active = (ctx: Ctx, tmdbId: number) =>
  ctx.db.prepare("SELECT * FROM acquisitions WHERE tmdb_id = ? AND tier = 'instant' AND state IN ('searching','queued','transferring')").all(tmdbId) as AcqRow[];

function factsFor(ctx: Ctx, r: Row): QueueFacts {
  if (variantsFor(ctx, r.tmdb_id).some((v) => v.ready)) return { tmdbId: r.tmdb_id, state: "ready" };
  if (r.failed) return { tmdbId: r.tmdb_id, state: "failed" };
  const now = ctx.clock.now();
  const fetches = active(ctx, r.tmdb_id);
  if (!fetches.length) return { tmdbId: r.tmdb_id, state: "waiting" };
  const moved = Math.max(...fetches.map((a) => a.progress_at ?? a.created_at));
  // Waiting for room isn't stuck: the next film would need room too.
  return { tmdbId: r.tmdb_id, state: "fetching", stalled: fetches.every((a) => a.state === "transferring") && now - moved > STALLED_MS };
}

/** The queue in order, with what each film is up to. */
export function queueItems(ctx: Ctx): QueueItem[] {
  let position = 0;
  return rows(ctx).map((r) => {
    const f = factsFor(ctx, r);
    const title = (ctx.db.prepare("SELECT title FROM titles WHERE tmdb_id = ?").pluck().get(r.tmdb_id) as string | undefined) ?? `#${r.tmdb_id}`;
    const base = { tmdbId: r.tmdb_id, title, percent: null, message: null, position: null };
    if (f.state === "ready") return { ...base, phase: "ready" };
    if (f.state === "failed") return { ...base, phase: "failed", message: r.failed };
    if (f.state === "waiting") return { ...base, phase: "waiting", position: ++position };
    const s = playStatus(ctx, r.tmdb_id, 1);
    return { ...base, phase: s.phase === "idle" ? "searching" : s.phase, percent: s.percent ?? null, message: s.message ?? null };
  });
}

const sent = new WeakMap<Ctx, string>();
function publish(ctx: Ctx) {
  const items = queueItems(ctx);
  const json = JSON.stringify(items);
  if (sent.get(ctx) === json) return;
  sent.set(ctx, json);
  ctx.bus.publish({ type: "queue", items });
}

const wake = (ctx: Ctx) => ctx.jobs.enqueue("queue.next", {}, { dedupeKey: "queue.next" });

/** Add a film at the end of the line. One that failed goes to the back; one already in line stays put. */
export async function addToQueue(ctx: Ctx, tmdbId: number): Promise<void> {
  await ensureTitle(ctx, tmdbId);
  ctx.db.prepare("DELETE FROM download_queue WHERE tmdb_id = ? AND failed IS NOT NULL").run(tmdbId);
  ctx.db.prepare("INSERT OR IGNORE INTO download_queue (tmdb_id, added_at) VALUES (?, ?)").run(tmdbId, ctx.clock.now());
  publish(ctx);
  wake(ctx);
}

/** Take a film out, stopping its download. A finished copy stays until its space is needed or something is played. */
export async function removeFromQueue(ctx: Ctx, tmdbId: number): Promise<void> {
  const r = rows(ctx).find((x) => x.tmdb_id === tmdbId);
  if (!r) return;
  const fetching = factsFor(ctx, r).state === "fetching";
  ctx.db.prepare("DELETE FROM download_queue WHERE id = ?").run(r.id);
  if (fetching) await cancel(ctx, tmdbId);
  publish(ctx);
  publishStorage(ctx);
  wake(ctx);
}

export function registerQueueJobs(ctx: Ctx) {
  ctx.jobs.register("queue.next", async () => {
    for (const r of rows(ctx)) settle(ctx, r);
    const all = rows(ctx);
    const next = nextInQueue(all.map((r) => factsFor(ctx, r)), ctx.cfg.queueReady);
    if (next !== null) {
      await play(ctx, next, 1, { prefetch: true });
      const acqId = ctx.db.prepare("SELECT MAX(id) FROM acquisitions WHERE tmdb_id = ? AND tier = 'instant' AND races IS NULL").pluck().get(next);
      ctx.db.prepare("UPDATE download_queue SET acq_id = ? WHERE tmdb_id = ?").run(acqId, next);
      log.info("queue: started", { tmdbId: next });
    }
    publish(ctx);
    return all.some((r) => !r.failed) ? { againInMs: CHECK_MS } : undefined;
  });
}

/** Notice a fetch that failed, or that nothing is working on any more. */
function settle(ctx: Ctx, r: Row) {
  if (r.failed || factsFor(ctx, r).state === "ready") return;
  const giveUp = (why: string) => ctx.db.prepare("UPDATE download_queue SET failed = ? WHERE id = ?").run(why, r.id);
  const fetches = active(ctx, r.tmdb_id);
  if (!fetches.length) {
    const a = r.acq_id ? (ctx.db.prepare("SELECT * FROM acquisitions WHERE id = ?").get(r.acq_id) as AcqRow | undefined) : undefined;
    if (a?.state === "failed") giveUp(a.message ?? "Couldn't download it");
    return;
  }
  const worked = ctx.db.prepare("SELECT 1 FROM jobs WHERE type IN ('acquire.search','acquire.start','acquire.poll') AND state IN ('queued','running') AND json_extract(payload_json, '$.acqId') = ?");
  if (fetches.some((a) => worked.get(a.id) || ctx.clock.now() - a.updated_at < ORPHANED_MS)) return;
  for (const a of fetches) ctx.db.prepare("UPDATE acquisitions SET state = 'failed', message = 'Something went wrong', updated_at = ? WHERE id = ?").run(ctx.clock.now(), a.id);
  giveUp("Something went wrong");
}
