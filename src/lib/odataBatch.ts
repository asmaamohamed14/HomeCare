/**
 * Splits records into chunks and joins each chunk into an OData OR-filter
 * (`field eq id or field eq id ...`), preserving the batched-lookup pattern the
 * source web resources use instead of one request per record.
 */
export function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function buildOrFilter(field: string, ids: string[]): string {
  return ids.map((id) => `${field} eq ${id}`).join(' or ');
}
