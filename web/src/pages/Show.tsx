import type { EpisodeItem } from "@chill/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { api, fmtTime, img } from "../api";
import { FocusGroup, Focusable } from "../components/Focusable";
import { Button, Page, PlayIcon, Spinner, useInitialFocus } from "../components/ui";

/** A show: Play/Resume the right episode, season tabs, and the episode list. */
export function Show() {
  const imdb = useParams().imdb!;
  const nav = useNavigate();
  const { data: show } = useQuery({ queryKey: ["show", imdb], queryFn: () => api.show(imdb) });
  const [season, setSeason] = useState<number | null>(null);
  useEffect(() => {
    if (show && season === null) setSeason(show.next?.season ?? show.seasons[0]?.number ?? 1);
  }, [show, season]);
  const eps = useQuery({ queryKey: ["season", imdb, season], queryFn: () => api.season(imdb, season!), enabled: season !== null });
  useInitialFocus("show-play", !!show);

  if (!show)
    return (
      <Page>
        <div className="flex h-[70vh] items-center justify-center">
          <Spinner />
        </div>
      </Page>
    );

  const n = show.next;
  return (
    <Page>
      <section className="under-nav relative overflow-hidden lg:h-[40rem]" data-row="show-hero">
        {show.backdropPath && <img src={img("w1280", show.backdropPath)} alt="" className="absolute inset-x-0 top-0 h-[60vw] w-full object-cover lg:h-full" />}
        <div className="hero-scrim absolute inset-x-0 top-0 h-[60vw] lg:h-full" />
        <div className="relative flex h-full max-w-[56rem] flex-col justify-end px-4 pb-6 pt-[42vw] lg:px-16 lg:pb-10 lg:pt-0">
          <h1 className="mb-3 text-4xl lg:text-7xl font-black leading-none" data-testid="show-title">
            {show.title}
          </h1>
          <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm lg:mb-4 lg:gap-4 lg:text-xl text-white/80">
            {show.year && <span>{show.year}</span>}
            {show.rating && <span className="font-semibold text-ok">★ {show.rating.toFixed(1)}</span>}
            <span>
              {show.seasons.length} season{show.seasons.length === 1 ? "" : "s"}
            </span>
            {show.networks.length > 0 && <span className="rounded-md bg-white/15 px-3 py-0.5 font-semibold">{show.networks.join(" · ")}</span>}
            <span>{show.genres.slice(0, 3).join(" · ")}</span>
          </div>
          <p className="mb-5 text-base lg:mb-6 lg:line-clamp-3 lg:text-xl text-white/90">{show.overview}</p>
          <FocusGroup focusKey="show-actions" className="flex gap-4 max-lg:[&>*]:flex-1">
            {n && (
              <Button primary focusKey="show-play" testId="show-play" icon={<PlayIcon />} onEnter={() => nav(`/watch/${n.tmdbId}`)}>
                {n.resume ? `Resume S${n.season} E${n.episode} · ${fmtTime(n.positionS)}` : `Play S${n.season} E${n.episode}`}
              </Button>
            )}
          </FocusGroup>
        </div>
      </section>

      <FocusGroup focusKey="seasons" className="no-scrollbar mb-4 flex gap-2 overflow-x-auto px-4 lg:mb-6 lg:flex-wrap lg:gap-3 lg:overflow-visible lg:px-16" testId="seasons">
        {show.seasons.map((s) => (
          <Focusable
            key={s.number}
            focusKey={`season-${s.number}`}
            testId={`season-${s.number}`}
            onEnter={() => setSeason(s.number)}
            onFocus={() => setSeason(s.number)}
            className={`rounded-full border-2 shrink-0 px-4 py-2 text-sm lg:px-5 lg:text-lg ${season === s.number ? "border-white bg-white/15 font-semibold" : "border-white/30 text-white/75"}`}
            focusedClassName="!border-white !bg-white !text-black"
          >
            {s.name}
          </Focusable>
        ))}
      </FocusGroup>

      <FocusGroup focusKey="episodes" className="flex flex-col gap-3 px-4 lg:px-16 pb-10" testId="episodes">
        {eps.isLoading && <Spinner />}
        {eps.data?.map((e) => (
          <Episode key={e.tmdbId} e={e} poster={show.backdropPath} onPlay={() => nav(`/watch/${e.tmdbId}`)} />
        ))}
      </FocusGroup>
    </Page>
  );
}

function Episode({ e, poster, onPlay }: { e: EpisodeItem; poster: string | null; onPlay: () => void }) {
  return (
    <div data-row={`ep-${e.tmdbId}`}>
      <Focusable focusKey={`episode-${e.season}-${e.episode}`} testId={`episode-${e.season}-${e.episode}`} onEnter={onPlay} className="flex gap-3 rounded-xl bg-white/5 p-3 lg:gap-6 lg:p-4" focusedClassName="!bg-white/15 ring-4 ring-white">
        <div className="relative aspect-video w-32 shrink-0 self-start lg:w-[18rem] lg:self-auto overflow-hidden rounded-lg bg-ink-3">
          {(e.stillPath ?? poster) && <img src={img("w500", e.stillPath ?? poster)} alt="" loading="lazy" className="h-full w-full object-cover" />}
          {e.progress !== null && (
            <div className="absolute inset-x-0 bottom-0 h-1.5 bg-white/30">
              <div className="h-full bg-accent" style={{ width: `${Math.round(e.progress * 100)}%` }} />
            </div>
          )}
          {e.ready && <div className="absolute left-2 top-2 rounded bg-ok px-2 py-0.5 text-xs font-bold text-black">READY</div>}
        </div>
        <div className="min-w-0 py-1">
          <div className="text-base font-semibold leading-snug lg:text-2xl">
            {e.episode}. {e.name}
            {e.watched && <span className="ml-2 text-sm text-ok lg:ml-3 lg:text-lg">✓ watched</span>}
          </div>
          <div className="mb-1 text-sm text-white/50 lg:mb-2 lg:text-lg">
            {e.runtimeMin ? `${e.runtimeMin} min` : ""}
            {e.airDate ? `${e.runtimeMin ? " · " : ""}${e.airDate}` : ""}
          </div>
          <p className="line-clamp-2 text-sm lg:text-lg text-white/75">{e.overview}</p>
        </div>
      </Focusable>
    </div>
  );
}
