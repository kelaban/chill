import { useEffect, useRef } from "react";

/** One line of the audio or subtitle menu. */
export interface MenuRow {
  key: string;
  label: string;
  /** Smaller, below: what tells it apart. */
  detail?: string | null;
  current?: boolean;
  testId: string;
  choose: () => void;
}

/** The player's list of audio tracks or subtitles. `Watch` owns the highlight and the keys. */
export function TrackMenu({ title, rows, at, onHover, empty, testId, children }: {
  title: string; rows: MenuRow[]; at: number; onHover: (i: number) => void; empty?: string | null; testId: string; children?: React.ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  // Follow the remote. A pointer only highlights: scrolling under it would move the rows away (D50).
  const hovered = useRef(false);
  useEffect(() => {
    if (!hovered.current) list.current?.children[at]?.scrollIntoView({ block: "nearest" });
    hovered.current = false;
  }, [at, rows.length]);
  return (
    <div
      className="absolute bottom-20 right-4 z-30 flex max-h-[75vh] w-[min(34rem,calc(100vw-2rem))] flex-col rounded-xl bg-black/85 p-2 lg:bottom-40 lg:right-16 lg:max-h-[70vh] lg:p-4"
      onClick={(ev) => ev.stopPropagation()}
      data-testid={testId}
    >
      <div className="mb-1 px-3 text-sm uppercase tracking-wider text-white/50 lg:mb-3 lg:text-lg">{title}</div>
      <div ref={list} className="min-h-0 overflow-y-auto">
        {rows.map((r, i) => (
          <div
            key={r.key}
            data-testid={r.testId}
            onMouseMove={(ev) => {
              // Rows scrolling under a resting pointer count as a move too: ignore those, or they'd undo the remote.
              if (at === i || (!ev.movementX && !ev.movementY)) return;
              hovered.current = true;
              onHover(i);
            }}
            onClick={r.choose}
            className={`flex cursor-pointer items-center justify-between gap-4 rounded-lg px-3 py-1.5 text-lg lg:px-4 lg:py-3 lg:text-2xl ${at === i ? "bg-white text-black" : "text-white/85"}`}
          >
            <div className="min-w-0">
              <div className="truncate">{r.label}</div>
              {r.detail && <div className={`truncate text-sm lg:text-base ${at === i ? "text-black/60" : "text-white/50"}`}>{r.detail}</div>}
            </div>
            {r.current && <span aria-label="on">✓</span>}
          </div>
        ))}
      </div>
      {empty && <div className="px-4 py-2 text-lg text-white/50">{empty}</div>}
      {children}
    </div>
  );
}
