import { useCallback, useMemo, useState } from 'react';

export interface PaginationResult<T> {
  /** 1-indexed current page, always clamped to [1, pageCount]. */
  page: number;
  pageCount: number;
  /** The slice of `items` for the current page. */
  pageItems: T[];
  setPage: (p: number) => void;
  total: number;
  pageSize: number;
  /** 1-indexed position of the first row shown (0 when empty). */
  rangeStart: number;
  /** 1-indexed position of the last row shown (0 when empty). */
  rangeEnd: number;
}

/**
 * Client-side pagination over an already-loaded, already-filtered array.
 *
 * `resetKey` should be whatever identifies the current filter/search context
 * (e.g. the search string + active tab) — when it changes the view jumps back
 * to page 1 so the user isn't stranded on a page that no longer exists.
 *
 * The current page is always *derived* (clamped) at render time rather than
 * written back to state, so a list shrinking under the active page needs no
 * effect — the returned `page` just follows `pageCount` down.
 */
export function usePagination<T>(items: T[], pageSize = 15, resetKey?: unknown): PaginationResult<T> {
  const [page, setPage] = useState(1);
  const [seenResetKey, setSeenResetKey] = useState(resetKey);

  // Adjust state during render (React's supported pattern for "reset when a
  // prop changes") instead of in an effect.
  if (!Object.is(seenResetKey, resetKey)) {
    setSeenResetKey(resetKey);
    setPage(1);
  }

  const total = items.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const clampedPage = Math.min(Math.max(page, 1), pageCount);

  const pageItems = useMemo(
    () => items.slice((clampedPage - 1) * pageSize, clampedPage * pageSize),
    [items, clampedPage, pageSize],
  );

  const changePage = useCallback((p: number) => setPage(p), []);

  return {
    page: clampedPage,
    pageCount,
    pageItems,
    setPage: changePage,
    total,
    pageSize,
    rangeStart: total === 0 ? 0 : (clampedPage - 1) * pageSize + 1,
    rangeEnd: Math.min(clampedPage * pageSize, total),
  };
}
