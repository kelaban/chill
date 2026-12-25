import type { PersonSummary, Row as RowT, TitleSummary } from "@chill/shared";
import { setFocus } from "@noriginmedia/norigin-spatial-navigation";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api, img } from "../api";
import { isTV } from "../keys";
import { isTouch, useCompact } from "../device";
import { useMyList, useNotice } from "../myList";
import { queueText, useQueue } from "../queue";
import { recall, remember, restoreFocus, restoreScroll } from "../memory";
import { FocusGroup, Focusable } from "./Focusable";

export function Button({ children, onEnter, primary, focusKey, testId, icon }: { children: ReactNode; onEnter: () => void; primary?: boolean; focusKey?: string; testId?: string; icon?: ReactNode }) {
  return (
    <Focusable
      focusKey={focusKey}
      testId={testId}
      onEnter={onEnter}
      className={`btn focus-pop inline-flex items-center justify-center gap-3 whitespace-nowrap rounded-md px-5 py-3 text-base lg:px-8 lg:text-xl font-semibold ${primary ? "bg-white text-black" : "bg-white/20 text-white"}`}
      focusedClassName="is-focused ring-4 ring-white"
    >
      {icon}
      {children}
    </Focusable>
  );
}

export const PlayIcon = () => (
  <svg viewBox="0 0 24 24" className="h-6 w-6" fill="currentColor" aria-hidden>
    <path d="M7 4.5v15l12-7.5z" />
  </svg>
);

export function Spinner({ className = "h-12 w-12" }: { className?: string }) {
  return <div className={`${className} animate-spin rounded-full border-4 border-white/20 border-t-white`} />;
}

export function Card({ t, onEnter, focusKey, wide, fill, queueable }: { /** Offer to queue it, too (My List). */ queueable?: boolean; t: TitleSummary; onEnter: () => void; focusKey?: string; wide?: boolean; fill?: boolean }) {
  return (
    <Focusable focusKey={focusKey} onEnter={onEnter} testId={`card-${t.showId && t.kind === "show" ? t.showId : t.tmdbId}`} label={t.title} className={`focus-pop relative shrink-0 overflow-hidden rounded-md bg-ink-3 ${fill ? "w-full" : wide ? "w-64 lg:w-[22rem]" : "w-28 sm:w-36 lg:w-[12rem]"}`}>
      {(focused) => (
        <>
          <div className={wide ? "aspect-video" : "aspect-[2/3]"}>
            {(wide ? t.backdropPath : t.posterPath) ? (
              <img src={img(wide ? "w780" : "w342", wide ? t.backdropPath : t.posterPath)} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" />
            ) : (
              <div className="flex h-full items-center justify-center p-3 text-center text-sm font-bold lg:text-lg">{t.title}</div>
            )}
          </div>
          {t.ready && <div className="absolute left-2 top-2 rounded bg-ok px-1.5 py-0.5 text-[0.625rem] font-bold lg:px-2 lg:text-xs text-black">READY</div>}
          <SaveButton t={t} />
          {queueable && !t.ready && !isTV() && <QueueButton t={t} />}
          {wide && isTouch() && (
            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 to-transparent p-3 pt-8">
              <div className="truncate text-sm font-bold">{t.title}</div>
              {t.subtitle && <div className="truncate text-xs text-white/80">{t.subtitle}</div>}
            </div>
          )}
          {t.progress !== undefined && (
            <div className="absolute inset-x-0 bottom-0 h-1.5 bg-white/30">
              <div className="h-full bg-accent" style={{ width: `${Math.round(t.progress * 100)}%` }} />
            </div>
          )}
          {focused && (
            <div className="fade-in absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/95 to-transparent p-3 pt-10">
              <div className="truncate text-base font-bold">{t.title}</div>
              {t.subtitle && <div className="truncate text-sm text-white/85">{t.subtitle}</div>}
              <div className="text-sm text-white/70">
                {t.kind === "show" ? "Series · " : ""}
                {t.year ?? ""}
                {t.rating ? <span className="ml-2 text-ok">★ {t.rating.toFixed(1)}</span> : null}
              </div>
            </div>
          )}
        </>
      )}
    </Focusable>
  );
}

/**
 * Save from the poster, without opening the film. Phones and laptops, by finger or
 * mouse; never on the TV, where the pointer would hit it by accident. Films only: My List can't hold shows yet.
 */
