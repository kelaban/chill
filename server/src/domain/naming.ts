// Library paths Plex and Jellyfin both understand:
//   Movies/Heat (1995) {tmdb-949}/Heat (1995) {tmdb-949} - 2160p.mkv

const ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/g;

export function safeName(s: string): string {
  return s.replace(ILLEGAL, "").replace(/\s+/g, " ").trim().replace(/\.+$/, "") || "Untitled";
}

/** A path without its extension: what a video shares with its subtitle files, so what must be unique per copy. */
export const stemOf = (p: string): string => p.replace(/\.[^./]+$/, "");

/** Is `file` a subtitle of the video `stem` (`<stem>.en.srt`)? "Heat - 2160p copy 2.en.srt" isn't one of "Heat - 2160p". */
export const isSidecarOf = (file: string, stem: string): boolean => file.startsWith(`${stem}.`) && /\.(srt|vtt|ass|ssa)$/i.test(file);

/**
 * `make(1)`, or the first `make(n)` whose stem no other copy has: "… - 2160p",
 * then "… - 2160p copy 2". Plex and Jellyfin list those as versions of one film.
 */
export function uniquePath(make: (copy: number) => string, taken: string[]): string {
  const stems = new Set(taken.map((p) => stemOf(p).toLowerCase()));
  for (let n = 1; ; n++) {
    const p = make(n);
    if (!stems.has(stemOf(p).toLowerCase())) return p;
  }
}

/** Plex/Jellyfin TV layout: TV Shows/Show (2016)/Season 01/Show (2016) - S01E02 - Name.mkv */
export function episodeLibraryPath(show: string, year: number | null, season: number, episode: number, name: string | null, ext: string, copy = 1): string {
  const base = `${safeName(show)}${year ? ` (${year})` : ""}`;
  const pad = (n: number) => String(n).padStart(2, "0");
  const e = ext.replace(/^\./, "").toLowerCase() || "mkv";
  const ep = `${base} - S${pad(season)}E${pad(episode)}${name ? ` - ${safeName(name)}` : ""}${copy > 1 ? ` - copy ${copy}` : ""}`;
  return `TV Shows/${base}/Season ${pad(season)}/${ep}.${e}`;
}

export function libraryPath(title: string, year: number | null, tmdbId: number, resolution: number | null, ext: string, copy = 1): string {
  const base = `${safeName(title)}${year ? ` (${year})` : ""} {tmdb-${tmdbId}}`;
  const version = [resolution ? `${resolution}p` : null, copy > 1 ? `copy ${copy}` : null].filter(Boolean).join(" ");
  const res = version ? ` - ${version}` : "";
  const e = ext.replace(/^\./, "").toLowerCase() || "mkv";
  return `Movies/${base}/${base}${res}.${e}`;
}
