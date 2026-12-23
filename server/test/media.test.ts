import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractPcm, hasFfmpeg, runProcess, trickplaySheets } from "../src/media/ffmpeg.js";
import { speechEnvelope, syncToSpeech } from "../src/domain/subsync.js";

const ffmpeg = await hasFfmpeg();

describe.skipIf(!ffmpeg)("scrub-preview sheets (real ffmpeg)", () => {
  it("tile i shows the moment i·interval (within one keyframe gap), never a whole interval late", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chill-tp-"));
    const clip = path.join(dir, "ramp.mp4");
    // Brightness = 2·t (t in seconds): a tile's mean luma says which moment it shows.
    // Keyframes every 3 s, so the 10 s marks fall between them.
    await runProcess("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=24:d=100", "-vf", "format=gray,geq=lum='2*T':cb=128:cr=128,format=yuv420p",
      "-c:v", "libx264", "-preset", "ultrafast", "-g", "72", "-sc_threshold", "0", clip,
    ]);
    const out = path.join(dir, "sheets");
    fs.mkdirSync(out);
    const sheets = await trickplaySheets(clip, out, { intervalS: 10, width: 160, height: 90, cols: 10, rows: 10 }, false);
    expect(sheets).toBe(1);
    const { stdout } = await runProcess("ffmpeg", ["-v", "error", "-i", path.join(out, "001.jpg"), "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]);
    const W = 1600;
    const meanOfTile = (i: number) => {
      let sum = 0;
      for (let y = 20; y < 70; y++) for (let x = 40; x < 120; x++) sum += stdout[(y + Math.floor(i / 10) * 90) * W + (i % 10) * 160 + x]!;
      return sum / (50 * 80);
    };
    for (let i = 1; i < 10; i++) {
      const shownS = meanOfTile(i) / 2;
      expect(shownS, `tile ${i}`).toBeGreaterThan(10 * i - 3.6); // at most one 3 s keyframe gap early (+ JPEG noise)
      expect(shownS, `tile ${i}`).toBeLessThan(10 * i + 0.6);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);
});

describe.skipIf(!ffmpeg)("syncing open subtitles to real audio (ffmpeg)", () => {
  it("finds a 2.3 s offset from a soundtrack of voice-band bursts over noise", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chill-sync-"));
    // "Speech": 1–4 s bursts of a voice-band tone, 0.5–6 s apart, over pink noise (music, room).
    let seed = 5;
    const r = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const spans: [number, number][] = [];
    for (let t = 3; t < 590; ) {
      const len = 1 + r() * 3;
      spans.push([t, t + len]);
      t += len + 0.5 + r() * 5.5;
    }
    const on = spans.map(([a, b]) => `between(t,${a.toFixed(2)},${b.toFixed(2)})`).join("+");
    const wav = path.join(dir, "film.wav");
    await runProcess("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", `aevalsrc='0.5*sin(2*PI*700*t)*sin(2*PI*4*t)*gte(${on},1)':s=8000:d=600`,
      "-f", "lavfi", "-i", "anoisesrc=color=pink:amplitude=0.08:sample_rate=8000:duration=600",
      "-filter_complex", "amix=inputs=2:normalize=0", wav,
    ], { timeoutMs: 120_000 });
    // Subtitles published for another release: everything 2.3 s early.
    const cues = spans.map(([a, b], i) => ({ start: a - 2.3, end: b - 2.3 + 0.3, text: `line ${i}` }));
    const windows = [];
    for (const at of [0.2, 0.5, 0.8]) {
      const startS = 600 * at - 60;
      windows.push({ startS, envelope: speechEnvelope(await extractPcm(wav, startS, 120, 8000, "highpass=f=200,lowpass=f=3400"), 8000) });
    }
    const res = syncToSpeech(cues, windows);
    expect(res.confident).toBe(true);
    expect(res.scale).toBe(1);
    expect(Math.abs(res.shift - 2.3)).toBeLessThanOrEqual(0.35);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 120_000);
});