function SaveButton({ t }: { t: TitleSummary }) {
  if (isTV() || (t.kind && t.kind !== "movie") || t.tmdbId <= 0) return null;
  return <SaveToggle t={t} />;
}

function SaveToggle({ t }: { t: TitleSummary }) {
  const list = useMyList();
  const saved = list.has(t.tmdbId);
  if (saved === undefined) return null;
  return (
    // The button is bigger than the disc it shows, so it's easy to hit.
    <button
      type="button"
      data-testid={`save-${t.tmdbId}`}
      aria-label={saved ? `Remove ${t.title} from My List` : `Add ${t.title} to My List`}
      aria-pressed={saved}
      onClick={(e) => {
        e.stopPropagation();
        list.set(t.tmdbId, !saved);
      }}
      className="absolute right-0 top-0 z-10 flex h-[max(44px,2.75rem)] w-[max(44px,2.75rem)] items-center justify-center"
    >
      <span className={`flex h-8 w-8 items-center justify-center rounded-full ${saved ? "bg-white text-black" : "bg-black/70 text-white"}`}>
        <Icon d={saved ? "M5 12.5l4.5 4.5L19 7.5" : "M12 5v14M5 12h14"} className="h-5 w-5" />
      </span>
    </button>
  );
}

/** Queue a saved film from its poster; then how it's getting on. The queue itself is on the Downloads page. */
function QueueButton({ t }: { t: TitleSummary }) {
  const nav = useNavigate();
  const queue = useQueue();
  const q = queue.of(t.tmdbId);
  const inLine = q && q.phase !== "failed";
  if (q?.phase === "ready") return null; // the READY badge says it
  return (
    <button
      type="button"
      tabIndex={-1}
      data-testid={`queue-add-${t.tmdbId}`}
      aria-label={inLine ? `${t.title}: ${queueText(q)}` : `Add ${t.title} to the queue`}
      onClick={(e) => {
        e.stopPropagation();
        if (inLine) nav("/downloads");
        else queue.add(t);
      }}
      className="absolute bottom-0 right-0 z-10 flex h-[max(44px,2.75rem)] min-w-[max(44px,2.75rem)] items-center justify-center px-1.5"
    >
      <span className="flex h-8 min-w-8 items-center justify-center rounded-full bg-black/70 px-1.5 text-xs font-bold text-white">
        {!q ? <Icon d="M12 4v11M7 10.5l5 5 5-5M5 20h14" className="h-5 w-5" />
          : q.phase === "failed" ? "Retry"
          : q.phase === "waiting" ? `#${q.position ?? "…"}`
          : q.phase === "transferring" && q.percent !== null ? `${Math.round(q.percent)}%`
          : <Spinner className="h-4 w-4 !border-2" />}
      </span>
    </button>
  );
}

function Icon({ d, className = "h-6 w-6" }: { d: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  );
}

/** A person in search results: round photo (or initials), name, what they're known for. */
export function PersonCard({ p, onEnter }: { p: PersonSummary; onEnter: () => void }) {
  const initials = p.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join("");
  return (
    <Focusable focusKey={`person-${p.id}`} onEnter={onEnter} testId={`person-${p.id}`} label={p.name} className="focus-pop flex flex-col items-center gap-3 rounded-xl p-1 text-center lg:p-3" focusedClassName="is-focused bg-white/10">
      <div className="h-24 w-24 overflow-hidden lg:h-40 lg:w-40 rounded-full bg-ink-3">
        {p.photoPath ? (
          <img src={img("w185", p.photoPath)} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full items-center justify-center text-3xl font-bold text-white/60 lg:text-5xl">{initials}</div>
        )}
      </div>
      <div className="text-sm font-bold leading-tight lg:text-xl">{p.name}</div>
      <div className="text-xs text-white/60 lg:text-base">{p.department === "Directing" ? "Director" : p.department === "Acting" ? "Actor" : (p.department ?? "")}</div>
    </Focusable>
  );
}

