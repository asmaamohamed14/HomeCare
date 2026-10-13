import { useEffect, useState } from 'react';
import { getCurrentUser } from './currentUser';
import { RolesService } from './crossEnvServices';

/**
 * Role-based access control, driven by the org's actual Dataverse Security
 * Roles (see RolesService in crossEnvServices.ts — cross-environment, same
 * as every other table). The permission matrix below mirrors the access-rule
 * spec provided for the app; see each module's `view`/`create`/`edit` +
 * `scope`.
 *
 * KNOWN GAP: `scope: 'businessUnit'` is recorded but NOT currently enforced
 * as a data filter. The app has no reliable per-user "assigned site"
 * (AMH/Alexandria) field to scope by — the real Dataverse Business Unit is
 * unused everywhere else in this app. Until that field exists, BU-scoped
 * roles see org-wide data for `view`, same as `scope: 'all'`. Only `view`/
 * `create`/`edit` gating and `scope: 'own'` (creator/assignee-based) filtering
 * are enforced today.
 */

export type ModuleKey = 'shiftHandover' | 'doctorFollowUp' | 'alerts' | 'vitals' | 'ipdAssignment' | 'ipdServices';

export type Scope = 'own' | 'businessUnit' | 'all';

export interface ModuleAccess {
  view: boolean;
  create: boolean;
  edit: boolean;
  scope: Scope;
}

export type RoleId =
  | 'NURSE'
  | 'NURSING_SUPERVISOR'
  | 'HOME_CARE_DOCTOR'
  | 'HOME_CARE_MANAGER_BU'
  | 'HOME_CARE_ALL'
  | 'HOME_CARE_ADMIN'
  | 'HOME_CARE_SYSTEM_ADMIN'
  | 'HOME_CARE_READ_ALL';

/**
 * Dataverse Security Role `name` values → the Role IDs used in the access
 * table. Matched case-insensitively with whitespace trimmed/collapsed —
 * roles configured in Dataverse have been observed with stray leading/
 * trailing spaces (e.g. "HomeCare-Manager " with a trailing space), which
 * would otherwise silently fail an exact match and grant no access at all.
 */
const ROLE_NAME_TO_ID: Record<string, RoleId> = {
  'homecare-manager': 'HOME_CARE_MANAGER_BU',
  'homecare-doctor': 'HOME_CARE_DOCTOR',
  'nursing supervisors': 'NURSING_SUPERVISOR',
  'homecare-nursing supervisor': 'NURSING_SUPERVISOR',
  'homecare-nurse': 'NURSE',
  'homecare-admin': 'HOME_CARE_ADMIN',
  'homecare-system admin': 'HOME_CARE_SYSTEM_ADMIN',
  'homecare-read all': 'HOME_CARE_READ_ALL',
};

function normalizeRoleName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** When a user holds more than one recognized role, the most senior one wins. */
const ROLE_PRIORITY: RoleId[] = [
  'HOME_CARE_SYSTEM_ADMIN',
  'HOME_CARE_ADMIN',
  'HOME_CARE_ALL',
  'HOME_CARE_MANAGER_BU',
  'NURSING_SUPERVISOR',
  'HOME_CARE_DOCTOR',
  'NURSE',
  'HOME_CARE_READ_ALL',
];

// Fallback for a user with no recognized Security Role (and used wherever a
// role's table happens to be missing a module key): everyone can at least
// VIEW every page read-only by default — Create/Edit stays locked down
// until the account gets a real role assigned.
const NO_ACCESS: ModuleAccess = { view: true, create: false, edit: false, scope: 'all' };

