import type { SearchableSelectOption } from '../components/SearchableSelect';
import { cleanGuid } from './dataverseFields';
import { SystemusersService } from './crossEnvServices';

/**
 * The "first 50 active users" list used to seed the Nurse/Doctor assignment
 * dropdowns doesn't change meaningfully within a session, and Patient Portal
 * and Nursing Handover Portal both need the exact same query — cached here
 * (module-level `cached`/`inflight`, same pattern as currentUser.ts) so the
 * two portals share one cross-env fetch instead of issuing it twice.
 */
let cached: SearchableSelectOption[] | null = null;
let inflight: Promise<SearchableSelectOption[]> | null = null;

export function getSystemUsersList(): Promise<SearchableSelectOption[]> {
  if (cached) return Promise.resolve(cached);
  if (!inflight) {
    inflight = fetchSystemUsersList().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

async function fetchSystemUsersList(): Promise<SearchableSelectOption[]> {
  const res = await SystemusersService.getAll({
    select: ['systemuserid', 'fullname', 'internalemailaddress'],
    orderBy: ['fullname asc'],
    top: 50,
  });
  const opts = (res.data || []).map((u) => ({ value: cleanGuid(u.systemuserid), text: u.fullname || u.systemuserid }));
  cached = opts;
  return opts;
}