export function Row({ row, onOpen, wide }: { row: RowT; onOpen: (t: TitleSummary) => void; wide?: boolean }) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const [ends, setEnds] = useState({ start: true, end: true });
  const measure = useCallback(() => {
    const el = scroller.current;
    if (el) setEnds({ start: el.scrollLeft <= 4, end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 4 });
  }, []);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    return () => el.removeEventListener("scroll", measure);
  }, [measure, row.items.length]);
  /** Pointer paging: most of a screen's width per click, smoothly. */
  const page = (dir: 1 | -1) => scroller.current?.scrollBy({ left: dir * scroller.current.clientWidth * 0.8, behavior: "smooth" });
  return (
    <section data-row={row.id} className="group/row relative mb-4 lg:mb-10" data-testid={`row-${row.id}`} onMouseEnter={measure}>
      <h2 className="px-4 text-lg lg:mb-3 lg:px-16 lg:text-2xl font-bold">{row.title}</h2>
      <div className="relative">
        <FocusGroup focusKey={`row-${row.id}`} scrollKey={row.id} innerRef={(el) => (scroller.current = el)} className="no-scrollbar flex gap-3 overflow-x-auto px-4 py-3 lg:gap-4 lg:px-16 lg:py-4">
          {row.items.map((t) => (
            <Card key={t.showId ?? t.tmdbId} focusKey={`${row.id}:${t.showId ?? t.tmdbId}`} t={t} wide={wide} onEnter={() => onOpen(t)} />
          ))}
        </FocusGroup>
        {!ends.start && <Paddle dir={-1} rowId={row.id} onClick={() => page(-1)} />}
        {!ends.end && <Paddle dir={1} rowId={row.id} onClick={() => page(1)} />}
      </div>
    </section>
  );
}

/**
 * ‹ › at a row's edges for the pointer (the D-pad doesn't need them, so they
 * aren't focusable). Shown while the pointer is in use and over the row; they
 * sit in the row's side margins so they never cover a card's hover target.
 */
function Paddle({ dir, rowId, onClick }: { dir: 1 | -1; rowId: string; onClick: () => void }) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={dir > 0 ? "More" : "Back"}
      data-testid={`paddle-${dir > 0 ? "next" : "prev"}-${rowId}`}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={`row-paddle absolute inset-y-4 z-20 flex w-14 items-center justify-center bg-black/60 text-5xl text-white opacity-0 transition-opacity hover:bg-black/80 group-hover/row:opacity-100 ${dir > 0 ? "right-0 rounded-l-md" : "left-0 rounded-r-md"}`}
    >
      {dir > 0 ? "›" : "‹"}
    </button>
  );
}

