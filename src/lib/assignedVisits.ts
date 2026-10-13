import { useEffect, useState } from 'react';
import { useAccessControl } from './accessControl';
import { Hc_nursingshifthandoversService } from './crossEnvServices';
import { cleanGuid } from './dataverseFields';

const LINK_FIELDS = ['_hc_ipd_visit_value', '_hc_ambulancevisit_value', '_hc_ambulancevisit_alex_value'] as const;

/**
 * The set of visit ids (Cash `ipd_visits`, Cairo/AMH `vrt_visitmgtvisits`, or
 * Alexandria `vrt_visitmgtvisit_ancs` — all normalized to a plain cleaned
 * GUID) that a Nurse is actually assigned to, resolved from her own Nursing
 * Shift Handover records (the only place that assignment is tracked —
 * visits/patients carry no assigned-nurse field of their own). Every page
 * that lists or shows patient-linked data (Patients, Nursing Handover,
 * Doctor Follow-up, Alerts, Vitals) filters by this set for the Nurse role
 * — her scope is "Own" per the access-rule spec, so she only ever sees the
 * patients actually assigned to her, never other nurses'.
 *
 * `null` means "no restriction" — every other role. Doctor's scope is
 * "Business Unit" (everyone at their site), not "Own", so a doctor is NOT
 * restricted by this — see accessControl.ts's KNOWN GAP for why BU-level
 * filtering itself isn't enforced yet.
 */
export function useAssignedVisitIds(): Set<string> | null {
  const access = useAccessControl();
  const [assignedVisitIds, setAssignedVisitIds] = useState<Set<string> | null>(null);

  useEffect(() => {
    if (access.loading) return;
    // Only Nurse's scope is genuinely "Own" (her own assigned patients) per
    // the access-rule spec. Doctor's scope is "Business Unit" (everyone at
    // their site), not "Own" — restricting doctors to just their own
    // assigned patients was a earlier misstep, corrected here. BU-level
    // filtering itself isn't enforced (see accessControl.ts's KNOWN GAP),
    // so a doctor currently sees unrestricted data, same as before this
    // hook existed.
    if (access.roleId !== 'NURSE') {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing to an external role resolution, not derived render state
      setAssignedVisitIds(null);
      return;
    }
    if (!access.systemUserId) {
      setAssignedVisitIds(new Set());
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await Hc_nursingshifthandoversService.getAll({
          select: [...LINK_FIELDS],
          filter: `_hc_assignednurse_value eq ${access.systemUserId}`,
          top: 5000,
        });
        if (cancelled) return;
        if (!res.success) throw new Error(res.error?.message || 'Failed to load assigned visits.');
        const ids = new Set<string>();
        for (const r of res.data || []) {
          const rec = r as unknown as Record<string, string | undefined>;
          for (const key of LINK_FIELDS) {
            const v = rec[key];
            if (v) ids.add(cleanGuid(v));
          }
        }
        setAssignedVisitIds(ids);
      } catch (e) {
        if (!cancelled) {
          console.error('Load assigned visits error:', e);
          setAssignedVisitIds(new Set());
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [access.loading, access.roleId, access.systemUserId]);

  return assignedVisitIds;
}

/**
 * True when `record` is linked (via any of the three visit-link fields) to
 * one of `assignedVisitIds`, or when `assignedVisitIds` is `null` (no
 * restriction — every role besides Nurse). Use to filter any list that
 * carries `_hc_ipd_visit_value`/`_hc_ambulancevisit_value`/
 * `_hc_ambulancevisit_alex_value` (Nursing Handover, Doctor Follow-up,
 * Alerts, Vitals) down to just a Nurse's own assigned patients.
 */
export function matchesAssignedVisit(record: Record<string, unknown>, assignedVisitIds: Set<string> | null): boolean {
  if (!assignedVisitIds) return true;
  for (const key of LINK_FIELDS) {
    const v = record[key];
    if (typeof v === 'string' && v && assignedVisitIds.has(cleanGuid(v))) return true;
  }
  return false;
}
