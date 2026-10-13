import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Hc_alertsesModel,
  Hc_nursingshifthandoversModel,
  Ipd_patientsModel,
  Ipd_visitsModel,
  Vrt_visitmgtvisit_ancsModel,
  Vrt_visitmgtvisitsModel,
} from '../generated';
import {
  Hc_alertsesService,
  Hc_nursingshifthandoversService,
  Ipd_patientsService,
  Ipd_visitsService,
  Vrt_visitmgtvisit_ancsService,
  Vrt_visitmgtvisitsService,
} from '../lib/crossEnvServices';
import { SearchableSelect, type SearchableSelectOption } from '../components/SearchableSelect';
import { Pagination } from '../components/Pagination';
import { Toast } from '../components/Toast';
import { useToast } from '../hooks/useToast';
import { usePagination } from '../hooks/usePagination';
import { useOverlayDismiss } from '../hooks/useOverlayDismiss';
import { readSnapshot, writeSnapshot } from '../lib/pageSnapshot';
import { buildOrFilter, chunkArray } from '../lib/odataBatch';
import { cleanGuid, getLookupId } from '../lib/dataverseFields';
import { invalidate, onInvalidate, consumeDirty } from '../lib/dataInvalidation';
import { useAccessControl } from '../lib/accessControl';
import { useAssignedVisitIds, matchesAssignedVisit } from '../lib/assignedVisits';
import './AlertsPortal.css';

type AlertRecord = Hc_alertsesModel.Hc_alertses;
type AmbulanceEntity = Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits;
type AmbulanceAlexEntity = Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs;
type AmbSite = 'amh' | 'alex';
// Both Cairo (vrt_visitmgtvisits) and Alexandria (vrt_visitmgtvisit_ancs) "Credit Patient" rows
// get normalized into this same shape so the rest of this page (patient info resolution, the
// patient drawer, CreditPatientDetails) doesn't need to branch on which table a record came
// from — only `_ambSite` tracks that, for routing the drawer fetch to the right service. Same
// pattern PatientPortal.tsx established for this table pairing.
type AmbulanceRecord = AmbulanceEntity & { _ambSite: AmbSite };

// How many ids go into each OR-filter batch (`field eq id1 or field eq id2 ...`). Bigger batches
// mean fewer separate network round-trips for the same id list — the batch count (not per-request
// latency) is the dominant load-time cost, since the browser only runs ~6 requests per origin at
// once and the rest queue up. Dataverse's Web API comfortably handles the longer resulting filter
// string at this size.
const CHUNK_SIZE = 110;

// Both hc_alertses and hc_nursingshifthandovers link to an ambulance "Credit Patient" visit
// through this lookup field/nav-prop pair; Alexandria site mirrors it through a second lookup
// field/table pair (vrt_visitmgtvisit_ancs), added alongside the Cairo (AMH) one.
const AMB_FIELD = 'hc_ambulancevisit';
const AMB_ALEX_FIELD = 'hc_ambulancevisit_alex';
const AMB_ALEX_VALUE_KEY = `_${AMB_ALEX_FIELD}_value`;

// vrt_visitmgtvisit_ancs is field-for-field identical to vrt_visitmgtvisits apart from its
// primary id column (vrt_visitmgtvisit_ancid vs vrt_visitmgtvisitid), so an Alexandria row is
// normalized by copying that id into the shared `vrt_visitmgtvisitid` slot.
function toAmbRecord(r: AmbulanceEntity, site: 'amh'): AmbulanceRecord;
function toAmbRecord(r: AmbulanceAlexEntity, site: 'alex'): AmbulanceRecord;
function toAmbRecord(r: AmbulanceEntity | AmbulanceAlexEntity, site: AmbSite): AmbulanceRecord {
  if (site === 'alex') {
    const alex = r as AmbulanceAlexEntity;
    return { ...(alex as unknown as AmbulanceEntity), vrt_visitmgtvisitid: alex.vrt_visitmgtvisit_ancid, _ambSite: 'alex' };
  }
  return { ...(r as AmbulanceEntity), _ambSite: 'amh' };
}

const STATUS = {
  NEW: 122990000,
  ACTION_REQUIRED: 122990001,
  RESOLVED: 122990002,
} as const;

const TYPE_AMBULANCE = 122990001;
const TYPE_DOCTOR_VISIT = 122990000;
const TYPE_NOTE = 122990002;

const TYPE_META: Record<number, { icon: string }> = {
  [TYPE_DOCTOR_VISIT]: { icon: 'fa-user-doctor' },
  [TYPE_AMBULANCE]: { icon: 'fa-truck-medical' },
  [TYPE_NOTE]: { icon: 'fa-sticky-note' },
};
const DEFAULT_TYPE_META = { icon: 'fa-hand-holding-medical' };

const STATUS_META: Record<number, { label: string; shortLabel: string; className: string; icon: string }> = {
  [STATUS.NEW]: { label: 'New', shortLabel: 'New', className: 'status-pill-new', icon: 'fa-bell' },
  [STATUS.ACTION_REQUIRED]: { label: 'Action Required', shortLabel: 'Action Req.', className: 'status-pill-action', icon: 'fa-flag' },
  [STATUS.RESOLVED]: { label: 'Resolved', shortLabel: 'Resolved', className: 'status-pill-resolved', icon: 'fa-check' },
};

function alertTypeLabel(id?: number | null): string {
  if (id === undefined || id === null) return 'Alert';
  return (Hc_alertsesModel.Hc_alertseshc_alerttype as Record<number, string>)[id] || 'Alert';
}

// No 'all' entry here — SearchableSelect already shows a placeholder row for
// the cleared/no-filter state (see the `value={... === 'all' ? '' : ...}`
// mapping below); adding one here as well used to duplicate that same label
// as a second, selectable row right under the real placeholder.
const TYPE_FILTER_OPTIONS: SearchableSelectOption[] = [
  { value: String(TYPE_AMBULANCE), text: alertTypeLabel(TYPE_AMBULANCE) },
  { value: String(TYPE_DOCTOR_VISIT), text: alertTypeLabel(TYPE_DOCTOR_VISIT) },
  { value: String(TYPE_NOTE), text: alertTypeLabel(TYPE_NOTE) },
];

const PATIENT_TYPE_OPTIONS: SearchableSelectOption[] = [
  { value: 'cash', text: 'Cash Patients' },
  { value: 'credit', text: 'Credit Patients' },
];

const STATUS_FILTER_OPTIONS: SearchableSelectOption[] = [
  { value: String(STATUS.NEW), text: 'New / Unacknowledged' },
  { value: String(STATUS.ACTION_REQUIRED), text: 'Action Required' },
  { value: String(STATUS.RESOLVED), text: 'Resolved / Closed' },
];

const EDIT_STATUS_OPTIONS: SearchableSelectOption[] = [
  { value: String(STATUS.NEW), text: 'New / Unacknowledged' },
  { value: String(STATUS.ACTION_REQUIRED), text: 'Action Required / In-Progress' },
  { value: String(STATUS.RESOLVED), text: 'Resolved / Closed' },
];

interface AlertPatientInfo {
  id: string;
  name: string;
  label: string;
  isCredit: boolean;
  /** Which Credit Patient table `id` resolves against — only meaningful when isCredit is true. */
  ambSite?: AmbSite;
}

type PatientDrawerData =
  | { type: 'credit'; record: AmbulanceRecord; ageDisplay: string }
  | { type: 'cash'; patient: Ipd_patientsModel.Ipd_patients; visit: Ipd_visitsModel.Ipd_visits | null };

/** Session-lifetime cache of resolved patient-detail fetches, keyed by clean
 *  patient/visit id. Shared across every alert so a patient with many alerts —
 *  and the slow custom Credit/Ambulance connector — is only fetched once. */
const patientDetailCache = new Map<string, Promise<PatientDrawerData>>();

/**
 * Session-lifetime caches, keyed by clean entity id, backing
 * resolveAlertContext() below. Without these, every loadAlerts() call —
 * including the ones triggered by cross-portal invalidation right after a
 * single new alert is created elsewhere — re-resolves the shift/patient/
 * ambulance-visit context for all ~100 loaded alerts from scratch, each
 * requiring its own round of chunked cross-env batch fetches. That context
 * (a shift's linked patient, a patient's name/code, an ambulance visit's
 * name/code, an IPD visit's linked patient) doesn't change within a
 * session, so a refetch only needs to resolve whatever ids it hasn't seen
 * yet — same idea as patientDetailCache above, just one cache per entity
 * kind instead of one shared "final drawer data" cache.
 */
