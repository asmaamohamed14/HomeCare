/**
 * Cache of the last successful data load for a page, used for
 * stale-while-revalidate: a portal paints its previous results *immediately*
 * (on re-mount, on a full reload, or when the app is reopened) while a fresh
 * fetch runs in the background, so only a genuinely cold start shows a spinner.
 *
 * Two tiers:
 *   - an in-memory Map (instant, lives as long as the JS context), and
 *   - a `localStorage` mirror (survives reloads / reopening the app), read back
 *     lazily on the first `readSnapshot` for a key and revived into memory.
 *
 * The snapshot is never used *instead of* a fetch — every mount still refetches;
 * it only removes the wait. Manual Refresh buttons are unaffected.
 */

const MEM = new Map<string, unknown>();

const LS_PREFIX = 'hc:snap:';
/** Snapshots older than this are ignored (still refetched, just no instant paint). */
const TTL_MS = 20 * 60 * 1000;
/** Skip persisting anything whose JSON is larger than this — keeps one heavy
 *  page from evicting every other page from the ~5MB localStorage budget. */
const MAX_ENTRY_BYTES = 1_800_000;

/** JSON replacer/reviver so nested `Map`s (patient maps, name maps, …) round-trip. */
function encode(value: unknown): string {
  return JSON.stringify({ at: Date.now(), data: value }, (_k, v) =>
    v instanceof Map ? { __t: 'Map', v: Array.from(v.entries()) } : v,
  );
}
function decode(raw: string): { at: number; data: unknown } {
  return JSON.parse(raw, (_k, v) =>
    v && typeof v === 'object' && (v as { __t?: string }).__t === 'Map'
      ? new Map((v as { v: [unknown, unknown][] }).v)
      : v,
  );
}

export function readSnapshot<T>(key: string): T | undefined {
  if (MEM.has(key)) return MEM.get(key) as T;
  try {
    const raw = localStorage.getItem(LS_PREFIX + key);
    if (!raw) return undefined;
    const { at, data } = decode(raw);
    if (!at || Date.now() - at > TTL_MS) {
      localStorage.removeItem(LS_PREFIX + key);
      return undefined;
    }
    MEM.set(key, data);
    return data as T;
  } catch {
    return undefined;
  }
}

export function writeSnapshot<T>(key: string, value: T): void {
  MEM.set(key, value);
  try {
    const payload = encode(value);
    if (payload.length > MAX_ENTRY_BYTES) {
      localStorage.removeItem(LS_PREFIX + key);
      return;
    }
    localStorage.setItem(LS_PREFIX + key, payload);
  } catch {
    // Quota exceeded / private mode: drop other snapshot keys and retry once,
    // then give up — the in-memory copy above still serves this session.
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(LS_PREFIX) && k !== LS_PREFIX + key) localStorage.removeItem(k);
      }
      localStorage.setItem(LS_PREFIX + key, encode(value));
    } catch {
      /* give up on persistence */
    }
  }
}
