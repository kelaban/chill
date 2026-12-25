import type { QueueItem } from "@chill/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { useServerEvents } from "./events";

const KEY = ["queue"];

/** The download queue: first in, first out. Saving to My List is separate (myList.ts). */
export function useQueue() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: KEY, queryFn: api.queue, staleTime: 30_000 });
  const change = useMutation({
    mutationFn: ({ id, add }: { id: number; add: boolean }) => (add ? api.enqueue(id) : api.dequeue(id)),
    onMutate: async () => {
      qc.setQueryData(["notice"], null);
      await qc.cancelQueries({ queryKey: KEY });
    },
    onSuccess: (items) => qc.setQueryData(KEY, items),
    onError: (_e, { id, add }) => {
      if (add) qc.setQueryData<QueueItem[]>(KEY, (old) => old?.filter((q) => q.tmdbId !== id));
      qc.setQueryData(["notice"], add ? "Couldn't add that to the queue. Try again." : "Couldn't remove that from the queue. Try again.");
      void qc.invalidateQueries({ queryKey: KEY });
    },
  });
  return {
    items: data ?? [],
    of: (id: number) => data?.find((q) => q.tmdbId === id),
    add: (t: { tmdbId: number; title: string }) => {
      // Show it in line at once; the server's answer fills in its place.
      qc.setQueryData<QueueItem[]>(KEY, (old) => [
        ...(old ?? []).filter((q) => q.tmdbId !== t.tmdbId),
        { tmdbId: t.tmdbId, title: t.title, phase: "waiting", position: null, percent: null, message: null },
      ]);
      change.mutate({ id: t.tmdbId, add: true });
    },
    remove: (id: number) => change.mutate({ id, add: false }),
  };
}

/** Keeps the queue live from server events. Mounted once, for the whole app. */
export function QueueSync() {
  const qc = useQueryClient();
  useServerEvents((e) => {
    if (e.type === "queue") {
      const was = qc.getQueryData<QueueItem[]>(KEY);
      qc.setQueryData(KEY, e.items);
      // One just arrived: Home and My List show its READY badge.
      if (was && e.items.some((q) => q.phase === "ready" && was.find((w) => w.tmdbId === q.tmdbId)?.phase !== "ready")) void qc.invalidateQueries({ queryKey: ["home"] });
    } else if (e.type === "play" && e.status.phase === "transferring") {
      const { tmdbId, percent } = e.status; // between queue events, just the progress
      qc.setQueryData<QueueItem[]>(KEY, (old) => old?.map((q) => (q.tmdbId === tmdbId && q.phase !== "ready" ? { ...q, phase: "transferring", percent: percent ?? null } : q)));
    }
  });
  return null;
}

export function queueText(q: QueueItem): string {
  switch (q.phase) {
    case "waiting":
      return q.position ? `In the queue · #${q.position}` : "In the queue";
    case "ready":
      return "Queued · Ready to play";
    case "searching":
      return "Finding a copy…";
    case "queued":
      return "Next up";
    case "transferring":
      return `Downloading${q.percent !== null ? ` ${Math.round(q.percent)}%` : "…"}`;
    default:
      return "Download failed";
  }
}
