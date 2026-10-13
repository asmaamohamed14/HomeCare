/**
 * Cross-portal "this table changed" signal.
 *
 * Portals stay mounted in the background once visited (see App.tsx) purely
 * so switching tabs is instant and never refetches — but that means a
 * mutation made in one portal (e.g. assigning a nurse from Patient Portal)
 * has no way to reach another already-mounted portal that independently
 * lists the same table (Nursing Handover Portal), which then keeps showing
 * stale data until the user manually hits Refresh or reloads the page.
 *
 * Call `invalidate(key)` right after a successful create/update/delete;
 * call `onInvalidate(key, fn)` in the effect that owns a portal's own
 * refetch (e.g. `loadRecords`) to react to changes made elsewhere.
 */
export type InvalidationKey = 'nursingshifthandovers' | 'doctorfollowuptreatmentplans' | 'alerts' | 'vitals';

type Listener = () => void;
const listeners = new Map<InvalidationKey, Set<Listener>>();

// A background portal's `onInvalidate` refetch fires right at save time,
// which can land while the saving portal still has its own cross-env calls
// in flight (its own post-save reload, plus whatever else is mid-request) —
// under load that background refetch has been observed to sit far longer
// than a normal fetch before resolving. `dirty` is a fallback that doesn't
// depend on that background fetch's timing at all: a portal checks (and
// clears) it via `consumeDirty` the moment it actually becomes the visible
// tab, forcing one more refetch right then — by which point the saving
// portal's own activity has settled, so this one is fast.
const dirty = new Set<InvalidationKey>();

export function invalidate(key: InvalidationKey): void {
  dirty.add(key);
  listeners.get(key)?.forEach((fn) => fn());
}

/** Returns an unsubscribe function — call it from an effect's cleanup. */
export function onInvalidate(key: InvalidationKey, fn: Listener): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(fn);
  return () => set!.delete(fn);
}

/** True (and clears the flag) the first time this is called after `invalidate(key)`. */
export function consumeDirty(key: InvalidationKey): boolean {
  return dirty.delete(key);
}