const NAV = [
  { to: "/", label: "Home", icon: "M3 11l9-8 9 8M5 9.5V21h5v-6h4v6h5V9.5" },
  { to: "/search", label: "Search", icon: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16.2 16.2L21 21" },
  { to: "/browse", label: "Movies", icon: "M4 5h16v14H4zM8 5v14M16 5v14M4 9.7h4M4 14.3h4M16 9.7h4M16 14.3h4" },
  { to: "/shows", label: "TV Shows", icon: "M3 7h18v12H3zM8 2.5L12 7l4-4.5", shows: true },
  { to: "/my-list", label: "My List", icon: "M6 3h12v18l-6-4.5L6 21z" },
  { to: "/downloads", label: "Downloads", icon: "M12 3v12M7 10.5l5 5 5-5M4 20h16" },
];

/** The server can hide TV shows (CHILL_SHOWS, off by default). */
export function useShows(): boolean {
  return useQuery({ queryKey: ["health"], queryFn: api.health, staleTime: 5 * 60_000 }).data?.shows ?? false;
}
const useNav = () => {
  const shows = useShows();
  return NAV.filter((n) => shows || !("shows" in n));
};

export function Nav() {
  return useCompact() ? <PhoneNav /> : <TopNav />;
}

/** Phones: a slim header (Back on pages below the tabs) and tabs within thumb's reach. */
function PhoneNav() {
  const nav = useNavigate();
  const loc = useLocation();
  const notice = useNotice();
  const items = useNav();
  const downloads = NAV.find((n) => n.to === "/downloads")!;
  const top = NAV.some((n) => n.to === loc.pathname);
  // Opened from a link, there's nothing in chill to go back to.
  const back = () => (loc.key === "default" ? nav("/", { replace: true }) : nav(-1));
  const link = (to: string, label: string, d: string) => (
    <button type="button" aria-label={label} data-testid={`nav-${label.toLowerCase()}`} onClick={() => nav(to)} className="flex h-11 w-11 items-center justify-center text-white/85">
      <Icon d={d} />
    </button>
  );
  return (
    <>
      <header className="phone-header sticky top-0 z-30 flex items-center bg-gradient-to-b from-black/90 to-transparent px-2">
        {top ? (
          <div className="px-2 text-2xl font-black tracking-tight text-accent">chill</div>
        ) : (
          <button type="button" aria-label="Back" data-testid="nav-back" onClick={back} className="flex h-11 w-11 items-center justify-center">
            <Icon d="M15 5l-7 7 7 7" className="h-7 w-7" />
          </button>
        )}
        <div className="flex-1" />
        {link(downloads.to, downloads.label, downloads.icon)}
        {link("/profiles", "Profiles", "M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 21c0-4 3.5-6 8-6s8 2 8 6")}
      </header>
      <nav className="phone-tabs fixed inset-x-0 bottom-0 z-40 flex border-t border-white/10 bg-ink" data-testid="tabs">
        {notice.text && (
          <button type="button" role="alert" onClick={notice.clear} className="absolute inset-x-4 bottom-full mb-3 rounded-lg bg-white px-4 py-3 text-left text-sm font-semibold text-black">
            {notice.text}
          </button>
        )}
        {items.filter((n) => n !== downloads).map((n) => {
          const on = loc.pathname === n.to;
          return (
            <button
              key={n.to}
              type="button"
              data-testid={`nav-${n.label.toLowerCase().replace(" ", "-")}`}
              aria-current={on ? "page" : undefined}
              onClick={() => (on ? window.scrollTo({ top: 0, behavior: "smooth" }) : nav(n.to))}
              className={`flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[0.6875rem] ${on ? "font-semibold text-white" : "text-white/60"}`}
            >
              <Icon d={n.icon} />
              {n.label}
            </button>
          );
        })}
      </nav>
    </>
  );
}

function TopNav() {
  const items = useNav();
  const nav = useNavigate();
  const loc = useLocation();
  return (
    <FocusGroup focusKey="nav" className="relative z-30 flex items-center gap-2 bg-gradient-to-b from-black/90 to-transparent px-16 py-6">
      <div className="mr-8 text-4xl font-black tracking-tight text-accent">chill</div>
      {items.map((n) => (
        <Focusable
          key={n.to}
          focusKey={`nav-${n.to}`}
          testId={`nav-${n.label.toLowerCase().replace(" ", "-")}`}
          onEnter={() => nav(n.to)}
          className={`rounded-full px-5 py-2 text-xl transition-colors ${loc.pathname === n.to ? "font-bold text-white" : "text-white/70"}`}
          focusedClassName="bg-white !text-black"
        >
          {n.label}
        </Focusable>
      ))}
      <div className="flex-1" />
      <Focusable focusKey="nav-profiles" testId="nav-profiles" onEnter={() => nav("/profiles")} className="rounded-full px-5 py-2 text-xl text-white/70" focusedClassName="bg-white !text-black">
        Profiles
      </Focusable>
    </FocusGroup>
  );
}

/**
 * Focus `key` once it exists (after data loads) — unless this is Back to a page
 * we've seen: then return to the item that was focused, with the page and every
 * row scrolled where they were. Pages remember themselves as they're left.
 */
export function useInitialFocus(key: string, ready: boolean) {
  const loc = useLocation();
  const back = useNavigationType() === "POP";
  const memory = useRef(back ? recall(loc.key) : undefined);
  const settled = useRef(false);
  const touch = isTouch();
  // Scroll back before the first paint, so the page doesn't flash at the top.
  useLayoutEffect(() => {
    if (ready && (memory.current?.focus || (touch && memory.current))) restoreScroll(memory.current!);
    // Focus doesn't scroll on a phone, so a new page has to be put at its top.
    else if (touch && !memory.current && !settled.current) window.scrollTo(0, 0);
  }, [ready, touch]);
  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => {
      const m = memory.current;
      memory.current = undefined;
      if (!touch && !(m && restoreFocus(m))) setFocus(key);
      settled.current = true;
    }, 30);
    return () => clearTimeout(t);
  }, [key, ready, touch]);
  // Runs while the leaving page is still in the DOM (layout cleanup precedes removal).
  useLayoutEffect(() => {
    const entry = loc.key;
    return () => {
      if (settled.current) remember(entry);
    };
  }, [loc.key]);
}

export function Page({ children, nav = true }: { children: ReactNode; nav?: boolean }) {
  return (
    <div className="page min-h-screen">
      {nav && <Nav />}
      {children}
    </div>
  );
}
