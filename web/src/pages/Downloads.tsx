import type { StorageReport, TierReport } from "@chill/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, fmtBytes } from "../api";
import { FocusGroup, Focusable } from "../components/Focusable";
import { Page, useInitialFocus } from "../components/ui";
import { queueText, useQueue } from "../queue";
import { useServerEvents } from "../events";

const TIER_NAME = { putio: "put.io (staging)", local: "Home server (library)" } as const;

function Bar({ t }: { t: TierReport }) {
  const pct = Math.min(100, (t.usedBytes / t.budgetBytes) * 100);
  return (
    <div className="mb-3">
      <div className="mb-2 flex justify-between gap-3 text-sm lg:text-xl">
        <span className="font-semibold">{TIER_NAME[t.tier]}</span>
        <span className="text-white/70" data-testid={`usage-${t.tier}`}>
          {fmtBytes(t.usedBytes)} of {fmtBytes(t.budgetBytes)}
        </span>
      </div>
      <div className="relative h-4 overflow-hidden rounded-full bg-white/10">
        <div className={`h-full ${pct > t.highWatermark * 100 ? "bg-accent" : "bg-ok"}`} style={{ width: `${pct}%` }} />
        <div className="absolute inset-y-0 w-0.5 bg-white/60" style={{ left: `${t.highWatermark * 100}%` }} title="cleanup starts" />
      </div>
    </div>
  );
}

export function Downloads() {
  const qc = useQueryClient();
  const queue = useQueue();
  const { data } = useQuery({ queryKey: ["storage"], queryFn: api.storage, refetchInterval: 5000 });
  useServerEvents((e) => {
    if (e.type === "storage") qc.setQueryData<StorageReport>(["storage"], e.report);
  });
  useInitialFocus("storage-list", !!data);
  if (!data) return <Page>{null}</Page>;
  const refresh = () => qc.invalidateQueries({ queryKey: ["storage"] });

  return (
    <Page>
      <div className="grid gap-8 lg:grid-cols-2 lg:gap-16 px-4 lg:px-16">
        <div>
          <h1 className="mb-4 text-2xl lg:mb-6 lg:text-4xl font-bold">Storage</h1>
          {data.tiers.map((t) => (
            <Bar key={t.tier} t={t} />
          ))}
          <p className="mt-4 text-sm lg:text-lg text-white/50">put.io is a staging area: once a copy is safely home, it's deleted there. Cleanup starts at the line and stops at {Math.round((data.tiers[0]?.lowWatermark ?? 0.75) * 100)}%.</p>
          <h2 className="mb-3 mt-6 text-lg lg:mb-4 lg:mt-10 lg:text-2xl font-bold">Queue</h2>
          {queue.items.length === 0 && <div className="text-base text-white/50 lg:text-xl">Nothing queued. Press + Queue on a film and it downloads when its turn comes.</div>}
          <FocusGroup focusKey="queue" className="flex flex-col gap-3">
            {queue.items.map((q) => (
              <div key={q.tmdbId} data-row={`q-${q.tmdbId}`} data-testid={`queue-${q.tmdbId}`} className="flex items-center gap-3 rounded-lg bg-white/5 p-3 lg:gap-4 lg:p-4">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-base font-semibold lg:text-xl">{q.title}</div>
                  <div className={`text-sm lg:text-lg ${q.phase === "failed" ? "text-yellow-300" : "text-white/60"}`}>
                    {queueText(q)}
                    {q.message && ` · ${q.message}`}
                  </div>
                  {q.phase === "transferring" && q.percent !== null && (
                    <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/10">
                      <div className="h-full bg-white transition-all" style={{ width: `${q.percent}%` }} />
                    </div>
                  )}
                </div>
                {q.phase === "failed" && (
                  <Focusable testId={`queue-retry-${q.tmdbId}`} onEnter={() => queue.add(q)} className="shrink-0 rounded px-4 py-2 text-sm ring-2 ring-white/30 lg:text-lg" focusedClassName="!ring-white bg-white text-black">
                    Try again
                  </Focusable>
                )}
                <Focusable
                  focusKey={`queue-act-${q.tmdbId}`}
                  testId={`queue-act-${q.tmdbId}`}
                  onEnter={() => queue.remove(q.tmdbId)}
                  className="shrink-0 rounded px-4 py-2 text-sm ring-2 ring-white/30 lg:text-lg"
                  focusedClassName="!ring-white bg-white text-black"
                >
                  Remove
                </Focusable>
              </div>
            ))}
          </FocusGroup>
          {(data.jobs.length > 0 || data.waiting.length > 0) && <h2 className="mb-3 mt-6 text-lg font-bold lg:mb-4 lg:mt-10 lg:text-2xl">In the background</h2>}
          {data.waiting.map((w, i) => (
            <div key={i} className="mb-2 text-base lg:text-xl text-yellow-300">
              {w}
            </div>
          ))}
          {data.jobs.map((j) => (
            <div key={j.id} className="mb-4" data-testid="job">
              <div className="flex justify-between gap-3 text-sm lg:text-xl">
                <span>{j.title ?? j.type}</span>
                <span className="text-white/60">{j.detail}</span>
              </div>
              {j.percent !== null && (
                <div className="mt-2 h-2 overflow-hidden rounded-full bg-white/10">
                  <div className="h-full bg-white transition-all" style={{ width: `${j.percent}%` }} />
                </div>
              )}
            </div>
          ))}
        </div>
        <FocusGroup focusKey="storage-list" className="flex flex-col gap-3">
          {data.tiers.flatMap((t) => t.variants).length === 0 && <div className="text-base lg:pt-16 lg:text-xl text-white/50">Nothing stored yet.</div>}
          {data.tiers.flatMap((t) =>
            t.variants.map((v) => (
              <div key={v.id} data-row={`v-${v.id}`} className="flex flex-wrap items-center gap-3 rounded-lg bg-white/5 p-3 lg:flex-nowrap lg:gap-4 lg:p-4" data-testid="variant">
                <div className="min-w-0 basis-full lg:flex-1 lg:basis-0">
                  <div className="truncate text-base lg:text-xl font-semibold">{v.title}</div>
                  <div className="text-sm text-white/60 lg:text-lg">
                    {v.location === "local" ? "Home" : "put.io"} · {v.label} · <span className="text-white/80">{v.status}</span>
                  </div>
                </div>
                <Focusable onEnter={async () => (await api.pin(v.id, !v.pinned), refresh())} className="rounded px-4 py-2 text-sm lg:text-lg ring-2 ring-white/30" focusedClassName="!ring-white bg-white text-black">
                  {v.pinned ? "Unpin" : "Pin"}
                </Focusable>
                <Focusable onEnter={async () => (await api.evict(v.id), refresh())} className="rounded px-4 py-2 text-sm lg:text-lg ring-2 ring-white/30" focusedClassName="!ring-accent bg-accent">
                  Delete
                </Focusable>
              </div>
            )),
          )}
        </FocusGroup>
      </div>
    </Page>
  );
}
