import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isUpscaled, languageOk, matchesTitle, needsUpgrade, pickUpgrade, planUpgradeRace, rank } from "../src/domain/ranker.js";
import { factsOf, releaseLabel, type Release } from "../src/domain/release.js";

// Real chill.institute search results for 20 films, recorded 2026-11-16 with
// `npm run test:live`-style calls (magnet links stripped). Invariants must hold
// for every film; the snapshot locks today's picks so weight changes show up
// as a reviewable diff.

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/chill");
const ORIGINAL_LANGUAGE: Record<string, string> = { "parasite-2019": "ko", "spirited-away-2001": "ja", "tampopo-1985": "ja", "come-and-see-1985": "ru" };
// Runtimes (minutes) so the 4K bytes-per-minute floor applies as in production.
const RUNTIME: Record<string, number> = {
  "arrival-2016": 116, "blade-runner-2049-2017": 164, "come-and-see-1985": 142, "dune-2021": 155, "dune-part-two-2024": 167,
  "everything-everywhere-all-at-once-2022": 139, "heart-of-the-beast-2026": 110, "heat-1995": 170, "inception-2010": 148, "knives-out-2019": 131,
  "mad-max-fury-road-2015": 120, "oppenheimer-2023": 180, "parasite-2019": 132, "sicario-2015": 121, "spirited-away-2001": 125, "tampopo-1985": 114,
  "american-graffiti-1973": 112, "the-godfather-1972": 175, "the-grand-budapest-hotel-2014": 100, "the-matrix-1999": 136, "top-gun-maverick-2022": 131,
};

interface Fixture {
  query: string;
  title: string;
  year: number;
  imdbId: string;
  results: Release[];
}

