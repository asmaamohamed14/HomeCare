import { getContext } from '@microsoft/power-apps/app';
import { SystemusersService } from './crossEnvServices';
import { cleanGuid } from './dataverseFields';

export interface CurrentUser {
  systemUserId: string;
  fullName: string;
}

let cached: CurrentUser | null = null;
let inflight: Promise<CurrentUser | null> | null = null;

/**
 * Resolves the signed-in user's Dataverse systemuserid.
 *
 * Code apps have no Xrm context, so there is no direct equivalent of
 * `Xrm.Utility.getGlobalContext().userSettings.userId`. Instead, `getContext()`
 * (from `@microsoft/power-apps/app`) exposes the caller's Entra ID object id,
 * which is looked up against `systemusers.azureactivedirectoryobjectid` to get
 * the real systemuserid GUID needed for `@odata.bind` lookups. Result is cached
 * for the session.
 */
export function getCurrentUser(): Promise<CurrentUser | null> {
  if (cached) return Promise.resolve(cached);
  if (!inflight) {
    inflight = resolveCurrentUser().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

async function resolveCurrentUser(): Promise<CurrentUser | null> {
  const ctx = await getContext();
  const objectId = ctx.user.objectId;
  if (!objectId) return null;

  const res = await SystemusersService.getAll({
    select: ['systemuserid', 'fullname'],
    filter: `azureactivedirectoryobjectid eq ${objectId}`,
    top: 1,
  });
  const user = res.data?.[0];
  if (!user?.systemuserid) return null;

  cached = {
    // Cleaned for consistency with every lookup `_value` field elsewhere in
    // the app (see dataverseFields.ts) — this id gets compared against
    // those cleaned values for "own record" checks (accessControl.ts), and
    // an uncleaned mismatch (stray braces/casing) would silently fail
    // every such comparison.
    systemUserId: cleanGuid(user.systemuserid),
    fullName: user.fullname || ctx.user.fullName || 'Current Specialist',
  };
  return cached;
}
