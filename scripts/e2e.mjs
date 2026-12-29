// End-to-end: build, start the server in demo mode, drive the UI in headless
// Chromium with the remote's keys, and assert the seamless upgrade.
// Usage: npm run test:e2e   (needs ffmpeg and Playwright's Chromium)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const data = fs.mkdtempSync(path.join(os.tmpdir(), "chill-e2e-"));
const out = path.join(root, "test-results");
fs.mkdirSync(out, { recursive: true });
const PORT = 7979;
const base = `http://127.0.0.1:${PORT}`;

const server = spawn(process.execPath, ["--import", "tsx", "server/src/main.ts"], {
  cwd: root,
  env: {
    ...process.env, CHILL_FAKE: "1", DATA_DIR: data, STATIC_DIR: path.join(root, "server/public"), PORT: String(PORT),
    FAKE_INSTANT_S: "4", FAKE_TARGET_S: "12", FAKE_MIRROR_KBPS: "0", NODE_NO_WARNINGS: "1",
    // Reuse generated sample films across runs.
    LIBRARY_DIR: path.join(data, "library"),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));

const failures = [];
const check = (cond, msg) => (cond ? console.log(`  ✓ ${msg}`) : (failures.push(msg), console.log(`  ✗ ${msg}`)));

async function waitHealthy() {
  for (let i = 0; i < 240; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server never became healthy:\n${log}`);
}

try {
  await waitHealthy();
  const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const press = async (k, n = 1) => {
    for (let i = 0; i < n; i++) (await page.keyboard.press(k), await page.waitForTimeout(150));
  };
  const focused = () => page.evaluate(() => document.querySelector("[data-focused=true]")?.getAttribute("data-testid") ?? null);
  // The cue on screen and the film time; cues carry their film time ("· 0:05").
  const cueSync = () =>
    page.waitForFunction(() => {
      const e = window.__chillEngine;
      const t = Array.from(e.active.textTracks).find((x) => x.mode !== "disabled");
      const shown = document.querySelector("[data-testid=subtitle-text]")?.textContent ?? "";
      const cue = t && t.activeCues && t.activeCues[0];
      if (!cue) return null;
      const m = /· (\d+):(\d+)/.exec(cue.text);
      return m && shown.includes(cue.text) ? { film: Number(m[1]) * 60 + Number(m[2]), now: e.now(), text: cue.text } : null;
    }, null, { timeout: 15000 }).then((h) => h.jsonValue());

  console.log("remote-only navigation");
  await page.goto(`${base}/tv`);
  await page.waitForSelector("[data-testid=profile-1]");
  await page.waitForFunction(() => document.querySelector("[data-focused=true]"));
  await press("Enter");
  await page.waitForFunction(() => document.querySelector("[data-focused=true]")?.getAttribute("data-testid")?.startsWith("card-"));
  check(!(await page.$("[data-testid=hero]")), "nothing to resume yet: no hero");
  check((await focused())?.startsWith("card-"), "home opens with the first row focused");
  await press("ArrowRight", 2);
  const card = await focused();
  check(card?.startsWith("card-"), `Right moves along the row (${card})`);
  await press("Enter");
  await page.waitForSelector("[data-testid=detail-title]");
  check(true, "OK opens the detail page");
  await page.keyboard.down("Escape"), await page.keyboard.up("Escape");
  await page.waitForSelector("[data-row]");
  check(true, "Back returns home");
  await page.screenshot({ path: path.join(out, "home.png") });

  console.log("back returns to where you were");
  const pageY = () => page.evaluate(() => document.getElementById("root").scrollTop);
  const where = () => page.evaluate(() => {
    const f = document.querySelector("[data-focused=true]");
    const row = f?.closest("[data-row]");
    return { card: f?.getAttribute("data-testid"), row: row?.getAttribute("data-row"), left: row?.querySelector("[data-scroll-key]")?.scrollLeft ?? 0, y: document.getElementById("root").scrollTop };
  });
  await page.waitForFunction(() => document.querySelector("[data-focused=true]")?.getAttribute("data-testid")?.startsWith("card-"));
  await page.waitForTimeout(300); // Back puts the focus back just after the page appears
  await press("ArrowDown", 2);
  await press("ArrowRight", 14);
  await page.waitForTimeout(400);
  const was = await where();
  check(was.y > 300 && was.left > 300, `scrolled down to ${was.row} and along it (${was.y}px down, ${was.left}px along) on ${was.card}`);
  await press("Enter");
  await page.waitForSelector("[data-testid=detail-title]");
  await page.waitForFunction(() => document.querySelector("[data-focused=true]")?.getAttribute("data-testid") === "detail-play");
  await page.keyboard.down("Escape"), await page.keyboard.up("Escape");
  await page.waitForSelector("[data-row]");
  await page.waitForTimeout(400);
  const now = await where();
  check(now.card === was.card && now.row === was.row, `Back focuses the same card in the same row (${now.card} in ${now.row})`);
  check(Math.abs(now.y - was.y) < 4 && Math.abs(now.left - was.left) < 4, `…with the page and the row scrolled where they were (${now.y}px down, ${now.left}px along)`);
  await press("ArrowLeft");
  check((await focused()) !== now.card && (await pageY()) === now.y, "the remote carries on from there");
  // A new visit (not Back) starts at the top. (A same-URL goto is a reload, which keeps the entry.)
  await page.goto(`${base}/my-list`);
  await page.goto(`${base}/`);
  await page.waitForFunction(() => document.querySelector("[data-focused=true]")?.getAttribute("data-testid")?.startsWith("card-"));
  await page.waitForTimeout(300);
  check((await pageY()) === 0 && (await focused()) !== now.card, "a new visit to Home still starts at the top");

  console.log("pointer-only browsing (Magic Remote)");
  const scrollY = () => page.evaluate(() => { const r = document.getElementById("root"); return r && r.scrollHeight > r.clientHeight ? r.scrollTop : document.scrollingElement.scrollTop; });
  await page.mouse.move(960, 300, { steps: 3 });
  const low = await page.evaluate(() => {
    const c = [...document.querySelectorAll("[data-testid^=card-]")].map((e) => ({ id: e.getAttribute("data-testid"), r: e.getBoundingClientRect() })).find((x) => x.r.top > 650 && x.r.top < 1000 && x.r.left > 80 && x.r.right < 1800);
    return c ? { id: c.id, x: c.r.left + c.r.width / 2, y: Math.min(1070, c.r.top + 40) } : null;
  });
  const y0 = await scrollY();
  if (low) {
    await page.mouse.move(low.x, low.y, { steps: 6 });
    await page.waitForTimeout(800);
    check((await scrollY()) === y0 && (await focused()) === low.id, `hovering a card low on screen highlights it without scrolling (${low.id}, page stays at ${y0}px)`);
    const rowId = await page.evaluate((id) => document.querySelector(`[data-testid=${id}]`).closest("[data-row]").getAttribute("data-row"), low.id);
    const paddle = await page.$(`[data-testid=paddle-next-${rowId}]`);
    check(!!paddle && (await paddle.isVisible()), `the row shows a › paddle for the pointer (${rowId})`);
    if (paddle) {
      const before = await page.evaluate((r) => document.querySelector(`[data-row=${r}] .no-scrollbar`).scrollLeft, rowId);
      await paddle.click();
      await page.waitForTimeout(900);
      const after = await page.evaluate((r) => document.querySelector(`[data-row=${r}] .no-scrollbar`).scrollLeft, rowId);
      check(after - before > 600 && after - before < 1700, `› pages the row by most of a screen (${before} → ${after}px)`);
      check((await scrollY()) === y0, "…and the page itself stays put");
    }
  } else check(false, "found a card low on the home screen to hover");
  await page.mouse.wheel(0, 400);
  await page.waitForTimeout(600);
  const y1 = await scrollY();
  check(y1 > y0 + 200 && y1 < y0 + 900, `the wheel scrolls the page a step (${y0} → ${y1}px)`);
  await press("ArrowDown");
  check(!(await page.evaluate(() => document.documentElement.classList.contains("pointer"))) && !(await page.$("[data-testid^=paddle-]:visible")), "a key press hides the pointer-only paddles");
  await page.screenshot({ path: path.join(out, "home-pointer.png") });

  console.log("search");
  // TV shows are hidden unless CHILL_SHOWS=1.
  await page.goto(`${base}/search?q=in`);
  await page.waitForSelector("[data-testid=search-results] [data-testid^=card-]");
  await page.waitForTimeout(500);
  check(!(await page.$("[data-testid=show-results]")) && !(await page.$("[data-testid=nav-tv-shows]")), "TV shows are hidden from the menu and from search");
  const showsOn = async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, json: { ...(await r.json()), shows: true } });
  };
  await page.route("**/api/health*", showsOn);
  await page.goto(`${base}/search?q=in`);
  await page.waitForSelector("[data-testid=show-results] [data-testid^=card-]");
  await page.waitForSelector("[data-testid=search-results] [data-testid^=card-]");
  const order = await page.evaluate(() => {
    const top = (sel) => document.querySelector(sel).getBoundingClientRect().top;
    return { movies: top("[data-testid=search-results]"), shows: top("[data-testid=show-results]") };
  });
  check(order.movies < order.shows, `movies come before TV shows in search (movies at ${Math.round(order.movies)}px, shows at ${Math.round(order.shows)}px)`);

  check(!!(await page.$("[data-testid=nav-tv-shows]")), "…and come back when switched on");
  await page.unroute("**/api/health*", showsOn);

  console.log("search by people");
  await page.goto(`${base}/search?q=denis%20villeneuve`);
  await page.waitForSelector("[data-testid=people-results] [data-testid^=person-]");
  const firstFilm = await page.getAttribute("[data-testid=search-results] [data-testid^=card-]", "data-testid");
  check(["card-438631", "card-693134", "card-335984", "card-329865", "card-273481", "card-146233"].includes(firstFilm), `a director's name leads with their films (${firstFilm})`);
  check((await page.textContent("[data-testid=people-results]")).includes("Denis Villeneuve"), "…and lists them under People");
  check((await page.getAttribute("[data-testid=search-input]", "placeholder")) === "Titles or people", "the search box says it takes people");
  await page.click("[data-testid=people-results] [data-testid^=person-]");
  await page.waitForSelector("[data-testid=person-films] [data-testid^=card-]");
  const filmCount = await page.locator("[data-testid=person-films] [data-testid^=card-]").count();
  check((await page.textContent("[data-testid=person-name]")) === "Denis Villeneuve" && filmCount === 6, `the person page lists their ${filmCount} films`);
  await page.screenshot({ path: path.join(out, "person.png") });
  await page.click("[data-testid=person-films] [data-testid^=card-]");
  await page.waitForSelector("[data-testid=detail-title]");
  check(true, "a film opens from the person page");

  console.log("where it streams");
  await page.goto(`${base}/title/438631`);
  await page.waitForSelector("[data-testid=services]");
  const dune = await page.$eval("[data-testid=services]", (e) => ({ text: e.textContent, source: e.getAttribute("data-source") }));
  check(dune.source === "tmdb" && /On\s*HBO Max/.test(dune.text) && /JustWatch/.test(dune.text), `TMDB says Dune is on HBO Max, credited to JustWatch (${dune.text})`);
  await page.goto(`${base}/title/496243`);
  await page.waitForSelector("[data-testid=services]");
  check(/Rent or buy on/.test(await page.textContent("[data-testid=services]")), "nothing streams Parasite: rent or buy");
  await page.goto(`${base}/title/949`);
  await page.waitForFunction(() => document.querySelector("[data-testid=services]")?.getAttribute("data-source") === "releases", null, { timeout: 20000 });
  check(/Netflix/.test(await page.textContent("[data-testid=services]")), "no TMDB data for Heat: falls back to the release tags (Netflix)");

  console.log("play → fast copy → seamless upgrade");
  let notices = 0;
  const sawNotice = () => notices > 0;
  const noticeWatch = setInterval(() => void page.$("[data-testid=better-waiting]").then((n) => n && notices++, () => {}), 250);
  await page.goto(`${base}/title/949`);
  await page.waitForFunction(() => /Starts in|Ready/.test(document.querySelector("[data-testid=availability]")?.textContent ?? ""), null, { timeout: 20000 });
  check(true, "detail page knows a copy is available");
  await page.waitForFunction(() => document.querySelector("[data-focused=true]")?.getAttribute("data-testid") === "detail-play");
  const t0 = Date.now();
  await press("Enter");
  await page.waitForSelector("[data-testid=preparing]");
  await page.waitForFunction(() => { const v = document.querySelector("video[data-active]"); return v && v.currentTime > 0.3; }, null, { timeout: 60000 });
  const ttff = (Date.now() - t0) / 1000;
  check(ttff < 15, `first frame ${ttff.toFixed(1)} s after Play (fake transfer: 4 s)`);
  const before = await page.textContent("[data-testid=quality-label]");
  // English film: subtitles start off. Turn English on, then watch them survive the switch.
  check((await page.textContent("[data-testid=subtitle-label]")) === "Subtitles: Off", "English film starts with subtitles off");
  await press("ArrowDown");
  await page.waitForSelector("[data-testid=subtitle-menu]");
  await press("ArrowDown"); // Off → English
  await press("Enter");
  let heatCue = await cueSync();
  // Cues last 3 s and are labelled with their film start time: in sync ⇔ film position ∈ [label, label + 3].
  const inSync = (c, leadIn = 0) => c.now - leadIn >= c.film - 0.1 && c.now - leadIn <= c.film + 3.1;
  check(inSync(heatCue), `English on, in sync (cue ${heatCue.film} s, film ${heatCue.now.toFixed(1)} s)`);
  await page.waitForFunction(() => (window.__chillHandoff ?? []).length > 0, null, { timeout: 120000 }).catch(() => {});
  const reports = await page.evaluate(() => window.__chillHandoff ?? []);
  const first = reports[0];
  check(!!first, "an upgrade happened with no input");
  if (first) {
    check(first.mode === "seamless", `handoff mode: ${first.mode}`);
    check(first.gapMs <= 42, `timeline error at the switch ${first.gapMs} ms (≤ 1 frame at 24 fps)`);
    check(Math.abs(first.atS - Math.round(first.atS / 20) * 20) < 0.1, `switched on a scene cut (${first.atS} s)`);
  }
  const after = await page.textContent("[data-testid=quality-label]");
  heatCue = await cueSync();
  // The 4K demo copy has a 2.5 s lead-in: its clock runs 2.5 s ahead of film time.
  check(inSync(heatCue, 2.5), `subtitles stayed in sync through the switch (cue ${heatCue.film} s at 4K-copy time ${heatCue.now.toFixed(1)} s = film ${(heatCue.now - 2.5).toFixed(1)} s)`);
  check(before !== after && /2160p/.test(after ?? ""), `quality label changed: "${before}" → "${after}"`);
  check(!sawNotice(), "it switched by itself, so no notice asked for a pause");
  clearInterval(noticeWatch);
  await page.screenshot({ path: path.join(out, "upgraded.png") });
  await press("Escape");
  await page.waitForTimeout(1000);

  console.log("on the TV: a better copy waits for a pause, and says so");
  {
    const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, userAgent: "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36" });
    const tv = await ctx.newPage();
    await tv.addInitScript(() => localStorage.setItem("chill.profile", "1"));
    tv.on("pageerror", (e) => errors.push(String(e)));
    await tv.goto(`${base}/watch/329`);
    const visible = (want) => tv.waitForFunction((w) => { const n = document.querySelector("[data-testid=better-waiting]"); return (!!n && getComputedStyle(n).opacity === "1") === w; }, want, { timeout: 90000 }).then(() => true, () => false);
    check(await visible(true), "the notice appears when the better copy is ready");
    await tv.screenshot({ path: path.join(out, "better-waiting.png") });
    check(/1080p/.test(await tv.textContent("[data-testid=quality-label]")), "the film is still on the first copy");
    check(await visible(false), "it goes away by itself after a few seconds");
    await tv.keyboard.press("ArrowDown"); // the controls, without pausing or skipping
    check(await visible(true), "it's back with the controls");
    await tv.keyboard.press("Escape"); // close the subtitle menu
    await tv.keyboard.press("Enter");
    await tv.waitForFunction(() => /2160p/.test(document.querySelector("[data-testid=quality-label]")?.textContent ?? ""), null, { timeout: 20000 }).catch(() => {});
    check(/2160p/.test(await tv.textContent("[data-testid=quality-label]")), "pausing switches to the better copy");
    await tv.keyboard.press("Enter");
    await tv.waitForTimeout(1000);
    check(!(await tv.$("[data-testid=better-waiting]")), "and the notice is gone");
    const why = async (kind) => (await (await fetch(`${base}/api/telemetry?kind=${kind}`)).json()).find((r) => r.json.tmdbId === 329)?.json.by;
    const by = [await why("pause"), await why("resume")];
    check(by.every((b) => b === "key Enter (13)"), `the record says what paused and resumed it (${by.join(", ")})`);
    await ctx.close();
  }

  console.log("audio a desktop browser can't decode (E-AC3 in MKV)");
  await page.goto(`${base}/watch/496243`);
  await page.waitForFunction(() => { const v = document.querySelector("video[data-active]"); return v && v.currentTime > 2; }, null, { timeout: 60000 });
  await page.waitForTimeout(3000);
  const aud = await page.evaluate(() => { const e = window.__chillEngine; const v = e.active; return { compat: e.isCompat, audioBytes: v.webkitAudioDecodedByteCount, now: e.now() }; });
  check(aud.compat, "switched to the compat stream up front");
  check(aud.audioBytes > 0, `audio is decoding (${aud.audioBytes} bytes)`);
  // Subtitles: a Korean film starts with English on, in sync with the film.
  let cue = await cueSync();
  check(/\[EN\]/.test(cue.text), `English subtitles on by default (${cue.text})`);
  check(cue.now >= cue.film - 0.1 && cue.now <= cue.film + 3.1, `cue in sync on the compat stream (cue ${cue.film} s, film ${cue.now.toFixed(1)} s)`);
  await press("ArrowRight");
  await page.waitForTimeout(2500);
  const afterSeek = await page.evaluate(() => window.__chillEngine.now());
  cue = await cueSync();
  check(cue.now >= cue.film - 0.1 && cue.now <= cue.film + 3.1, `still in sync after seeking (cue ${cue.film} s, film ${cue.now.toFixed(1)} s)`);
  await press("ArrowDown");
  await page.waitForSelector("[data-testid=subtitle-menu]");
  // Left/Right in the menu move the subtitles: 3 × later = +0.6 s, at once and remembered.
  const firstCue = () => page.evaluate(() => { const c = window.__chillEngine.active.querySelector("track").track.cues; return c[c.length - 1].startTime; });
  const cueWas = await firstCue();
  const savedNudge = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/nudge")).then(async (r) => ({ ok: r.ok(), sent: r.request().postDataJSON().nudgeS, ids: (await r.json()).ids }));
  for (let i = 0; i < 3; i++) { await press("ArrowRight"); await page.waitForTimeout(300); }
  const cueIs = await firstCue();
  check(Math.abs(cueIs - cueWas - 0.6) < 0.01 && /\+0\.6 s/.test(await page.textContent("[data-testid=subtitle-nudge]")), `subtitles move later with the remote (+${(cueIs - cueWas).toFixed(1)} s)`);
  const saved = await savedNudge;
  check(saved.ok && saved.sent === 0.6 && saved.ids.length > 0, `the server saved the timing (${saved.sent} s)`);
  // put.io lists five English files for this one: one of each kind, and the rest folded away.
  const subRows = () => page.$$eval("[data-testid=subtitle-menu] [data-testid^=subtitle-option], [data-testid=subtitle-more]", (xs) => xs.map((x) => x.firstElementChild.firstElementChild.textContent));
  check((await subRows()).join() === "Off,English,English SDH,Spanish,Other versions (3)", `the subtitle menu is short (${(await subRows()).join(", ")})`);
  await page.screenshot({ path: path.join(out, "subtitle-menu.png") });
  await press("ArrowDown", 3);
  await press("Enter"); // Other versions
  check((await subRows()).slice(-3).join() === "English 2,English 3,English 4" && /WEB-DL-FAKE/.test(await page.textContent("[data-testid=subtitle-menu]")), "the others unfold, numbered, with their file names");
  await page.screenshot({ path: path.join(out, "subtitle-menu-all.png") });
  // More rows than fit: the menu stays on screen and the list follows the remote, wherever the pointer rests.
  await page.setViewportSize({ width: 1920, height: 600 });
  const box = await page.locator("[data-testid=subtitle-menu]").boundingBox();
  await page.mouse.move(box.x + 200, box.y + 150);
  await page.waitForTimeout(200);
  const inList = () => page.evaluate(() => {
    const row = document.querySelector("[data-testid=subtitle-menu] .bg-white.text-black");
    const [r, l, m] = [row, row.parentElement, document.querySelector("[data-testid=subtitle-menu]")].map((x) => x.getBoundingClientRect());
    return { label: row.firstElementChild.firstElementChild.textContent, overflows: row.parentElement.scrollHeight > row.parentElement.clientHeight + 20, seen: r.top >= l.top - 1 && r.bottom <= l.bottom + 1 && m.top >= 0 && m.bottom <= innerHeight };
  });
  const walked = [];
  for (let i = 0; i < 7; i++) {
    await press("ArrowDown");
    await page.waitForTimeout(100);
    walked.push(await inList());
  }
  check(walked[0].overflows && walked.every((w) => w.seen) && new Set(walked.map((w) => w.label)).size === 7, `a list too long for the screen scrolls with the remote (${walked.map((w) => w.label).join(", ")})`);
  await page.screenshot({ path: path.join(out, "subtitle-menu-scroll.png") });
  await page.mouse.wheel(0, 2000);
  await page.waitForTimeout(300);
  check(await page.evaluate(() => { const l = document.querySelector("[data-testid=subtitle-menu] .overflow-y-auto"); return l.scrollTop + l.clientHeight >= l.scrollHeight - 2; }), "and with the wheel");
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.mouse.move(100, 500);
  while ((await inList()).label !== "English 3") await press("ArrowDown");
  await press("Enter");
  cue = await cueSync();
  check(/^OS3 /.test(cue.text) && (await page.textContent("[data-testid=subtitle-label]")) === "Subtitles: English 3", `another version can be picked (${cue.text})`);
  await press("ArrowDown"); // opens on English 3, listed after Off, English, SDH and Spanish
  await press("ArrowUp", 4);
  await press("Enter");
  await page.waitForTimeout(500);
  const offNow = await page.evaluate(() => ({ showing: Array.from(window.__chillEngine.active.textTracks).filter((x) => x.mode !== "disabled").length + (document.querySelector("[data-testid=subtitle-text]") ? 1 : 0), label: document.querySelector("[data-testid=subtitle-label]")?.textContent }));
  check(offNow.showing === 0 && offNow.label === "Subtitles: Off", "the menu turns subtitles off with the remote");
  // The audio menu: Korean plays, there's an English dub.
  const audioWas = await page.evaluate(() => window.__chillEngine.now());
  await press("ArrowUp");
  await page.waitForSelector("[data-testid=audio-menu]");
  check(/Korean.*✓.*English/.test(await page.textContent("[data-testid=audio-menu]")), "Up lists the audio tracks, with the one playing marked");
  await page.screenshot({ path: path.join(out, "audio-menu.png") });
  await press("ArrowDown");
  await press("Enter");
  await page.waitForFunction((t) => { const e = window.__chillEngine; return /English/.test(document.querySelector("[data-testid=audio-button]").textContent) && !e.active.paused && e.now() > t + 1 && e.active.webkitAudioDecodedByteCount > 0; }, audioWas, { timeout: 20000 }).catch(() => {});
  const audioNow = await page.evaluate(() => ({ at: window.__chillEngine.now(), label: document.querySelector("[data-testid=audio-button]").textContent, bytes: window.__chillEngine.active.webkitAudioDecodedByteCount }));
  check(audioNow.label === "Audio: English" && audioNow.bytes > 0 && audioNow.at > audioWas && audioNow.at < audioWas + 15, `English plays from the same moment (${audioWas.toFixed(1)} s → ${audioNow.at.toFixed(1)} s)`);
  check(/^Audio: English/.test(`Audio: ${(await (await fetch(`${base}/api/titles/496243/play`)).json()).stream.audioTracks.find((t) => t.current).label}`), "and is remembered for the film");
  await page.mouse.move(900, 500);
  await page.click("[data-testid=audio-button]");
  check(!!(await page.$("[data-testid=audio-menu]")), "the menus open with a click or tap too");
  await page.click("[data-testid=audio-option-0]");
  await page.waitForFunction(() => /Korean/.test(document.querySelector("[data-testid=audio-button]").textContent) && window.__chillEngine.active.currentTime > 0.5, null, { timeout: 20000 }).catch(() => {});
  check(/Korean/.test(await page.textContent("[data-testid=audio-button]")), "and back to Korean");
  check(/Stereo · converted/.test((await page.textContent("[data-testid=audio-label]")) ?? ""), "audio line says it's converted for this device");
  check(afterSeek > aud.now + 8, `seeking works on the compat stream (${aud.now.toFixed(1)} s → ${afterSeek.toFixed(1)} s)`);
  await press("Escape");
  await page.waitForTimeout(800);

  console.log("click to scrub");
  await page.goto(`${base}/watch/949`);
  await page.waitForFunction(() => { const v = document.querySelector("video[data-active]"); return v && !v.paused && v.currentTime > 0.5; }, null, { timeout: 60000 });
  await page.mouse.move(960, 540); // pointer activity shows the controls
  const bar = await page.locator("[data-testid=scrubber]").boundingBox();
  const durS = await page.evaluate(() => window.__chillEngine.duration());
  await page.mouse.move(bar.x + bar.width * 0.25, bar.y + bar.height / 2);
  const tip = await page.textContent("[data-testid=scrub-time]");
  await page.mouse.click(bar.x + bar.width * 0.25, bar.y + bar.height / 2);
  await page.waitForTimeout(800);
  const clicked = await page.evaluate(() => ({ now: window.__chillEngine.now(), paused: window.__chillEngine.active.paused }));
  check(Math.abs(clicked.now - durS * 0.25) < 2 && !clicked.paused, `click at 25% seeks to ${clicked.now.toFixed(1)} s of ${durS.toFixed(0)} (preview said ${tip}) and keeps playing`);
  await page.mouse.move(bar.x + bar.width * 0.25, bar.y + bar.height / 2);
  await page.mouse.down();
  await page.mouse.move(bar.x + bar.width * 0.6, bar.y + bar.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(800);
  const dragged = await page.evaluate(() => window.__chillEngine.now());
  check(Math.abs(dragged - durS * 0.6) < 2, `drag to 60% scrubs to ${dragged.toFixed(1)} s`);

  console.log("scrub previews");
  // This replay came from put.io again (playing Parasite emptied the home cache); previews follow its new home copy.
  for (let i = 0; i < 60; i++) {
    const id = await page.evaluate(() => window.__chillEngine.variantId);
    if ((await fetch(`${base}/api/stream/${id}/trickplay`)).ok) break;
    await page.waitForTimeout(1000);
  }
  await page.waitForTimeout(1500); // the player hears about them over SSE, without a reload
  await page.mouse.move(960, 400);
  await page.mouse.move(bar.x + bar.width * 0.4, bar.y + bar.height / 2, { steps: 4 });
  const thumb = await page.waitForSelector("[data-testid=scrub-thumb]", { timeout: 5000 }).catch(() => null);
  const why = thumb ? "" : await page.evaluate(async () => { const id = window.__chillEngine.variantId; const r = await fetch(`/api/stream/${id}/trickplay`); return ` (playing ${id}: manifest ${r.status}; tip ${document.querySelector("[data-testid=scrub-time]")?.textContent ?? "none"})`; });
  check(!!thumb, `hovering the bar shows a preview picture${why}`);
  if (thumb) {
    const sheet = await thumb.getAttribute("data-sheet");
    const r = await page.evaluate(async (u) => { const res = await fetch(u); return { status: res.status, type: res.headers.get("content-type") }; }, sheet);
    check(r.status === 200 && r.type === "image/jpeg", `the preview sheet loads (${sheet})`);
    await page.screenshot({ path: path.join(out, "scrub-preview.png") });
  }
  await page.mouse.click(bar.x + bar.width * 0.25, bar.y + bar.height / 2); // back to 25%, well clear of the end
  await page.mouse.move(bar.x + bar.width * 0.4, bar.y - 300); // off the bar
  await page.waitForTimeout(1000);
  const beforeRemote = await page.evaluate(() => window.__chillEngine.now());
  await press("ArrowRight", 3);
  await page.waitForSelector("[data-testid=scrub-time]");
  const shownTarget = await page.textContent("[data-testid=scrub-time]");
  const midway = await page.evaluate(() => window.__chillEngine.now());
  check(Math.abs(midway - beforeRemote) < 2 && !!(await page.$("[data-testid=scrub-thumb]")), `Right ×3 shows a target (${shownTarget}) with its preview, without seeking yet`);
  await page.waitForTimeout(1500);
  const afterRemote = await page.evaluate(() => window.__chillEngine.now());
  check(afterRemote > beforeRemote + 27 && afterRemote < beforeRemote + 34, `…then seeks once, 30 s ahead (${beforeRemote.toFixed(1)} → ${afterRemote.toFixed(1)} s)`);
  await press("Escape");
  await page.waitForTimeout(800);

  console.log("TV shows");
  await page.goto(`${base}/shows`); // hidden from the menu, still there
  await page.waitForSelector("[data-testid=row-tv-netflix]");
  check(true, "TV Shows lists shows by service");
  await page.click("[data-testid=card-tt4574334]");
  await page.waitForSelector("[data-testid=show-title]");
  await page.waitForFunction(() => document.querySelector("[data-focused=true]")?.getAttribute("data-testid") === "show-play");
  check((await page.textContent("[data-testid=show-play]"))?.includes("Play S1 E1"), "show page offers Play S1 E1");
  check((await page.locator("[data-testid=episodes] [role=button]").count()) === 3, "season 1 lists its 3 episodes");
  await press("Enter");
  await page.waitForFunction(() => { const v = document.querySelector("video[data-active]"); return v && v.currentTime > 0.5; }, null, { timeout: 60000 });
  const ep1 = page.url();
  check(/\/watch\/-\d+$/.test(ep1), "the episode plays");
  // Jump to the end: the next episode was prefetched halfway, and rolls in after the Up next card.
  await page.evaluate(() => window.__chillEngine.seekTo(window.__chillEngine.duration() - 1.5));
  await page.waitForSelector("[data-testid=up-next]", { timeout: 15000 });
  check((await page.textContent("[data-testid=up-next]"))?.includes("S1 E2"), "Up next: S1 E2");
  await page.waitForFunction((u) => location.href !== u && /\/watch\/-\d+$/.test(location.pathname), ep1, { timeout: 15000 });
  await page.waitForFunction(() => { const v = document.querySelector("video[data-active]"); return v && v.currentTime > 0.5; }, null, { timeout: 60000 });
  check(true, "the next episode starts by itself");
  await press("Escape");
  await page.waitForTimeout(800);

  console.log("resume");
  const st = await (await fetch(`${base}/api/titles/949/play?profile=1`)).json();
  check(st.phase === "ready" && st.stream.startAtS > 10, `resume point kept (${st.stream?.startAtS?.toFixed(1)} s on ${st.stream?.label})`);
  console.log("Resume hero");
  const homeNow = await (await fetch(`${base}/api/home?profile=1`)).json();
  await page.goto(`${base}/`);
  if (homeNow.hero) {
    await page.waitForFunction(() => document.querySelector("[data-focused=true]")?.getAttribute("data-testid") === "hero-play", null, { timeout: 10000 }).catch(() => null);
    const heroTitle = await page.textContent("[data-testid=hero-title]").catch(() => null);
    check(heroTitle === homeNow.hero.title && (await focused()) === "hero-play", `Home leads with ${heroTitle}, Resume focused (${await page.textContent("[data-testid=hero-left]").catch(() => "")})`);
    await page.screenshot({ path: path.join(out, "home-resume.png") });
    await press("Enter");
    await page.waitForFunction(() => { const v = document.querySelector("video[data-active]"); return v && v.currentTime > 0.2; }, null, { timeout: 60000 });
    const resumedAt = await page.evaluate(() => window.__chillEngine.now());
    check(resumedAt > homeNow.hero.positionS - 10, `Resume continues from ${homeNow.hero.positionS.toFixed(0)} s (now ${resumedAt.toFixed(1)} s)`);
    await press("Escape");
    await page.waitForTimeout(800);
  } else check(false, "something is unfinished by now, so Home should have a Resume hero");

  console.log("phone: browse and save");
  {
    const ctx = await browser.newContext({ ...devices["iPhone 13"] });
    const m = await ctx.newPage();
    m.on("pageerror", (e) => errors.push(`phone: ${e}`));
    await m.goto(`${base}/`);
    await m.tap("[data-testid=profile-1]");
    await m.waitForSelector("[data-testid=row-popular]");
    await m.goto(`${base}/`); // as the phone opens it from then on: straight to Home
    await m.waitForSelector("[data-testid=row-popular]");
    const fits = () => m.evaluate(() => document.getElementById("root").scrollWidth <= innerWidth);
    check((await m.locator("[data-testid=tabs] button").count()) === 4 && (await fits()), "Home fits the screen, with four tabs at the bottom");
    check(!(await m.$("[data-focused=true]")), "no remote-style highlight");
    const list = async () => (await fetch(`${base}/api/my-list?profile=1`)).json();
    const save = m.locator("[data-testid=row-popular] [data-testid^=save-][aria-pressed=false]").first();
    const saveId = await save.getAttribute("data-testid");
    const id = Number(saveId.slice(5));
    const inRow = m.locator(`[data-testid=row-popular] [data-testid=${saveId}]`);
    // A failed save undoes itself and says so.
    await m.route("**/api/my-list/*", (r) => r.abort());
    await inRow.tap();
    await m.waitForSelector("[role=alert]");
    check((await inRow.getAttribute("aria-pressed")) === "false", "a save that fails is undone, with a message");
    await m.unroute("**/api/my-list/*");
    const saved = m.waitForResponse((r) => r.url().includes(`/api/my-list/${id}`) && r.ok());
    await inRow.tap();
    await saved;
    check(new URL(m.url()).pathname === "/" && (await inRow.getAttribute("aria-pressed")) === "true" && (await list()).includes(id), `+ on a poster saves it without leaving Home (${id})`);
    await m.screenshot({ path: path.join(out, "phone-home.png") });
    // Back keeps your place; a new page starts at the top.
    await m.locator("[data-testid=row-top-rated] [data-testid^=card-]").first().scrollIntoViewIfNeeded();
    await m.waitForTimeout(300);
    await m.evaluate(() => addEventListener("click", () => (window.tappedAt = scrollY), { capture: true, once: true }));
    await m.locator("[data-testid=row-top-rated] [data-testid^=card-]").first().tap({ position: { x: 40, y: 120 } });
    await m.waitForSelector("[data-testid=detail-title]");
    await m.waitForTimeout(200);
    const y = await m.evaluate(() => window.tappedAt);
    check(y > 0 && (await m.evaluate(() => scrollY)) === 0 && (await fits()), "a film opens at its top");
    await m.tap("[data-testid=nav-back]");
    await m.waitForSelector("[data-testid=row-top-rated]");
    await m.waitForTimeout(300);
    check(Math.abs((await m.evaluate(() => scrollY)) - y) < 4, `Back returns to the same place (${y}px down)`);
    await m.tap("[data-testid=nav-my-list]");
    await m.waitForSelector(`[data-testid=card-${id}]`);
    check(true, "the film is on My List");
    check(!(await (await fetch(`${base}/api/queue`)).json()).length, "saving it didn't download anything");
    // Save two more, queue them from the list, and take them out again.
    const [first, second] = [680, 238];
    for (const x of [second, first]) await fetch(`${base}/api/my-list/${x}?profile=1`, { method: "POST" });
    await m.reload();
    await m.tap(`[data-testid=queue-add-${first}]`);
    await m.tap(`[data-testid=queue-add-${second}]`);
    await m.waitForFunction((i) => /in the queue/i.test(document.querySelector(`[data-testid=queue-add-${i}]`)?.getAttribute("aria-label") ?? "") , second);
    check(new URL(m.url()).pathname === "/my-list", "↓ on a saved film queues it");
    await m.tap("[data-testid=nav-downloads]");
    await m.waitForSelector(`[data-testid=queue-${second}]`);
    const order = await m.$$eval("[data-testid^=queue-][data-row]", (els) => els.map((e) => [e.dataset.testid, e.textContent]));
    check(order[0][0] === `queue-${first}` && order[1][0] === `queue-${second}` && order[1][1].includes("#1"), `Downloads lists them in order, the second waiting its turn (${order.map((o) => o[1]).join(" | ")})`);
    await m.screenshot({ path: path.join(out, "phone-queue.png") });
    for (const x of [second, first]) {
      await m.tap(`[data-testid=queue-act-${x}]`);
      await m.waitForSelector(`[data-testid=queue-${x}]`, { state: "detached" });
    }
    check(!(await (await fetch(`${base}/api/queue`)).json()).length && (await list()).includes(first), "Remove takes a film out, and it stays on My List");
    await m.tap("[data-testid=nav-my-list]");
    await m.waitForSelector(`[data-testid=card-${id}]`);
    const removed = m.waitForResponse((r) => r.request().method() === "DELETE" && r.ok());
    await m.tap(`[data-testid=${saveId}]`);
    await removed;
    await m.waitForSelector(`[data-testid=card-${id}]`, { state: "detached" });
    check(!(await list()).includes(id), "✓ takes it off again");
    await m.tap("[data-testid=nav-search]");
    await m.fill("[data-testid=search-input]", "dune");
    await m.waitForSelector("[data-testid=search-results] [data-testid^=card-]");
    await m.press("[data-testid=search-input]", "Enter");
    check(!(await m.$("[data-testid=key-a]")) && /\/search/.test(m.url()) && (await fits()), "search uses the phone's keyboard, and Enter just puts it away");
    await m.screenshot({ path: path.join(out, "phone-search.png") });
    await m.tap("[data-testid=nav-movies]");
    await m.waitForSelector("[data-testid^=card-]");
    check(await fits(), "Movies fits the screen");
    await ctx.close();
  }

  console.log("touchscreen laptop");
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, hasTouch: true });
    const l = await ctx.newPage();
    l.on("pageerror", (e) => errors.push(`laptop: ${e}`));
    await l.addInitScript(() => localStorage.setItem("chill.profile", "1"));
    await l.goto(`${base}/`);
    const save = l.locator("[data-testid=row-popular] [data-testid^=save-]").first();
    await save.waitFor();
    const box = await save.boundingBox();
    check(box.width >= 44 && box.height >= 44, `the save button is finger-sized (${Math.round(box.width)}px)`);
    const was = await save.getAttribute("aria-pressed");
    await save.tap();
    await l.waitForTimeout(300);
    check((await save.getAttribute("aria-pressed")) !== was && new URL(l.url()).pathname === "/", "a tap saves from the poster");
    await l.screenshot({ path: path.join(out, "laptop-home.png") });
    await ctx.close();
  }
  check(!(await page.$("[data-testid^=save-]")), "the TV has no save buttons on posters");

  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join("; ")}` : ""}`);
  await browser.close();
} catch (err) {
  failures.push(String(err));
  console.error(err);
} finally {
  fs.writeFileSync(path.join(out, "server.log"), log); // for diagnosing a failed run
  server.kill("SIGTERM");
  fs.rmSync(data, { recursive: true, force: true });
}
if (failures.length) {
  console.log(`\n${failures.length} e2e check(s) failed`);
  process.exit(1);
}
console.log("\nall e2e checks passed");
