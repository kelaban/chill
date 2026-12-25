import { doesFocusableExist, getCurrentFocusKey, setFocus } from "@noriginmedia/norigin-spatial-navigation";

/**
 * Where you were on a page, so Back returns there: the focused item, how far the
 * page was scrolled, and how far each row was scrolled sideways. Kept per history
 * entry (react-router's `location.key`), in memory and in sessionStorage so it
 * survives the server swapping in a new build mid-evening.
 */
export interface PageMemory {
  focus: string | null;
  y: number;
  rows: Record<string, number>;
}

const STORE = "chill.pages";
const LIMIT = 50;
const pages = new Map<string, PageMemory>(load());

function load(): [string, PageMemory][] {
  try {
    return JSON.parse(sessionStorage.getItem(STORE) ?? "[]");
  } catch {
    return [];
  }
}

function persist() {
  while (pages.size > LIMIT) pages.delete(pages.keys().next().value!);
  try {
    sessionStorage.setItem(STORE, JSON.stringify([...pages].filter(([entry]) => entry !== FIRST)));
  } catch {
    /* ignore */
  }
}

/** On the TV `#root` scrolls (the body is locked); elsewhere the document does. */
function pageScroller(): HTMLElement {
  const root = document.getElementById("root");
  if (root && getComputedStyle(root).overflowY === "auto") return root;
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

/** Auto-generated focus keys (`sn:…`) change on every mount, so they can't be restored. */
const stable = (key: string | null | undefined): key is string => !!key && !key.startsWith("sn:");

/**
 * The page a load starts on (a typed URL, the app opening) is always "default", so it
 * only means one place until the next load: remembered in memory, never stored.
 */
const FIRST = "default";

export function remember(entry: string) {
  const rows: Record<string, number> = {};
  document.querySelectorAll<HTMLElement>("[data-scroll-key]").forEach((el) => {
    if (el.scrollLeft > 0) rows[el.dataset.scrollKey!] = el.scrollLeft;
  });
  const focus = getCurrentFocusKey();
  pages.delete(entry); // re-insert as newest
  pages.set(entry, { focus: stable(focus) ? focus : null, y: pageScroller().scrollTop, rows });
  persist();
}

export function recall(entry: string): PageMemory | undefined {
  return pages.get(entry);
}

/** Put the scroll positions back. Safe to call repeatedly. */
export function restoreScroll(m: PageMemory) {
  for (const [key, left] of Object.entries(m.rows)) {
    const el = document.querySelector<HTMLElement>(`[data-scroll-key="${CSS.escape(key)}"]`);
    if (el) el.scrollLeft = left;
  }
  pageScroller().scrollTop = m.y;
}

/**
 * Focus what was focused, then put the scroll back (focusing scrolls the row into
 * view; the remembered position wins, so a pointer user's wheel scroll survives).
 * False when the remembered item is gone (the row changed since).
 */
export function restoreFocus(m: PageMemory): boolean {
  if (!m.focus || !doesFocusableExist(m.focus)) return false;
  setFocus(m.focus);
  restoreScroll(m);
  return true;
}