const ACCESS_TABLE: Record<RoleId, Record<ModuleKey, ModuleAccess>> = {
  // Can raise a new alert, but not act on/comment on any alert afterward —
  // that review step belongs to Doctor/Manager. Can't change anything of
  // the doctor's (Doctor Follow-up stays view-only).
  NURSE: {
    shiftHandover: { view: true, create: false, edit: true, scope: 'own' },
    doctorFollowUp: { view: true, create: false, edit: false, scope: 'own' },
    alerts: { view: true, create: true, edit: false, scope: 'own' },
    vitals: { view: true, create: false, edit: true, scope: 'own' },
    ipdAssignment: { view: true, create: false, edit: false, scope: 'all' },
    ipdServices: { view: true, create: false, edit: false, scope: 'all' },
  },
  // Assigns nurses/doctors and can complete Shift Handover documentation —
  // no edit rights beyond that (Doctor Follow-up, Alerts, Vitals).
  NURSING_SUPERVISOR: {
    shiftHandover: { view: true, create: true, edit: true, scope: 'businessUnit' },
    doctorFollowUp: { view: true, create: true, edit: false, scope: 'businessUnit' },
    alerts: { view: true, create: false, edit: false, scope: 'businessUnit' },
    vitals: { view: true, create: false, edit: false, scope: 'businessUnit' },
    ipdAssignment: { view: true, create: false, edit: false, scope: 'businessUnit' },
    ipdServices: { view: true, create: false, edit: false, scope: 'businessUnit' },
  },
  // Sees the nursing team's work but can't edit it; owns Doctor Follow-up
  // and can act on/comment on Alerts.
  HOME_CARE_DOCTOR: {
    shiftHandover: { view: true, create: false, edit: false, scope: 'businessUnit' },
    doctorFollowUp: { view: true, create: false, edit: true, scope: 'businessUnit' },
    alerts: { view: true, create: false, edit: true, scope: 'businessUnit' },
    vitals: { view: true, create: false, edit: true, scope: 'businessUnit' },
    ipdAssignment: { view: true, create: false, edit: false, scope: 'businessUnit' },
    ipdServices: { view: true, create: false, edit: false, scope: 'businessUnit' },
  },
  // Full access everywhere.
  HOME_CARE_MANAGER_BU: {
    shiftHandover: { view: true, create: true, edit: true, scope: 'all' },
    doctorFollowUp: { view: true, create: true, edit: true, scope: 'all' },
    alerts: { view: true, create: true, edit: true, scope: 'all' },
    vitals: { view: true, create: true, edit: true, scope: 'all' },
    ipdAssignment: { view: true, create: true, edit: true, scope: 'all' },
    ipdServices: { view: true, create: true, edit: true, scope: 'all' },
  },
  // Not currently assigned to any real Security Role in this org — kept for
  // parity with the access-rule spec in case a future role maps to it.
  HOME_CARE_ALL: {
    shiftHandover: { view: true, create: false, edit: false, scope: 'all' },
    doctorFollowUp: { view: true, create: false, edit: false, scope: 'all' },
    alerts: { view: true, create: false, edit: true, scope: 'all' },
    vitals: { view: true, create: false, edit: false, scope: 'all' },
    ipdAssignment: { view: true, create: false, edit: false, scope: 'all' },
    ipdServices: { view: true, create: false, edit: false, scope: 'all' },
  },
  // Full access everywhere, no restrictions — same as the default app
  // behavior with no permission layer at all.
  HOME_CARE_ADMIN: {
    shiftHandover: { view: true, create: true, edit: true, scope: 'all' },
    doctorFollowUp: { view: true, create: true, edit: true, scope: 'all' },
    alerts: { view: true, create: true, edit: true, scope: 'all' },
    vitals: { view: true, create: true, edit: true, scope: 'all' },
    ipdAssignment: { view: true, create: true, edit: true, scope: 'all' },
    ipdServices: { view: true, create: true, edit: true, scope: 'all' },
  },
  // Same as HOME_CARE_ADMIN — full access everywhere, no restrictions.
  HOME_CARE_SYSTEM_ADMIN: {
    shiftHandover: { view: true, create: true, edit: true, scope: 'all' },
    doctorFollowUp: { view: true, create: true, edit: true, scope: 'all' },
    alerts: { view: true, create: true, edit: true, scope: 'all' },
    vitals: { view: true, create: true, edit: true, scope: 'all' },
    ipdAssignment: { view: true, create: true, edit: true, scope: 'all' },
    ipdServices: { view: true, create: true, edit: true, scope: 'all' },
  },
  // Sees every page/module org-wide, but can't create or edit anything.
  HOME_CARE_READ_ALL: {
    shiftHandover: { view: true, create: false, edit: false, scope: 'all' },
    doctorFollowUp: { view: true, create: false, edit: false, scope: 'all' },
    alerts: { view: true, create: false, edit: false, scope: 'all' },
    vitals: { view: true, create: false, edit: false, scope: 'all' },
    ipdAssignment: { view: true, create: false, edit: false, scope: 'all' },
    ipdServices: { view: true, create: false, edit: false, scope: 'all' },
  },
};