const fixtures = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => ({ slug: f.replace(/\.json$/, ""), ...(JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8")) as Fixture) }));

describe("ranker on real chill.institute results", () => {
  it("has the recorded fixtures", () => expect(fixtures.length).toBeGreaterThanOrEqual(20));

  for (const fx of fixtures) {
    describe(fx.query, () => {
      const facts = { title: fx.title, year: fx.year, imdbId: fx.imdbId, originalLanguage: ORIGINAL_LANGUAGE[fx.slug] ?? "en", runtimeMin: RUNTIME[fx.slug] };
      const r = rank(facts, fx.results);

      it("finds a fast copy", () => expect(r.instant.length).toBeGreaterThan(0));
      it("never picks a CAM, 3D, hardcoded-sub or wrong-film release", () => {
        for (const s of [...r.instant.slice(0, 3), ...r.target.slice(0, 3)]) {
          expect(s.facts.source).not.toBe("cam");
          expect(s.facts.threeD).toBe(false);
          expect(s.facts.hardcoded).toBe(false);
          expect(matchesTitle(facts, s.release)).toBe(true);
        }
      });
      it("keeps the fast copy small and well seeded", () => {
        const i = r.instant[0]!;
        expect(i.release.sizeBytes).toBeLessThanOrEqual(15e9);
        expect(i.release.seeders).toBeGreaterThanOrEqual(20);
      });
      it("keeps the upgrade inside the 35 GB cap", () => {
        for (const t of r.target.slice(0, 3)) expect(t.release.sizeBytes).toBeLessThanOrEqual(35e9);
      });
    });
  }

  it("locks today's picks (review the diff when weights change)", () => {
    const picks = Object.fromEntries(
      fixtures.map((fx) => {
        const r = rank({ title: fx.title, year: fx.year, imdbId: fx.imdbId, originalLanguage: ORIGINAL_LANGUAGE[fx.slug] ?? "en", runtimeMin: RUNTIME[fx.slug] }, fx.results);
        const i = r.instant[0];
        // Mirrors acquirer.planTarget: an upgrade only when it's actually better.
        const plan = i ? planUpgradeRace(r.target.filter((t) => needsUpgrade(i, t, undefined, undefined, RUNTIME[fx.slug])), i.facts.dynamicRange) : null;
        const up = plan?.first ?? null;
        const seamless = !up || !i ? null : up.facts.dynamicRange === i.facts.dynamicRange;
        return [fx.query, { instant: i ? `${releaseLabel(i.release)} · ${i.release.seeders} seeders` : null, upgrade: up ? releaseLabel(up.release) : null, ...(plan?.backup ? { backup: releaseLabel(plan.backup.release) } : {}), seamless }];
      }),
    );
    expect(picks).toMatchSnapshot();
  });
});

describe("American Graffiti (live, 2026-12-23): the upgrade is the real UHD Blu-ray", () => {
  const fx = fixtures.find((f) => f.slug === "american-graffiti-1973")!;
  const facts = { title: fx.title, year: fx.year, imdbId: fx.imdbId, originalLanguage: "en", runtimeMin: 112 };
  const r = rank(facts, fx.results);
  it("starts on a small 1080p copy and upgrades to the HDR10 UHD Blu-ray (DTS is fine), not an AI-upscaled one", () => {
    const i = r.instant[0]!;
    const t = r.target[0]!;
    expect(i.facts.resolution).toBe(1080);
    expect(needsUpgrade(i, t, undefined, undefined, 112)).toBe(true);
    expect(t.release.rawTitle).toMatch(/UHD BluRay 2160p HDR10/);
    expect(t.facts.dynamicRange).toBe("HDR10");
  });
  it("never offers an AI upscale, even as the copy or edition watched last time", () => {
    const ups = fx.results.filter(isUpscaled);
    expect(ups.length).toBeGreaterThanOrEqual(2);
    const again = rank(facts, fx.results, undefined, undefined, { releaseId: ups[0]!.id, edition: "multi subs" });
    for (const x of [r, again]) {
      expect([...x.instant, ...x.target].filter((s) => isUpscaled(s.release))).toEqual([]);
      expect(x.dropped.filter((d) => /upscale/.test(d.reason)).map((d) => d.id).sort()).toEqual(ups.map((u) => u.id).sort());
    }
    expect(again.target[0]!.release.rawTitle).toMatch(/UHD BluRay 2160p HDR10/);
  });
  it("an upscale already on hand gives way to any real target, even a 1080p one", () => {
    const up = fx.results.find(isUpscaled)!;
    const have = { release: up, facts: factsOf(up), score: 0 };
    expect(needsUpgrade(have, r.target[0]!, undefined, undefined, 112)).toBe(true);
    expect(needsUpgrade(have, r.target.find((s) => s.facts.resolution === 1080)!, undefined, undefined, 112)).toBe(true);
  });
  it("without the 4K copies, a 1080p Blu-ray replaces the WEBRip, never the other way round or with a smaller file", () => {
    const web = r.instant.find((s) => s.facts.source === "webrip" && s.facts.resolution === 1080)!;
    const blu = pickUpgrade(web, r.target.filter((s) => s.facts.resolution === 1080))!;
    expect(blu.facts.source).toBe("bluray");
    expect(blu.release.sizeBytes).toBeGreaterThanOrEqual(web.release.sizeBytes * 0.9);
    expect(needsUpgrade(blu, web)).toBe(false);
    expect(needsUpgrade(web, { ...blu, release: { ...blu.release, sizeBytes: web.release.sizeBytes / 2 } })).toBe(false);
  });
  it.each([
    ["American Graffiti (1973) 2160p AI Upscaled BluRay 60FPS H265 MultiSubs_Marjenbo", true],
    ["American Graffiti 1973 Bluray 2160p Ai Upscaled 60fps Marjenbo", true],
    ["Film.1999.2160p.UPSCALED.SDR.x265", true],
    ["Film 2001 2160p AI frame interpolated 60fps", true],
    ["American Graffiti 1973 1080p BluRay 30FPS RIFE H264 SDR AC3 Marjenbo", true],
    ["Gemini.Man.2019.2160p.60fps.HDR10.BluRay", false],
    ["American Graffiti 1973 UHD BluRay 2160p HDR10 HEVC DTS HD MA 5 1", false],
  ])("%s → upscaled: %s", (rawTitle, want) => expect(isUpscaled({ rawTitle } as Release)).toBe(want));
});

describe("language tags as chill.institute reports them", () => {
  it.each([
    ["ita eng", true],
    ["ita.eng", true],
    ["vff vfq eng", true],
    ["Multi", true],
    ["ita", false],
    ["kor", false],
    ["jpn", false],
  ] as const)("%s → English ok: %s", (tag, ok) => expect(languageOk(tag, ["en"])).toBe(ok));
  it("accepts the film's original language", () => {
    expect(languageOk("kor", ["ko"])).toBe(true);
    expect(languageOk("jpn eng", ["ja"])).toBe(true);
  });
});

describe("the upgrade race plan (D63)", () => {
  const s = (id: string, score: number, seeders: number, gb: number, dynamicRange: "SDR" | "HDR10" | "DV" = "DV") =>
    ({ release: { id, seeders, sizeBytes: gb * 1e9 }, facts: { dynamicRange }, score: score + Math.log2(1 + seeders) }) as unknown as Parameters<typeof planUpgradeRace>[0][number];
  const plan = (targets: ReturnType<typeof s>[], watching: "SDR" | "HDR10" | "DV" | null = null) => {
    const p = planUpgradeRace([...targets].sort((a, b) => b.score - a.score), watching);
    return p && [p.first.release.id, p.backup?.release.id ?? null];
  };
  it("asks for the best copy first, with the well-seeded one as backup", () => expect(plan([s("safe", 18, 214, 20.6), s("atmos", 19, 83, 20.2)])).toEqual(["atmos", "safe"]));
  it("runs a well-seeded best copy alone", () => expect(plan([s("best", 19, 214, 20), s("other", 18, 40, 18)])).toEqual(["best", null]));
  it("backs up a poorly seeded best copy, never with the same file", () => expect(plan([s("best", 19, 12, 20), s("again", 19, 8, 20.1), s("other", 15, 10, 16)])).toEqual(["best", "other"]));
  it("doesn't gamble on a much smaller file", () => expect(plan([s("safe", 18, 100, 16), s("small", 19, 30, 9)])).toEqual(["safe", null]));
  it("doesn't trade away a seamless switch", () => {
    const t = [s("safe", 17, 200, 18, "HDR10"), s("dv", 18, 30, 20, "DV")];
    expect(plan(t, "HDR10")).toEqual(["safe", null]);
    expect(plan(t, "SDR")).toEqual(["dv", "safe"]);
  });
  it("takes the better-seeded listing of one file", () => expect(plan([s("safe", 18, 214, 20.6), s("a", 18.9, 83, 20.2), s("b", 19, 44, 20.2)])).toEqual(["a", "safe"]));
  it("has nothing to plan without targets", () => expect(plan([])).toBeNull());
});
