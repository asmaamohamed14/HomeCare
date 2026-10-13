import { useAccessControl, type ModuleKey } from './accessControl';

export type NavKey = 'patient' | 'vitals' | 'alerts' | 'nursing' | 'doctor-followup' | 'services';

export interface NavItem {
  key: NavKey;
  label: string;
  /** Shorter label for the mobile bottom tab bar, where 5 columns leave
   *  little room — falls back to `label` when omitted. */
  shortLabel?: string;
  icon: string;
  /** Which access-control module gates this tab's visibility. */
  module: ModuleKey;
}

export const NAV_ITEMS: NavItem[] = [
  { key: 'patient', label: 'Patients', icon: 'fa-solid fa-hospital-user', module: 'ipdAssignment' },
  { key: 'nursing', label: 'Nursing Handover', shortLabel: 'Handover', icon: 'fa-solid fa-clipboard-user', module: 'shiftHandover' },
  { key: 'doctor-followup', label: 'Doctor Follow-ups', shortLabel: 'Follow-ups', icon: 'fa-solid fa-user-doctor', module: 'doctorFollowUp' },
  { key: 'alerts', label: 'Alerts', icon: 'fa-solid fa-triangle-exclamation', module: 'alerts' },
  { key: 'vitals', label: 'Vitals', icon: 'fa-solid fa-heart-pulse', module: 'vitals' },
  { key: 'services', label: 'Services', icon: 'fa-solid fa-file-invoice-dollar', module: 'ipdServices' },
];

/** Nav items the signed-in user's role grants `view` on. Empty (not the full
 *  list) while the role is still resolving — matches the "default to no
 *  access until a valid role is confirmed" rule. */
export function useVisibleNavItems(): NavItem[] {
  const access = useAccessControl();
  if (access.loading) return [];
  return NAV_ITEMS.filter((item) => access.can(item.module, 'view'));
}
