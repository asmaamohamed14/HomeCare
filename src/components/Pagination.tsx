interface PaginationProps {
  page: number;
  pageCount: number;
  onPageChange: (p: number) => void;
  rangeStart: number;
  rangeEnd: number;
  total: number;
  /** Singular noun for the count line, e.g. "visit" → "of 240 visits". */
  unit?: string;
}

/** Builds a compact page list: 1 … (page-1) page (page+1) … last. Kept short
 *  (max ~5 number chips) so the bar fits a narrow card without wrapping. */
function pageWindow(page: number, pageCount: number): (number | 'gap')[] {
  if (pageCount <= 5) {
    return Array.from({ length: pageCount }, (_, i) => i + 1);
  }
  const out: (number | 'gap')[] = [1];
  const start = Math.max(2, page - 1);
  const end = Math.min(pageCount - 1, page + 1);
  if (start > 2) out.push('gap');
  for (let i = start; i <= end; i++) out.push(i);
  if (end < pageCount - 1) out.push('gap');
  out.push(pageCount);
  return out;
}

export function Pagination({ page, pageCount, onPageChange, rangeStart, rangeEnd, total, unit = 'row' }: PaginationProps) {
  if (total === 0) return null;

  const label = `${rangeStart.toLocaleString()}–${rangeEnd.toLocaleString()} of ${total.toLocaleString()} ${unit}${total === 1 ? '' : 's'}`;

  return (
    <div className="pagination">
      <span className="pagination-summary">{label}</span>

      {pageCount > 1 && (
        <div className="pagination-nav">
          <button
            type="button"
            className="pagination-btn"
            onClick={() => onPageChange(page - 1)}
            disabled={page <= 1}
            aria-label="Previous page"
          >
            <i className="fa-solid fa-chevron-left" />
          </button>

          {pageWindow(page, pageCount).map((p, i) =>
            p === 'gap' ? (
              <span key={`gap-${i}`} className="pagination-gap">
                …
              </span>
            ) : (
              <button
                key={p}
                type="button"
                className={`pagination-btn${p === page ? ' active' : ''}`}
                onClick={() => onPageChange(p)}
                aria-current={p === page ? 'page' : undefined}
              >
                {p}
              </button>
            ),
          )}

          <button
            type="button"
            className="pagination-btn"
            onClick={() => onPageChange(page + 1)}
            disabled={page >= pageCount}
            aria-label="Next page"
          >
            <i className="fa-solid fa-chevron-right" />
          </button>
        </div>
      )}
    </div>
  );
}
