export interface SkeletonRowsProps {
  colSpan: number;
  rows?: number;
}

// Fixed width variants (cycled by row index) instead of Math.random(), which React
// treats as an impure render call — this keeps rows visually varied but deterministic.
const WIDTH_VARIANTS: [string, string][] = [
  ['68%', '38%'],
  ['74%', '46%'],
  ['62%', '34%'],
  ['79%', '42%'],
  ['70%', '40%'],
];

/** Shimmering loading placeholder rows for a .records-table body, matching the .skel style. */
export function SkeletonRows({ colSpan, rows = 5 }: SkeletonRowsProps) {
  return (
    <>
      {Array.from({ length: rows }).map((_, i) => {
        const [w1, w2] = WIDTH_VARIANTS[i % WIDTH_VARIANTS.length];
        return (
          <tr key={i}>
            <td colSpan={colSpan} style={{ padding: '16px 24px' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                <div className="skel" style={{ width: w1 }} />
                <div className="skel" style={{ width: w2 }} />
              </div>
            </td>
          </tr>
        );
      })}
    </>
  );
}
