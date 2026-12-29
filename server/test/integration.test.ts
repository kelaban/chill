import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import type { PlayStatus, ServerEvent, StorageReport, TrickplayManifest, UpgradeReady } from "@chill/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { boot } from "../src/boot.js";
import { loadConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { resetPutioFolderCache } from "../src/context.js";
import { openDb } from "../src/db.js";
import { FAKE_NO_RELEASES_ID } from "../src/fakes/catalog.js";
import { ensureSamples } from "../src/fakes/samples.js";
import { fakeServices, type FakePutio } from "../src/fakes/services.js";
import { setLogSink } from "../src/log.js";
import { extractPcm, fileFacts, probe, remuxAudioFirst, runProcess } from "../src/media/ffmpeg.js";
import { backfillAudio } from "../src/services/audio.js";
import { pendingUpgrade, prepareUpgrade } from "../src/services/upgrade.js";
import { fixedGate } from "../src/adapters/catalogGate.js";
import { CHILL_SEARCH_BUDGET_MS, home, person, searchPeople, watchOn } from "../src/services/catalog.js";

// End to end through the HTTP API with fake TMDB / chill.institute / put.io,
// real SQLite, real ffmpeg (alignment, cut detection, probe) and a real HTTP
// mirror download. A manual clock drives transfers and job scheduling.

const SAMPLES_DIR = path.join(os.tmpdir(), "chill-test-samples");
const HEAT = 949;

let ctx: Ctx;
let server: ServerType;
let base = "";
let t = Date.parse("2026-11-16T20:00:00Z");
const clock = { now: () => t };
const logs: string[] = [];
const events: ServerEvent[] = [];
let dataDir = "";

async function api<T>(method: string, p: string, body?: unknown): Promise<T> {
  const res = await fetch(base + p, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error(`${method} ${p} → ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

/** Advance the clock in steps, running due jobs at each step. */
async function advance(ms: number, step = 1000) {
  for (let done = 0; done < ms; done += step) {
    t += Math.min(step, ms - done);
    await ctx.jobs.tick();
  }
  await ctx.jobs.idle();
  await ctx.jobs.tick();
}

beforeAll(async () => {
  setLogSink((l) => logs.push(l));
  resetPutioFolderCache();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chill-it-"));
  const samples = await ensureSamples(SAMPLES_DIR, 60);
  const cfg = loadConfig({ CHILL_FAKE: "1", DATA_DIR: dataDir, PORT: "0", FAKE_INSTANT_S: "6", FAKE_TARGET_S: "25", RACE_AFTER_S: "90" } as NodeJS.ProcessEnv);
  const services = fakeServices({ clock, samples, quotaBytes: cfg.budgets.putio.budgetBytes, timings: cfg.fakeTimings, mediaUrl: (id) => `/fake-putio/media/${id}`, chillLatencyMs: 1 });
  ctx = await boot(cfg, { db: openDb(":memory:"), clock, services, samples });
  ctx.bus.subscribe((e) => events.push(e));
  const app = createApp(ctx);
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      base = `http://127.0.0.1:${info.port}`;
      ctx.selfBase = base;
      resolve();
    });
  });
}, 120_000);

