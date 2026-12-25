import type { TitleSummary } from "@chill/shared";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useEffect, useRef } from "react";
import { api, titleHref } from "../api";
import { FocusGroup, Focusable } from "../components/Focusable";
import { Card, Page, Spinner, useInitialFocus } from "../components/ui";
import { isTV } from "../keys";

const SORTS = [
  { id: "popularity.desc", label: "Popular" },
  { id: "vote_average.desc", label: "Top rated" },
  { id: "primary_release_date.desc", label: "Newest" },
];

export function Browse() {
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const genre = params.get("genre") ? Number(params.get("genre")) : null;
  const sort = params.get("sort") ?? "popularity.desc";
  const genres = useQuery({ queryKey: ["genres"], queryFn: api.genres, staleTime: Infinity });
  const q = useInfiniteQuery({
    queryKey: ["discover", genre, sort],
    queryFn: ({ pageParam }) => api.discover(genre, pageParam, sort),
    initialPageParam: 1,
    getNextPageParam: (last, all) => (all.length < last.totalPages ? all.length + 1 : undefined),
  });
  useInitialFocus("genre-all", !!genres.data);
  const items: TitleSummary[] = q.data?.pages.flatMap((p) => p.results) ?? [];
  // Scrolling near the end loads the next page (on the TV, the remote does it by reaching "More").
  const end = useRef<HTMLDivElement | null>(null);
  const { hasNextPage, isFetching, fetchNextPage } = q;
  useEffect(() => {
    if (isTV() || !end.current || !hasNextPage || isFetching) return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && void fetchNextPage(), { rootMargin: "600px" });
    io.observe(end.current);
    return () => io.disconnect();
  }, [hasNextPage, isFetching, fetchNextPage]);
  const set = (g: number | null, s = sort) => setParams({ ...(g ? { genre: String(g) } : {}), sort: s }, { replace: true });

  return (
    <Page>
      <div className="px-4 lg:px-16">
        <FocusGroup focusKey="genres" className="no-scrollbar -mx-4 mb-3 flex gap-2 overflow-x-auto px-4 lg:mx-0 lg:mb-4 lg:flex-wrap lg:gap-3 lg:overflow-visible lg:px-0" scrollKey="genres" testId="genres">
          <Chip focusKey="genre-all" active={!genre} onEnter={() => set(null)}>
            All
          </Chip>
          {genres.data?.map((g) => (
            <Chip key={g.id} active={genre === g.id} onEnter={() => set(g.id)}>
              {g.name}
            </Chip>
          ))}
        </FocusGroup>
        <FocusGroup focusKey="sorts" className="mb-5 flex gap-2 lg:mb-8 lg:gap-3">
          {SORTS.map((s) => (
            <Chip key={s.id} active={sort === s.id} onEnter={() => set(genre, s.id)}>
              {s.label}
            </Chip>
          ))}
        </FocusGroup>
        {q.isLoading && <Spinner />}
        <FocusGroup focusKey="grid" className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-7 lg:gap-5">
          {items.map((t, i) => (
            <div key={`${t.tmdbId}-${i}`} data-row="grid">
              <Card fill focusKey={`grid-${t.tmdbId}-${i}`} t={t} onEnter={() => nav(titleHref(t))} />
            </div>
          ))}
          {q.hasNextPage && (
            <Focusable onEnter={() => q.fetchNextPage()} onFocus={() => q.fetchNextPage()} className="flex aspect-[2/3] items-center justify-center rounded-md bg-white/5 text-sm text-white/60 lg:text-xl" focusedClassName="ring-4 ring-white">
              {q.isFetchingNextPage ? "Loading…" : "More"}
            </Focusable>
          )}
        </FocusGroup>
        <div ref={end} />
      </div>
    </Page>
  );
}

function Chip({ children, active, onEnter, focusKey }: { children: string; active: boolean; onEnter: () => void; focusKey?: string }) {
  return (
    <Focusable focusKey={focusKey} onEnter={onEnter} className={`rounded-full border-2 shrink-0 px-4 py-2 text-sm lg:px-5 lg:text-lg ${active ? "border-white bg-white/15 font-semibold" : "border-white/30 text-white/75"}`} focusedClassName="!border-white !bg-white !text-black">
      {children}
    </Focusable>
  );
}