interface ShiftRawInfo {
  label: string;
  ambId: string;
  ambAlexId: string;
  patId: string;
  shiftVisitId: string;
}
const shiftRawCache = new Map<string, ShiftRawInfo>();
const ambInfoCache = new Map<string, { name: string; label: string }>();
const ambAlexInfoCache = new Map<string, { name: string; label: string }>();
const visitInfoCache = new Map<string, { patientId: string; fallbackName: string; fallbackCode: string }>();
const patientNameCache = new Map<string, { name: string; code: string }>();

// Detail columns for a Credit (Ambulance) row — everything CreditPatientDetails renders.
// Used both by the per-patient drawer fetch and by the alert-list bulk pass, which now
// pulls these same fields so the drawer opens from cache instead of a second slow call.
const CREDIT_SELECT_FIELDS = [
  'vrt_externalprimarykey',
  'vrt_patientenname',
  'vrt_patientarname',
  'vrt_patientcode',
  'vrt_genderenname',
  'vrt_patientphone',
  'vrt_arrivaldatetime',
  'vrt_dateofbirth',
  'vrt_amountdue',
  'vrt_amountpaid',
  'vrt_balanceamount',
  'vrt_wallet',
  'vrt_invoicecode',
  'vrt_dischargedate',
  'vrt_nationalityenname',
  'vrt_mainspecialityenname',
  'vrt_specialtyenname',
] as const;

/** Wraps a normalized Credit row in the drawer's data shape, deriving age from "now"
 *  at call time (never during render). Shared by the bulk pre-seed and the on-demand fetch. */
function creditRecordToDrawerData(record: AmbulanceRecord): PatientDrawerData {
  const dob = record.vrt_dateofbirth;
  const ageDisplay = dob ? `${Math.floor((Date.now() - new Date(dob).getTime()) / 31557600000)} yrs` : 'N/A';
  return { type: 'credit', record, ageDisplay };
}

function formatShort(value?: string | null): string {
  return value ? new Date(value).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '---';
}

/** Relative "time ago" for the alert feed, where recency is the whole point
 * of scanning. Returns null once the alert is more than a day old rather
 * than falling back to an absolute string — past that point it'd just be
 * repeating the exact date/time already shown next to it on the card, so
 * the caller renders nothing instead of a duplicate. */
function formatRelative(value?: string | null): string | null {
  if (!value) return null;
  const then = new Date(value).getTime();
  if (Number.isNaN(then)) return null;
  const diffSec = Math.round((Date.now() - then) / 1000);
  if (diffSec < 5) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return null;
}

