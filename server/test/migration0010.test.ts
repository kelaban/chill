import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { migrate } from "../src/db.js";

const DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

it("migration 0010 runs on a database that has been in use, and keeps what's in it", () => {
  const old = fs.mkdtempSync(path.join(os.tmpdir(), "chill-migrations-"));
  try {
    for (const f of fs.readdirSync(DIR)) if (f < "0010") fs.copyFileSync(path.join(DIR, f), path.join(old, f));
    const db = new Database(":memory:");
    migrate(db, old);
    db.pragma("foreign_keys = OFF"); // rows on their own, without the films they belong to
    /** Insert `row`, with something in every other column that needs it. */
    const insert = (table: string, row: Record<string, unknown>) => {
      const cols = db.prepare(`SELECT name, type, "notnull" AS req, dflt_value AS d FROM pragma_table_info('${table}')`).all() as { name: string; type: string; req: number; d: unknown }[];
      const full = { ...Object.fromEntries(cols.filter((c) => c.req && c.d === null).map((c) => [c.name, /INT|REAL/.test(c.type) ? 1 : "x"])), ...row };
      db.prepare(`INSERT INTO ${table} (${Object.keys(full).join()}) VALUES (${Object.keys(full).map(() => "?").join()})`).run(...Object.values(full));
    };
    insert("variants", { id: "p", location: "putio", quality: "instant", subs_checked_at: 5 });
    insert("variants", { id: "h", location: "local", quality: "target", subs_checked_at: 5 });
    for (const source of ["putio", "sidecar", "embedded", "opensubtitles"]) insert("subtitles", { id: source, variant_id: "h", source, ref: source, label: "English", language: "en" });
    insert("subtitle_choice", { profile_id: 1, tmdb_id: 7, language: "en" });

    expect(migrate(db, DIR)[0]).toBe("0010_track_choices.sql");
    expect(db.prepare("SELECT id, origin, name, pos FROM subtitles ORDER BY id").all()).toEqual([
      { id: "embedded", origin: "mkv", name: null, pos: 0 },
      { id: "opensubtitles", origin: "opensubtitles", name: null, pos: 0 },
      { id: "putio", origin: null, name: null, pos: 0 },
      { id: "sidecar", origin: null, name: null, pos: 0 },
    ]);
    expect(db.prepare("SELECT id, subs_checked_at AS at FROM variants ORDER BY id").all()).toEqual([{ id: "h", at: 5 }, { id: "p", at: null }]);
    expect(db.prepare("SELECT language, name FROM subtitle_choice").all()).toEqual([{ language: "en", name: null }]);
    expect(db.prepare("SELECT COUNT(*) FROM audio_choice").pluck().get()).toBe(0);
    expect(migrate(db, DIR)).toEqual([]);
  } finally {
    fs.rmSync(old, { recursive: true });
  }
});