afterAll(() => {
  server?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("catalog", () => {
  it("serves home rows, search and detail", async () => {
    const home = await api<{ hero: unknown; rows: { id: string; items: unknown[] }[] }>("GET", "/api/home");
    expect(home.hero).toBeNull(); // nothing to resume yet: no hero
    expect(home.rows.map((r) => r.id)).toEqual(expect.arrayContaining(["trending", "popular", "top-rated"]));
    const s = await api<{ tmdbId: number }[]>("GET", "/api/search?q=heat");
    expect(s[0]?.tmdbId).toBe(HEAT);
    await advance(1000); // pre-warm job runs
    const d = await api<{ title: string; availability: { state: string; instantLabel?: string } }>("GET", `/api/titles/${HEAT}`);
    expect(d.title).toBe("Heat");
    expect(d.availability.state).toBe("available");
    expect(d.availability.instantLabel).toContain("1080p HDR10 WEB-DL");
  });

  it("says so when a title has no releases", async () => {
    await api("POST", `/api/titles/${FAKE_NO_RELEASES_ID}/play`);
    await advance(1000);
    const st = await api<PlayStatus>("GET", `/api/titles/${FAKE_NO_RELEASES_ID}/play`);
    expect(st).toMatchObject({ phase: "failed", message: "No releases found" });
  });

  it("never exposes magnet links through the releases endpoint", async () => {
    const r = await api<{ instant: { release: { link?: string } }[] }>("GET", `/api/titles/${HEAT}/releases`);
    expect(r.instant.length).toBeGreaterThan(0);
    expect(r.instant.every((x) => x.release.link === undefined)).toBe(true);
  });
});

describe("play → instant → seamless upgrade → home copy", () => {
  let instantId = "";

  it("starts the fast copy and the upgrade together, and plays the fast one first", async () => {
    const st = await api<PlayStatus>("POST", `/api/titles/${HEAT}/play`);
    expect(st.phase).toBe("searching");
    await advance(2000);
    const mid = await api<PlayStatus>("GET", `/api/titles/${HEAT}/play`);
    expect(mid.phase).toBe("transferring");
    expect(mid.releaseLabel).toContain("1080p HDR10");
    const acqs = ctx.db.prepare("SELECT tier, state, release_id FROM acquisitions WHERE tmdb_id = ? ORDER BY id").all(HEAT);
    expect(acqs).toEqual([
      { tier: "instant", state: "transferring", release_id: "949-1080hdr" },
      { tier: "target", state: "transferring", release_id: "949-2160hdr" },
    ]);
    await advance(6000);
    const ready = await api<PlayStatus>("GET", `/api/titles/${HEAT}/play`);
    expect(ready.phase).toBe("ready");
    expect(ready.stream?.label).toContain("put.io");
    instantId = ready.stream!.variantId;
    // The stream endpoint serves bytes with range support.
    const res = await fetch(base + ready.stream!.url, { headers: { Range: "bytes=0-99" } });
    expect(res.status).toBe(206);
    expect((await res.arrayBuffer()).byteLength).toBe(100);
  });

  it("prepares an aligned, cut-synchronized switch while playing, then copies home", async () => {
    await api("POST", "/api/progress", { profileId: 1, tmdbId: HEAT, variantId: instantId, positionS: 30, durationS: 60, event: "heartbeat" });
    events.length = 0;
    await advance(20_000);
    // Keep the heartbeat alive like a real player.
    await api("POST", "/api/progress", { profileId: 1, tmdbId: HEAT, variantId: instantId, positionS: 30, durationS: 60, event: "heartbeat" });
    await advance(10_000);
    const ups = events.filter((e): e is { type: "upgrade"; upgrade: UpgradeReady } => e.type === "upgrade").map((e) => e.upgrade);
    expect(ups.length).toBeGreaterThanOrEqual(1);
    const first = ups[0]!;
    expect(first.fromVariantId).toBe(instantId);
    expect(first.mode).toBe("seamless");
    expect(first.b).toBeCloseTo(2.5, 1); // the target copy has a 2.5 s lead-in
    expect(first.a).toBeCloseTo(1, 3);
    expect(first.better).toBe(true);
    expect(first.cutsFrom[0]).toBeCloseTo(40, 0); // the film's cut at 40 s, in the instant timeline

    const local = ctx.db.prepare("SELECT * FROM variants WHERE tmdb_id = ? AND location = 'local'").get(HEAT) as { local_path: string } | undefined;
    expect(local?.local_path).toBe("Movies/Heat (1995) {tmdb-949}/Heat (1995) {tmdb-949} - 2160p.mp4");
    expect(fs.existsSync(path.join(ctx.cfg.libraryDir, local!.local_path))).toBe(true);
    // The latest upgrade points at the local copy.
    const last = ups[ups.length - 1]!;
    expect(last.to.label).toContain("Home");

    // Out of cuts (say, after a skip back): the player asks again from where it is.
    expect(first.scanned).toMatchObject({ fromS: 30 });
    events.length = 0;
    await api("POST", `/api/titles/${HEAT}/upgrade/refresh`, { fromVariantId: instantId, toVariantId: last.to.variantId, positionS: 5 });
    await advance(2000);
    const again = events.find((e): e is { type: "upgrade"; upgrade: UpgradeReady } => e.type === "upgrade")!.upgrade;
    expect(again.mode).toBe("seamless");
    expect(again.scanned!.fromS).toBe(5);
    expect(again.scanned!.toS).toBeCloseTo(305, 0);
    expect(again.cutsFrom[0]).toBeCloseTo(20, 0);
  });

  it("makes scrub previews from the home copy, and maps them onto the fast copy being played", async () => {
    await advance(10_000);
    const local = ctx.db.prepare("SELECT id, trickplay_json FROM variants WHERE tmdb_id = ? AND location = 'local'").get(HEAT) as { id: string; trickplay_json: string | null };
    expect(local.trickplay_json).not.toBeNull();
    const own = await api<TrickplayManifest>("GET", `/api/stream/${local.id}/trickplay`);
    expect(own).toMatchObject({ intervalS: 10, width: 320, a: 1, b: 0 });
    expect(own.count).toBeGreaterThan(3);
    // The put.io 4K copy that linked the two is gone (it's home), but the alignment
    // survives its eviction: fast copy → home copy, with the 2.5 s lead-in.
    const viaFast = await api<TrickplayManifest>("GET", `/api/stream/${instantId}/trickplay`);
    expect(viaFast.a).toBeCloseTo(1, 3);
    expect(viaFast.b).toBeCloseTo(2.5, 1);
    expect(viaFast.sheets).toEqual(own.sheets);
    const res = await fetch(base + own.sheets[0]!);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    expect((await fetch(`${base}/api/trickplay/${local.id}/..%2Fx.jpg`)).status).toBe(404);
  });

  it("keeps the playing put.io copy until playback stops, then cleans staging", async () => {
    let rep = await api<StorageReport>("GET", "/api/storage");
    const putio = rep.tiers.find((x) => x.tier === "putio")!;
    expect(putio.variants.map((v) => v.id)).toEqual([instantId]); // target copy already deleted: it's home
    expect(putio.variants[0]!.status).toBe("playing");
    await api("POST", "/api/progress", { profileId: 1, tmdbId: HEAT, variantId: instantId, positionS: 45, durationS: 60, event: "stop" });
    await advance(3000);
    rep = await api<StorageReport>("GET", "/api/storage");
    expect(rep.tiers.find((x) => x.tier === "putio")!.variants).toEqual([]);
    expect(rep.tiers.find((x) => x.tier === "local")!.variants).toHaveLength(1);
    expect((ctx.svc.putio as FakePutio).state().files.filter((f) => f.fileType === "VIDEO")).toHaveLength(0);
  });

  it("resumes on the home copy at the same moment of the film", async () => {
    const st = await api<PlayStatus>("POST", `/api/titles/${HEAT}/play`);
    expect(st.phase).toBe("ready");
    expect(st.stream?.label).toContain("Home");
    // Stopped at 45 s in the instant copy = 47.5 s in the home copy, minus a 5 s rewind.
    expect(st.stream!.startAtS).toBeCloseTo(42.5, 0);
  });
});

describe("storage limits", () => {
  it("queues a transfer with a human reason when put.io has no room", async () => {
    ctx.db.prepare("INSERT INTO settings (key, value_json) VALUES ('budgets', ?)").run(JSON.stringify({ putio: { budgetBytes: 2e9 } }));
    await api("POST", "/api/titles/603/play");
    await advance(2000);
    const st = await api<PlayStatus>("GET", "/api/titles/603/play");
    expect(st.phase).toBe("queued");
    expect(st.message).toMatch(/Waiting for space|larger than the whole/);
    await api("DELETE", "/api/titles/603/play");
    expect((await api<PlayStatus>("GET", "/api/titles/603/play")).phase).toBe("idle");
    ctx.db.prepare("DELETE FROM settings WHERE key = 'budgets'").run();
  });
});

describe("secrets", () => {
  it("never logs magnets, bearer tokens or signed URL parameters", () => {
    const all = logs.join("\n");
    expect(all).not.toMatch(/magnet:\?xt/);
    expect(all).not.toMatch(/Bearer [A-Za-z0-9]{8,}/);
    expect(all).not.toMatch(/oauth_token=[^[]/);
  });
});

describe("race", () => {
  it("starts the runner-up when the fast copy stalls, and keeps whichever finishes first", async () => {
    const putio = ctx.svc.putio as FakePutio;
    // Make the first transfer for Inception crawl: patch its duration after it starts.
    await api("POST", "/api/titles/27205/play");
    await advance(2000);
    const first = putio.state().transfers.find((x) => x.name.startsWith("27205.") && x.link.endsWith("/1080hdr"))!;
    first.durationMs = 3_600_000;
    await advance(110_000, 5000);
    const acqs = ctx.db.prepare("SELECT tier, state, release_id, races FROM acquisitions WHERE tmdb_id = 27205 AND tier = 'instant' ORDER BY id").all() as { state: string; races: number | null; release_id: string }[];
    expect(acqs.length).toBe(2);
    expect(acqs[1]!.races).not.toBeNull();
    expect(acqs[1]!.state).toBe("ready");
    expect(acqs[0]!.state).toBe("cancelled");
    const st = await api<PlayStatus>("GET", "/api/titles/27205/play");
    expect(st.phase).toBe("ready");
  });
});

describe("audio the browser can't decode (E-AC3 in MKV)", () => {
  const PARASITE = 496243;
  it("tells the player the real codecs, and serves a compat remux with AAC audio from an exact keyframe", async () => {
    await api("POST", `/api/titles/${PARASITE}/play`);
    await advance(10_000);
    const st = await api<PlayStatus>("GET", `/api/titles/${PARASITE}/play`);
    expect(st.phase).toBe("ready");
    expect(st.stream).toMatchObject({ audioCodec: "eac3", container: "mkv", videoCodec: "h264" });

    const start = await api<{ start: number; url: string }>("GET", `/api/stream/${st.stream!.variantId}/compat-start?t=31`);
    expect(start.start).toBe(30); // 2 s GOP: the keyframe at or before 31 s
    // For the TV, which can only jump to keyframes: the ones either side.
    const kf = (t: number) => api("GET", `/api/stream/${st.stream!.variantId}/keyframes?t=${t}`);
    expect(await kf(31)).toEqual({ before: 30, after: 32 });
    expect(await kf(0)).toEqual({ before: 0, after: 2 });

    const { probe } = await import("../src/media/ffmpeg.js");
    const p = await probe(base + start.url);
    expect(p.audioCodec).toBe("aac");
    expect(p.videoCodec).toBe("h264"); // copied, not re-encoded

    // The TV's version: MPEG-TS with Dolby Digital Plus (a piped MP4 ends after ~33 s there).
    const ts = await api<{ start: number; url: string }>("GET", `/api/stream/${st.stream!.variantId}/compat-start?t=31&format=ts`);
    const q = await probe(base + ts.url);
    expect(q).toMatchObject({ audioCodec: "eac3", videoCodec: "h264" });
    expect(q.container).toContain("mpegts");
  });

  it("records what the server knows when a player reports a freeze", async () => {
    const st = await api<PlayStatus>("GET", `/api/titles/${PARASITE}/play`);
    const id = st.stream!.variantId;
    await fetch(`${base}/api/stream/${id}`, { headers: { Range: "bytes=1000-4999" } }).then((r) => r.arrayBuffer());
    await api("POST", "/api/telemetry", { kind: "freeze", tmdbId: PARASITE, variantId: id, step: 1, positionS: 3023, trail: [[1, "waiting", 3023]] });
    const [row] = await api<{ kind: string; json: Record<string, unknown> }[]>("GET", "/api/telemetry?kind=freeze");
    expect(row!.json).toMatchObject({ positionS: 3023, audioCodec: "eac3", trail: [[1, "waiting", 3023]] });
    expect(row!.json.reads).toContainEqual(expect.objectContaining({ start: 1000, end: 4999, sent: 4000 }));
  });

  it("logs every kind of stop, with what caused it", async () => {
    const st = await api<PlayStatus>("GET", `/api/titles/${PARASITE}/play`);
    const from = logs.length;
    const variantId = st.stream!.variantId;
    await api("POST", "/api/telemetry", { kind: "stall", tmdbId: PARASITE, variantId, ms: 2500, aheadAtStopS: 0.1, trail: [[1, "waiting", 5]] });
    await api("POST", "/api/telemetry", { kind: "pause", tmdbId: PARASITE, variantId, by: "key Enter (13)" });
    await api("POST", "/api/telemetry", { kind: "resume", tmdbId: PARASITE, variantId, by: "click" });
    const seen = logs.slice(from).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(seen).toContainEqual(expect.objectContaining({ level: "warn", msg: "playback stalled", ms: 2500, aheadAtStopS: 0.1, audioCodec: "eac3" }));
    expect(seen).toContainEqual(expect.objectContaining({ msg: "paused by the viewer", by: "key Enter (13)" }));
    expect(seen).toContainEqual(expect.objectContaining({ msg: "resumed by the viewer", by: "click" }));
    expect(seen.some((l) => "trail" in l)).toBe(false); // kept in the database, too long for the log
  });
});

describe("the home library is a cache of what's on now", () => {
  const PARASITE = 496243;
  type LocalRow = { id: string; tmdb_id: number; local_path: string };
  const local = () => ctx.db.prepare("SELECT id, tmdb_id, local_path FROM variants WHERE location = 'local'").all() as LocalRow[];

  it("starting a title clears other titles' home copies (but fetching ahead doesn't)", async () => {
    await advance(60_000, 5000); // let Parasite finish copying home
    const before = local().filter((v) => v.tmdb_id !== HEAT);
    expect(before.map((v) => v.tmdb_id)).toContain(PARASITE);

    // Saving is only a bookmark.
    const fetches = () => ctx.db.prepare("SELECT COUNT(*) FROM acquisitions WHERE tmdb_id = 603 AND state IN ('searching','queued','transferring')").pluck().get();
    await api("POST", "/api/my-list/603");
    expect(await api("GET", "/api/my-list")).toContain(603);
    expect(fetches()).toBe(0);
    await api("POST", "/api/titles/603/prefetch");
    expect(fetches()).toBe(1);
    expect(local().filter((v) => v.tmdb_id !== HEAT).map((v) => v.id)).toEqual(expect.arrayContaining(before.map((v) => v.id)));
    t += 1000;

    // Heat's own home copy went when 603 started (storage limits, above); this Play re-acquires it.
    await api("POST", `/api/titles/${HEAT}/play`);
    expect(local().filter((v) => v.tmdb_id !== HEAT)).toEqual([]);
    for (const v of before) expect(fs.existsSync(path.join(ctx.cfg.libraryDir, v.local_path))).toBe(false);
    const reasons = ctx.db.prepare("SELECT DISTINCT reason FROM storage_events WHERE action = 'evict' AND tier = 'local'").pluck().all();
    expect(reasons).toContain(`cache: started ${HEAT}`);
  });

  it("lists what was played or fetched under Recent, newest first, even once evicted", async () => {
    const home = await api<{ rows: { id: string; title: string; items: { tmdbId: number }[] }[] }>("GET", "/api/home");
    expect(home.rows.find((r) => r.id === "ready")).toBeUndefined();
    const recent = home.rows.find((r) => r.id === "recent")!;
    expect(recent.title).toBe("Recent");
    const ids = recent.items.map((x) => x.tmdbId);
    expect(ids.slice(0, 2)).toEqual([HEAT, 603]); // the latest Play, then the prefetch
    expect(ids).toEqual(expect.arrayContaining([HEAT, PARASITE, 27205]));
    expect(ids.indexOf(PARASITE)).toBeLessThan(ids.indexOf(27205));
    expect(ids).not.toContain(FAKE_NO_RELEASES_ID); // that Play failed
  });
});

describe("subtitles", () => {
  const PARASITE = 496243;
  type Stream = NonNullable<PlayStatus["stream"]>;
  const stream = async (id: number) => (await api<PlayStatus>("GET", `/api/titles/${id}/play`)).stream as Stream;

  it("a Korean film starts with English on; its put.io copy lists put.io's tracks", async () => {
    await api("POST", `/api/titles/${PARASITE}/play`);
    await advance(10_000);
    const s = await stream(PARASITE);
    // Six files, five of them English: one of each kind first, then the rest, each saying what it is (D75).
    expect(s.subtitles.map((t) => [t.label, t.origin, t.name?.replace(/^496243\.[^.]+/, "copy") ?? null, t.alternative])).toEqual([
      ["English", "Came with the film", "copy.en.srt", false],
      ["English SDH", "OpenSubtitles", "Parasite.2019.WEB-DL.SDH.srt", false],
      ["Spanish", "Came with the film", "copy.es.srt", false],
      ["English 2", "Inside the film file", "English", true],
      ["English 3", "OpenSubtitles", "Parasite.2019.1080p.WEB-DL-FAKE.srt", true], // this copy's own release group
      ["English 4", "OpenSubtitles", "Parasite.2019.BluRay.x264-OTHER.srt", true],
    ]);
    const en = s.subtitles.find((t) => t.language === "en")!;
    expect(s.subtitleId).toBe(en.id);
    const vtt = await (await fetch(base + en.url)).text();
    expect(vtt.startsWith("WEBVTT")).toBe(true);
    expect(vtt).toContain("00:00:01.000 --> 00:00:04.000\n[EN] Line 1 · 0:01");
  });

  it("shifts cues for a compat stream that starts mid-film", async () => {
    const s = await stream(PARASITE);
    const en = s.subtitles.find((t) => t.language === "en")!;
    const vtt = await (await fetch(`${base}${en.url}?shift=-30`)).text();
    // Film 29–32 s → 0 (clamped) to 2 s on the compat clock.
    expect(vtt.split("\n").slice(2, 4)).toEqual(["00:00:00.000 --> 00:00:02.000", "[EN] Line 8 · 0:29"]);
  });

  it("an English film starts with none; its home copy kept put.io's English as a Plex-style sidecar", async () => {
    await api("POST", `/api/titles/${HEAT}/play`);
    await advance(40_000); // fast copy, 4K copy, then the copy home
    const s = await stream(HEAT);
    expect(s.label).toContain("Home");
    expect(s.subtitleId).toBeNull();
    expect(s.subtitles.map((t) => t.label)).toEqual(["English"]); // es not saved (not wanted); embedded en duplicates the sidecar
    const local = ctx.db.prepare("SELECT local_path FROM variants WHERE tmdb_id = ? AND location = 'local'").pluck().get(HEAT) as string;
    // Replaying a cleaned-up title still upgrades to 4K (regression: the "same
    // release as last time" preference used to pin the upgrade to the 1080p copy).
    expect(local).toMatch(/2160p\.mp4$/);
    expect(fs.existsSync(path.join(ctx.cfg.libraryDir, local.replace(/\.mp4$/, ".en.srt")))).toBe(true);
    const vtt = await (await fetch(base + s.subtitles[0]!.url)).text();
    // The home copy is the 4K one: its subtitles are in its own timeline (1 s + 2.5 s lead-in).
    expect(vtt).toContain("00:00:03.500 --> 00:00:06.500\n[EN] Line 1 · 0:01");
  });

  it("remembers a track moved by hand, and carries it to the same release's other copy", async () => {
    const s = await stream(HEAT);
    const id = s.subtitles[0]!.id;
    const v = ctx.db.prepare("SELECT * FROM variants WHERE id = ?").get(s.variantId) as { release_id: string | null };
    expect(v.release_id).toBeTruthy();
    // A put.io copy of the same release whose subtitle has the same timing.
    const cols = (ctx.db.prepare("SELECT name FROM pragma_table_info('variants')").pluck().all() as string[]).filter((c) => c !== "id");
    ctx.db.prepare(`INSERT INTO variants (id, ${cols.join()}) SELECT 'v_twin', ${cols.join()} FROM variants WHERE id = ?`).run(s.variantId);
    ctx.db.prepare("INSERT INTO subtitles (id, variant_id, source, ref, language, label, created_at) SELECT 's_twin', 'v_twin', source, ref, language, label, created_at FROM subtitles WHERE id = ?").run(id);
    try {
      expect(await api("POST", `/api/subtitles/${id}/nudge`, { nudgeS: -41.24 })).toEqual({ ids: [id, "s_twin"] });
      expect((await stream(HEAT)).subtitles[0]!.nudgeS).toBe(-41.2);
      expect((await fetch(`${base}/api/subtitles/${id}/nudge`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"nudgeS":"x"}' })).status).toBe(400);
    } finally {
      await api("POST", `/api/subtitles/${id}/nudge`, { nudgeS: 0 });
      ctx.db.prepare("DELETE FROM subtitles WHERE id = 's_twin'").run();
      ctx.db.prepare("DELETE FROM variants WHERE id = 'v_twin'").run();
    }
  });

  it("extracts subtitle tracks embedded in a file", async () => {
    const { extractSubtitle, probe } = await import("../src/media/ffmpeg.js");
    const samples = await ensureSamples(SAMPLES_DIR, 60);
    const p = await probe(samples.target);
    expect(p.subtitles).toMatchObject([{ index: 0, codec: "mov_text", text: true, language: "eng" }]);
    expect(await extractSubtitle(samples.target, 0)).toContain("EMBEDDED [EN] Line 1 · 0:01");
  });

  it("remembers a choice per title, including off", async () => {
    await api("POST", `/api/titles/${HEAT}/subtitle`, { language: "en" });
    const heat = await stream(HEAT);
    expect(heat.subtitleId).toBe(heat.subtitles[0]!.id);
    await api("POST", `/api/titles/${PARASITE}/subtitle`, { language: null });
    expect((await stream(PARASITE)).subtitleId).toBeNull();
  });

  it("deleting a home copy deletes its sidecars and subtitle records", async () => {
    const v = ctx.db.prepare("SELECT id, local_path FROM variants WHERE tmdb_id = ? AND location = 'local'").get(HEAT) as { id: string; local_path: string };
    await api("POST", `/api/variants/${v.id}/evict`);
    expect(fs.existsSync(path.join(ctx.cfg.libraryDir, v.local_path.replace(/\.mp4$/, ".en.srt")))).toBe(false);
    expect(ctx.db.prepare("SELECT COUNT(*) FROM subtitles WHERE variant_id = ?").pluck().get(v.id)).toBe(0);
    expect(fs.existsSync(path.join(ctx.cfg.cacheDir, "trickplay", v.id))).toBe(false); // its scrub previews too
  });

  it("remembers the very file chosen, also on the copy home", async () => {
    // From scratch, to choose while it plays from put.io (a copy at home has only the likeliest few).
    for (const id of ctx.db.prepare("SELECT id FROM variants WHERE tmdb_id = ?").pluck().all(PARASITE)) await api("POST", `/api/variants/${id}/evict`);
    await api("POST", `/api/titles/${PARASITE}/play`);
    for (let i = 0; i < 20 && !(await stream(PARASITE)); i++) await advance(500);
    const pick = (await stream(PARASITE)).subtitles.find((t) => t.name?.includes("OTHER"))!;
    await api("POST", `/api/titles/${PARASITE}/subtitle`, { language: "en", name: pick.name });
    expect((await stream(PARASITE)).subtitleId).toBe(pick.id);
    await advance(40_000);
    const s = await stream(PARASITE);
    expect(s.label).toContain("Home");
    const home = s.subtitles.find((t) => t.id === s.subtitleId)!;
    expect(home).toMatchObject({ name: pick.name, origin: "OpenSubtitles" });
    expect(await (await fetch(base + home.url)).text()).toContain("OS1 [EN] Line 1");
    expect(s.subtitles.filter((t) => t.label.startsWith("English") && !t.sdh)).toHaveLength(4); // the three likeliest, and the one picked
    await api("POST", `/api/titles/${PARASITE}/subtitle`, { language: null });
  });
});

describe("where a film streams", () => {
  it("names services from the releases' source tags, and the playing copy's service", async () => {
    const d = await api<{ availability: { state: string; services?: { name: string }[] } }>("GET", `/api/titles/${HEAT}`);
    expect(d.availability.services?.map((s) => s.name)).toEqual(["Netflix"]); // fake: three NF releases; one small HMAX one is noise
    await api("POST", `/api/titles/${HEAT}/play`);
    await advance(10_000);
    const st = await api<PlayStatus>("GET", `/api/titles/${HEAT}/play`);
    expect(st.stream?.label).toMatch(/· Netflix · (put\.io|Home)$/);
  });

  type WithOn = { watchOn: { source: string; region: string; services: { name: string }[]; stores: { name: string }[] } | null };
  it("with TMDB on, says where it streams now (JustWatch data), one chip per service", async () => {
    const dune = await api<WithOn>("GET", "/api/titles/438631");
    expect(dune.watchOn).toMatchObject({ source: "tmdb", region: "US", stores: [] });
    expect(dune.watchOn!.services.map((s) => s.name)).toEqual(["HBO Max"]); // "HBO Max" + "HBO Max Amazon Channel" → once
    const godfather = await api<WithOn>("GET", "/api/titles/238");
    expect(godfather.watchOn!.services.map((s) => s.name)).toEqual(["Paramount+", "The Roku Channel"]); // subscription, then ad-supported
  });

  it("lists storefronts only when nothing streams it", async () => {
    const parasite = await api<WithOn>("GET", "/api/titles/496243");
    expect(parasite.watchOn!.services).toEqual([]);
    expect(parasite.watchOn!.stores.map((s) => s.name)).toEqual(["Prime Video", "Apple TV Store"]);
  });

  it("falls back to the release tags when TMDB has nothing, or TMDB is off", async () => {
    expect((await api<WithOn>("GET", `/api/titles/${HEAT}`)).watchOn).toBeNull();
    const off = { ...ctx, catalog: fixedGate("cinemeta") };
    expect(await watchOn(off, 438631)).toBeNull();
    expect(await watchOn(ctx, 438631)).not.toBeNull();
  });
});

describe("the upgrade keeps being looked for in the background", () => {
  // chill.institute's first answer lacks the 4K copies; later searches have them.
  const no4k = (rs: Awaited<ReturnType<Ctx["svc"]["chill"]["search"]>>) => rs.filter((r) => r.info?.resolution !== "2160p");
  type Acq = { tier: string; state: string; release_id: string };
  const acqs = (id: number) => ctx.db.prepare("SELECT tier, state, release_id FROM acquisitions WHERE tmdb_id = ? ORDER BY id").all(id) as Acq[];
  const chain = (id: number) => ctx.db.prepare("SELECT state, run_after FROM jobs WHERE type = 'releases.upgrade-search' AND dedupe_key = ? AND state = 'queued'").get(`upgrade-search:${id}`) as { state: string; run_after: number } | undefined;

  it("finds the 4K copy on a later search and plans it, while the fast copy plays", async () => {
    const PULP = 680;
    const real = ctx.svc.chill.search;
    let searches = 0;
    ctx.svc.chill.search = async (q) => (q.startsWith("Pulp Fiction") ? (searches++ === 0 ? no4k(await real(q)) : real(q)) : real(q));
    try {
      await api("POST", `/api/titles/${PULP}/play`);
      await advance(2000);
      expect(acqs(PULP).map((a) => a.tier)).toEqual(["instant"]); // nothing 4K in the first answer
      const queued = chain(PULP);
      expect(queued).toBeTruthy(); // stored in the job table: survives closing the app and a server restart
      expect(queued!.run_after - t).toBeGreaterThan(2 * 60_000);
      await advance(3 * 60_000 + 5000, 5000);
      const target = acqs(PULP).find((a) => a.tier === "target");
      expect(target?.release_id).toMatch(/^680-2160/);
      expect(searches).toBe(2);
      expect(chain(PULP)).toBeUndefined();
    } finally {
      ctx.svc.chill.search = real;
      await api("DELETE", `/api/titles/${PULP}/play`);
    }
  });

  it("gives up after the last look, at most five searches; resuming starts it again", async () => {
    const SHAWSHANK = 278;
    const real = ctx.svc.chill.search;
    let searches = 0;
    ctx.svc.chill.search = async (q) => (q.startsWith("The Shawshank Redemption") ? (searches++, no4k(await real(q))) : real(q));
    try {
      await api("POST", `/api/titles/${SHAWSHANK}/play`);
      await advance(130 * 60_000, 60_000);
      expect(acqs(SHAWSHANK).some((a) => a.tier === "target")).toBe(false);
      expect(searches).toBeLessThanOrEqual(5);
      expect(chain(SHAWSHANK)).toBeUndefined(); // stopped
      await api("POST", `/api/titles/${SHAWSHANK}/play`); // close and reopen chill, press Resume
      expect(chain(SHAWSHANK)).toBeTruthy();
    } finally {
      ctx.svc.chill.search = real;
      await api("DELETE", `/api/titles/${SHAWSHANK}/play`);
    }
  });

  it("replaces an AI upscale fetched before those were ruled out, even with a lower-resolution real copy", async () => {
    const SHAWSHANK = 278;
    const real = ctx.svc.chill.search;
    let upscale = ""; // from now on this release's name says it's an upscale
    ctx.svc.chill.search = async (q) => {
      if (!q.startsWith("The Shawshank Redemption")) return real(q);
      return no4k(await real(q)).map((r) => (r.id === upscale ? { ...r, rawTitle: `${r.rawTitle} 2160p AI Upscaled 60FPS` } : r));
    };
    const variants = () => ctx.db.prepare("SELECT id, release_id, superseded_by FROM variants WHERE tmdb_id = ?").all(SHAWSHANK) as { id: string; release_id: string; superseded_by: string | null }[];
    try {
      await api("POST", `/api/titles/${SHAWSHANK}/play`);
      await advance(60_000, 5000);
      upscale = variants()[0]!.release_id;
      ctx.db.prepare("UPDATE variants SET quality = 'target', resolution = 2160, dynamic_range = 'SDR' WHERE tmdb_id = ?").run(SHAWSHANK);
      ctx.db.prepare("UPDATE releases SET raw_title = raw_title || ' 2160p AI Upscaled 60FPS' WHERE id = ?").run(upscale);

      await api("POST", `/api/titles/${SHAWSHANK}/play`);
      await advance(5 * 60_000, 5000);
      const fresh = variants().filter((v) => v.release_id !== upscale);
      expect(fresh.length).toBeGreaterThan(0);
      for (const v of variants().filter((x) => x.release_id === upscale)) expect(v.superseded_by).toBeTruthy();
      const st = await api<PlayStatus>("GET", `/api/titles/${SHAWSHANK}/play`);
      expect(fresh.map((v) => v.id)).toContain(st.stream!.variantId);
    } finally {
      ctx.svc.chill.search = real;
      await api("DELETE", `/api/titles/${SHAWSHANK}/play`);
    }
  });
});

describe("an upgrade that fails or stalls moves on to the next release (D59)", () => {
  const fakeP = () => ctx.svc.putio as FakePutio;
  const targets = (id: number) => ctx.db.prepare("SELECT id, state, release_id, message FROM acquisitions WHERE tmdb_id = ? AND tier = 'target' ORDER BY id").all(id) as { id: number; state: string; release_id: string; message: string | null }[];
  const transfer = (id: number, key: string) => fakeP().state().transfers.find((x) => x.name === `${id}.${key}`);
  const HOUR = 3_600_000;
  const first4k = async (id: number) => {
    await api("POST", `/api/titles/${id}/play`);
    await advance(2000);
    const key = targets(id)[0]!.release_id.replace(/^\d+-/, "");
    return { key, tr: transfer(id, key)! };
  };

  it("a dead link: the next 4K copy starts within seconds, and arrives", async () => {
    const ID = 157336;
    const { key, tr } = await first4k(ID);
    tr.cancelled = true; // put.io reports ERROR, as it does for a link it can't fetch
    await advance(10_000);
    const [a, b] = targets(ID);
    expect(a).toMatchObject({ state: "failed" });
    expect(b!.release_id).toMatch(/^157336-2160/);
    expect(b!.release_id).not.toBe(`${ID}-${key}`);
    await advance(40_000);
    expect(targets(ID)[1]!.state).toBe("ready");
    await api("DELETE", `/api/titles/${ID}/play`);
  });

  it("put.io refusing the link outright counts as a failure too", async () => {
    const ID = 155;
    const real = fakeP().addTransfer;
    let refused = 0;
    fakeP().addTransfer = async (link, folder) => {
      if (/2160/.test(link) && !refused++) throw Object.assign(new Error("put.io /transfers/add → HTTP 400"), { status: 400 });
      return real(link, folder);
    };
    try {
      await api("POST", `/api/titles/${ID}/play`);
      await advance(5000);
      expect(targets(ID).map((x) => x.state)).toEqual(["failed", "transferring"]);
    } finally {
      fakeP().addTransfer = real;
      await api("DELETE", `/api/titles/${ID}/play`);
    }
  });

  it("stuck at 0 %: gives way after 15 minutes, but the last one left is kept waiting for", async () => {
    const ID = 335984;
    const { tr } = await first4k(ID);
    tr.durationMs = 10_000 * HOUR;
    await advance(10 * 60_000, 20_000);
    expect(targets(ID)).toHaveLength(1);
    await advance(6 * 60_000, 5000);
    expect(targets(ID)[0]).toMatchObject({ state: "failed", message: "Stalled" });
    expect(tr.cancelled).toBe(true);
    const second = targets(ID)[1]!;
    expect(second.release_id).toMatch(/^335984-2160/);
    if (second.state === "transferring") {
      transfer(ID, second.release_id.replace(/^\d+-/, ""))!.durationMs = 10_000 * HOUR;
      await advance(HOUR, 60_000);
      expect(targets(ID)).toHaveLength(2); // nothing else to try: keep waiting
      expect(targets(ID)[1]!.state).toBe("transferring");
    }
    await api("DELETE", `/api/titles/${ID}/play`);
  });

  it("a 1080p Blu-ray replaces a 1080p WEBRip, and a 4K copy found later still replaces that", async () => {
    const ID = 329865;
    const real = ctx.svc.chill.search;
    let has4k = false;
    const title = (await api<{ title: string }>("GET", `/api/titles/${ID}`)).title;
    ctx.svc.chill.search = async (q) => {
      const rs = await real(q);
      if (!q.startsWith(title)) return rs;
      return rs
        .filter((r) => r.id === `${ID}-1080hdr` || r.id === `${ID}-1080` || (has4k && r.id === `${ID}-2160hdr`))
        .map((r) => (r.id === `${ID}-1080hdr` ? { ...r, info: { ...r.info!, quality: "WEBRip", hdr: undefined } } : r.id === `${ID}-1080` ? { ...r, seeders: 6, info: { ...r.info!, quality: "BluRay" } } : r));
    };
    try {
      await api("POST", `/api/titles/${ID}/play`);
      await advance(2000);
      expect(ctx.db.prepare("SELECT release_id FROM acquisitions WHERE tmdb_id = ? AND tier = 'instant'").pluck().get(ID)).toBe(`${ID}-1080hdr`);
      expect(targets(ID).map((x) => x.release_id)).toEqual([`${ID}-1080`]);
      has4k = true;
      await advance(60_000, 5000);
      const playing = () => api<PlayStatus>("GET", `/api/titles/${ID}/play`).then((st) => ctx.db.prepare("SELECT release_id FROM variants WHERE id = ?").pluck().get(st.stream!.variantId));
      expect(await playing()).toBe(`${ID}-1080`);
      await advance(4 * 60_000, 5000);
      expect(targets(ID).map((x) => x.release_id)).toEqual([`${ID}-1080`, `${ID}-2160hdr`]);
      expect(await playing()).toBe(`${ID}-2160hdr`);
    } finally {
      ctx.svc.chill.search = real;
      await api("DELETE", `/api/titles/${ID}/play`);
    }
  });
});

describe("upgrade race: best copy first, the safe one as backup (D63)", () => {
  const rows = (id: number) => ctx.db.prepare("SELECT state, release_id, races, message FROM acquisitions WHERE tmdb_id = ? AND tier = 'target' ORDER BY id").all(id) as { state: string; release_id: string; races: number | null; message: string | null }[];
  const transfer = (id: number, key: string) => (ctx.svc.putio as FakePutio).state().transfers.filter((x) => x.name === `${id}.${key}`).at(-1)!;
  // The fast copy is SDR here, so neither 4K copy (HDR10 with 140 seeders, DV with 30) would switch seamlessly.
  const start = async (id: number) => {
    const real = ctx.svc.chill.search;
    ctx.svc.chill.search = async (q) => (await real(q)).map((r) => (r.id === `${id}-1080hdr` ? { ...r, info: { ...r.info!, hdr: undefined } } : r));
    try {
      await api("POST", `/api/titles/${id}/play`);
      await advance(2000);
    } finally {
      ctx.svc.chill.search = real;
    }
  };

  it("put.io delivers the better copy quickly: the safe one never starts", async () => {
    const ID = 244786;
    await start(ID);
    await advance(40_000);
    expect(rows(ID)).toMatchObject([{ state: "ready", release_id: `${ID}-2160dv` }]);
    await api("DELETE", `/api/titles/${ID}/play`);
  });

  it("the better copy is slow: the safe one joins after 90 s and wins; the slow one is dropped", async () => {
    const ID = 76341;
    await start(ID);
    transfer(ID, "2160dv").durationMs = 3_600_000;
    await advance(80_000, 5000);
    expect(rows(ID)).toHaveLength(1);
    await advance(50_000, 5000);
    expect(rows(ID)).toMatchObject([{ state: "cancelled", release_id: `${ID}-2160dv`, message: "Lost the race" }, { state: "ready", release_id: `${ID}-2160hdr` }]);
    expect(rows(ID)[1]!.races).not.toBeNull();
    expect(transfer(ID, "2160dv").cancelled).toBe(true);
    await api("DELETE", `/api/titles/${ID}/play`);
  });

  it("the backup failing leaves the better one running", async () => {
    const ID = 120467;
    await start(ID);
    transfer(ID, "2160dv").durationMs = 3_600_000;
    await advance(100_000, 1000);
    transfer(ID, "2160hdr").cancelled = true;
    await advance(20_000, 1000);
    expect(rows(ID).map((r) => r.state)).toEqual(["transferring", "failed"]);
    await api("DELETE", `/api/titles/${ID}/play`);
  });

  // The Apartment, 2026-12-26: once watching began, the "same edition" bonus went to every
  // release but the one downloading, so its duplicate listing outscored it and was raced.
  it("while the film plays, a slow upgrade races a different release, not a second listing of itself", async () => {
    const ID = 37799;
    const real = ctx.svc.chill.search;
    ctx.svc.chill.search = async (q) => {
      const by = new Map((await real(q)).map((r) => [r.id, r]));
      const dv = by.get(`${ID}-2160dv`)!;
      const small = by.get(`${ID}-1080hdr`)!;
      return [
        by.get(`${ID}-1080`)!,
        { ...dv, seeders: 15, sizeBytes: 28.41e9 },
        { ...dv, id: `${ID}-2160dv-again`, seeders: 9, sizeBytes: 28.45e9 },
        { ...small, id: `${ID}-1080dv`, seeders: 6, sizeBytes: 7e9, info: { ...small.info!, hdr: "DV" } },
      ];
    };
    try {
      await api("POST", `/api/titles/${ID}/play`);
      await advance(10_000);
      transfer(ID, "2160dv").durationMs = 3_600_000;
      const playing = ctx.db.prepare("SELECT id FROM variants WHERE tmdb_id = ? AND quality = 'instant' LIMIT 1").pluck().get(ID) as string;
      await api("POST", "/api/progress", { profileId: 1, tmdbId: ID, variantId: playing, positionS: 5, durationS: 7200, event: "heartbeat" });
      await advance(120_000, 5000);
      expect(rows(ID).map((r) => r.release_id)).toEqual([`${ID}-2160dv`, `${ID}-1080dv`]);
      expect(rows(ID)[1]!.races).not.toBeNull();
    } finally {
      ctx.svc.chill.search = real;
      await api("DELETE", `/api/titles/${ID}/play`);
    }
  });
});

describe("a release that starts in the wrong language (D70)", () => {
  // The Invite, 2026-12-28: "ITA ENG MULTI", Italian first and default, played in Italian.
  // The Italian track is another noise, so copies only line up when both use the English one.
  const dir = path.join(os.tmpdir(), "chill-test-audio");
  const dubbed = path.join(dir, "dubbed-v1.mkv");
  const only = (id: number, keys: string[], real: Ctx["svc"]["chill"]["search"]) => async (q: string) => (await real(q)).filter((r) => !r.id.startsWith(`${id}-`) || keys.includes(r.id.slice(`${id}-`.length)));
  const fakeP = () => ctx.svc.putio as FakePutio;
  let undo = () => {};

  beforeAll(async () => {
    if (fs.existsSync(dubbed)) return;
    fs.mkdirSync(dir, { recursive: true });
    const samples = await ensureSamples(SAMPLES_DIR, 60);
    const srt = path.join(dir, "s.srt");
    fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:04,000\nLine\n");
    const cover = path.join(dir, "cover.jpg");
    await runProcess("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64:d=1", "-frames:v", "1", "-update", "1", cover]);
    const font = path.join(dir, "font.ttf");
    fs.writeFileSync(font, "not really a font");
    await runProcess("ffmpeg", [
      "-y", "-v", "error", "-i", samples.instant, "-f", "lavfi", "-i", "anoisesrc=d=60:c=pink:r=48000:a=0.25:seed=99", "-f", "lavfi", "-i", "anoisesrc=d=60:c=brown:r=48000:a=0.25:seed=3", "-i", srt, "-i", srt,
      "-map", "0:v", "-map", "1:a", "-map", "0:a", "-map", "2:a", "-map", "3:s", "-map", "4:s", "-c:v", "copy", "-c:a:0", "ac3", "-ac:a:0", "6", "-c:a:1", "aac", "-c:a:2", "aac", "-c:s", "srt",
      "-metadata:s:a:0", "language=ita", "-metadata:s:a:1", "language=eng", "-metadata:s:a:2", "language=eng", "-metadata:s:a:2", "title=Commentary",
      "-metadata:s:s:0", "language=ita", "-metadata:s:s:1", "language=eng", "-disposition:a:0", "default", "-disposition:a:1", "0", "-disposition:a:2", "comment", "-disposition:s:0", "forced", "-disposition:s:1", "0",
      "-attach", font, "-metadata:s:t:0", "mimetype=application/x-truetype-font", "-attach", cover, "-metadata:s:t:1", "mimetype=image/jpeg", `${dubbed}.tmp.mkv`,
    ]);
    fs.renameSync(`${dubbed}.tmp.mkv`, dubbed);
  }, 60_000);
  afterEach(() => undo());

  /** put.io serves the dubbed file for `id`'s fast copy; chill.institute has only `keys`. */
  function serveDubbed(id: number, keys: string[]) {
    const p = fakeP();
    const { mediaPath, getFile, subtitles } = p;
    const search = ctx.svc.chill.search;
    const isIt = (fid: number) => p.state().files.some((f) => f.id === fid && f.fileType === "VIDEO" && f.name.startsWith(`${id}.1080hdr`));
    p.mediaPath = (fid) => (isIt(fid) ? dubbed : mediaPath(fid));
    p.getFile = async (fid) => (isIt(fid) ? { ...(await getFile(fid)), name: "Film.ITA.ENG.MULTI.mkv" } : getFile(fid));
    ctx.svc.chill.search = only(id, keys, search);
    undo = () => (Object.assign(p, { mediaPath, getFile, subtitles }), (ctx.svc.chill.search = search), (undo = () => {}));
  }
  const local = (id: number) => ctx.db.prepare("SELECT * FROM variants WHERE tmdb_id = ? AND location = 'local'").get(id) as { id: string; local_path: string; audio_codec: string } | undefined;
  /** How closely an extract of `input`'s track follows the film's own soundtrack (1 = the same). */
  async function likeTheFilm(input: string, track: number | null): Promise<number> {
    const film = await extractPcm((await ensureSamples(SAMPLES_DIR, 60)).instant, 10, 3);
    const it = await extractPcm(input, 10, 3.5, 8000, undefined, track);
    let best = 0;
    for (let lag = 0; lag < 2000; lag++) {
      let ab = 0, aa = 0, bb = 0;
      for (let i = 0; i < 8000; i++) (ab += film[i + 400]! * it[i + lag]!), (aa += film[i + 400]! ** 2), (bb += it[i + lag]! ** 2);
      best = Math.max(best, ab / Math.sqrt(aa * bb));
    }
    return best;
  }

  it("from put.io: the player is sent to the converted stream, which carries the English track (browser and TV)", async () => {
    const ID = 348;
    serveDubbed(ID, ["1080hdr", "2160hdr"]);
    const early: string[] = [];
    const ask = fakeP().subtitles;
    fakeP().subtitles = async (fid) => (early.push((await api<PlayStatus>("GET", `/api/titles/${ID}/play`)).phase), ask(fid));
    await api("POST", `/api/titles/${ID}/play`);
    await advance(9000);
    expect(early[0]).toBe("transferring"); // not offered before its tracks are known
    const s = (await api<PlayStatus>("GET", `/api/titles/${ID}/play`)).stream!;
    expect(s).toMatchObject({ needsAudioPick: true, audioCodec: "aac", audioChannels: 1, container: "mkv" });
    expect(s.audioTracks.map((t) => [t.language, t.current])).toEqual([["it", false], ["en", true], ["en", false]]); // for the TV, which switches itself (D73)
    for (const [format, codec] of [["", "aac"], ["&format=ts", "eac3"]]) {
      const { url } = await api<{ url: string }>("GET", `/api/stream/${s.variantId}/compat-start?t=0${format}`);
      expect((await probe(base + url)).audioCodec).toBe(codec);
      expect(await likeTheFilm(base + url, null)).toBeGreaterThan(0.8);
    }
    expect(await likeTheFilm(dubbed, 0)).toBeLessThan(0.3);

    // The better copy still lines up with it: by the English track, not the Italian one.
    await api("POST", "/api/progress", { profileId: 1, tmdbId: ID, variantId: s.variantId, positionS: 5, durationS: 60, event: "heartbeat" });
    events.length = 0;
    await advance(25_000);
    const up = events.find((e): e is { type: "upgrade"; upgrade: UpgradeReady } => e.type === "upgrade")!.upgrade;
    expect(up.b).toBeCloseTo(2.5, 1);
    expect(up.to.needsAudioPick).toBe(false);
    await api("DELETE", `/api/titles/${ID}/play`);
  });

  it("at home: English is moved first and made the default; nothing else changes", async () => {
    const ID = 578;
    serveDubbed(ID, ["1080hdr"]);
    await api("POST", `/api/titles/${ID}/play`);
    await advance(20_000);
    const home = local(ID)!;
    const file = path.join(ctx.cfg.libraryDir, home.local_path);
    const p = await probe(file);
    expect(p.audio!.map((a) => [a.language, a.codec, a.default, a.commentary])).toEqual([["eng", "aac", true, false], ["ita", "ac3", false, false], ["eng", "aac", false, true]]);
    expect(await likeTheFilm(file, 0)).toBeGreaterThan(0.95);
    expect(p.subtitles.map((x) => [x.language, x.forced])).toEqual([["ita", true], ["eng", false]]);
    const [was, is] = [await fileFacts(dubbed), await fileFacts(file)];
    expect(is.streams.filter((s) => s.type === "attachment" || s.flags.includes("attached_pic"))).toHaveLength(2);
    expect(is.streams.filter((s) => s.type === "video")).toHaveLength(2); // the film and its cover
    expect(is.streams.filter((s) => s.type === "video" && !s.flags.includes("attached_pic"))).toHaveLength(1);
    expect(Math.abs(is.durationS! - was.durationS!)).toBeLessThan(0.1);
    const md5 = async (f: string) => (await runProcess("ffmpeg", ["-v", "error", "-i", f, "-map", "0:v:0", "-c", "copy", "-f", "md5", "-"])).stdout.toString();
    expect(await md5(file)).toBe(await md5(dubbed)); // the picture is copied bit for bit
    expect(home.audio_codec).toBe("aac");
    expect((await api<PlayStatus>("GET", `/api/titles/${ID}/play`)).stream).toMatchObject({ variantId: home.id, needsAudioPick: false });
    expect(fs.readdirSync(path.join(ctx.cfg.libraryDir, ".partial"))).toEqual([]);
  });

  it("a track picked by hand plays at once, and is the one put first at home (D74)", async () => {
    const ID = 545611;
    serveDubbed(ID, ["1080hdr"]);
    const get = async () => (await api<PlayStatus>("GET", `/api/titles/${ID}/play`)).stream!;
    const pick = (variantId: string, index: number) => api<NonNullable<PlayStatus["stream"]>>("POST", `/api/titles/${ID}/audio`, { variantId, index });
    const heard = async (id: string) => likeTheFilm(base + (await api<{ url: string }>("GET", `/api/stream/${id}/compat-start?t=0`)).url, null);
    // No room at home yet: the choice is made while it plays from put.io.
    ctx.db.prepare("INSERT INTO settings (key, value_json) VALUES ('budgets', ?)").run(JSON.stringify({ local: { budgetBytes: 1e9 } }));
    await api("POST", `/api/titles/${ID}/play`);
    for (let i = 0; i < 40 && !(await get()); i++) await advance(500);
    const s = await get();
    expect(s.label).toContain("put.io");
    expect(s.audioTracks.map((t) => [t.label, t.codec, t.current])).toEqual([["Italian", "ac3", false], ["English", "aac", true], ["English · Commentary", "aac", false]]);
    expect(await pick(s.variantId, 0)).toMatchObject({ needsAudioPick: false, audioCodec: "ac3" }); // it's what the file starts with
    expect(await heard(s.variantId)).toBeLessThan(0.3);
    expect(await pick(s.variantId, 2)).toMatchObject({ needsAudioPick: true });
    const bad = await fetch(`${base}/api/titles/${ID}/audio`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ variantId: s.variantId, index: 7 }) });
    expect(bad.status).toBe(404);

    ctx.db.prepare("DELETE FROM settings WHERE key = 'budgets'").run();
    await advance(90_000);
    const h = await get();
    expect(h.label).toContain("Home");
    expect(h).toMatchObject({ needsAudioPick: false });
    expect(h.audioTracks.map((t) => [t.label, t.current])).toEqual([["English · Commentary", true], ["Italian", false], ["English", false]]);
    // Changing one's mind works on the copy home too.
    expect(await pick(h.variantId, 2)).toMatchObject({ needsAudioPick: true });
    expect(await heard(h.variantId)).toBeGreaterThan(0.8);
    expect((await get()).audioTracks.find((t) => t.current)?.label).toBe("English");
    await api("POST", `/api/variants/${h.variantId}/evict`);
  }, 30_000);

  it("no room for a second file: the copy comes home untouched, and plays through the converted stream", async () => {
    const ID = 105;
    serveDubbed(ID, ["1080hdr"]);
    // Room for the film (3.1 GB) but not for two of it.
    ctx.db.prepare("INSERT INTO settings (key, value_json) VALUES ('budgets', ?)").run(JSON.stringify({ local: { budgetBytes: 5e9 } }));
    try {
      await api("POST", `/api/titles/${ID}/play`);
      await advance(20_000);
      const home = local(ID)!;
      expect(fs.readFileSync(path.join(ctx.cfg.libraryDir, home.local_path)).equals(fs.readFileSync(dubbed))).toBe(true);
      expect((await api<PlayStatus>("GET", `/api/titles/${ID}/play`)).stream).toMatchObject({ variantId: home.id, needsAudioPick: true });
    } finally {
      ctx.db.prepare("DELETE FROM settings WHERE key = 'budgets'").run();
    }
  });

  it("a rewrite that fails leaves the untouched file", async () => {
    const out = path.join(dir, "out.avi");
    const { streams } = await fileFacts(dubbed);
    await expect(remuxAudioFirst(dubbed, out, streams, (await probe(dubbed)).audio![1]!)).rejects.toThrow(/can't rewrite/);
    expect(fs.existsSync(out)).toBe(false);
    const ID = 329;
    serveDubbed(ID, ["1080hdr"]);
    const p = fakeP();
    const named = p.getFile;
    p.getFile = async (fid) => ({ ...(await named(fid)), name: "Film.avi" }); // a container it won't rewrite
    await api("POST", `/api/titles/${ID}/play`);
    await advance(20_000);
    expect(fs.readFileSync(path.join(ctx.cfg.libraryDir, local(ID)!.local_path)).equals(fs.readFileSync(dubbed))).toBe(true);
  });

  it("a copy measured before tracks were recorded is measured again, then handled the same", async () => {
    const ID = 313369;
    serveDubbed(ID, ["1080hdr"]);
    await api("POST", `/api/titles/${ID}/play`);
    await advance(9000);
    const s = (await api<PlayStatus>("GET", `/api/titles/${ID}/play`)).stream!;
    const v = ctx.db.prepare("SELECT id, local_path FROM variants WHERE id = ?").get(s.variantId) as { id: string; local_path: string | null };
    if (v.local_path) fs.copyFileSync(dubbed, path.join(ctx.cfg.libraryDir, v.local_path)); // as the old code left it
    ctx.db.prepare("UPDATE variants SET audio_codec = 'ac3', probe_json = json_remove(probe_json, '$.audio') WHERE id = ?").run(v.id);
    expect((await api<PlayStatus>("GET", `/api/titles/${ID}/play`)).stream!.needsAudioPick).toBe(false); // not known yet
    await advance(2000);
    expect((await api<PlayStatus>("GET", `/api/titles/${ID}/play`)).stream).toMatchObject({ needsAudioPick: true, audioCodec: "aac" });
    expect(backfillAudio(ctx)).toBe(0);
  });
});

describe("two copies of a film at home (D71)", () => {
  const ID = 419430;
  type Row = { id: string; local_path: string };
  const home = () => ctx.db.prepare("SELECT id, local_path FROM variants WHERE tmdb_id = ? AND location = 'local' ORDER BY created_at, rowid").all(ID) as Row[];
  const abs = (r: Row, ext?: string) => path.join(ctx.cfg.libraryDir, ext ? r.local_path.replace(/\.\w+$/, ext) : r.local_path);
  const evict = (id: string) => api("POST", `/api/variants/${id}/evict`);

  it("the same resolution twice: each keeps its own file and subtitles", async () => {
    const search = ctx.svc.chill.search;
    ctx.svc.chill.search = async (q) => (await search(q)).filter((r) => !r.id.startsWith(`${ID}-`) || r.id === `${ID}-1080hdr`);
    try {
      await api("POST", `/api/titles/${ID}/play`);
      await advance(20_000);
      const [first] = home();
      const bytes = fs.readFileSync(abs(first!));
      // Another 1080p release, already on put.io, comes home as well.
      const cols = (ctx.db.prepare("SELECT name FROM pragma_table_info('variants')").pluck().all() as string[]).filter((c) => !["id", "location", "local_path", "putio_file_id", "release_id", "subs_checked_at", "trickplay_json", "quality"].includes(c));
      const p = ctx.svc.putio as FakePutio;
      const file = { id: 777001, name: "Other.mp4", size: 5e9, fileType: "VIDEO", parentId: await p.ensureFolder(ctx.cfg.putioFolder), sample: "target" as const };
      p.state().files.push(file);
      ctx.db.prepare(`INSERT INTO variants (id, location, putio_file_id, release_id, quality, ${cols.join()}) SELECT 'v_other', 'putio', 777001, 'other-release', 'target', ${cols.join()} FROM variants WHERE id = ?`).run(first!.id);
      ctx.jobs.enqueue("mirror.download", { variantId: "v_other" });
      await advance(5000);
      const [a, b] = home();
      expect(a).toEqual(first);
      expect(b!.local_path).toBe(a!.local_path.replace(".mp4", " copy 2.mp4"));
      expect(fs.readFileSync(abs(a!)).equals(bytes)).toBe(true); // the first file is untouched
      expect(fs.readFileSync(abs(b!)).equals(bytes)).toBe(false);
      const sidecars = (r: Row) => ctx.db.prepare("SELECT ref FROM subtitles WHERE variant_id = ? AND source = 'sidecar'").pluck().all(r.id);
      for (const r of [a!, b!]) expect(sidecars(r)).toEqual([r.local_path.replace(".mp4", ".en.srt")]);
      // Deleting the first takes its own subtitles with it, not the second's.
      await evict(a!.id);
      expect([fs.existsSync(abs(a!)), fs.existsSync(abs(a!, ".en.srt"))]).toEqual([false, false]);
      expect([fs.existsSync(abs(b!)), fs.existsSync(abs(b!, ".en.srt"))]).toEqual([true, true]);
    } finally {
      ctx.svc.chill.search = search;
    }
  });

  it("two records of one file (left by the old naming): deleting one keeps the file, deleting both removes it", async () => {
    const [b] = home();
    const cols = (ctx.db.prepare("SELECT name FROM pragma_table_info('variants')").pluck().all() as string[]).filter((c) => c !== "id");
    ctx.db.prepare(`INSERT INTO variants (id, ${cols.join()}) SELECT 'v_shared', ${cols.join()} FROM variants WHERE id = ?`).run(b!.id);
    await evict(b!.id);
    expect(home().map((r) => r.id)).toEqual(["v_shared"]);
    expect([fs.existsSync(abs(b!)), fs.existsSync(abs(b!, ".en.srt"))]).toEqual([true, true]);
    await evict("v_shared");
    expect(fs.existsSync(path.dirname(abs(b!)))).toBe(false);
  });

  it("two records of one put.io file: the same", async () => {
    const p = ctx.svc.putio as FakePutio;
    p.state().files.push({ id: 777002, name: "Shared.mp4", size: 5e9, fileType: "VIDEO", parentId: await p.ensureFolder(ctx.cfg.putioFolder), sample: "instant" });
    for (const id of ["v_p1", "v_p2"]) ctx.db.prepare("INSERT INTO variants (id, tmdb_id, location, quality, putio_file_id, size_bytes, label, created_at) VALUES (?, ?, 'putio', 'instant', 777002, 5e9, 'x', ?)").run(id, ID, t);
    const there = () => p.state().files.some((f) => f.id === 777002);
    await evict("v_p1");
    expect(there()).toBe(true);
    await evict("v_p2");
    expect(there()).toBe(false);
  });
});

describe("a fast copy that arrives after the better one (D72)", () => {
  type Row = { id: string; location: string; quality: string; superseded_by: string | null };
  const rows = (id: number) => ctx.db.prepare("SELECT id, location, quality, superseded_by FROM variants WHERE tmdb_id = ? ORDER BY created_at, rowid").all(id) as Row[];
  const mirrored = (variantId: string) => ctx.db.prepare("SELECT COUNT(*) FROM jobs WHERE type = 'mirror.download' AND json_extract(payload_json, '$.variantId') = ?").pluck().get(variantId);

  it("isn't copied home or offered as an upgrade, and leaves put.io", async () => {
    const ID = 152601;
    await api("POST", `/api/titles/${ID}/play`);
    await advance(2000);
    const slow = (ctx.svc.putio as FakePutio).state().transfers.find((x) => x.name === `${ID}.1080hdr`)!;
    slow.durationMs = 60_000;
    await advance(40_000);
    const [home] = rows(ID).filter((v) => v.location === "local");
    expect(home).toMatchObject({ quality: "target" });
    const watching = () => api("POST", "/api/progress", { profileId: 1, tmdbId: ID, variantId: home!.id, positionS: 10, durationS: 60, event: "heartbeat" });
    await watching();
    events.length = 0;
    await advance(19_000);
    await watching();
    await advance(10_000);
    const fast = ctx.db.prepare("SELECT variant_id AS id, reason FROM storage_events WHERE tier = 'putio' AND action = 'evict' ORDER BY storage_events.id DESC LIMIT 1").get() as { id: string; reason: string };
    expect(ctx.db.prepare("SELECT state FROM acquisitions WHERE tmdb_id = ? AND tier = 'instant'").pluck().get(ID)).toBe("ready"); // it did arrive
    expect(fast).toMatchObject({ reason: "superseded" });
    expect(mirrored(fast.id)).toBe(0);
    expect(rows(ID)).toEqual([home]);
    expect(events.filter((e) => e.type === "upgrade")).toEqual([]);
    await api("POST", "/api/progress", { profileId: 1, tmdbId: ID, variantId: home!.id, positionS: 30, durationS: 60, event: "stop" });
  });

  /** A put.io copy of `id`, as if it had just arrived. */
  async function arrive(id: number, vid: string, fileId: number, quality: "instant" | "target", dr = "HDR10") {
    const p = ctx.svc.putio as FakePutio;
    p.state().files.push({ id: fileId, name: `${vid}.mp4`, size: 5e9, fileType: "VIDEO", parentId: await p.ensureFolder(ctx.cfg.putioFolder), sample: quality === "target" ? "target" : "instant" });
    ctx.db
      .prepare("INSERT INTO variants (id, tmdb_id, location, quality, release_id, putio_file_id, size_bytes, resolution, dynamic_range, label, duration_s, ready, created_at) VALUES (?, ?, 'putio', ?, ?, ?, 5e9, 2160, ?, ?, 60, 1, ?)")
      .run(vid, id, quality, `rel-${vid}`, fileId, dr, vid, t);
  }
  const locals = (id: number) => rows(id).filter((v) => v.location === "local");

  it("the copy job looks again: before it starts, and when the download is done", async () => {
    const ID = 324857;
    await arrive(ID, "v_fast1", 778001, "instant");
    await arrive(ID, "v_best1", 778002, "target");
    const p = ctx.svc.putio as FakePutio;
    const real = p.downloadUrl;
    const fetched: number[] = [];
    p.downloadUrl = async (id) => (fetched.push(id), real(id));
    ctx.jobs.enqueue("mirror.download", { variantId: "v_fast1" });
    await advance(3000);
    p.downloadUrl = real;
    expect(fetched).not.toContain(778001); // never even started
    expect(locals(ID)).toEqual([]);

    const LATE = 862;
    await arrive(LATE, "v_fast2", 778003, "instant");
    p.downloadUrl = async (id) => {
      p.downloadUrl = real;
      await arrive(LATE, "v_best2", 778004, "target"); // while the fast one downloads
      return real(id);
    };
    ctx.jobs.enqueue("mirror.download", { variantId: "v_fast2" });
    await advance(5000);
    expect(p.downloadUrl).toBe(real);
    expect(locals(LATE)).toEqual([]);
    expect(rows(LATE).map((v) => v.id)).toEqual(["v_best2"]); // the fast one is gone from put.io too
    expect(fs.readdirSync(path.join(ctx.cfg.libraryDir, ".partial"))).toEqual([]);
  });

  it("a lower-quality copy is never an upgrade, even one prepared earlier", async () => {
    const ID = 872585;
    await arrive(ID, "v_best3", 778005, "target");
    await arrive(ID, "v_fast3", 778006, "instant", "DV");
    expect(await prepareUpgrade(ctx, "v_best3", "v_fast3")).toBeNull();
    const up = await prepareUpgrade(ctx, "v_fast3", "v_best3");
    expect(up).toMatchObject({ better: true, to: { variantId: "v_best3" } });
    ctx.db.prepare("UPDATE settings SET value_json = ? WHERE key = ?").run(JSON.stringify({ ...up, fromVariantId: "v_best3", to: { ...up!.to, variantId: "v_fast3" } }), `upgrade:${ID}`);
    expect(pendingUpgrade(ctx, ID, "v_best3")).toBeNull();
  });
});

describe("room for the copy home", () => {
  // The Apartment, 2026-12-26: the running copy job counted its own film as already stored,
  // so with an empty 50 GB library a 28.4 GB film waited for space forever.
  it("a film over half the home limit fits an empty library", async () => {
    const ID = 10681;
    ctx.db.prepare("INSERT INTO settings (key, value_json) VALUES ('budgets', ?)").run(JSON.stringify({ local: { budgetBytes: 30e9 } }));
    try {
      await api("POST", `/api/titles/${ID}/play`);
      await advance(60_000);
      const home = ctx.db.prepare("SELECT resolution, size_bytes FROM variants WHERE tmdb_id = ? AND location = 'local' AND quality = 'target'").get(ID) as { resolution: number; size_bytes: number } | undefined;
      expect(home?.resolution).toBe(2160);
      expect(home!.size_bytes).toBeGreaterThan(15e9);
    } finally {
      ctx.db.prepare("DELETE FROM settings WHERE key = 'budgets'").run();
      await api("DELETE", `/api/titles/${ID}/play`);
    }
  });
});

describe("subtitles put.io finds late", () => {
  // Like the player: heartbeat from the moment the fast copy is ready, so it stays
  // on put.io while it plays and can be asked again. Returns the playing copy.
  async function startWatching(tmdbId: number) {
    await api("POST", `/api/titles/${tmdbId}/play`);
    for (let i = 0; i < 30; i++) {
      await advance(1000);
      const st = await api<PlayStatus>("GET", `/api/titles/${tmdbId}/play`);
      // In real use playback starts on put.io minutes before the copy lands home
      // (here copying home is instant), so watch the put.io copy.
      const putio = ctx.db.prepare("SELECT id FROM variants WHERE tmdb_id = ? AND location = 'putio' ORDER BY created_at LIMIT 1").pluck().get(tmdbId) as string | undefined;
      if (st.phase === "ready" && putio) {
        await api("POST", "/api/progress", { profileId: 1, tmdbId, variantId: putio, positionS: 60, durationS: 6000, event: "heartbeat" });
        return putio;
      }
    }
    throw new Error("never ready");
  }
  async function keepWatching(tmdbId: number, variantId: string, minutes: number) {
    for (let m = 0; m < minutes; m++) {
      await api("POST", "/api/progress", { profileId: 1, tmdbId, variantId, positionS: 60 + m, durationS: 6000, event: "heartbeat" });
      await advance(60_000, 20_000);
    }
  }
  const only1080 = (q: string, real: Ctx["svc"]["chill"]["search"]) => real(q).then((rs) => rs.filter((r) => r.info?.resolution !== "2160p"));

  it("asks again after an empty first answer, and tells the player when they turn up", async () => {
    const DRIVE = 64690;
    const realSubs = ctx.svc.putio.subtitles.bind(ctx.svc.putio);
    const realSearch = ctx.svc.chill.search;
    let asks = 0;
    const from = t + 4 * 60_000; // put.io finds them about four minutes in
    ctx.svc.putio.subtitles = async (id) => (asks++, t < from ? [] : realSubs(id));
    ctx.svc.chill.search = (q) => (q.startsWith("Drive") ? only1080(q, realSearch) : realSearch(q)); // one copy only
    const tracks = (v: string) => ctx.db.prepare("SELECT language FROM subtitles WHERE variant_id = ? AND source = 'putio'").pluck().all(v) as string[];
    const open = (v: string) => ctx.db.prepare("SELECT label FROM subtitles WHERE variant_id = ? AND source = 'opensubtitles'").pluck().all(v) as string[];
    try {
      const playing = await startWatching(DRIVE);
      expect(tracks(playing)).toEqual([]);
      expect(open(playing)).toEqual(["English · OpenSubtitles"]); // meanwhile, the open source fills in
      const before = asks;
      events.length = 0;
      await keepWatching(DRIVE, playing, 6);
      expect(asks).toBe(before + 1); // the 5-minute retry
      expect(tracks(playing)).toContain("en");
      expect(open(playing)).toEqual([]); // put.io's own English replaces it
      expect(events.some((e) => e.type === "subtitles" && e.tmdbId === DRIVE && e.variantId === playing)).toBe(true);
    } finally {
      ctx.svc.putio.subtitles = realSubs;
      ctx.svc.chill.search = realSearch;
      await api("DELETE", `/api/titles/${DRIVE}/play`);
    }
  });

  it("stops after the last retry when put.io never has any", async () => {
    const NCFOM = 6977; // No Country for Old Men: one copy only, so the fast copy is the one asked
    const realSubs = ctx.svc.putio.subtitles.bind(ctx.svc.putio);
    const realSearch = ctx.svc.chill.search;
    const asked: number[] = [];
    ctx.svc.putio.subtitles = async (id) => (asked.push(id), []);
    ctx.svc.chill.search = (q) => (q.startsWith("No Country") ? only1080(q, realSearch) : realSearch(q));
    try {
      const playing = await startWatching(NCFOM);
      const fid = ctx.db.prepare("SELECT putio_file_id FROM variants WHERE id = ?").pluck().get(playing) as number;
      await keepWatching(NCFOM, playing, 90);
      const n = asked.filter((x) => x === fid).length; // at download (once or twice: the player can ask too), then 5, 20 and 60 min
      expect(n).toBeGreaterThanOrEqual(4);
      expect(n).toBeLessThanOrEqual(5);
      expect(ctx.db.prepare("SELECT COUNT(*) FROM jobs WHERE type = 'subtitles.recheck' AND state = 'queued'").pluck().get()).toBe(0);
    } finally {
      ctx.svc.putio.subtitles = realSubs;
      ctx.svc.chill.search = realSearch;
      await api("DELETE", `/api/titles/${NCFOM}/play`);
    }
  });

  it("gives the home copy the subtitles put.io found late, so they're there after reopening", async () => {
    const SICARIO = 273481;
    const realSubs = ctx.svc.putio.subtitles.bind(ctx.svc.putio);
    const realSearch = ctx.svc.chill.search;
    const from = t + 4 * 60_000; // nothing at download (or when copied home); put.io finds them ~4 min in
    ctx.svc.putio.subtitles = async (id) => (t < from ? [] : realSubs(id));
    ctx.svc.chill.search = (q) => (q.startsWith("Sicario") ? only1080(q, realSearch) : realSearch(q));
    try {
      const playing = await startWatching(SICARIO);
      await keepWatching(SICARIO, playing, 7); // put.io finds them on the 5-minute retry
      const home = ctx.db.prepare("SELECT id FROM variants WHERE tmdb_id = ? AND location = 'local'").pluck().get(SICARIO) as string;
      expect(home).toBeTruthy();
      expect((ctx.db.prepare("SELECT language FROM subtitles WHERE variant_id = ?").pluck().all(home) as string[])).toContain("en");
    } finally {
      ctx.svc.putio.subtitles = realSubs;
      ctx.svc.chill.search = realSearch;
      await api("DELETE", `/api/titles/${SICARIO}/play`);
    }
  });
});

describe("open subtitles (keyless) when a copy has no English", () => {
  it("adds the best open file, serves it as WebVTT, and syncs it to the home copy's speech", async () => {
    const PRISONERS = 146233;
    const realSubs = ctx.svc.putio.subtitles.bind(ctx.svc.putio);
    const realList = ctx.svc.subs!.list.bind(ctx.svc.subs);
    const asked: unknown[] = [];
    const realSearch = ctx.svc.chill.search;
    ctx.svc.putio.subtitles = async () => []; // put.io never has any for this one
    ctx.svc.subs!.list = async (q) => (asked.push(q), realList(q));
    // One copy (the 1080p one has no subtitles inside), so it's the one copied home.
    ctx.svc.chill.search = (q) => (q.startsWith("Prisoners") ? realSearch(q).then((rs) => rs.filter((r) => r.info?.resolution !== "2160p")) : realSearch(q));
    try {
      await api("POST", `/api/titles/${PRISONERS}/play`);
      await advance(60_000, 2000);
      const st = await api<PlayStatus>("GET", `/api/titles/${PRISONERS}/play`);
      const os = st.stream!.subtitles.find((x) => x.label === "English · OpenSubtitles");
      expect(os).toBeTruthy();
      expect(asked[0]).toMatchObject({ imdbId: "tt1392214" });
      const vtt = await (await fetch(base + os!.url)).text();
      expect(vtt).toMatch(/^WEBVTT/);
      expect(vtt).toContain("[OS]");
      // The home copy was fingerprinted for the lookup, and its open file got a sync attempt.
      const home = ctx.db.prepare("SELECT id FROM variants WHERE tmdb_id = ? AND location = 'local'").pluck().get(PRISONERS) as string;
      expect(asked.some((q) => !!(q as { hash?: unknown }).hash)).toBe(true);
      const row = ctx.db.prepare("SELECT sync_state FROM subtitles WHERE variant_id = ? AND source = 'opensubtitles'").get(home) as { sync_state: string | null };
      expect(["synced", "unsure"]).toContain(row.sync_state);
    } finally {
      ctx.svc.putio.subtitles = realSubs;
      ctx.svc.subs!.list = realList;
      ctx.svc.chill.search = realSearch;
      await api("DELETE", `/api/titles/${PRISONERS}/play`);
    }
  });

  it("isn't used when the copy has English of its own", () => {
    const both = ctx.db
      .prepare("SELECT COUNT(*) FROM subtitles o WHERE o.source = 'opensubtitles' AND EXISTS (SELECT 1 FROM subtitles s WHERE s.variant_id = o.variant_id AND s.source != 'opensubtitles' AND s.language = 'en')")
      .pluck()
      .get();
    expect(both).toBe(0);
    expect(ctx.db.prepare("SELECT COUNT(*) FROM subtitles WHERE source != 'opensubtitles' AND language = 'en'").pluck().get()).toBeGreaterThan(0);
  });
});

describe("movie search doesn't hang on chill.institute", () => {
  type R = { tmdbId: number; title: string }[];
  it("asks chill.institute only when the catalog has nothing starting with the query", async () => {
    const real = ctx.svc.chill.search;
    let calls = 0;
    ctx.svc.chill.search = async (q) => (calls++, real(q));
    try {
      for (const q of ["inte", "inter", "interst"]) expect((await api<R>("GET", `/api/search?q=${q}`))[0]!.title).toBe("Interstellar");
      expect(calls).toBe(0); // the on-screen keyboard's letter-by-letter searches stay off chill.institute
    } finally {
      ctx.svc.chill.search = real;
    }
  });

  it("finds a film only chill.institute knows (the catalog's search missed it)", async () => {
    const real = ctx.svc.tmdb.search;
    ctx.svc.tmdb.search = async () => [];
    try {
      const r = await api<R>("GET", "/api/search?q=the%20grand%20budapest%20hotel");
      expect(r.map((x) => x.title)).toContain("The Grand Budapest Hotel");
    } finally {
      ctx.svc.tmdb.search = real;
    }
  });

  it("answers from the catalog after a short wait when chill.institute is stuck", async () => {
    const real = ctx.svc.chill.search;
    ctx.svc.chill.search = () => new Promise(() => {}); // never answers
    try {
      const started = Date.now();
      const r = await api<R>("GET", "/api/search?q=zebra%20crossing%20nowhere");
      const took = Date.now() - started;
      expect(r).toEqual([]);
      expect(took).toBeGreaterThanOrEqual(CHILL_SEARCH_BUDGET_MS - 100);
      expect(took).toBeLessThan(CHILL_SEARCH_BUDGET_MS + 1500);
    } finally {
      ctx.svc.chill.search = real;
    }
  });
});

describe("search by people (TMDB on)", () => {
  const VILLENEUVE = [438631, 693134, 335984, 329865, 273481, 146233]; // Dune, Part Two, Blade Runner 2049, Arrival, Sicario, Prisoners
  type P = { id: number; name: string; department: string | null; knownFor: string[] };

  it("a full name leads the movie results with their films, and lists them under People", async () => {
    const r = await api<{ tmdbId: number }[]>("GET", "/api/search?q=denis%20villeneuve");
    expect(new Set(r.slice(0, 6).map((x) => x.tmdbId))).toEqual(new Set(VILLENEUVE));
    const people = await api<P[]>("GET", "/api/search/people?q=denis%20villeneuve");
    expect(people[0]).toMatchObject({ name: "Denis Villeneuve", department: "Directing" });
    expect(people[0]!.knownFor.length).toBeGreaterThan(0);
  });

  it("a surname finds them too, after any exact title match", async () => {
    const r = await api<{ tmdbId: number }[]>("GET", "/api/search?q=nolan");
    expect(r.map((x) => x.tmdbId)).toEqual(expect.arrayContaining([27205, 157336, 155, 872585])); // Inception, Interstellar, The Dark Knight, Oppenheimer
    const heat = await api<{ tmdbId: number }[]>("GET", "/api/search?q=heat");
    expect(heat[0]!.tmdbId).toBe(HEAT); // a title search is still a title search
  });

  it("a person's page lists their films, best known first", async () => {
    const [p] = await api<P[]>("GET", "/api/search/people?q=villeneuve");
    const d = await api<P & { movies: { tmdbId: number }[] }>("GET", `/api/people/${p!.id}`);
    expect(d.name).toBe("Denis Villeneuve");
    expect(new Set(d.movies.map((m) => m.tmdbId))).toEqual(new Set(VILLENEUVE));
  });

  it("with TMDB off there are no people, and title search is unchanged", async () => {
    const off = { ...ctx, catalog: fixedGate("cinemeta") };
    expect(await searchPeople(off, "denis villeneuve")).toEqual([]);
    expect(await person(off, 9_100_000)).toBeNull();
  });
});

describe("the Resume hero", () => {
  type H = { hero: { tmdbId: number; title: string; positionS: number; durationS: number; progress: number } | null };
  it("is empty until something is unfinished, then leads with the latest; finishing it clears it", async () => {
    const p = await api<{ id: number }>("POST", "/api/profiles", { name: "Resumer" });
    expect((await api<H>("GET", `/api/home?profile=${p.id}`)).hero).toBeNull();
    const at = (tmdbId: number, positionS: number, event = "stop") => api("POST", "/api/progress", { profileId: p.id, tmdbId, variantId: "none", positionS, durationS: 6000, event });
    for (const id of [603, 157336]) await api("GET", `/api/titles/${id}?profile=${p.id}`); // opened before played, as in the app
    await at(603, 1200); // The Matrix, 20 min in
    await advance(1000);
    await at(157336, 2400); // Interstellar, 40 min in — the latest
    const h = (await api<H>("GET", `/api/home?profile=${p.id}`)).hero!;
    expect(h).toMatchObject({ tmdbId: 157336, title: "Interstellar", positionS: 2400, durationS: 6000 });
    expect(h.progress).toBeCloseTo(0.4, 3);
    // Continue Watching holds the rest, not the hero again.
    const rows = (await api<{ rows: { id: string; items: { tmdbId: number }[] }[] }>("GET", `/api/home?profile=${p.id}`)).rows;
    expect(rows.find((r) => r.id === "continue")?.items.map((i) => i.tmdbId)).toEqual([603]);
    await advance(1000);
    await at(157336, 6000, "end"); // finished
    expect((await api<H>("GET", `/api/home?profile=${p.id}`)).hero?.tmdbId).toBe(603);
  });
});

describe("home rows follow what a profile watches", () => {
  type Home = { rows: { id: string; title: string; items: { tmdbId: number }[] }[] };
  it("Horror rises to the first genre row, and 'Because you watched' skips what was seen", async () => {
    const p = await api<{ id: number }>("POST", "/api/profiles", { name: "Horror fan" });
    const before = await api<Home>("GET", `/api/home?profile=${p.id}`);
    const genres = (h: Home) => h.rows.filter((r) => r.id.startsWith("genre-")).map((r) => r.id);
    expect(genres(before)[0]).toBe("genre-action");
    expect(before.rows.some((r) => r.id.startsWith("because"))).toBe(false);

    const seen = [348, 578, 419430]; // Alien, Jaws, Get Out
    for (const tmdbId of seen) {
      await api("POST", "/api/progress", { profileId: p.id, tmdbId, variantId: "none", positionS: 100, durationS: 100, event: "end" });
      await advance(1000);
    }
    const after = await api<Home>("GET", `/api/home?profile=${p.id}`);
    expect(genres(after)[0]).toBe("genre-horror");
    const because = after.rows.filter((r) => r.id.startsWith("because"));
    expect(because[0]!.title).toBe("Because you watched Get Out");
    const shown = because.flatMap((r) => r.items.map((i) => i.tmdbId));
    expect(shown.some((id) => seen.includes(id))).toBe(false);
    expect(new Set(shown).size).toBe(shown.length); // the two rows never repeat a film
    expect(because.length).toBe(2); // TMDB on: a row for each of the two latest films
    // TMDB off (Cinemeta has no real recommendations): one row at most.
    const off = await home({ ...ctx, catalog: fixedGate("cinemeta") }, p.id);
    expect(off.rows.filter((r) => r.id.startsWith("because")).length).toBe(1);
    // Another profile's home is untouched.
    expect(genres(await api<Home>("GET", "/api/home?profile=1"))[0]).not.toBe("genre-horror");
  });
});

describe("TV shows", () => {
  const ST = "tt4574334"; // Stranger Things (fake: Netflix, 2 seasons × 3 episodes)
  type Ep = { tmdbId: number; season: number; episode: number; name: string; progress: number | null; watched: boolean };
  type Show = { title: string; seasons: { number: number }[]; next: { tmdbId: number; season: number; episode: number; resume: boolean } | null };

  it("lists shows by service, with search", async () => {
    const home = await api<{ rows: { id: string; title: string; items: { showId?: string; kind?: string }[] }[] }>("GET", "/api/shows");
    const nf = home.rows.find((r) => r.id === "tv-netflix")!;
    expect(nf.title).toBe("Popular on Netflix");
    expect(nf.items[0]).toMatchObject({ kind: "show", showId: ST });
    expect(home.rows.map((r) => r.id)).toEqual(expect.arrayContaining(["tv-hbo_max", "tv-amc_plus"]));
    const found = await api<{ showId: string }[]>("GET", "/api/shows/search?q=stranger");
    expect(found.map((s) => s.showId)).toContain(ST);
  });

  it("opens a show with seasons, episodes, and 'play S1 E1'", async () => {
    const show = await api<Show>("GET", `/api/shows/${ST}`);
    expect(show.title).toBe("Stranger Things");
    expect(show.seasons.map((s) => s.number)).toEqual([1, 2]);
    expect(show.next).toMatchObject({ season: 1, episode: 1, resume: false });
    const eps = await api<Ep[]>("GET", `/api/shows/${ST}/seasons/1`);
    expect(eps.map((e) => e.episode)).toEqual([1, 2, 3]);
    expect(eps.every((e) => e.tmdbId < 0)).toBe(true);
    expect(eps[0]!.tmdbId).toBe(show.next!.tmdbId);
  });

  it("plays an episode end to end: chill's pick, one copy (no 4K upgrade), home under TV Shows/", async () => {
    const [e1] = await api<Ep[]>("GET", `/api/shows/${ST}/seasons/1`);
    await api("POST", `/api/titles/${e1!.tmdbId}/play`);
    await advance(15_000);
    const st = await api<PlayStatus>("GET", `/api/titles/${e1!.tmdbId}/play`);
    expect(st.phase).toBe("ready");
    expect(st.stream?.label).toContain("1080p WEB-DL");
    expect(ctx.db.prepare("SELECT COUNT(*) FROM acquisitions WHERE tmdb_id = ? AND tier = 'target'").pluck().get(e1!.tmdbId)).toBe(0);
    const local = ctx.db.prepare("SELECT local_path FROM variants WHERE tmdb_id = ? AND location = 'local'").pluck().get(e1!.tmdbId) as string;
    expect(local).toBe("TV Shows/Stranger Things (2016)/Season 01/Stranger Things (2016) - S01E01 - Chapter 11.mp4");
    const d = await api<{ title: string; tagline: string }>("GET", `/api/titles/${e1!.tmdbId}`);
    expect(d).toMatchObject({ title: "Stranger Things · S1 E1", tagline: "Chapter 11" });
  });

  it("resumes from Continue Watching, then moves on to the next episode", async () => {
    const [e1, e2] = await api<Ep[]>("GET", `/api/shows/${ST}/seasons/1`);
    const v = ctx.db.prepare("SELECT id FROM variants WHERE tmdb_id = ? ORDER BY location = 'local' DESC").pluck().get(e1!.tmdbId) as string;
    await api("POST", "/api/progress", { profileId: 1, tmdbId: e1!.tmdbId, variantId: v, positionS: 60, durationS: 180, event: "stop" });
    type H = { hero: { tmdbId: number; kind?: string; subtitle?: string; positionS: number } | null; rows: { items: { tmdbId: number }[] }[] };
    // Shows are hidden by default: Home has no episodes, as hero or in a row.
    const hidden = await api<H>("GET", "/api/home");
    expect([hidden.hero, ...hidden.rows.flatMap((r) => r.items)].filter((t) => t && t.tmdbId < 0)).toEqual([]);
    ctx.cfg.shows = true;
    const home = await api<H>("GET", "/api/home").finally(() => (ctx.cfg.shows = false));
    // Switched on, the latest unfinished thing leads Home as the Resume hero.
    expect(home.hero).toMatchObject({ tmdbId: e1!.tmdbId, kind: "episode", subtitle: "S1 E1 · Chapter 11", positionS: 60 });
    expect((await api<Show>("GET", `/api/shows/${ST}`)).next).toMatchObject({ tmdbId: e1!.tmdbId, resume: true });

    await api("POST", "/api/progress", { profileId: 1, tmdbId: e1!.tmdbId, variantId: v, positionS: 179, durationS: 180, event: "end" });
    expect(await api("GET", `/api/titles/${e1!.tmdbId}/next`)).toMatchObject({ tmdbId: e2!.tmdbId, season: 1, episode: 2 });
    expect((await api<Show>("GET", `/api/shows/${ST}`)).next).toMatchObject({ tmdbId: e2!.tmdbId, resume: false });
  });

  it("rolls from a season finale into the next season, and ends after the last episode", async () => {
    const s1 = await api<Ep[]>("GET", `/api/shows/${ST}/seasons/1`);
    const s2 = await api<Ep[]>("GET", `/api/shows/${ST}/seasons/2`);
    expect(await api("GET", `/api/titles/${s1[2]!.tmdbId}/next`)).toMatchObject({ tmdbId: s2[0]!.tmdbId, season: 2, episode: 1 });
    expect(await api("GET", `/api/titles/${s2[2]!.tmdbId}/next`)).toBeNull();
    expect(await api("GET", `/api/titles/${HEAT}/next`)).toBeNull(); // films have no next
  });

  it("prefetching the next episode doesn't clear the one being watched", async () => {
    const [e1, e2] = await api<Ep[]>("GET", `/api/shows/${ST}/seasons/1`);
    await api("POST", `/api/titles/${e2!.tmdbId}/prefetch`);
    await advance(15_000);
    expect((await api<PlayStatus>("GET", `/api/titles/${e2!.tmdbId}/play`)).phase).toBe("ready");
    expect(ctx.db.prepare("SELECT COUNT(*) FROM variants WHERE tmdb_id = ? AND location = 'local'").pluck().get(e1!.tmdbId)).toBe(1);
  });
});

describe("the download queue (D66)", () => {
  type Q = { tmdbId: number; phase: string; position: number | null; message: string | null }[];
  const A = 680, B = 238, C = 329865, D = 155;
  const queue = () => api<Q>("GET", "/api/queue");
  const phases = async () => Object.fromEntries((await queue()).map((q) => [q.tmdbId, q.phase]));
  const until = async (id: number, phase: string) => {
    for (let i = 0; i < 60 && (await phases())[id] !== phase; i++) await advance(5000, 1000);
    expect((await phases())[id]).toBe(phase);
  };

  it("fetches one at a time, in the order added, and a failure doesn't hold up the rest", async () => {
    const before = ctx.db.prepare("SELECT MAX(id) FROM acquisitions").pluck().get();
    for (const id of [A, FAKE_NO_RELEASES_ID, B, C, D]) await api("POST", `/api/queue/${id}`);
    await api("POST", `/api/queue/${A}`); // again: keeps its place
    expect((await queue()).map((q) => [q.tmdbId, q.position])).toEqual([[A, 1], [FAKE_NO_RELEASES_ID, 2], [B, 3], [C, 4], [D, 5]]);
    await advance(2000);
    expect(await phases()).toMatchObject({ [B]: "waiting", [C]: "waiting", [D]: "waiting" });
    expect(["searching", "queued", "transferring"]).toContain((await phases())[A]);
    await until(C, "ready");
    const started = ctx.db.prepare(`SELECT tmdb_id FROM acquisitions WHERE tier = 'instant' AND races IS NULL AND id > ? AND tmdb_id IN (${[A, B, C]}) ORDER BY id`).pluck().all(before);
    expect(started).toEqual([A, B, C]);
    const failed = (await queue()).find((q) => q.tmdbId === FAKE_NO_RELEASES_ID)!;
    expect(failed).toMatchObject({ phase: "failed", message: "No releases found" });
  });

  it("keeps three ready; playing one takes it out and lets the next in, and the others stay", async () => {
    await advance(60_000, 5000);
    expect(await phases()).toMatchObject({ [A]: "ready", [B]: "ready", [C]: "ready", [D]: "waiting" });
    await api("POST", `/api/titles/${A}/play`);
    expect((await phases())[A]).toBeUndefined();
    expect(await phases()).toMatchObject({ [B]: "ready", [C]: "ready" }); // Play didn't clear them
    await until(D, "ready");
  });

  it("removing one stops its download; deleting a queued copy doesn't fetch it again", async () => {
    const E = 335984;
    await api("DELETE", `/api/queue/${B}`);
    await api("POST", `/api/queue/${E}`);
    await advance(3000);
    await api("DELETE", `/api/queue/${E}`);
    expect((await phases())[E]).toBeUndefined();
    expect(ctx.db.prepare("SELECT COUNT(*) FROM acquisitions WHERE tmdb_id = ? AND state IN ('searching','queued','transferring')").pluck().get(E)).toBe(0);
    for (const id of ctx.db.prepare("SELECT id FROM variants WHERE tmdb_id = ?").pluck().all(D)) await api("POST", `/api/variants/${id}/evict`);
    expect((await phases())[D]).toBeUndefined();
  });

  it("gives up on a fetch that nothing is working on any more", async () => {
    const F = 335984;
    await api("POST", `/api/queue/${F}`);
    await advance(1000);
    ctx.db.prepare("UPDATE jobs SET state = 'failed' WHERE type LIKE 'acquire.%' AND state = 'queued'").run();
    await advance(180_000, 10_000);
    expect((await phases())[F]).toBe("failed");
    await api("DELETE", `/api/queue/${F}`);
  });
});
