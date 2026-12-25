import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";

const KEY = ["my-list"];

/** What's on this profile's list, and a toggle that shows at once and undoes itself if the save fails. */
export function useMyList() {
  const qc = useQueryClient();
  const { data: ids } = useQuery({ queryKey: KEY, queryFn: api.myList, staleTime: 60_000 });
  const save = useMutation({
    mutationFn: ({ id, add }: { id: number; add: boolean }) => (add ? api.addToList(id) : api.removeFromList(id)),
    onMutate: async ({ id, add }) => {
      await qc.cancelQueries({ queryKey: KEY });
      mark(id, add);
      qc.setQueryData(["notice"], null);
    },
    onError: (_err, { id, add }) => {
      mark(id, !add);
      qc.setQueryData(["notice"], add ? "Couldn't add that to My List. Try again." : "Couldn't remove that from My List. Try again.");
    },
    onSettled: (_data, _err, { id }) => {
      void qc.invalidateQueries({ queryKey: KEY });
      void qc.invalidateQueries({ queryKey: ["home"] });
      void qc.invalidateQueries({ queryKey: ["title", id] });
    },
  });
  const mark = (id: number, on: boolean) =>
    qc.setQueryData<number[]>(KEY, (old) => (old ? (on ? [id, ...old.filter((x) => x !== id)] : old.filter((x) => x !== id)) : old));
  return {
    /** Undefined until the list has loaded. */
    has: (id: number) => ids?.includes(id),
    set: (id: number, add: boolean) => save.mutate({ id, add }),
  };
}

/** The last save that failed, if any. */
export function useNotice() {
  const qc = useQueryClient();
  const { data } = useQuery<string | null>({ queryKey: ["notice"], queryFn: () => null, enabled: false, initialData: null });
  return { text: data, clear: () => qc.setQueryData(["notice"], null) };
}