export interface AccessState {
  loading: boolean;
  /** null once loaded means the user has no recognized role — treat as no access anywhere. */
  roleId: RoleId | null;
  roleName: string | null;
  systemUserId: string | null;
  can(module: ModuleKey, action: 'view' | 'create' | 'edit'): boolean;
  scope(module: ModuleKey): Scope;
  /**
   * True when `module`'s scope is 'own' and `ownerValue` (the record's
   * owner/creator/assignee id, e.g. `_hc_assignednurse_value` or
   * `_createdby_value`) doesn't match the current user — meaning this
   * specific record should be treated as read-only even though the module
   * itself allows editing. Always false for scopes other than 'own'.
   */
  isReadOnlyRecord(module: ModuleKey, ownerValue: string | null | undefined): boolean;
}

interface ResolvedRole {
  roleId: RoleId | null;
  roleName: string | null;
  systemUserId: string | null;
}

let cached: ResolvedRole | null = null;
let inflight: Promise<ResolvedRole> | null = null;

async function resolveRole(): Promise<ResolvedRole> {
  const user = await getCurrentUser();
  if (!user) {
    console.warn('[accessControl] No signed-in Dataverse user resolved — treating as no access.');
    return { roleId: null, roleName: null, systemUserId: null };
  }

  const res = await RolesService.getAll({
    select: ['roleid', 'name'],
    filter: `systemuserroles_association/any(su:su/systemuserid eq ${user.systemUserId})`,
  });
  if (!res.success) {
    throw new Error(res.error?.message || 'Failed to load the signed-in user\'s security roles.');
  }
  const roleNames = (res.data || []).map((r) => r.name).filter((n): n is string => Boolean(n));
  const matched = roleNames
    .map((name) => ({ name, id: ROLE_NAME_TO_ID[normalizeRoleName(name)] }))
    .filter((r): r is { name: string; id: RoleId } => Boolean(r.id))
    .sort((a, b) => ROLE_PRIORITY.indexOf(a.id) - ROLE_PRIORITY.indexOf(b.id));

  const best = matched[0];
  if (!best) {
    console.warn(
      '[accessControl] None of this user\'s Dataverse Security Roles matched a recognized Role ID — no access granted. ' +
        `Roles found on this user: ${roleNames.length ? roleNames.map((n) => `"${n}"`).join(', ') : '(none)'}. ` +
        `Recognized role names: ${Object.keys(ROLE_NAME_TO_ID).map((n) => `"${n}"`).join(', ')}.`,
    );
  } else {
    console.warn(
      `[accessControl] Resolved role for this user: roleId=${best.id} (matched Dataverse role name "${best.name}"). ` +
        `All Dataverse role names found on this user: ${roleNames.map((n) => `"${n}"`).join(', ')}.`,
    );
  }
  return {
    roleId: best?.id ?? null,
    roleName: best?.name ?? null,
    systemUserId: user.systemUserId,
  };
}

function getResolvedRole(): Promise<ResolvedRole> {
  if (cached) return Promise.resolve(cached);
  if (!inflight) {
    inflight = resolveRole()
      .then((r) => {
        cached = r;
        return r;
      })
      .catch((err) => {
        console.error('[accessControl] Failed to resolve the signed-in user\'s role — treating as no access:', err);
        const fallback: ResolvedRole = { roleId: null, roleName: null, systemUserId: null };
        cached = fallback;
        return fallback;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

function buildAccessState(resolved: ResolvedRole, loading: boolean): AccessState {
  const table = resolved.roleId ? ACCESS_TABLE[resolved.roleId] : null;
  return {
    loading,
    roleId: resolved.roleId,
    roleName: resolved.roleName,
    systemUserId: resolved.systemUserId,
    can(module, action) {
      const access = table?.[module] ?? NO_ACCESS;
      return access[action];
    },
    scope(module) {
      return (table?.[module] ?? NO_ACCESS).scope;
    },
    isReadOnlyRecord(module, ownerValue) {
      const access = table?.[module] ?? NO_ACCESS;
      if (access.scope !== 'own') return false;
      if (!resolved.systemUserId || !ownerValue) return true;
      return ownerValue.toLowerCase() !== resolved.systemUserId.toLowerCase();
    },
  };
}

/** Render-time-safe access to the current user's role and permissions. */
export function useAccessControl(): AccessState {
  const [resolved, setResolved] = useState<ResolvedRole | null>(cached);

  useEffect(() => {
    if (cached) return;
    let cancelled = false;
    getResolvedRole().then((r) => {
      if (!cancelled) setResolved(r);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return buildAccessState(resolved ?? { roleId: null, roleName: null, systemUserId: null }, resolved === null);
}
