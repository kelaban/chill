import type { SubtitleTrack } from "@chill/shared";

/**
 * What the subtitle menu lists: one of each kind, then, folded away until asked
 * for, the other versions. The one that's on is always listed.
 */
export function visibleSubs(subs: SubtitleTrack[], currentId: string | null, all: boolean): { shown: SubtitleTrack[]; hidden: number } {
  const shown = all ? subs : subs.filter((t) => !t.alternative || t.id === currentId);
  return { shown, hidden: subs.length - shown.length };
}

/** "OpenSubtitles · Film.2026.1080p.WEB.srt" */
export const subDetail = (t: SubtitleTrack): string | null => [t.origin, t.name].filter(Boolean).join(" · ") || null;