function formatDateTime(value?: string | null): string {
  return value
    ? new Date(value).toLocaleString([], { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    : 'N/A';
}

function formatDatePart(value?: string | null): string {
  return value ? new Date(value).toLocaleDateString([], { day: '2-digit', month: 'short', year: 'numeric' }) : '---';
}

function formatTimePart(value?: string | null): string {
  return value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '---';
}

interface ParsedVital {
  label: string;
  value: string;
  unit: string;
  breach: boolean;
  /** Which way it's out of range — drives the ↑/↓ indicator and is only
   *  set when breach is true. */
  direction?: 'high' | 'low';
  /** "90–160" style hint shown under a breaching value so the number reads
   *  against something instead of floating context-free. */
  rangeText?: string;
}

// Same default clinical ranges VitalsPortal.tsx uses for these fields
// (hc_sbpactual/hc_dbpactual/hc_hractual/hc_rractual/hc_spo2actual) — kept
// here rather than imported since this is only used to flag which specific
// reading(s) in the parsed message actually breach, not to re-derive the
// alert itself.
const ALERT_VITAL_LIMITS: Record<string, { min: number; max: number }> = {
  SBP: { min: 90, max: 160 },
  DBP: { min: 60, max: 100 },
  HR: { min: 50, max: 100 },
  RR: { min: 10, max: 25 },
  SpO2: { min: 92, max: 100 },
};

/**
 * The auto-generated "Vital is out of Range" alert message embeds the actual
 * readings as plain text (e.g. "SBP:142 DBP:95 HR:118 RR:24 SpO2:89%") — there's
 * no structured field on hc_alertses itself carrying these. Parsed out here so
 * they can render as a real readings row instead of raw sentence text; returns
 * null for any message that doesn't match (manual alerts, doctor-visit notes),
 * which fall back to showing the plain message. Each reading is checked
 * against its normal range so only the specific value(s) actually driving
 * the alert get highlighted, instead of painting all five red regardless.
 */
function parseVitalsFromMessage(message?: string | null): ParsedVital[] | null {
  if (!message) return null;
  const fields: Array<[string, string, string]> = [
    ['SBP', 'SBP', 'mmHg'],
    ['DBP', 'DBP', 'mmHg'],
    ['HR', 'HR', 'bpm'],
    ['RR', 'RR', 'br/min'],
    ['SpO2', 'SpO2', '%'],
  ];
  const found: ParsedVital[] = [];
  for (const [regexLabel, displayLabel, unit] of fields) {
    const m = message.match(new RegExp(`${regexLabel}\\s*:\\s*([\\d.]+)`, 'i'));
    if (m) {
      const n = parseFloat(m[1]);
      const limit = ALERT_VITAL_LIMITS[displayLabel];
      const isLow = !Number.isNaN(n) && !!limit && n < limit.min;
      const isHigh = !Number.isNaN(n) && !!limit && n > limit.max;
      const breach = isLow || isHigh;
      found.push({
        label: displayLabel,
        value: m[1],
        unit,
        breach,
        direction: isLow ? 'low' : isHigh ? 'high' : undefined,
        rangeText: breach && limit ? `${limit.min}–${limit.max}` : undefined,
      });
    }
  }
  return found.length >= 2 ? found : null;
}

/**
 * Resolves patient identity + display name for a page of alerts via a handful of
 * parallel OR-chunked queries, replacing the source web resource's single
 * `$expand`-heavy fetch (the generated services don't support `$expand`) plus its
 * separate `hydrateAlertsWithVisitPatients` fallback pass — both are folded into
 * one batched resolver here. Priority mirrors the source: direct ambulance link
 * (Credit) > direct IPD patient link (Cash) > linked visit's patient (Cash) >
 * linked nursing shift's ambulance/patient (fallback for older alerts).
 */
async function resolveAlertContext(alerts: AlertRecord[]): Promise<{
  patientInfo: Map<string, AlertPatientInfo>;
  shiftLabel: Map<string, string>;
}> {
  const patientInfo = new Map<string, AlertPatientInfo>();
  const shiftLabel = new Map<string, string>();

  const ambIds = new Set<string>();
  const ambAlexIds = new Set<string>();
  const patientIds = new Set<string>();
  const visitIds = new Set<string>();
  const shiftIds = new Set<string>();

  alerts.forEach((a) => {
    const ambId = getLookupId(a, AMB_FIELD);
    if (ambId) ambIds.add(ambId);
    const ambAlexId = getLookupId(a, AMB_ALEX_FIELD);
    if (ambAlexId) ambAlexIds.add(ambAlexId);
    const patId = getLookupId(a, 'hc_ipd_patient');
    if (patId) patientIds.add(patId);
    const visitId = getLookupId(a, 'hc_ipd_visit');
    if (visitId) visitIds.add(visitId);
    const shiftId = getLookupId(a, 'hc_nursingshifthandover');
    if (shiftId) shiftIds.add(shiftId);
  });

  // Nursing shifts: text label for display, plus (as a fallback only used for
  // alerts with no direct patient/visit/ambulance link) their own linked
  // ambulance visit or IPD patient.
  const shiftAmbMap = new Map<string, { id: string; site: AmbSite }>();
  const shiftPatientMap = new Map<string, string>();
  const shiftVisitMap = new Map<string, string>();
  if (shiftIds.size) {
    const uncachedShiftIds = [...shiftIds].filter((id) => !shiftRawCache.has(id));
    if (uncachedShiftIds.length) {
      const results = await Promise.all(
        chunkArray(uncachedShiftIds, CHUNK_SIZE).map((ids) =>
          Hc_nursingshifthandoversService.getAll({
            select: [
              'hc_nursingshifthandoverid',
              'hc_shiftid',
              '_hc_ambulancevisit_value',
              AMB_ALEX_VALUE_KEY,
              '_hc_ipd_patient_value',
              '_hc_ipd_visit_value',
            ],
            filter: buildOrFilter('hc_nursingshifthandoverid', ids),
          }).catch((e): { data: Hc_nursingshifthandoversModel.Hc_nursingshifthandovers[] } => {
            console.warn('Shift batch fetch failed:', e);
            return { data: [] };
          }),
        ),
      );
      results.forEach((res) =>
        (res.data || []).forEach((s) => {
          shiftRawCache.set(cleanGuid(s.hc_nursingshifthandoverid), {
            label: s.hc_shiftid || 'General Alert',
            ambId: getLookupId(s, AMB_FIELD),
            ambAlexId: getLookupId(s, AMB_ALEX_FIELD),
            patId: getLookupId(s, 'hc_ipd_patient'),
            shiftVisitId: getLookupId(s, 'hc_ipd_visit'),
          });
        }),
      );
    }
    shiftIds.forEach((sid) => {
      const info = shiftRawCache.get(sid);
      if (!info) return; // fetch failed or record genuinely not found
      shiftLabel.set(sid, info.label);
      if (info.ambId) {
        shiftAmbMap.set(sid, { id: info.ambId, site: 'amh' });
        ambIds.add(info.ambId);
      } else if (info.ambAlexId) {
        shiftAmbMap.set(sid, { id: info.ambAlexId, site: 'alex' });
        ambAlexIds.add(info.ambAlexId);
      } else if (info.patId) {
        shiftPatientMap.set(sid, info.patId);
        patientIds.add(info.patId);
        // The shift's own linked visit carries a denormalized copy of the
        // patient code (same field the Patient Portal falls back to) — a
        // real extra source, not just another read of the same patient record.
        if (info.shiftVisitId) {
          shiftVisitMap.set(sid, info.shiftVisitId);
          visitIds.add(info.shiftVisitId);
        }
      }
    });
  }

  // Ambulance visits (Credit patients) — direct links + shift-derived links.
  // Ambulance visits (Credit patients), Alexandria site — direct links + shift-derived links.
  // IPD visits -> linked patient id + fallback name/code (Cash patients reached via a visit).
  // These three batches only depend on ambIds/ambAlexIds/visitIds being finalized by the shift
  // pass above — not on each other — so they're fetched together instead of one after another.
  const ambInfoMap = new Map<string, { name: string; label: string }>();
  const ambAlexInfoMap = new Map<string, { name: string; label: string }>();
  const visitInfoMap = new Map<string, { patientId: string; fallbackName: string; fallbackCode: string }>();

  const uncachedAmbIds = [...ambIds].filter((id) => !ambInfoCache.has(id));
  const uncachedAmbAlexIds = [...ambAlexIds].filter((id) => !ambAlexInfoCache.has(id));
  const uncachedVisitIds = [...visitIds].filter((id) => !visitInfoCache.has(id));

  const [ambResults, ambAlexResults, visitResults] = await Promise.all([
    uncachedAmbIds.length
      ? Promise.all(
          chunkArray(uncachedAmbIds, CHUNK_SIZE).map((ids) =>
            Vrt_visitmgtvisitsService.getAll({
              select: ['vrt_visitmgtvisitid', ...CREDIT_SELECT_FIELDS],
              filter: buildOrFilter('vrt_visitmgtvisitid', ids),
            }).catch((e): { data: Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits[] } => {
              console.warn('Ambulance batch fetch failed:', e);
              return { data: [] };
            }),
          ),
        )
      : Promise.resolve([] as { data: Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits[] }[]),
    uncachedAmbAlexIds.length
      ? Promise.all(
          chunkArray(uncachedAmbAlexIds, CHUNK_SIZE).map((ids) =>
            Vrt_visitmgtvisit_ancsService.getAll({
              select: ['vrt_visitmgtvisit_ancid', ...CREDIT_SELECT_FIELDS],
              filter: buildOrFilter('vrt_visitmgtvisit_ancid', ids),
            }).catch((e): { data: Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs[] } => {
              console.warn('Ambulance (Alexandria) batch fetch failed:', e);
              return { data: [] };
            }),
          ),
        )
      : Promise.resolve([] as { data: Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs[] }[]),
    uncachedVisitIds.length
      ? Promise.all(
          chunkArray(uncachedVisitIds, CHUNK_SIZE).map((ids) =>
            Ipd_visitsService.getAll({
              select: ['ipd_visitid', '_ipd_patient_value', 'sickleav_patientname', 'ipd_patientcode'],
              filter: buildOrFilter('ipd_visitid', ids),
            }).catch((e): { data: Ipd_visitsModel.Ipd_visits[] } => {
              console.warn('Visit batch fetch failed:', e);
              return { data: [] };
            }),
          ),
        )
      : Promise.resolve([] as { data: Ipd_visitsModel.Ipd_visits[] }[]),
  ]);

  ambResults.forEach((res) =>
    (res.data || []).forEach((v) => {
      const id = cleanGuid(v.vrt_visitmgtvisitid);
      ambInfoCache.set(id, {
        name: v.vrt_patientenname || v.vrt_patientarname || 'Credit Patient',
        label: v.vrt_patientcode || id || '—',
      });
      if (id && !patientDetailCache.has(id)) {
        patientDetailCache.set(id, Promise.resolve(creditRecordToDrawerData(toAmbRecord(v, 'amh'))));
      }
    }),
  );

  ambAlexResults.forEach((res) =>
    (res.data || []).forEach((v) => {
      const id = cleanGuid(v.vrt_visitmgtvisit_ancid);
      ambAlexInfoCache.set(id, {
        name: v.vrt_patientenname || v.vrt_patientarname || 'Credit Patient',
        label: v.vrt_patientcode || id || '—',
      });
      if (id && !patientDetailCache.has(id)) {
        patientDetailCache.set(id, Promise.resolve(creditRecordToDrawerData(toAmbRecord(v, 'alex'))));
      }
    }),
  );

  visitResults.forEach((res) =>
    (res.data || []).forEach((v) => {
      visitInfoCache.set(cleanGuid(v.ipd_visitid), {
        patientId: getLookupId(v, 'ipd_patient'),
        fallbackName: v.sickleav_patientname || '',
        fallbackCode: v.ipd_patientcode || '',
      });
    }),
  );

  ambIds.forEach((id) => {
    const v = ambInfoCache.get(id);
    if (v) ambInfoMap.set(id, v);
  });
  ambAlexIds.forEach((id) => {
    const v = ambAlexInfoCache.get(id);
    if (v) ambAlexInfoMap.set(id, v);
  });
  visitIds.forEach((id) => {
    const v = visitInfoCache.get(id);
    if (!v) return;
    visitInfoMap.set(id, v);
    if (v.patientId) patientIds.add(v.patientId);
  });

  // IPD patients (Cash) — direct links + visit-derived + shift-derived.
  const patientNameMap = new Map<string, { name: string; code: string }>();
  const uncachedPatientIds = [...patientIds].filter((id) => !patientNameCache.has(id));
  if (uncachedPatientIds.length) {
    const results = await Promise.all(
      chunkArray(uncachedPatientIds, CHUNK_SIZE).map((ids) =>
        Ipd_patientsService.getAll({
          select: ['ipd_patientid', 'ipd_patientname', 'ipd_patientcode'],
          filter: buildOrFilter('ipd_patientid', ids),
        }).catch((e): { data: Ipd_patientsModel.Ipd_patients[] } => {
          console.warn('Patient batch fetch failed:', e);
          return { data: [] };
        }),
      ),
    );
    results.forEach((res) =>
      (res.data || []).forEach((p) => {
        patientNameCache.set(cleanGuid(p.ipd_patientid), {
          name: p.ipd_patientname || 'Patient N/A',
          // Left empty (not "—") when blank, so every "p?.code || ..." fallback
          // chain below can actually reach its later fallbacks instead of
          // always short-circuiting on this already-truthy placeholder string.
          code: p.ipd_patientcode || '',
        });
      }),
    );
  }
  patientIds.forEach((id) => {
    const v = patientNameCache.get(id);
    if (v) patientNameMap.set(id, v);
  });

  alerts.forEach((a) => {
    const pk = cleanGuid(a.hc_alertsid);

    const ambId = getLookupId(a, AMB_FIELD);
    if (ambId) {
      const amb = ambInfoMap.get(ambId);
      patientInfo.set(pk, { id: ambId, name: amb?.name || 'Credit Patient', label: amb?.label || '—', isCredit: true, ambSite: 'amh' });
      return;
    }

    const ambAlexId = getLookupId(a, AMB_ALEX_FIELD);
    if (ambAlexId) {
      const amb = ambAlexInfoMap.get(ambAlexId);
      patientInfo.set(pk, { id: ambAlexId, name: amb?.name || 'Credit Patient', label: amb?.label || '—', isCredit: true, ambSite: 'alex' });
      return;
    }

    const patId = getLookupId(a, 'hc_ipd_patient');
    if (patId) {
      const p = patientNameMap.get(patId);
      // The alert's own linked visit (manual alerts always set both) carries a
      // denormalized copy of the same Patient Code field — a fallback for when
      // the patient's own record has it blank but the visit doesn't.
      const altVisitId = getLookupId(a, 'hc_ipd_visit');
      const altVisit = altVisitId ? visitInfoMap.get(altVisitId) : undefined;
      patientInfo.set(pk, { id: patId, name: p?.name || 'Patient N/A', label: p?.code || altVisit?.fallbackCode || '—', isCredit: false });
      return;
    }

    const visitId = getLookupId(a, 'hc_ipd_visit');
    if (visitId) {
      const vi = visitInfoMap.get(visitId);
      if (vi) {
        const p = vi.patientId ? patientNameMap.get(vi.patientId) : undefined;
        patientInfo.set(pk, {
          id: vi.patientId || visitId,
          name: p?.name || vi.fallbackName || 'Patient N/A',
          label: p?.code || vi.fallbackCode || '—',
          isCredit: false,
        });
        return;
      }
    }

    const shiftId = getLookupId(a, 'hc_nursingshifthandover');
    if (shiftId) {
      const shiftAmb = shiftAmbMap.get(shiftId);
      if (shiftAmb) {
        const amb = (shiftAmb.site === 'alex' ? ambAlexInfoMap : ambInfoMap).get(shiftAmb.id);
        patientInfo.set(pk, {
          id: shiftAmb.id,
          name: amb?.name || 'Credit Patient',
          label: amb?.label || '—',
          isCredit: true,
          ambSite: shiftAmb.site,
        });
        return;
      }
      const shiftPat = shiftPatientMap.get(shiftId);
      if (shiftPat) {
        const p = patientNameMap.get(shiftPat);
        const shiftVisitId = shiftVisitMap.get(shiftId);
        const shiftVisit = shiftVisitId ? visitInfoMap.get(shiftVisitId) : undefined;
        patientInfo.set(pk, {
          id: shiftPat,
          name: p?.name || 'Patient N/A',
          label: p?.code || shiftVisit?.fallbackCode || '—',
          isCredit: false,
        });
        return;
      }
    }

    patientInfo.set(pk, { id: '', name: 'Patient N/A', label: '—', isCredit: false });
  });

  return { patientInfo, shiftLabel };
}

/** Fetches the Credit (Ambulance) patient details for the patient drawer; throws if not found.
 *  `site` selects which of the two Credit Patient tables `id` belongs to (defaults to the
 *  Cairo/AMH table, matching this function's original single-table behavior). */
async function fetchCreditPatient(id: string, site: AmbSite = 'amh'): Promise<PatientDrawerData> {
  let record: AmbulanceRecord | null = null;
  if (site === 'alex') {
    const res = await Vrt_visitmgtvisit_ancsService.get(id, {
      select: ['vrt_visitmgtvisit_ancid', ...CREDIT_SELECT_FIELDS],
    });
    if (res.success && res.data) record = toAmbRecord(res.data, 'alex');
  } else {
    const res = await Vrt_visitmgtvisitsService.get(id, {
      select: ['vrt_visitmgtvisitid', ...CREDIT_SELECT_FIELDS],
    });
    if (res.success && res.data) record = toAmbRecord(res.data, 'amh');
  }
  if (!record) throw new Error('Patient not found in IPD or Credit (Ambulance) records.');
  return creditRecordToDrawerData(record);
}

function CreditPatientDetails({ record, ageDisplay }: { record: AmbulanceRecord; ageDisplay: string }) {
  return (
    <>
      <div className="info-section-card" style={{ background: 'var(--green-100)', borderColor: 'var(--green-200)' }}>
        <div className="info-section-title" style={{ color: 'var(--green-600)' }}>
          <i className="fa-solid fa-id-card" /> Patient Identity
        </div>
        <div className="patient-info-grid">
          <div className="patient-info-item">
            <label>Patient Code</label>
            <div className="value">{record.vrt_patientcode || 'N/A'}</div>
          </div>
          <div className="patient-info-item">
            <label>Age / Gender</label>
            <div className="value">
              {ageDisplay} / {record.vrt_genderenname || 'N/A'}
            </div>
          </div>
          <div className="patient-info-item">
            <label>Phone</label>
            <div className="value">{record.vrt_patientphone || 'N/A'}</div>
          </div>
          <div className="patient-info-item">
            <label>Nationality</label>
            <div className="value">{record.vrt_nationalityenname || 'N/A'}</div>
          </div>
        </div>
      </div>
      <div className="info-section-card" style={{ background: '#f0fdf4', borderColor: '#bbf7d0' }}>
        <div className="info-section-title" style={{ color: '#166534' }}>
          <i className="fa-solid fa-wallet" /> Financial Summary
        </div>
        <div className="patient-info-grid">
          <div className="patient-info-item">
            <label>Amount Due</label>
            <div className="value">{record.vrt_amountdue ?? 'N/A'}</div>
          </div>
          <div className="patient-info-item">
            <label>Amount Paid</label>
            <div className="value" style={{ color: 'green' }}>
              {record.vrt_amountpaid ?? 'N/A'}
            </div>
          </div>
          <div className="patient-info-item">
            <label>Balance</label>
            <div className="value" style={{ color: 'red' }}>
              {record.vrt_balanceamount ?? 'N/A'}
            </div>
          </div>
          <div className="patient-info-item">
            <label>Wallet</label>
            <div className="value">{record.vrt_wallet ?? 'N/A'}</div>
          </div>
        </div>
      </div>
      <div className="info-section-card" style={{ background: '#f8fafc', borderColor: '#e2e8f0' }}>
        <div className="info-section-title" style={{ color: '#475569' }}>
          <i className="fa-solid fa-truck-medical" /> Visit Details
        </div>
        <div className="patient-info-grid">
          <div className="patient-info-item">
            <label>Invoice Code</label>
            <div className="value">{record.vrt_invoicecode || 'N/A'}</div>
          </div>
          <div className="patient-info-item">
            <label>Arrival</label>
            <div className="value">{formatDateTime(record.vrt_arrivaldatetime)}</div>
          </div>
          <div className="patient-info-item">
            <label>Discharge</label>
            <div className="value">{formatDateTime(record.vrt_dischargedate)}</div>
          </div>
          <div className="patient-info-item">
            <label>Main Specialty</label>
            <div className="value">{record.vrt_mainspecialityenname || 'N/A'}</div>
          </div>
        </div>
      </div>
    </>
  );
}

function CashPatientDetails({ patient, visit }: { patient: Ipd_patientsModel.Ipd_patients; visit: Ipd_visitsModel.Ipd_visits | null }) {
  const pCode = patient.ipd_patientcode || visit?.ipd_patientcode || '';
  return (
    <>
      <div className="info-section-card" style={{ background: 'var(--gold-100)', borderColor: 'var(--gold-200)' }}>
        <div className="info-section-title" style={{ color: 'var(--gold-600)' }}>
          <i className="fa-solid fa-id-card" /> Patient Identity
        </div>
        <div className="patient-info-grid">
          <div className="patient-info-item">
            <label>Patient Code</label>
            <div className="value">{pCode || 'N/A'}</div>
          </div>
          <div className="patient-info-item">
            <label>Age / Gender</label>
            <div className="value">
              {patient.ipd_age || 'N/A'} years / {patient.ipd_gender || 'N/A'}
            </div>
          </div>
          <div className="patient-info-item">
            <label>Phone</label>
            <div className="value">{patient.ipd_phonenumber || 'N/A'}</div>
          </div>
          <div className="patient-info-item">
            <label>Patient BU</label>
            <div className="value">{patient.ipd_patientbu || 'N/A'}</div>
          </div>
          <div className="patient-info-item span-2">
            <label>Address</label>
            <div className="value">{patient.ipd_address || 'N/A'}</div>
          </div>
        </div>
      </div>
      <div className="info-section-card" style={{ background: '#f8fafc', borderColor: '#e2e8f0' }}>
        <div className="info-section-title" style={{ color: '#475569' }}>
          <i className="fa-solid fa-hospital" /> Visit Details
        </div>
        <div className="patient-info-grid">
          <div className="patient-info-item span-2">
            <label>Latest Visit</label>
            <div className="value">{visit ? visit.ipd_visitbu || visit.ipd_visitid || 'N/A' : 'No visit linked'}</div>
          </div>
          <div className="patient-info-item">
            <label>Visit Class</label>
            <div className="value">{visit?.ipd_visitclassification || 'N/A'}</div>
          </div>
          <div className="patient-info-item">
            <label>Effective Class</label>
            <div className="value">{visit?.ipd_effectiveclass || 'N/A'}</div>
          </div>
          <div className="patient-info-item">
            <label>Actual Class</label>
            <div className="value">{visit?.ipd_actualclass || 'N/A'}</div>
          </div>
          <div className="patient-info-item">
            <label>Bed</label>
            <div className="value">{visit?.ipd_bedname || 'N/A'}</div>
          </div>
        </div>
      </div>
      <div className="info-section-card" style={{ background: '#fffbeb', borderColor: '#fde68a' }}>
        <div className="info-section-title" style={{ color: '#b45309' }}>
          <i className="fa-solid fa-calendar-check" /> Care Team &amp; Timeline
        </div>
        <div className="patient-info-grid">
          <div className="patient-info-item span-2">
            <label>Doctor</label>
            <div className="value">{visit?.ipd_doctorname || 'N/A'}</div>
          </div>
          <div className="patient-info-item">
            <label>Examination</label>
            <div className="value">{formatDateTime(visit?.ipd_examinationdate)}</div>
          </div>
          <div className="patient-info-item">
            <label>Admission</label>
            <div className="value">{formatDateTime(visit?.ipd_accommodationstartdate)}</div>
          </div>
          <div className="patient-info-item span-2">
            <label>Discharge</label>
            <div className="value">{formatDateTime(visit?.ipd_accommodationenddate)}</div>
          </div>
        </div>
      </div>
    </>
  );
}

type AlertsSnapshot = {
  alerts: AlertRecord[];
  patientInfoMap: Map<string, AlertPatientInfo>;
  shiftLabelMap: Map<string, string>;
};

export function AlertsPortal({ active = true }: { active?: boolean } = {}) {
  const access = useAccessControl();
  const canEditAlerts = access.can('alerts', 'edit');
  const assignedVisitIds = useAssignedVisitIds();
  const { toast, showToast } = useToast();
  const alertsSnap = readSnapshot<AlertsSnapshot>('alerts:list');
  const [alerts, setAlerts] = useState<AlertRecord[]>(alertsSnap?.alerts ?? []);
  const [patientInfoMap, setPatientInfoMap] = useState<Map<string, AlertPatientInfo>>(alertsSnap?.patientInfoMap ?? new Map());
  const [shiftLabelMap, setShiftLabelMap] = useState<Map<string, string>>(alertsSnap?.shiftLabelMap ?? new Map());
  const [loadingList, setLoadingList] = useState(alertsSnap === undefined);
  const [listError, setListError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // Alert cards start collapsed to a single header row; the chevron expands one
  // to reveal the full timestamp, vital-sign chips, doctor note and actions.
  const [expandedAlerts, setExpandedAlerts] = useState<Set<string>>(new Set());
  const toggleAlertExpanded = useCallback((id: string) => {
    setExpandedAlerts((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  // Flags when the last load hit the `top: 100` cap below, so older
  // unresolved alerts beyond it don't just silently disappear.
  const [showNotice, setShowNotice] = useState(false);
  // Bumped at the start of every loadAlerts call; a call only applies its
  // result if this still matches by the time its async work finishes —
  // otherwise a slower earlier call can resolve after a faster later one
  // and clobber fresh data with stale data.
  const loadRequestRef = useRef(0);

  const [typeFilter, setTypeFilter] = useState('all');
  const [patientTypeFilter, setPatientTypeFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [search, setSearch] = useState('');
  // Quick filter driven by the clickable summary chips — ANDs with the
  // dropdown filters above rather than replacing them.
  const [quickFilter, setQuickFilter] = useState<'all' | 'critical' | 'warning' | 'new' | 'credit'>('all');
  const hasActiveFilters =
    typeFilter !== 'all' || patientTypeFilter !== 'all' || statusFilter !== 'all' || quickFilter !== 'all' || !!search.trim();
  const clearFilters = useCallback(() => {
    setTypeFilter('all');
    setPatientTypeFilter('all');
    setStatusFilter('all');
    setQuickFilter('all');
    setSearch('');
  }, []);

  // Clinical review drawer (edit doctor comment / status)
  const [alertDrawerOpen, setAlertDrawerOpen] = useState(false);
  const [currentAlertId, setCurrentAlertId] = useState<string | null>(null);
  const [doctorComment, setDoctorComment] = useState('');
  const [editStatus, setEditStatus] = useState(String(STATUS.NEW));
  const [savingAlert, setSavingAlert] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<{ id: string; action: 'flag' | 'resolve' } | null>(null);
  // Re-entrancy guard for updateQuickStatus, checked synchronously before any
  // async work starts — `disabled={isBusyThis}` alone can't stop a second call
  // that fires before the re-render carrying it commits (fast double-click, or
  // two different action buttons on the same card).
  const busyIdsRef = useRef<Set<string>>(new Set());

  const loadAlerts = useCallback(async () => {
    const requestId = ++loadRequestRef.current;
    setLoadingList(readSnapshot('alerts:list') === undefined);
    setListError(null);
    try {
      const res = await Hc_alertsesService.getAll({
        select: [
          'hc_alertsid',
          'hc_alertid',
          'hc_message',
          'hc_alerttype',
          'hc_alertstatus',
          'hc_doctorscomment',
          'createdon',
          '_hc_ipd_patient_value',
          '_hc_ipd_visit_value',
          '_hc_ambulancevisit_value',
          AMB_ALEX_VALUE_KEY,
          '_hc_nursingshifthandover_value',
        ],
        orderBy: ['createdon desc'],
        top: 100,
      });
      if (loadRequestRef.current !== requestId) return; // superseded by a newer load
      if (!res.success) throw new Error(res.error?.message || 'Failed to load alerts.');
      const list = res.data || [];
      const { patientInfo, shiftLabel } = await resolveAlertContext(list);
      if (loadRequestRef.current !== requestId) return; // discard stale result
      setAlerts(list);
      setPatientInfoMap(patientInfo);
      setShiftLabelMap(shiftLabel);
      setShowNotice(list.length >= 100);
      writeSnapshot('alerts:list', { alerts: list, patientInfoMap: patientInfo, shiftLabelMap: shiftLabel });
    } catch (e) {
      if (loadRequestRef.current !== requestId) return;
      console.error('Load Error:', e);
      setListError(e instanceof Error ? e.message : String(e));
      if (readSnapshot('alerts:list') === undefined) setAlerts([]);
    } finally {
      if (loadRequestRef.current === requestId) setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!cancelled) await loadAlerts();
    })();
    return () => {
      cancelled = true;
    };
  }, [loadAlerts]);

  const refreshAlerts = useCallback(async () => {
    setRefreshing(true);
    try {
      await loadAlerts();
    } finally {
      setRefreshing(false);
    }
  }, [loadAlerts]);

  // An alert created elsewhere (Nursing Handover Portal's save flow can
  // create one) leaves this portal — already mounted in the background —
  // showing a stale list until this refetches. See dataInvalidation.ts.
  useEffect(() => onInvalidate('alerts', loadAlerts), [loadAlerts]);
  // Fallback for the above: refetch once more the moment this portal
  // actually becomes the visible tab, if a change came in while it was
  // hidden and hasn't been picked up yet.
  useEffect(() => {
    if (!active || !consumeDirty('alerts')) return;
    void (async () => {
      await Promise.resolve();
      await loadAlerts();
    })();
  }, [active, loadAlerts]);

  // Belt-and-braces on top of both of the above: a plain 15s silent
  // background poll while this tab is actually visible (same interval and
  // guard pattern as VitalsPortal's auto-refresh) — the two mechanisms
  // above only know about alerts created through this app's own code, so
  // this is what catches anything created any other way (a server-side
  // flow/plugin reacting to a vitals breach, for instance) without the
  // user ever having to press Refresh themselves.
  const activeRef = useRef(active);
  useEffect(() => {
    activeRef.current = active;
  }, [active]);
  const drawerOpenRef = useRef(alertDrawerOpen);
  useEffect(() => {
    drawerOpenRef.current = alertDrawerOpen;
  }, [alertDrawerOpen]);
  const pollInFlightRef = useRef(false);
  useEffect(() => {
    const timer = setInterval(() => {
      // No document.visibilityState check here (unlike VitalsPortal's older
      // poll this was modeled on) — inside the Power Apps player this app
      // runs embedded in a nested iframe, and visibilityState reflects the
      // player's own document, not necessarily this one; gating on it risked
      // silently skipping every tick. activeRef already limits this to
      // while the tab is actually the one on screen.
      if (!activeRef.current) return;
      if (drawerOpenRef.current) return; // don't clobber the drawer mid-edit
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      loadAlerts().finally(() => {
        pollInFlightRef.current = false;
      });
    }, 15000);
    return () => clearInterval(timer);
  }, [loadAlerts]);

  const fetchPatientDetails = useCallback(
    (id: string, isCredit: boolean, ambSite: AmbSite = 'amh'): Promise<PatientDrawerData> => {
      const cleanId = cleanGuid(id);
      // Session cache — many alerts share a patient, and the Credit/Ambulance
      // path goes through a slow custom Dataverse connector, so each patient is
      // fetched at most once per session. The in-flight promise is cached too,
      // so two opens of the same patient don't both hit the network.
      const cached = patientDetailCache.get(cleanId);
      if (cached) return cached;

      const run = (async (): Promise<PatientDrawerData> => {
        let data: PatientDrawerData | null = null;
        if (!isCredit) {
          try {
            const res = await Ipd_patientsService.get(cleanId, {
              select: ['ipd_patientname', 'ipd_patientcode', 'ipd_age', 'ipd_gender', 'ipd_phonenumber', 'ipd_address', 'ipd_patientbu'],
            });
            if (res.success && res.data) {
              const visits = await Ipd_visitsService.getAll({
                select: [
                  'ipd_patientcode',
                  'ipd_visitbu',
                  'ipd_bedname',
                  'ipd_doctorname',
                  'ipd_visitclassification',
                  'ipd_effectiveclass',
                  'ipd_actualclass',
                  'ipd_examinationdate',
                  'ipd_accommodationstartdate',
                  'ipd_accommodationenddate',
                ],
                filter: `_ipd_patient_value eq ${cleanId}`,
                orderBy: ['createdon desc'],
                top: 1,
              }).catch((e): { data: Ipd_visitsModel.Ipd_visits[] } => {
                console.warn('Latest visit lookup failed:', e);
                return { data: [] };
              });
              data = { type: 'cash', patient: res.data, visit: visits.data?.[0] || null };
            }
          } catch (e) {
            console.warn('IPD patient lookup failed, falling back to ambulance:', e);
          }
        }
        if (!data) data = await fetchCreditPatient(cleanId, ambSite);
        return data;
      })();

      patientDetailCache.set(cleanId, run);
      run.catch(() => patientDetailCache.delete(cleanId)); // allow a retry on failure
      return run;
    },
    [],
  );

  const openDrawer = useCallback(
    (id: string) => {
      const rec = alerts.find((a) => cleanGuid(a.hc_alertsid) === id);
      if (!rec) return;
      setCurrentAlertId(id);
      setDoctorComment(rec.hc_doctorscomment || '');
      setEditStatus(rec.hc_alertstatus !== undefined && rec.hc_alertstatus !== null ? String(rec.hc_alertstatus) : String(STATUS.NEW));
      setDrawerError(null);
      setAlertDrawerOpen(true);
      // Warm the patient-detail fetch now (fire-and-forget) so the collapsible
      // panel is usually ready by the time the user expands it — important for
      // Credit patients, whose data comes from a slow custom connector.
      const info = patientInfoMap.get(id);
      if (info?.id) void fetchPatientDetails(info.id, info.isCredit, info.ambSite).catch(() => {});
    },
    [alerts, patientInfoMap, fetchPatientDetails],
  );

  const closeDrawer = useCallback(() => {
    setAlertDrawerOpen(false);
    setCurrentAlertId(null);
  }, []);
  useOverlayDismiss(alertDrawerOpen, closeDrawer);

  const saveAlertDetails = useCallback(async () => {
    if (!currentAlertId) return;
    setSavingAlert(true);
    setDrawerError(null);
    try {
      const result = await Hc_alertsesService.update(currentAlertId, {
        hc_doctorscomment: doctorComment,
        hc_alertstatus: parseInt(editStatus, 10) as Hc_alertsesModel.Hc_alertseshc_alertstatus,
      });
      if (!result.success) throw new Error(result.error?.message || 'Save failed.');
      invalidate('alerts');
      closeDrawer();
      await loadAlerts();
    } catch (e) {
      console.error('Save Error:', e);
      setDrawerError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingAlert(false);
    }
  }, [currentAlertId, doctorComment, editStatus, closeDrawer, loadAlerts]);

  const updateQuickStatus = useCallback(
    async (id: string, status: number, action: 'flag' | 'resolve') => {
      // Re-entrancy guard: bail before any state update or async work if this
      // alert id is already mid-update (fast double-click, or two different
      // action buttons on the same card firing before `disabled` re-renders).
      if (busyIdsRef.current.has(id)) return;
      busyIdsRef.current.add(id);
      setBusyAction({ id, action });
      try {
        const result = await Hc_alertsesService.update(id, {
          hc_alertstatus: status as Hc_alertsesModel.Hc_alertseshc_alertstatus,
        });
        if (!result.success) throw new Error(result.error?.message || 'Status update failed.');
        invalidate('alerts');
        await loadAlerts();
      } catch (e) {
        console.error('Status Update Failed:', e);
        showToast('Status Update Failed: ' + (e instanceof Error ? e.message : String(e)), 'error');
      } finally {
        busyIdsRef.current.delete(id);
        setBusyAction(null);
      }
    },
    [loadAlerts, showToast],
  );

  const filteredAlerts = useMemo(() => {
    let list = assignedVisitIds ? alerts.filter((a) => matchesAssignedVisit(a as unknown as Record<string, unknown>, assignedVisitIds)) : alerts;
    if (statusFilter !== 'all') {
      list = list.filter((a) => Number(a.hc_alertstatus) === Number(statusFilter));
    } else {
      list = list.filter((a) => Number(a.hc_alertstatus) !== STATUS.RESOLVED);
    }
    if (typeFilter !== 'all') {
      list = list.filter((a) => Number(a.hc_alerttype) === Number(typeFilter));
    }
    if (patientTypeFilter !== 'all') {
      list = list.filter((a) => {
        const info = patientInfoMap.get(cleanGuid(a.hc_alertsid));
        return (info?.isCredit ?? false) === (patientTypeFilter === 'credit');
      });
    }
    if (quickFilter === 'critical') {
      list = list.filter((a) => Number(a.hc_alerttype) === TYPE_AMBULANCE);
    } else if (quickFilter === 'warning') {
      list = list.filter((a) => Number(a.hc_alerttype) === TYPE_DOCTOR_VISIT || Number(a.hc_alerttype) === TYPE_NOTE);
    } else if (quickFilter === 'new') {
      list = list.filter((a) => Number(a.hc_alertstatus) === STATUS.NEW);
    } else if (quickFilter === 'credit') {
      list = list.filter((a) => patientInfoMap.get(cleanGuid(a.hc_alertsid))?.isCredit);
    }
    const term = search.trim().toLowerCase();
    if (term) {
      const terms = term.split(/\s+/);
      list = list.filter((a) => {
        const pk = cleanGuid(a.hc_alertsid);
        const info = patientInfoMap.get(pk);
        const shiftId = getLookupId(a, 'hc_nursingshifthandover');
        const haystack = [a.hc_message, info?.name, info?.label, a.hc_alertid, shiftId ? shiftLabelMap.get(shiftId) : ''].map((v) =>
          (v || '').toString().toLowerCase(),
        );
        return terms.every((t) => haystack.some((field) => field.includes(t)));
      });
    }
    return list;
  }, [alerts, statusFilter, typeFilter, patientTypeFilter, quickFilter, search, patientInfoMap, shiftLabelMap, assignedVisitIds]);

  const alertsPage = usePagination(
    filteredAlerts,
    15,
    `${statusFilter}|${typeFilter}|${patientTypeFilter}|${quickFilter}|${search}`,
  );

  const stats = useMemo(() => {
    const active = alerts.filter((a) => Number(a.hc_alertstatus) !== STATUS.RESOLVED);
    const critical = active.filter((a) => Number(a.hc_alerttype) === TYPE_AMBULANCE).length;
    const warning = active.filter((a) => Number(a.hc_alerttype) === TYPE_DOCTOR_VISIT || Number(a.hc_alerttype) === TYPE_NOTE).length;
    const newAlerts = active.filter((a) => Number(a.hc_alertstatus) === STATUS.NEW).length;
    const credit = active.filter((a) => patientInfoMap.get(cleanGuid(a.hc_alertsid))?.isCredit).length;
    return { critical, warning, newAlerts, credit };
  }, [alerts, patientInfoMap]);

  const currentAlert = currentAlertId ? alerts.find((a) => cleanGuid(a.hc_alertsid) === currentAlertId) : undefined;
  const currentInfo = currentAlertId ? patientInfoMap.get(currentAlertId) : undefined;
  const currentInitials = (currentInfo?.name || '')
    .split(' ')
    .map((n) => n[0])
    .join('')
    .substring(0, 2)
    .toUpperCase();

  // Collapsible patient-details panel inside the Clinical Review drawer — the
  // same data the Patient Details drawer shows, revealed inline under the
  // patient name instead of opening a second drawer.
  const [reviewPatientOpen, setReviewPatientOpen] = useState(false);
  // `null` = not fetched for the current alert yet; a value / 'loading' / 'error'
  // otherwise. Reset to null below whenever the drawer's alert changes.
  const [reviewPatientData, setReviewPatientData] = useState<PatientDrawerData | 'loading' | 'error' | null>(null);
  const toggleReviewPatient = useCallback(() => {
    setReviewPatientOpen((o) => !o);
    if (!reviewPatientOpen && reviewPatientData === null && currentInfo?.id) {
      setReviewPatientData('loading');
      fetchPatientDetails(currentInfo.id, currentInfo.isCredit, currentInfo.ambSite)
        .then((d) => setReviewPatientData(d))
        .catch(() => setReviewPatientData('error'));
    }
  }, [reviewPatientOpen, reviewPatientData, currentInfo, fetchPatientDetails]);
  // Reset the panel when the drawer switches to a different alert — adjusted
  // during render (compare against the last-seen id) rather than in an effect.
  const [seenReviewAlertId, setSeenReviewAlertId] = useState(currentAlertId);
  if (seenReviewAlertId !== currentAlertId) {
    setSeenReviewAlertId(currentAlertId);
    setReviewPatientOpen(false);
    setReviewPatientData(null);
  }

  return (
    <div className="ap">
      <header className="header">
        <div className="header-title">
          <h1>
            <i className="fa-solid fa-triangle-exclamation" style={{ color: '#fff' }} /> Alerts Central
          </h1>
          <p>Clinical priority monitoring and alert management — Cash &amp; Credit patients</p>
        </div>
        <div className="stats-grid">
          <button
            type="button"
            className={`stat-badge${quickFilter === 'critical' ? ' active' : ''}`}
            onClick={() => setQuickFilter((f) => (f === 'critical' ? 'all' : 'critical'))}
          >
            <span>
              <i className="fa-solid fa-truck-medical" /> Critical
            </span>
            <strong>{stats.critical}</strong>
          </button>
          <button
            type="button"
            className={`stat-badge${quickFilter === 'warning' ? ' active' : ''}`}
            onClick={() => setQuickFilter((f) => (f === 'warning' ? 'all' : 'warning'))}
          >
            <span>
              <i className="fa-solid fa-circle-exclamation" /> Warning
            </span>
            <strong>{stats.warning}</strong>
          </button>
          <button
            type="button"
            className={`stat-badge${quickFilter === 'new' ? ' active' : ''}`}
            onClick={() => setQuickFilter((f) => (f === 'new' ? 'all' : 'new'))}
          >
            <span>
              <i className="fa-solid fa-bell" /> New
            </span>
            <strong>{stats.newAlerts}</strong>
          </button>
          <button
            type="button"
            className={`stat-badge${quickFilter === 'credit' ? ' active' : ''}`}
            onClick={() => setQuickFilter((f) => (f === 'credit' ? 'all' : 'credit'))}
          >
            <span>
              <i className="fa-solid fa-hand-holding-dollar" /> Credit
            </span>
            <strong>{stats.credit}</strong>
          </button>
        </div>
      </header>

      {showNotice && (
        <div className="ap-notice">
          <i className="fa-solid fa-circle-info" /> Showing the most recent 100 alerts. Use search to find older entries.
        </div>
      )}

      <div className="controls">
        <div className="search-box">
          <input
            type="text"
            placeholder="Search by ID, Patient, or Message..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <i className="fa-solid fa-magnifying-glass" />
          {search && (
            <button type="button" className="search-clear-btn" onClick={() => setSearch('')} aria-label="Clear search">
              <i className="fa-solid fa-circle-xmark" />
            </button>
          )}
        </div>
        <div className="filter-row">
          <SearchableSelect
            value={typeFilter === 'all' ? '' : typeFilter}
            onChange={(v) => setTypeFilter(v || 'all')}
            options={TYPE_FILTER_OPTIONS}
            placeholder="Every Service Type"
            searchable={false}
          />
          <SearchableSelect
            value={patientTypeFilter === 'all' ? '' : patientTypeFilter}
            onChange={(v) => setPatientTypeFilter(v || 'all')}
            options={PATIENT_TYPE_OPTIONS}
            placeholder="Cash & Credit"
            searchable={false}
          />
          <SearchableSelect
            value={statusFilter === 'all' ? '' : statusFilter}
            onChange={(v) => setStatusFilter(v || 'all')}
            options={STATUS_FILTER_OPTIONS}
            placeholder="Every Alert Status"
            searchable={false}
          />
        </div>
        {hasActiveFilters && (
          <button type="button" className="btn-clear-filters" onClick={clearFilters}>
            <i className="fa-solid fa-filter-circle-xmark" /> Clear Filters
          </button>
        )}
        <button className="btn-refresh" onClick={refreshAlerts} disabled={refreshing}>
          <i className={`fa-solid ${refreshing ? 'fa-spinner fa-spin' : 'fa-rotate'}`} /> {refreshing ? 'Refreshing…' : 'Refresh Feed'}
        </button>
      </div>

      <div className="alert-grid">
        {loadingList ? (
          Array.from({ length: 6 }).map((_, i) => <div key={i} className="alert-card shimmer" />)
        ) : listError ? (
          <div className="empty-state">
            <i className="fa-solid fa-triangle-exclamation" style={{ color: 'var(--alert-red)', opacity: 0.5 }} />
            <div className="empty-title">Data Sync Error</div>
            <div className="empty-msg">{listError}</div>
          </div>
        ) : filteredAlerts.length === 0 ? (
          <div className="empty-state">
            <i className={`fa-solid ${alerts.length ? 'fa-filter-circle-xmark' : 'fa-shield-heart'}`} />
            <div className="empty-title">{alerts.length ? 'No Matches' : 'All Clear'}</div>
            <div className="empty-msg">
              {alerts.length
                ? 'No alerts match the current filters. Try adjusting your search or filters.'
                : 'No active clinical alerts. Units nominal!'}
            </div>
          </div>
        ) : (
          alertsPage.pageItems.map((a) => {
            const pk = cleanGuid(a.hc_alertsid);
            const info = patientInfoMap.get(pk);
            const typeMeta = TYPE_META[Number(a.hc_alerttype)] || DEFAULT_TYPE_META;
            const statusMeta = STATUS_META[Number(a.hc_alertstatus)] || STATUS_META[STATUS.NEW];
            const isResolved = Number(a.hc_alertstatus) === STATUS.RESOLVED;
            const isActionTaken = Number(a.hc_alertstatus) === STATUS.ACTION_REQUIRED;
            const shiftId = getLookupId(a, 'hc_nursingshifthandover');
            const shiftText = (shiftId && shiftLabelMap.get(shiftId)) || 'General Alert';
            const isBusyThis = busyAction?.id === pk;

            const parsedVitals = parseVitalsFromMessage(a.hc_message);
            const relativeTime = formatRelative(a.createdon);
            const flaggedCount = parsedVitals ? parsedVitals.filter((v) => v.breach).length : 0;
            const expanded = expandedAlerts.has(pk);
            const alertReadOnly = !canEditAlerts || access.isReadOnlyRecord('alerts', a._createdby_value ?? null);

            return (
              <div
                key={pk}
                className={`alert-card${isResolved ? ' resolved' : ''}${info?.isCredit ? ' credit' : ''}${expanded ? ' expanded' : ''}`}
              >
                <div className="alert-card-head">
                  <div
                    className="alert-head-main"
                    role="button"
                    tabIndex={0}
                    aria-label={`Open clinical review for ${info?.name || 'this patient'}, alert ${a.hc_alertid || ''}`}
                    onClick={() => openDrawer(pk)}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
                        e.preventDefault();
                        openDrawer(pk);
                      }
                    }}
                  >
                    <div className="alert-name-row">
                      <span className="alert-name-bar" aria-hidden="true" />
                      <h3>{info?.name || 'Patient N/A'}</h3>
                    </div>
                    <div className="alert-head-sub">
                      <span className="alert-head-type">
                        <i className={`fa-solid ${typeMeta.icon}`} /> {alertTypeLabel(Number(a.hc_alerttype))}
                      </span>
                      <code className="alert-head-code">{info?.label || '—'}</code>
                      {relativeTime && <span className="alert-head-ago">{relativeTime}</span>}
                    </div>
                  </div>
                  <div className="alert-head-tags">
                    {flaggedCount > 0 && <span className="alert-flag-pill">{flaggedCount} Flagged</span>}
                    <span className={`status-pill ${statusMeta.className}`}>
                      <span className="status-pill-dot" /> {statusMeta.shortLabel}
                    </span>
                    <button
                      type="button"
                      className="alert-expand-btn"
                      aria-expanded={expanded}
                      aria-label={expanded ? 'Collapse details' : 'Expand details'}
                      onClick={() => toggleAlertExpanded(pk)}
                    >
                      <i className={`fa-solid fa-chevron-${expanded ? 'up' : 'down'}`} />
                    </button>
                  </div>
                </div>

                {expanded && (
                  <div className="alert-card-body">
                    <div className="alert-full-meta">
                      <span>
                        <i className="fa-solid fa-calendar" /> {formatDatePart(a.createdon)}
                      </span>
                      <span className="alert-meta-dot">•</span>
                      <span title={formatShort(a.createdon)}>{formatTimePart(a.createdon)}</span>
                      <span className="alert-meta-dot">•</span>
                      <span>{shiftText} · Alert #{a.hc_alertid || 'N/A'}</span>
                    </div>

                    {parsedVitals ? (
                      <div className={`alert-chips${isResolved ? ' dimmed' : ''}`}>
                        {parsedVitals.map((v) => (
                          <span
                            className={`alert-chip${v.breach ? ' breach' : ''}`}
                            key={v.label}
                            title={v.rangeText ? `Normal range ${v.rangeText} ${v.unit}` : undefined}
                          >
                            <span className="alert-chip-label">{v.label}</span>
                            <span className="alert-chip-value">{v.value}</span>
                            {v.direction && (
                              <i className={`fa-solid fa-arrow-${v.direction === 'high' ? 'up' : 'down'} alert-chip-dir`} />
                            )}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className={`alert-body${isResolved ? ' dimmed' : ''}`}>
                        <div className="alert-message-text">{a.hc_message || 'Clinical summary pending...'}</div>
                      </div>
                    )}

                    {a.hc_doctorscomment && (
                      <div className={`alert-note-box${isResolved ? ' dimmed' : ''}`}>
                        <span className="alert-note-label">Note</span>
                        {a.hc_doctorscomment}
                      </div>
                    )}

                    <div className="action-btns" onClick={(e) => e.stopPropagation()} style={{ whiteSpace: 'nowrap' }}>
                      {!alertReadOnly && (
                        <button className="btn-action" onClick={() => openDrawer(pk)}>
                          Add Comment
                        </button>
                      )}
                      {!isResolved && !alertReadOnly && (
                        <>
                          {!isActionTaken && (
                            <button
                              className="btn-action btn-action-primary"
                              disabled={isBusyThis}
                              onClick={() => updateQuickStatus(pk, STATUS.ACTION_REQUIRED, 'flag')}
                            >
                              {busyAction?.id === pk && busyAction.action === 'flag' ? (
                                <i className="fa-solid fa-spinner fa-spin" />
                              ) : (
                                'Take Action'
                              )}
                            </button>
                          )}
                          <button
                            className="btn-action btn-settle"
                            disabled={isBusyThis}
                            onClick={() => updateQuickStatus(pk, STATUS.RESOLVED, 'resolve')}
                          >
                            {busyAction?.id === pk && busyAction.action === 'resolve' ? (
                              <i className="fa-solid fa-spinner fa-spin" />
                            ) : (
                              'Resolve'
                            )}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {!loadingList && !listError && (
        <div className="content-card pagination-card">
          <Pagination
            page={alertsPage.page}
            pageCount={alertsPage.pageCount}
            onPageChange={alertsPage.setPage}
            rangeStart={alertsPage.rangeStart}
            rangeEnd={alertsPage.rangeEnd}
            total={alertsPage.total}
            unit="alert"
          />
        </div>
      )}

      {/* Clinical Review drawer */}
      <div className={`drawer-overlay${alertDrawerOpen ? ' is-open' : ''}`} onClick={closeDrawer} />
      <div className={`drawer${alertDrawerOpen ? ' open' : ''}`}>
        <div className="drawer-header">
          <h2>
            <i className="fa-solid fa-clipboard-check" style={{ marginRight: 10, color: 'var(--primary)' }} /> Clinical Review
          </h2>
          <button className="btn-close" onClick={closeDrawer} aria-label="Close">
            <i className="fa-solid fa-xmark" />
          </button>
        </div>
        <div className="drawer-body">
          <div className="review-patient-block">
            <button
              type="button"
              className="patient-card-mini patient-card-mini-toggle"
              aria-expanded={reviewPatientOpen}
              onClick={toggleReviewPatient}
            >
              <div className="patient-avatar">{currentInitials || 'NA'}</div>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontWeight: 700 }}>{currentInfo?.name || 'Unknown Patient'}</div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>#{currentAlert?.hc_alertid || 'N/A'}</div>
              </div>
              <i className={`fa-solid fa-chevron-${reviewPatientOpen ? 'up' : 'down'}`} style={{ color: 'var(--text-muted)', fontSize: 12 }} />
            </button>

            {reviewPatientOpen &&
              (reviewPatientData === 'loading' || reviewPatientData === null ? (
                <div className="review-patient-detail muted">Loading patient details…</div>
              ) : reviewPatientData === 'error' ? (
                <div className="review-patient-detail muted">Couldn&apos;t load patient details.</div>
              ) : (
                <div className="review-patient-detail">
                  {reviewPatientData.type === 'credit' ? (
                    <CreditPatientDetails record={reviewPatientData.record} ageDisplay={reviewPatientData.ageDisplay} />
                  ) : (
                    <CashPatientDetails patient={reviewPatientData.patient} visit={reviewPatientData.visit} />
                  )}
                </div>
              ))}
          </div>

          <div className="form-group">
            <label>Triggering Message</label>
            <div style={{ padding: 16, background: 'var(--bg)', borderRadius: 12, fontSize: 14, color: 'var(--secondary)' }}>
              {currentAlert?.hc_message || 'No message provided.'}
            </div>
          </div>

          <div className="form-group">
            <label>Doctor&apos;s Comment / Clinical Decision</label>
            <textarea
              rows={6}
              placeholder="Enter clinical assessment, treatment changes, or follow-up instructions..."
              value={doctorComment}
              onChange={(e) => setDoctorComment(e.target.value)}
            />
          </div>

          <div className="form-group">
            <label>Update Priority Status</label>
            <SearchableSelect
              value={editStatus}
              onChange={(v) => setEditStatus(v || String(STATUS.NEW))}
              options={EDIT_STATUS_OPTIONS}
              placeholder="Select status"
              searchable={false}
            />
          </div>

          {drawerError && (
            <div role="alert" style={{ color: 'var(--alert-red)', marginTop: 12 }}>
              {drawerError}
            </div>
          )}
        </div>
        <div className="drawer-footer">
          <button
            className="btn btn-primary"
            onClick={saveAlertDetails}
            disabled={savingAlert || !canEditAlerts || access.isReadOnlyRecord('alerts', currentAlert?._createdby_value ?? null)}
          >
            <i className={`fa-solid ${savingAlert ? 'fa-spinner fa-spin' : 'fa-check'}`} />
            {savingAlert ? 'Saving…' : 'Save Changes'}
          </button>
          <button className="btn btn-secondary" onClick={closeDrawer}>
            Cancel
          </button>
        </div>
      </div>

      <Toast toast={toast} />
    </div>
  );
}
