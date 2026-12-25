import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { api, titleHref } from "../api";
import { FocusGroup } from "../components/Focusable";
import { Card, Page, useInitialFocus } from "../components/ui";
import { useCompact } from "../device";

export function MyList() {
  const nav = useNavigate();
  const compact = useCompact();
  const { data, isLoading } = useQuery({ queryKey: ["home"], queryFn: api.home });
  const row = data?.rows.find((r) => r.id === "my-list");
  useInitialFocus("my-list-grid", !!row?.items.length);
  return (
    <Page>
      <div className="px-4 lg:px-16">
        <h1 className="mb-2 text-2xl lg:text-4xl font-bold">My List</h1>
        <p className="mb-5 text-sm lg:mb-8 lg:text-xl text-white/60">Saved for later. Add films to the queue and they download in order, ready for when you press Play.</p>
        {!isLoading && !row?.items.length && <div className="text-lg text-white/50 lg:text-2xl">Nothing yet. {compact ? "Tap + on any film to save it here." : "Add titles from their detail page."}</div>}
        <FocusGroup focusKey="my-list-grid" className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-7 lg:gap-5">
          {row?.items.map((t) => (
            <div key={t.tmdbId} data-row="list">
              <Card fill queueable focusKey={`my-list-${t.tmdbId}`} t={t} onEnter={() => nav(titleHref(t))} />
            </div>
          ))}
        </FocusGroup>
      </div>
    </Page>
  );
}
