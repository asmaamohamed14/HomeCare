import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Hc_doctorfollowuptreatmentplansModel,
  Hc_nursingshifthandoversModel,
  Hc_vitalsesModel,
  Ipd_patientsModel,
  Ipd_visitsModel,
  Vrt_visitmgtvisit_ancsModel,
  Vrt_visitmgtvisitsModel,
} from '../generated';
import {
  Hc_doctorfollowuptreatmentplansService,
  Hc_nursingshifthandoversService,
  Hc_vitalsesService,
  Ipd_patientsService,
  Ipd_visitsService,
  Vrt_visitmgtvisit_ancsService,
  Vrt_visitmgtvisitsService,
} from '../lib/crossEnvServices';
import { Pagination } from '../components/Pagination';
import { Toast } from '../components/Toast';
import { useToast } from '../hooks/useToast';
import { usePagination } from '../hooks/usePagination';
import { useOverlayDismiss } from '../hooks/useOverlayDismiss';
import { readSnapshot, writeSnapshot } from '../lib/pageSnapshot';
import { buildOrFilter, chunkArray } from '../lib/odataBatch';
import { cleanGuid, getLookupId } from '../lib/dataverseFields';
import { getCurrentUser } from '../lib/currentUser';
import { invalidate, onInvalidate, consumeDirty } from '../lib/dataInvalidation';
import { useAssignedVisitIds } from '../lib/assignedVisits';
import './VitalsPortal.css';

type VitalsRecord = Hc_vitalsesModel.Hc_vitalses;

// Confirmed from the hc_vitals payload — the real field is "hc_ambulancevisit"
// (_hc_ambulancevisit_value), pointing at the vrt_visitmgtvisit table (the
// Credit / Ambulance visit table shared with the Nursing Handover and Clinical
// Assignment Portal pages).
const AMB_FIELD = 'hc_ambulancevisit';
const AMB_VALUE_KEY = `_${AMB_FIELD}_value`;
const AMB_TABLE_ENTITY = 'vrt_visitmgtvisit';
// Alexandria site mirrors the Cairo/AMH ambulance visit table above through a second lookup
// field/table pair (vrt_visitmgtvisit_ancs), field-for-field identical apart from its primary
// id column (vrt_visitmgtvisit_ancid vs vrt_visitmgtvisitid).
const AMB_ALEX_FIELD = 'hc_ambulancevisit_alex';
const AMB_ALEX_VALUE_KEY = `_${AMB_ALEX_FIELD}_value`;
const AMB_ALEX_TABLE_ENTITY = 'vrt_visitmgtvisit_anc';
type AmbSite = 'amh' | 'alex' | null;
// How many ids go into each OR-filter batch (`field eq id1 or field eq id2 ...`). Bigger batches
// mean fewer separate network round-trips for the same id list — with thousands of visits/vitals
// this page can chunk, the batch count (not per-request latency) is the dominant load-time cost,
// since the browser only runs ~6 requests per origin at once and the rest queue up. Dataverse's
// Web API comfortably handles the longer resulting filter string at this size.
const CHUNK_SIZE = 90;

const VITAL_LIMITS: Record<string, { min: number; max: number }> = {
  hc_sbpactual: { min: 90, max: 160 },
  hc_dbpactual: { min: 60, max: 100 },
  hc_hractual: { min: 50, max: 100 },
  hc_rbgactual: { min: 80, max: 200 },
  hc_rractual: { min: 10, max: 25 },
  hc_spo2actual: { min: 92, max: 100 },
  hc_tempactual: { min: 36.0, max: 38.0 },
};

// Maps each "actual" vital field to its per-record min/max override columns
// (hc_sbpmin/hc_sbpmax etc.) which take precedence over VITAL_LIMITS when set.
const LIMIT_OVERRIDE_FIELDS: Record<string, [string, string]> = {
  hc_sbpactual: ['hc_sbpmin', 'hc_sbpmax'],
  hc_dbpactual: ['hc_dbpmin', 'hc_dbpmax'],
  hc_hractual: ['hc_hrmin', 'hc_hrmax'],
  hc_rbgactual: ['hc_rbgmin', 'hc_rbgmax'],
  hc_rractual: ['hc_rrmin', 'hc_rrmax'],
  hc_spo2actual: ['hc_spo2min', 'hc_spo2max'],
  hc_tempactual: ['hc_tempmin', 'hc_tempmax'],
};

const LIMIT_FIELDS: Array<{ id: string; label: string }> = [
  { id: 'hc_sbpmin', label: 'SBP Min' },
  { id: 'hc_sbpmax', label: 'SBP Max' },
  { id: 'hc_dbpmin', label: 'DBP Min' },
  { id: 'hc_dbpmax', label: 'DBP Max' },
  { id: 'hc_hrmin', label: 'HR Min' },
  { id: 'hc_hrmax', label: 'HR Max' },
  { id: 'hc_rbgmin', label: 'RBG Min' },
  { id: 'hc_rbgmax', label: 'RBG Max' },
  { id: 'hc_rrmin', label: 'RR Min' },
  { id: 'hc_rrmax', label: 'RR Max' },
  { id: 'hc_spo2min', label: 'SpO2 Min' },
  { id: 'hc_spo2max', label: 'SpO2 Max' },
  { id: 'hc_tempmin', label: 'Temp Min' },
  { id: 'hc_tempmax', label: 'Temp Max' },
];

const METRIC_FIELDS: Array<[string, string, string]> = [
  ['SBP', 'hc_sbpactual', ''],
  ['DBP', 'hc_dbpactual', ''],
  ['HR', 'hc_hractual', ''],
  ['RBG', 'hc_rbgactual', ''],
  ['RR', 'hc_rractual', ''],
  ['SPO2', 'hc_spo2actual', '%'],
  ['TEMP', 'hc_tempactual', '°C'],
  ['GCS-E', 'hc_gcseyeactual', ''],
  ['GCS-M', 'hc_gcsmotoractual', ''],
  ['GCS-V', 'hc_gcsverbalactual', ''],
];

// Only the columns the dashboard cards + history table actually read. The bulk
// vitals fetch and the per-visit history fetch previously requested every
// column on the entity (no $select) — on a 5,000-row bulk pull that payload is
// the bulk of this page's load time. Kept in sync with METRIC_FIELDS /
// LIMIT_FIELDS above so a new metric column can't be silently dropped.
const VITALS_SELECT: string[] = [
  'hc_vitalsid',
  'modifiedon',
  'hc_flag',
  '_hc_ipd_visit_value',
  AMB_VALUE_KEY,
  AMB_ALEX_VALUE_KEY,
  ...METRIC_FIELDS.map(([, field]) => field),
  ...LIMIT_FIELDS.map((f) => f.id),
];

interface PatientEntry {
  entityName: 'ipd_visit' | typeof AMB_TABLE_ENTITY | typeof AMB_ALEX_TABLE_ENTITY;
  visitId: string;
  patientName: string;
  displayCode: string;
}

// Maps a PatientEntry's entityName to the ambulance-site indicator used by threshold
// access-control and history/limits filtering below.
function entitySite(entityName: PatientEntry['entityName']): AmbSite {
  if (entityName === AMB_TABLE_ENTITY) return 'amh';
  if (entityName === AMB_ALEX_TABLE_ENTITY) return 'alex';
  return null;
}

type PatientDrawerData =
  | {
      type: 'credit';
      name: string;
      code: string;
      age: string;
      gender: string;
      phone: string;
      nationality: string;
      arrival: string;
      discharge: string;
    }
  | {
      type: 'cash';
      name: string;
      code: string;
      age: string;
      gender: string;
      phone: string;
      patientBu: string;
      address: string;
      visitLabel: string;
      visitClass: string;
      effectiveClass: string;
      actualClass: string;
      bed: string;
      doctor: string;
      examination: string;
      admission: string;
      discharge: string;
    };

// Zero-width/bidi formatting characters (zero-width space/joiners, LRM/RLM and their
// embedding/override/isolate cousins, BOM) that a copy-paste from an Arabic-keyboard
// data-entry system can leave at the start of a name field — invisible, but not
// whitespace as far as JS's `.trim()` is concerned, so they survive it and render as
// a phantom gap before the visible text.
const INVISIBLE_CHARS_RE = new RegExp('[\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2069\\uFEFF]', 'g');

function firstNonEmpty(...values: Array<string | number | null | undefined>): string {
  for (const v of values) {
    if (v === undefined || v === null) continue;
    const trimmed = String(v).replace(INVISIBLE_CHARS_RE, '').trim();
    if (trimmed !== '') return trimmed;
  }
  return '';
}

function checkVital(
  val: unknown,
  field: string,
  record?: Record<string, unknown>,
): { val: string | number; breach: boolean; dir: 'up' | 'down' | null } {
  const n = typeof val === 'number' ? val : parseFloat(String(val));
  if (val === null || val === undefined || Number.isNaN(n)) return { val: '---', breach: false, dir: null };

  let min = VITAL_LIMITS[field]?.min;
  let max = VITAL_LIMITS[field]?.max;

  if (record) {
    const override = LIMIT_OVERRIDE_FIELDS[field];
    if (override) {
      const [minField, maxField] = override;
      const minOverride = record[minField];
      const maxOverride = record[maxField];
      if (minOverride !== null && minOverride !== undefined) min = parseFloat(String(minOverride));
      if (maxOverride !== null && maxOverride !== undefined) max = parseFloat(String(maxOverride));
    }
  }

  let breach = false;
  let dir: 'up' | 'down' | null = null;
  if (min !== undefined && n < min) {
    breach = true;
    dir = 'down';
  }
  if (max !== undefined && n > max) {
    breach = true;
    dir = 'up';
  }

  return { val: val as string | number, breach, dir };
}

// True if ANY recorded metric is present — not just SBP/HR/SpO2. A record with,
// say, only RBG or only Temp filled in used to fail this check under the old
// narrower hasActualData()/hasAnyVitalData() (which didn't cover RBG/RR at all),
// silently dropping that patient off the dashboard entirely even though they do
// have a recorded reading.
function hasAnyVitalData(r: VitalsRecord): boolean {
  const rec = r as unknown as Record<string, unknown>;
  return METRIC_FIELDS.some(([, field]) => rec[field] != null);
}

function isFlagged(r: VitalsRecord): boolean {
  return r.hc_flag === true || (r as unknown as Record<string, unknown>).hc_flag === 'Yes';
}

function hasAnyBreach(r: VitalsRecord): boolean {
  const rec = r as unknown as Record<string, unknown>;
  return Object.keys(VITAL_LIMITS).some((k) => checkVital(rec[k], k, rec).breach);
}

function formatDate(d?: string): string {
  return d ? new Date(d).toLocaleDateString() : 'N/A';
}

function formatDateTime(d?: string): string {
  return d
    ? new Date(d).toLocaleString([], { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    : 'N/A';
}

function MetricBox({ label, field, unit, latest }: { label: string; field: string; unit: string; latest: VitalsRecord }) {
  const rec = latest as unknown as Record<string, unknown>;
  const c = checkVital(rec[field], field, rec);
  const empty = c.val === '---';
  return (
    <div className={`metric-box${c.breach ? ' breach' : ''}${empty ? ' empty' : ''}`}>
      <div className="metric-label">{label}</div>
      <div className="metric-value">
        {c.breach && <i className="fa-solid fa-triangle-exclamation" />}
        {c.val}
        {unit}
      </div>
    </div>
  );
}

type VpSnapshot = {
  patients: PatientEntry[];
  vitalsMap: Map<string, VitalsRecord[]>;
  visitDoctorMap: Map<string, string>;
};

export function VitalsPortal({ active = true }: { active?: boolean }) {
  const assignedVisitIds = useAssignedVisitIds();
  const { toast, showToast } = useToast();
  // App keeps this portal mounted-but-hidden to warm its data; while hidden the
  // 15s auto-refresh below should not run. A ref (synced via effect) lets the
  // long-lived interval read the latest value without being a dependency.
  const activeRef = useRef(active);
  useEffect(() => {
    activeRef.current = active;
  }, [active]);
  // Last successful load this session — paints immediately on re-mount while a
  // fresh fetch runs in the background.
  const vpSnap = readSnapshot<VpSnapshot>('vp:data');
  const [loading, setLoading] = useState(vpSnap === undefined);
  const [error, setError] = useState<string | null>(null);
  const [patients, setPatients] = useState<PatientEntry[]>(vpSnap?.patients ?? []);
  const [vitalsMap, setVitalsMap] = useState<Map<string, VitalsRecord[]>>(vpSnap?.vitalsMap ?? new Map());
  const [visitDoctorMap, setVisitDoctorMap] = useState<Map<string, string>>(vpSnap?.visitDoctorMap ?? new Map());
  const [showNotice, setShowNotice] = useState(false);
  // Set when a batch fetch (Cairo/Alexandria ambulance visits, IPD patients) fails and
  // falls back to an empty result, so a real failure doesn't read as "no data here."
  const [loadWarning, setLoadWarning] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'stable' | 'warning' | 'critical'>('all');
  const [currentUserId, setCurrentUserId] = useState('');
  // Vitals cards start collapsed to the header + a strip of out-of-range chips;
  // the chevron expands one to the full metric grid + GCS total + actions.
  const [expandedCards, setExpandedCards] = useState<Set<string>>(new Set());
  const toggleCard = useCallback((id: string) => {
    setExpandedCards((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // History drawer
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyTitle, setHistoryTitle] = useState('');
  const [historySubtitle, setHistorySubtitle] = useState('');
  const [historyRecords, setHistoryRecords] = useState<VitalsRecord[] | null>(null);

  // Patient details drawer
  const [patientDrawerOpen, setPatientDrawerOpen] = useState(false);
  const [patientDrawerLoading, setPatientDrawerLoading] = useState(false);
  const [patientDrawerError, setPatientDrawerError] = useState<string | null>(null);
  const [patientDrawerData, setPatientDrawerData] = useState<PatientDrawerData | null>(null);

  // Threshold-override modal
  const [limitsOpen, setLimitsOpen] = useState(false);
  const [limitsSaving, setLimitsSaving] = useState(false);
  const [limitsError, setLimitsError] = useState<string | null>(null);
  const [limitsTargetVitalId, setLimitsTargetVitalId] = useState<string | null>(null);
  const [limitsTargetVisitId, setLimitsTargetVisitId] = useState<string | null>(null);
  const [limitsTargetSite, setLimitsTargetSite] = useState<AmbSite>(null);
  const [limitsForm, setLimitsForm] = useState<Record<string, string>>({});


  const fetchAllData = useCallback(async () => {
    // Cleared at the start of every load (manual or auto-refresh) so a stale warning
    // from a prior failed batch doesn't linger after a subsequent load succeeds.
    setLoadWarning(null);
    // Floor filter now applied server-side (matching PatientPortal.tsx's
    // VIRTUAL_FLOOR_FILTER) instead of client-side after the fetch — the `top: 5000`
    // cap below is ordered by createdon desc across ALL non-AHJ visits regardless of
    // floor, so filtering by floor only after that cap could silently drop an older
    // virtual-floor visit once total non-AHJ visits (any floor, hospital-wide) passed
    // 5000, with no "showing most recent 5,000" notice ever firing to warn about it
    // (that notice was computed on the already-floor-filtered count, which rarely
    // gets anywhere near 5000 on its own).
    // OData null-safe: "ne 'AHJ'" excludes nulls, so we must explicitly allow null.
    const buFilter =
      "(contains(ipd_floor,'Virtual') or contains(ipd_floor,'virtual') or contains(ipd_floor,'VIRTUAL') or contains(ipd_floor,'10-FLOOR') or contains(ipd_floor,'10-floor') or contains(ipd_floor,'10 floor') or contains(ipd_floor,'10 Floor')) " +
      "and (ipd_bu ne 'AHJ' or ipd_bu eq null) and (ipd_visitbu ne 'AHJ' or ipd_visitbu eq null) " +
      // Still-admitted visits only — matches PatientPortal / ServicesPortal (a
      // financially-discharged patient shouldn't sit on the live vitals board),
      // and trims the row set this query has to scan/return.
      'and ipd_financialdischargedate eq null';

    // Each of these four calls gets its own `.catch()` fallback (empty result,
    // console.warn) rather than letting a single failure reject the whole
    // Promise.all and blank the entire dashboard — same isolation pattern the
    // batch fetches further below use.
    const [ipdVisitsRes, nursingShiftsRes, followupRes, vitalsRes] = await Promise.all([
      Ipd_visitsService.getAll({
        select: [
          '_ipd_patient_value',
          'ipd_visitid',
          'ipd_name',
          'ipd_floor',
          'ipd_visitbu',
          'ipd_bu',
          'ipd_bedname',
          'ipd_doctorname',
          'ipd_visitclassification',
          'ipd_effectiveclass',
          'ipd_actualclass',
          'ipd_examinationdate',
          'ipd_accommodationstartdate',
          'ipd_accommodationenddate',
          'sickleav_patientname',
        ],
        filter: buFilter,
        orderBy: ['createdon desc'],
        top: 5000,
      }).catch((e): { success: boolean; data: Ipd_visitsModel.Ipd_visits[]; error?: Error } => {
        console.warn('IPD visits fetch failed:', e);
        return { success: true, data: [] };
      }),
      Hc_nursingshifthandoversService.getAll({
        select: ['hc_nursingshifthandoverid', AMB_VALUE_KEY, AMB_ALEX_VALUE_KEY] as string[],
        filter: `${AMB_VALUE_KEY} ne null or ${AMB_ALEX_VALUE_KEY} ne null`,
        orderBy: ['createdon desc'],
        top: 2000,
      }).catch((e): { success: boolean; data: Hc_nursingshifthandoversModel.Hc_nursingshifthandovers[]; error?: Error } => {
        console.warn('Nursing shift handovers fetch failed:', e);
        return { success: true, data: [] };
      }),
      Hc_doctorfollowuptreatmentplansService.getAll({
        select: ['_hc_assigneddoctor_value', '_hc_ipd_visit_value', AMB_VALUE_KEY, AMB_ALEX_VALUE_KEY, 'createdon'] as string[],
        orderBy: ['createdon desc'],
        top: 500,
      }).catch((e): { success: boolean; data: Hc_doctorfollowuptreatmentplansModel.Hc_doctorfollowuptreatmentplans[]; error?: Error } => {
        console.warn('Doctor follow-ups fetch failed:', e);
        return { success: true, data: [] };
      }),
      // 500 was too small a window hospital-wide — vitals get recorded multiple times
      // per shift per patient across both sites, so a patient whose last reading
      // wasn't among the 500 most-recently-modified records (of any patient, anywhere)
      // would silently vanish from this dashboard even though their visit and floor
      // filters all passed. Matches the 5000 cap already used for ipd_visits above.
      Hc_vitalsesService.getAll({ select: VITALS_SELECT, orderBy: ['modifiedon desc'], top: 5000 }).catch(
        (e): { success: boolean; data: VitalsRecord[]; error?: Error } => {
          console.warn('Vitals fetch failed:', e);
          return { success: true, data: [] };
        },
      ),
    ]);

    if (!ipdVisitsRes.success) throw new Error(ipdVisitsRes.error?.message || 'Failed to load IPD visits.');
    if (!nursingShiftsRes.success) throw new Error(nursingShiftsRes.error?.message || 'Failed to load nursing shift handovers.');
    if (!followupRes.success) throw new Error(followupRes.error?.message || 'Failed to load doctor follow-ups.');
    if (!vitalsRes.success) throw new Error(vitalsRes.error?.message || 'Failed to load vitals.');

    // Floor filtering (virtual / 10th-floor only) is already applied server-side via buFilter.
    const ipdVisits = ipdVisitsRes.data || [];

    // Collect Credit/Ambulance visit IDs that have nurse or doctor assignments, per site —
    // Cairo (AMH) via AMB_FIELD/vrt_visitmgtvisits and Alexandria via AMB_ALEX_FIELD/
    // vrt_visitmgtvisit_ancs.
    const ambVisitIdsFromShifts = new Set((nursingShiftsRes.data || []).map((s) => getLookupId(s, AMB_FIELD)).filter(Boolean));
    const ambVisitIdsFromFollowups = new Set((followupRes.data || []).map((p) => getLookupId(p, AMB_FIELD)).filter(Boolean));
    const activeAmbVisitIds = [...new Set([...ambVisitIdsFromShifts, ...ambVisitIdsFromFollowups])];

    const ambAlexVisitIdsFromShifts = new Set((nursingShiftsRes.data || []).map((s) => getLookupId(s, AMB_ALEX_FIELD)).filter(Boolean));
    const ambAlexVisitIdsFromFollowups = new Set((followupRes.data || []).map((p) => getLookupId(p, AMB_ALEX_FIELD)).filter(Boolean));
    const activeAmbAlexVisitIds = [...new Set([...ambAlexVisitIdsFromShifts, ...ambAlexVisitIdsFromFollowups])];

    // Fetch only the active Credit/Ambulance visits (those with assignments), batched.
    // These three batch-fetches are independent of each other — the Cairo and
    // Alexandria ambulance-visit lookups depend only on nursingShiftsRes/followupRes
    // (already resolved above), and the patient batch-fetch depends only on
    // ipdVisits (also already resolved) — so they run concurrently rather than
    // one after another.
    const [ambVisits, ambVisitsAlex, patientMap] = await Promise.all([
      (async (): Promise<Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits[]> => {
        const out: Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits[] = [];
        if (activeAmbVisitIds.length === 0) return out;
        const results = await Promise.all(
          chunkArray(activeAmbVisitIds, CHUNK_SIZE).map((ids) =>
            Vrt_visitmgtvisitsService.getAll({
              select: [
                'vrt_visitmgtvisitid',
                'vrt_externalprimarykey',
                'vrt_patientcode',
                'vrt_patientenname',
                'vrt_patientarname',
                'vrt_arrivaldatetime',
                'vrt_dischargedate',
                'vrt_genderenname',
                'vrt_genderarname',
                'vrt_dateofbirth',
              ],
              filter: buildOrFilter('vrt_visitmgtvisitid', ids),
              orderBy: ['vrt_createddate desc'],
            }).catch((e): { data: Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits[] } => {
              console.warn('Ambulance visit batch fetch failed (Cairo):', e);
              setLoadWarning('Some Cairo ambulance visit records failed to load and may be missing below.');
              return { data: [] };
            }),
          ),
        );
        results.forEach((res) => out.push(...(res.data || [])));
        return out;
      })(),
      // Same fetch, Alexandria table — its primary id column is vrt_visitmgtvisit_ancid
      // rather than vrt_visitmgtvisitid, so it's selected/filtered under its own name.
      (async (): Promise<Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs[]> => {
        const out: Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs[] = [];
        if (activeAmbAlexVisitIds.length === 0) return out;
        const results = await Promise.all(
          chunkArray(activeAmbAlexVisitIds, CHUNK_SIZE).map((ids) =>
            Vrt_visitmgtvisit_ancsService.getAll({
              select: [
                'vrt_visitmgtvisit_ancid',
                'vrt_externalprimarykey',
                'vrt_patientcode',
                'vrt_patientenname',
                'vrt_patientarname',
                'vrt_arrivaldatetime',
                'vrt_dischargedate',
                'vrt_genderenname',
                'vrt_genderarname',
                'vrt_dateofbirth',
              ],
              filter: buildOrFilter('vrt_visitmgtvisit_ancid', ids),
              orderBy: ['vrt_createddate desc'],
            }).catch((e): { data: Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs[] } => {
              console.warn('Ambulance visit batch fetch failed (Alexandria):', e);
              setLoadWarning('Some Alexandria ambulance visit records failed to load and may be missing below.');
              return { data: [] };
            }),
          ),
        );
        results.forEach((res) => out.push(...(res.data || [])));
        return out;
      })(),
      // Fetch IPD patient detail records, batched into OR-chunked queries instead
      // of one request per unique patient — this function reruns every 15s via
      // the auto-refresh timer.
      (async (): Promise<Map<string, Ipd_patientsModel.Ipd_patients>> => {
        const map = new Map<string, Ipd_patientsModel.Ipd_patients>();
        const patientIds = [...new Set(ipdVisits.map((v) => getLookupId(v, 'ipd_patient')).filter(Boolean))];
        if (patientIds.length === 0) return map;
        const results = await Promise.all(
          chunkArray(patientIds, CHUNK_SIZE).map((ids) =>
            Ipd_patientsService.getAll({
              // Only the fields the card list reads — the patient drawer does its
              // own per-record fetch for age/gender/phone/address/bu.
              select: ['ipd_patientid', 'ipd_patientname', 'ipd_patientcode'],
              filter: buildOrFilter('ipd_patientid', ids),
            }).catch((e): { data: Ipd_patientsModel.Ipd_patients[] } => {
              console.warn('Patient batch fetch failed:', e);
              setLoadWarning('Some patient records failed to load and may show as "Unknown Patient" below.');
              return { data: [] };
            }),
          ),
        );
        results.forEach((res) =>
          (res.data || []).forEach((p) => {
            const pid = cleanGuid(p.ipd_patientid);
            if (pid && !map.has(pid)) map.set(pid, p);
          }),
        );
        return map;
      })(),
    ]);

    setShowNotice(ipdVisits.length + ambVisits.length + ambVisitsAlex.length >= 5000);

    // Build visit -> latest-assigned-doctor map from follow-ups.
    const doctorMap = new Map<string, string>();
    (followupRes.data || []).forEach((plan) => {
      const visitId = getLookupId(plan, 'hc_ipd_visit') || getLookupId(plan, AMB_FIELD) || getLookupId(plan, AMB_ALEX_FIELD);
      const doctorId = getLookupId(plan, 'hc_assigneddoctor');
      if (visitId && doctorId && !doctorMap.has(visitId)) doctorMap.set(visitId, doctorId);
    });

    // Build unified patient list.
    const merged: PatientEntry[] = [
      ...ipdVisits.map((vis): PatientEntry => {
        const patientId = getLookupId(vis, 'ipd_patient');
        const patient = patientMap.get(patientId);
        return {
          entityName: 'ipd_visit',
          visitId: cleanGuid(vis.ipd_visitid),
          patientName: firstNonEmpty(patient?.ipd_patientname, vis.sickleav_patientname, 'Unknown Patient'),
          displayCode: firstNonEmpty(patient?.ipd_patientcode, vis.ipd_visitbu, vis.ipd_name, vis.ipd_visitid, 'N/A'),
        };
      }),
      ...ambVisits.map((vis): PatientEntry => ({
        entityName: AMB_TABLE_ENTITY,
        visitId: cleanGuid(vis.vrt_visitmgtvisitid),
        patientName: firstNonEmpty(vis.vrt_patientenname, vis.vrt_patientarname, 'Credit Patient'),
        displayCode: firstNonEmpty(vis.vrt_patientcode, vis.vrt_externalprimarykey != null ? String(vis.vrt_externalprimarykey) : '', vis.vrt_visitmgtvisitid, 'N/A'),
      })),
      ...ambVisitsAlex.map((vis): PatientEntry => ({
        entityName: AMB_ALEX_TABLE_ENTITY,
        visitId: cleanGuid(vis.vrt_visitmgtvisit_ancid),
        patientName: firstNonEmpty(vis.vrt_patientenname, vis.vrt_patientarname, 'Credit Patient'),
        displayCode: firstNonEmpty(vis.vrt_patientcode, vis.vrt_externalprimarykey != null ? String(vis.vrt_externalprimarykey) : '', vis.vrt_visitmgtvisit_ancid, 'N/A'),
      })),
    ];

    // Build vitals map keyed by visit/ambulance ID.
    const vMap = new Map<string, VitalsRecord[]>();
    (vitalsRes.data || []).forEach((v) => {
      const pId = getLookupId(v, 'hc_ipd_visit') || getLookupId(v, AMB_FIELD) || getLookupId(v, AMB_ALEX_FIELD);
      if (!pId) return;
      const arr = vMap.get(pId) || [];
      arr.push(v);
      vMap.set(pId, arr);
    });

    setPatients(merged);
    setVitalsMap(vMap);
    setVisitDoctorMap(doctorMap);
    writeSnapshot('vp:data', { patients: merged, vitalsMap: vMap, visitDoctorMap: doctorMap });
  }, []);

  const loadAll = useCallback(async () => {
    // Spinner only on the first load of the session; later loads (navigation
    // re-mounts, the 15s auto-refresh) run silently over the cached snapshot.
    setLoading(readSnapshot('vp:data') === undefined);
    setError(null);
    try {
      await fetchAllData();
    } catch (e) {
      console.error('Dashboard load error:', e);
      setError(e instanceof Error ? e.message : String(e));
      if (readSnapshot('vp:data') === undefined) setPatients([]);
    } finally {
      setLoading(false);
    }
  }, [fetchAllData]);

  // Resolve the current user, then load the dashboard, then start the silent
  // 15s auto-refresh — matching the source web resource's background
  // refreshVitals() timer. loadAll() (which calls setState synchronously) is
  // only invoked after the genuine `await getCurrentUser()` above it, so its
  // setState calls run as an async continuation rather than synchronously
  // within the effect body (same pattern as DoctorFollowUpPortal.tsx).
  const refreshInFlightRef = useRef(false);
  // Tracks whether the threshold-edit modal is currently open so the auto-refresh
  // timer (set up once below, outside React's render cycle) can see the latest
  // value without being in its effect's dependency array.
  const limitsOpenRef = useRef(false);
  useEffect(() => {
    limitsOpenRef.current = limitsOpen;
  }, [limitsOpen]);
  useEffect(() => {
    let cancelled = false;
    // Current-user resolution is only needed later, for the thresholds-edit
    // permission check — it doesn't gate any of the dashboard's own fetches,
    // so it runs concurrently with loadAll() instead of blocking the whole
    // (already-heavy) initial load behind it.
    (async () => {
      try {
        const user = await getCurrentUser();
        if (!cancelled && user) setCurrentUserId(cleanGuid(user.systemUserId));
      } catch (e) {
        console.error('Current user resolution failed:', e);
      }
    })();
    (async () => {
      await loadAll();
    })();
    const timer = setInterval(() => {
      // Three guards against pile-up / clobbering: skip while the tab is in the
      // background (nothing to refresh for), skip if the previous tick's fetch
      // (this same 5000+2000+500+500-record payload) hasn't finished yet rather
      // than stacking a second one on top of it, and skip entirely while the
      // threshold-edit modal is open — replacing vitalsMap/patients mid-edit
      // could invalidate the point-in-time snapshot the modal was built from.
      if (document.visibilityState !== 'visible') return;
      if (!activeRef.current) return;
      if (limitsOpenRef.current) return;
      if (refreshInFlightRef.current) return;
      refreshInFlightRef.current = true;
      fetchAllData()
        .catch((e) => console.warn('Auto-refresh failed:', e))
        .finally(() => {
          refreshInFlightRef.current = false;
        });
    }, 15000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Vitals recorded elsewhere (Nursing Handover Portal's save flow writes
  // here too) leave this portal — already mounted in the background —
  // showing a stale dashboard until this refetches. The 15s auto-refresh
  // above eventually catches it, but only while this portal is already the
  // visible tab; these two close that gap. See dataInvalidation.ts.
  useEffect(() => onInvalidate('vitals', () => void fetchAllData().catch((e) => console.warn('Invalidation refresh failed:', e))), [fetchAllData]);
  useEffect(() => {
    if (!active || !consumeDirty('vitals')) return;
    void (async () => {
      await Promise.resolve();
      await fetchAllData();
    })();
  }, [active, fetchAllData]);

  // Debounce the search term before it drives the expensive filter/sort/breach-check
  // below — the input itself stays bound to the raw `search` state so typing feels
  // instant, only the filtering waits.
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  const { filteredPatients, totalMatched, stableCount, warningCount, criticalCount, patientsWithVitalsCount } = useMemo(() => {
    // Patients with no vitals recorded at all don't show up on this dashboard —
    // there's nothing to monitor for them yet.
    const withVitals = patients.filter((p) => {
      if (assignedVisitIds && !assignedVisitIds.has(p.visitId)) return false;
      const recs = vitalsMap.get(p.visitId);
      return !!recs && recs.some(hasAnyVitalData);
    });

    const term = debouncedSearch.trim().toLowerCase();
    const list = term
      ? withVitals.filter((p) => p.patientName.toLowerCase().includes(term) || p.displayCode.toLowerCase().includes(term))
      : withVitals;

    // Most recently updated vitals surface first, mirroring the Alerts page.
    const lastUpdateTime = (visitId: string): number => {
      const recs = vitalsMap.get(visitId);
      if (!recs || recs.length === 0) return 0;
      const latest = recs.find(hasAnyVitalData) || recs[0];
      return latest.modifiedon ? new Date(latest.modifiedon).getTime() : 0;
    };

    const sorted = [...list].sort((a, b) => lastUpdateTime(b.visitId) - lastUpdateTime(a.visitId));

    const vitalsStatus = (p: PatientEntry): 'stable' | 'warning' | 'critical' | null => {
      const recs = vitalsMap.get(p.visitId) || [];
      const latest = recs.find(hasAnyVitalData) || recs[0] || null;
      if (!latest) return null;
      if (isFlagged(latest)) return 'critical';
      if (hasAnyBreach(latest)) return 'warning';
      return 'stable';
    };

    let stable = 0;
    let warning = 0;
    let critical = 0;
    sorted.forEach((p) => {
      const s = vitalsStatus(p);
      if (s === 'critical') critical += 1;
      else if (s === 'warning') warning += 1;
      else if (s === 'stable') stable += 1;
    });

    const byStatus = statusFilter === 'all' ? sorted : sorted.filter((p) => vitalsStatus(p) === statusFilter);

    return {
      filteredPatients: byStatus,
      totalMatched: sorted.length,
      stableCount: stable,
      warningCount: warning,
      criticalCount: critical,
      patientsWithVitalsCount: withVitals.length,
    };
  }, [patients, vitalsMap, debouncedSearch, statusFilter, assignedVisitIds]);

  const patientsPage = usePagination(filteredPatients, 15, `${debouncedSearch}|${statusFilter}`);

  const openHistory = useCallback(async (visitId: string, name: string) => {
    setHistoryTitle(name);
    setHistorySubtitle('Loading history...');
    setHistoryRecords(null);
    setHistoryOpen(true);
    try {
      const id = cleanGuid(visitId);
      const res = await Hc_vitalsesService.getAll({
        select: VITALS_SELECT,
        filter: `(_hc_ipd_visit_value eq ${id} or ${AMB_VALUE_KEY} eq ${id} or ${AMB_ALEX_VALUE_KEY} eq ${id})`,
        orderBy: ['modifiedon desc'],
        top: 50,
      });
      if (!res.success) throw new Error(res.error?.message || 'Failed to load history.');
      const recs = (res.data || []).filter(hasAnyVitalData);
      setHistorySubtitle(`Clinical History (${recs.length} records)`);
      setHistoryRecords(recs);
    } catch (e) {
      console.error('History fetch error:', e);
      setHistorySubtitle('Error loading history.');
      setHistoryRecords([]);
    }
  }, []);

  const closeHistory = useCallback(() => setHistoryOpen(false), []);
  useOverlayDismiss(historyOpen, closeHistory);

  const openPatientDrawer = useCallback(async (visitId: string, entityName: string) => {
    setPatientDrawerOpen(true);
    setPatientDrawerLoading(true);
    setPatientDrawerError(null);
    setPatientDrawerData(null);

    const id = cleanGuid(visitId);
    if (!id) {
      setPatientDrawerError('Clinical reference missing for this patient.');
      setPatientDrawerLoading(false);
      return;
    }

    try {
      if (entityName === AMB_TABLE_ENTITY || entityName === AMB_ALEX_TABLE_ENTITY) {
        const ambSelect = [
          'vrt_externalprimarykey',
          'vrt_patientcode',
          'vrt_patientenname',
          'vrt_patientarname',
          'vrt_arrivaldatetime',
          'vrt_dischargedate',
          'vrt_genderenname',
          'vrt_genderarname',
          'vrt_dateofbirth',
          'vrt_patientphone',
          'vrt_nationalityenname',
        ];
        let v: Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits | Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs;
        if (entityName === AMB_ALEX_TABLE_ENTITY) {
          const res = await Vrt_visitmgtvisit_ancsService.get(id, { select: ['vrt_visitmgtvisit_ancid', ...ambSelect] as string[] });
          if (!res.success || !res.data) throw new Error(res.error?.message || 'Failed to load patient.');
          v = res.data;
        } else {
          const res = await Vrt_visitmgtvisitsService.get(id, { select: ['vrt_visitmgtvisitid', ...ambSelect] as string[] });
          if (!res.success || !res.data) throw new Error(res.error?.message || 'Failed to load patient.');
          v = res.data;
        }
        const ageDisplay = v.vrt_dateofbirth
          ? `${Math.floor((Date.now() - new Date(v.vrt_dateofbirth).getTime()) / 31557600000)} yrs`
          : 'N/A';
        setPatientDrawerData({
          type: 'credit',
          name: firstNonEmpty(v.vrt_patientenname, v.vrt_patientarname, 'Credit Patient'),
          code: firstNonEmpty(v.vrt_patientcode, v.vrt_externalprimarykey != null ? String(v.vrt_externalprimarykey) : '', 'N/A'),
          age: ageDisplay,
          gender: firstNonEmpty(v.vrt_genderenname, v.vrt_genderarname, 'N/A'),
          phone: v.vrt_patientphone || 'N/A',
          nationality: v.vrt_nationalityenname || 'N/A',
          arrival: formatDateTime(v.vrt_arrivaldatetime),
          discharge: formatDateTime(v.vrt_dischargedate),
        });
      } else {
        let visit: Ipd_visitsModel.Ipd_visits | undefined;
        try {
          const visitRes = await Ipd_visitsService.get(id, {
            select: [
              'ipd_visitid',
              'ipd_name',
              'ipd_floor',
              'ipd_visitbu',
              'ipd_bedname',
              'ipd_doctorname',
              'ipd_visitclassification',
              'ipd_effectiveclass',
              'ipd_actualclass',
              'ipd_examinationdate',
              'ipd_accommodationstartdate',
              'ipd_accommodationenddate',
              'sickleav_patientname',
              '_ipd_patient_value',
            ],
          });
          if (visitRes.success) visit = visitRes.data;
        } catch (e) {
          console.warn('Vitals visit lookup failed:', e);
        }

        let patient: Ipd_patientsModel.Ipd_patients | undefined;
        const patientId = visit ? getLookupId(visit, 'ipd_patient') : '';
        if (patientId) {
          try {
            const patientRes = await Ipd_patientsService.get(patientId, {
              select: ['ipd_patientname', 'ipd_patientcode', 'ipd_age', 'ipd_gender', 'ipd_phonenumber', 'ipd_address', 'ipd_patientbu'],
            });
            if (patientRes.success) patient = patientRes.data;
          } catch (e) {
            console.warn('Vitals patient lookup failed:', e);
          }
        }

        setPatientDrawerData({
          type: 'cash',
          name: firstNonEmpty(patient?.ipd_patientname, visit?.sickleav_patientname, 'Unknown Patient'),
          code: firstNonEmpty(patient?.ipd_patientcode, visit?.ipd_visitbu, visit?.ipd_name, 'N/A'),
          age: patient?.ipd_age != null ? `${patient.ipd_age} years` : 'N/A years',
          gender: patient?.ipd_gender || 'N/A',
          phone: patient?.ipd_phonenumber || 'N/A',
          patientBu: patient?.ipd_patientbu || 'N/A',
          address: patient?.ipd_address || 'N/A',
          visitLabel: firstNonEmpty(visit?.ipd_visitbu, visit?.ipd_name, 'No visit linked'),
          visitClass: firstNonEmpty(visit?.ipd_visitclassification, visit?.ipd_effectiveclass, visit?.ipd_actualclass, 'N/A'),
          effectiveClass: visit?.ipd_effectiveclass || 'N/A',
          actualClass: visit?.ipd_actualclass || 'N/A',
          bed: visit?.ipd_bedname || 'N/A',
          doctor: visit?.ipd_doctorname || 'N/A',
          examination: formatDate(visit?.ipd_examinationdate),
          admission: formatDate(visit?.ipd_accommodationstartdate),
          discharge: formatDate(visit?.ipd_accommodationenddate),
        });
      }
    } catch (e) {
      console.error('Patient fetch error:', e);
      setPatientDrawerError(e instanceof Error ? e.message : String(e));
    } finally {
      setPatientDrawerLoading(false);
    }
  }, []);

  const closePatientDrawer = useCallback(() => setPatientDrawerOpen(false), []);
  useOverlayDismiss(patientDrawerOpen, closePatientDrawer);

  // Fresh server-side permission check — only the doctor most recently
  // assigned (via a doctor follow-up record) to this visit may edit vital
  // thresholds. Re-checked at click time rather than trusting the
  // dashboard's (possibly 15s-stale) visitDoctorMap.
  //
  // BUG FIX vs. the source web resource: the original always filtered
  // doctor-followups by `_hc_ipd_visit_value`, even for credit/ambulance
  // patients (whose follow-ups are linked via `_hc_ambulancevisit_value`
  // instead) — so the assigned doctor for a credit patient could never pass
  // this check, even though the "Thresholds" button itself was shown to
  // them (visitDoctorMap, built below, already handles both lookups
  // correctly). Filtering on the right field for each case fixes that.
  // 'granted' — query succeeded and the current user is the latest assigned doctor.
  // 'denied' — query succeeded but found a different (or no) doctor assigned.
  // 'error' — the query itself failed (network/timeout/etc.), so access is unknown,
  // not denied — the UI must not report this as an authorization mismatch.
  const canAccessThresholds = useCallback(
    async (visitId: string, site: AmbSite): Promise<'granted' | 'denied' | 'error'> => {
      const id = cleanGuid(visitId);
      if (!id || !currentUserId) return 'denied';
      try {
        const filterField = site === 'amh' ? AMB_VALUE_KEY : site === 'alex' ? AMB_ALEX_VALUE_KEY : '_hc_ipd_visit_value';
        const res = await Hc_doctorfollowuptreatmentplansService.getAll({
          select: ['_hc_assigneddoctor_value', filterField, 'createdon'] as string[],
          filter: `${filterField} eq ${id}`,
          orderBy: ['createdon desc'],
          top: 1,
        });
        if (!res.success) {
          console.warn('Threshold access check failed:', res.error);
          return 'error';
        }
        const latest = (res.data || [])[0];
        const doctorId = latest ? getLookupId(latest, 'hc_assigneddoctor') : '';
        return !!doctorId && doctorId === currentUserId ? 'granted' : 'denied';
      } catch (e) {
        console.warn('Threshold access check failed:', e);
        return 'error';
      }
    },
    [currentUserId],
  );

  const openLimitsModal = useCallback(
    async (vitalId: string, visitId: string, site: AmbSite) => {
      const access = await canAccessThresholds(visitId, site);
      if (access === 'error') {
        showToast("Couldn't verify access — try again.", 'error');
        return;
      }
      if (access === 'denied') {
        showToast('Only the latest assigned doctor can edit thresholds for this visit.', 'error');
        return;
      }
      setLimitsTargetVitalId(vitalId || null);
      setLimitsTargetVisitId(visitId);
      setLimitsTargetSite(site);
      setLimitsError(null);

      let vital: VitalsRecord | undefined;
      if (vitalId) {
        for (const recs of vitalsMap.values()) {
          vital = recs.find((v) => v.hc_vitalsid === vitalId);
          if (vital) break;
        }
      }
      const vitalRec = vital as unknown as Record<string, unknown> | undefined;
      const next: Record<string, string> = {};
      LIMIT_FIELDS.forEach(({ id }) => {
        const v = vitalRec?.[id];
        next[id] = v !== null && v !== undefined ? String(v) : '';
      });
      setLimitsForm(next);
      setLimitsOpen(true);
    },
    [canAccessThresholds, vitalsMap, showToast],
  );

  const closeLimitsModal = useCallback(() => {
    setLimitsOpen(false);
    setLimitsTargetVitalId(null);
    setLimitsTargetVisitId(null);
    setLimitsTargetSite(null);
    setLimitsError(null);
  }, []);
  useOverlayDismiss(limitsOpen, closeLimitsModal);

  const saveLimits = useCallback(async () => {
    if (!limitsTargetVisitId) {
      showToast('Only the latest assigned doctor can edit thresholds for this visit.', 'error');
      return;
    }
    const access = await canAccessThresholds(limitsTargetVisitId, limitsTargetSite);
    if (access === 'error') {
      showToast("Couldn't verify access — try again.", 'error');
      return;
    }
    if (access === 'denied') {
      showToast('Only the latest assigned doctor can edit thresholds for this visit.', 'error');
      return;
    }
    setLimitsError(null);

    // Validate before saving: a non-empty-but-non-numeric input must not silently
    // become `null`, and a saved min must not be >= its paired max.
    const parsed: Record<string, number | null> = {};
    for (const { id, label } of LIMIT_FIELDS) {
      const raw = limitsForm[id];
      if (!raw) {
        parsed[id] = null;
        continue;
      }
      const n = Math.round(parseFloat(raw));
      if (Number.isNaN(n)) {
        setLimitsError(`${label} must be a valid number.`);
        return;
      }
      parsed[id] = n;
    }
    for (const [minField, maxField] of Object.values(LIMIT_OVERRIDE_FIELDS)) {
      const min = parsed[minField];
      const max = parsed[maxField];
      if (min !== null && max !== null && min >= max) {
        setLimitsError('Each minimum must be less than its paired maximum.');
        return;
      }
    }

    setLimitsSaving(true);
    try {
      const payload: Record<string, number | null> = parsed;

      if (limitsTargetVitalId) {
        const result = await Hc_vitalsesService.update(
          limitsTargetVitalId,
          payload as unknown as Partial<Omit<Hc_vitalsesModel.Hc_vitalsesBase, 'hc_vitalsid'>>,
        );
        if (!result.success) throw new Error(result.error?.message || 'Update failed.');
      } else {
        // BUG FIX vs. source: it always bound the new hc_vitals record to
        // hc_ipd_Visit, even when the target was actually a credit/ambulance
        // visit (a vrt_visitmgtvisit id, not an ipd_visits id) — bind to the
        // matching entity set instead.
        const createPayload: Record<string, number | null | string> = { ...payload };
        if (limitsTargetSite === 'amh') {
          createPayload['hc_AmbulanceVisit@odata.bind'] = `/vrt_visitmgtvisits(${limitsTargetVisitId})`;
        } else if (limitsTargetSite === 'alex') {
          createPayload['hc_AmbulanceVisit_Alex@odata.bind'] = `/vrt_visitmgtvisit_ancs(${limitsTargetVisitId})`;
        } else {
          createPayload['hc_ipd_Visit@odata.bind'] = `/ipd_visits(${limitsTargetVisitId})`;
        }
        const result = await Hc_vitalsesService.create(createPayload as unknown as Omit<Hc_vitalsesModel.Hc_vitalsesBase, 'hc_vitalsid'>);
        if (!result.success) throw new Error(result.error?.message || 'Create failed.');
      }

      invalidate('vitals');
      setLimitsOpen(false);
      setLimitsTargetVitalId(null);
      setLimitsTargetVisitId(null);
      setLimitsTargetSite(null);
      showToast('Thresholds updated.', 'success');
      await loadAll(); // Full reload to catch the new/updated record.
    } catch (e) {
      console.error('Save limits error:', e);
      setLimitsError(e instanceof Error ? e.message : String(e));
    } finally {
      setLimitsSaving(false);
    }
  }, [limitsTargetVisitId, limitsTargetVitalId, limitsTargetSite, limitsForm, canAccessThresholds, loadAll, showToast]);

  return (
    <div className="vp">
      <header className="header">
        <div className="header-title">
          <h1>
            <i className="fa-solid fa-heart-pulse" style={{ color: '#fff' }} /> Patient Vitals Monitor
          </h1>
          <p>Clinical dashboard and trend analysis</p>
        </div>
        <div className="search-wrapper">
          <i className="fa-solid fa-magnifying-glass search-icon search-icon--on-dark" />
          <input
            type="text"
            className="search-input"
            placeholder="Find patient by name or ID..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="header-actions">
          <button
            className="btn"
            style={{ background: 'rgba(255,255,255,0.2)', border: '1px solid rgba(255,255,255,0.3)', color: 'white' }}
            onClick={loadAll}
            disabled={loading}
          >
            <i className={`fa-solid ${loading ? 'fa-spinner fa-spin' : 'fa-rotate'}`} /> {loading ? 'Refreshing…' : 'Refresh Data'}
          </button>
        </div>
      </header>

      {showNotice && (
        <div className="vitals-notice">
          <i className="fa-solid fa-circle-info" /> Showing the most recent 5,000 non-AHJ records. Use search to find older entries.
        </div>
      )}

      {loadWarning && (
        <div className="vitals-notice" style={{ color: 'var(--alert-red)', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12 }}>
          <span>
            <i className="fa-solid fa-triangle-exclamation" /> {loadWarning}
          </span>
          <button
            type="button"
            className="btn-close"
            style={{ marginLeft: 'auto' }}
            onClick={() => setLoadWarning(null)}
            aria-label="Dismiss"
          >
            <i className="fa-solid fa-xmark" />
          </button>
        </div>
      )}

      <div className="summary-strip">
        <button
          type="button"
          className={`summary-chip${statusFilter === 'all' ? ' active' : ''}`}
          onClick={() => setStatusFilter('all')}
        >
          <div className="summary-chip-icon icon-neutral">
            <i className="fa-solid fa-hospital-user" />
          </div>
          <div>
            <span className="label">Visits</span>
            <div className="value">{loading ? '0' : totalMatched}</div>
          </div>
        </button>
        <button
          type="button"
          className={`summary-chip${statusFilter === 'stable' ? ' active' : ''}`}
          onClick={() => setStatusFilter((f) => (f === 'stable' ? 'all' : 'stable'))}
        >
          <div className="summary-chip-icon icon-stable">
            <i className="fa-solid fa-circle-check" />
          </div>
          <div>
            <span className="label">Stable</span>
            <div className="value">{loading ? '0' : stableCount}</div>
          </div>
        </button>
        <button
          type="button"
          className={`summary-chip${statusFilter === 'warning' ? ' active' : ''}`}
          onClick={() => setStatusFilter((f) => (f === 'warning' ? 'all' : 'warning'))}
        >
          <div className="summary-chip-icon icon-warning">
            <i className="fa-solid fa-eye" />
          </div>
          <div>
            <span className="label">Observation</span>
            <div className="value">{loading ? '0' : warningCount}</div>
          </div>
        </button>
        <button
          type="button"
          className={`summary-chip${statusFilter === 'critical' ? ' active' : ''}`}
          onClick={() => setStatusFilter((f) => (f === 'critical' ? 'all' : 'critical'))}
        >
          <div className="summary-chip-icon icon-critical">
            <i className="fa-solid fa-triangle-exclamation" />
          </div>
          <div>
            <span className="label">Critical</span>
            <div className="value">{loading ? '0' : criticalCount}</div>
          </div>
        </button>
      </div>

      <div className="grid-container">
        {loading ? (
          Array.from({ length: 6 }).map((_, i) => <div key={i} className="patient-card shimmer" />)
        ) : error ? (
          <div className="empty-state" style={{ color: 'var(--alert-red)' }}>
            <i className="fa-solid fa-triangle-exclamation" />
            System Error: {error}
          </div>
        ) : filteredPatients.length === 0 ? (
          <div className="empty-state">
            <i className="fa-solid fa-hospital-user" />
            {patients.length === 0
              ? 'No virtual visits found.'
              : patientsWithVitalsCount === 0
                ? 'No patients with recorded vitals yet.'
                : 'No patients match your search.'}
          </div>
        ) : (
          patientsPage.pageItems.map((p) => {
            const recs = vitalsMap.get(p.visitId) || [];
            const latest = recs.find(hasAnyVitalData) || recs[0] || null;
            const canEditThresholds = !!currentUserId && cleanGuid(visitDoctorMap.get(p.visitId) || '') === currentUserId;
            const expanded = expandedCards.has(p.visitId);
            const rec = latest as unknown as Record<string, unknown> | null;

            let statusClass = 'stable';
            let statusText = 'Stable';
            let timeText = 'No records';
            if (latest) {
              if (isFlagged(latest)) {
                statusClass = 'critical';
                statusText = 'Critical';
              } else if (hasAnyBreach(latest)) {
                statusClass = 'warning';
                statusText = 'Observation';
              }
              timeText = latest.modifiedon
                ? `Updated ${new Date(latest.modifiedon).toLocaleString([], { hour: '2-digit', minute: '2-digit' })}`
                : 'Updated —';
            }

            const chips = rec
              ? METRIC_FIELDS.flatMap(([label, field, unit]) => {
                  const c = checkVital(rec[field], field, rec);
                  return c.breach ? [{ label, unit, value: c.val, dir: c.dir }] : [];
                })
              : [];

            const gcsParts = rec
              ? (['hc_gcseyeactual', 'hc_gcsmotoractual', 'hc_gcsverbalactual'] as const).map((f) => {
                  const n = Number(rec[f]);
                  return rec[f] != null && Number.isFinite(n) ? n : null;
                })
              : [];
            const gcsTotal =
              gcsParts.length === 3 && gcsParts.every((v) => v !== null)
                ? gcsParts.reduce((a, b) => (a as number) + (b as number), 0)
                : null;

            return (
              <div className={`patient-card vp-status-${statusClass}${expanded ? ' expanded' : ''}`} key={p.visitId}>
                <div className="vp-card-head">
                  <div
                    className="vp-head-main"
                    role="button"
                    tabIndex={0}
                    aria-label={`Open patient details for ${p.patientName}`}
                    onClick={() => openPatientDrawer(p.visitId, p.entityName)}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
                        e.preventDefault();
                        openPatientDrawer(p.visitId, p.entityName);
                      }
                    }}
                  >
                    <div className="vp-name-row">
                      <span className="vp-name-bar" aria-hidden="true" />
                      <h2 title={p.patientName}>{p.patientName}</h2>
                    </div>
                    <div className="vp-head-sub">
                      <code className="vp-head-code">{p.displayCode}</code>
                      <span className="vp-head-time">{timeText}</span>
                    </div>
                  </div>
                  <div className="vp-head-tags">
                    <span className={`vp-status-pill vp-pill-${statusClass}`} title={statusText}>
                      <span className="vp-status-dot" /> {statusText}
                    </span>
                    <button
                      type="button"
                      className="vp-expand-btn"
                      aria-expanded={expanded}
                      aria-label={expanded ? 'Collapse details' : 'Expand details'}
                      onClick={() => toggleCard(p.visitId)}
                    >
                      <i className={`fa-solid fa-chevron-${expanded ? 'up' : 'down'}`} />
                    </button>
                  </div>
                </div>

                {!expanded &&
                  (!latest ? (
                    <div className="vp-chips">
                      <span className="vp-chip muted">No vital signs recorded</span>
                    </div>
                  ) : chips.length ? (
                    <div className="vp-chips">
                      {chips.slice(0, 6).map((ch) => (
                        <span className="vp-chip breach" key={ch.label}>
                          <span className="vp-chip-label">{ch.label}</span>
                          <span className="vp-chip-value">
                            {ch.value}
                            {ch.unit}
                          </span>
                          {ch.dir && <i className={`fa-solid fa-arrow-${ch.dir} vp-chip-dir`} />}
                        </span>
                      ))}
                      {chips.length > 6 && <span className="vp-chip more">+{chips.length - 6}</span>}
                    </div>
                  ) : (
                    <div className="vp-chips">
                      <span className="vp-chip ok">All readings in range</span>
                    </div>
                  ))}

                {expanded && (
                  <div className="vp-card-body">
                    <div className="metrics-grid">
                      {latest ? (
                        METRIC_FIELDS.map(([label, field, unit]) => (
                          <MetricBox key={field} label={label} field={field} unit={unit} latest={latest} />
                        ))
                      ) : (
                        <div className="metric-box-empty">No vital signs recorded.</div>
                      )}
                    </div>
                    <div className="vp-card-foot">
                      <span className="vp-gcs-total">GCS Total: {gcsTotal ?? '—'}</span>
                      <div className="vp-foot-btns">
                        <button className="btn-card" onClick={() => openHistory(p.visitId, p.patientName)}>
                          <i className="fa-solid fa-clock-rotate-left" /> History
                        </button>
                        {canEditThresholds && (
                          <button
                            className="btn-card btn-card-primary"
                            onClick={() => openLimitsModal(latest ? latest.hc_vitalsid : '', p.visitId, entitySite(p.entityName))}
                          >
                            <i className="fa-solid fa-sliders" /> Thresholds
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {!loading && !error && (
        <div className="content-card pagination-card">
          <Pagination
            page={patientsPage.page}
            pageCount={patientsPage.pageCount}
            onPageChange={patientsPage.setPage}
            rangeStart={patientsPage.rangeStart}
            rangeEnd={patientsPage.rangeEnd}
            total={patientsPage.total}
            unit="patient"
          />
        </div>
      )}

      {/* History Drawer */}
      <div className={`drawer-overlay${historyOpen ? ' is-visible' : ''}`} onClick={closeHistory} />
      <div className={`drawer${historyOpen ? ' open' : ''}`}>
        <div className="drawer-header">
          <div>
            <h2 style={{ fontSize: 20, fontWeight: 700, color: 'var(--text-main)' }}>{historyTitle || 'Patient History'}</h2>
            <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>{historySubtitle || 'Recent clinical observations'}</p>
          </div>
          <button className="btn-close" onClick={closeHistory} aria-label="Close">
            <i className="fa-solid fa-xmark" />
          </button>
        </div>
        <div className="drawer-body">
          <div className="table-container">
          <table className="history-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>SBP/DBP</th>
                <th>HR</th>
                <th>RBG</th>
                <th>RR</th>
                <th>SpO2</th>
                <th>Temp</th>
                <th>GCS-E</th>
                <th>GCS-M</th>
                <th>GCS-V</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {historyRecords === null ? (
                <tr>
                  <td colSpan={11} style={{ textAlign: 'center', padding: 24, color: 'var(--text-muted)' }}>
                    Fetching records...
                  </td>
                </tr>
              ) : historyRecords.length === 0 ? (
                <tr>
                  <td colSpan={11} style={{ textAlign: 'center', padding: 24, color: 'var(--text-muted)' }}>
                    No valid history found.
                  </td>
                </tr>
              ) : (
                historyRecords.map((r) => {
                  const time = r.modifiedon
                    ? new Date(r.modifiedon).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
                    : '---';
                  const flagged = isFlagged(r);
                  const rec = r as unknown as Record<string, unknown>;
                  const cell = (field: string) => {
                    const c = checkVital(rec[field], field);
                    return <span style={c.breach ? { color: 'var(--alert-red)', fontWeight: 700 } : undefined}>{c.val}</span>;
                  };
                  return (
                    <tr key={r.hc_vitalsid}>
                      <td style={{ color: 'var(--text-muted)', fontSize: 11 }}>{time}</td>
                      <td>
                        {cell('hc_sbpactual')}/{cell('hc_dbpactual')}
                      </td>
                      <td>{cell('hc_hractual')}</td>
                      <td>{cell('hc_rbgactual')}</td>
                      <td>{cell('hc_rractual')}</td>
                      <td>{cell('hc_spo2actual')}%</td>
                      <td>{cell('hc_tempactual')}</td>
                      <td>{cell('hc_gcseyeactual')}</td>
                      <td>{cell('hc_gcsmotoractual')}</td>
                      <td>{cell('hc_gcsverbalactual')}</td>
                      <td>
                        <span
                          className="history-status-dot"
                          style={{ background: flagged ? '#ef4444' : '#22c55e' }}
                          role="img"
                          title={flagged ? 'Flagged' : 'Normal'}
                          aria-label={flagged ? 'Flagged' : 'Normal'}
                        />
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
          </div>
        </div>
      </div>

      {/* Patient Details Drawer */}
      <div className={`drawer-overlay${patientDrawerOpen ? ' is-visible' : ''}`} onClick={closePatientDrawer} />
      <div className={`drawer${patientDrawerOpen ? ' open' : ''}`}>
        <div className={`patient-drawer-header${patientDrawerData?.type === 'credit' ? ' credit' : ''}`}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <h2 style={{ margin: 0, fontSize: 20 }}>{patientDrawerData?.name || 'Patient Details'}</h2>
              <p style={{ margin: '4px 0 0 0', opacity: 0.9, fontSize: 13 }}>
                {patientDrawerLoading
                  ? 'Loading...'
                  : patientDrawerData
                    ? `${patientDrawerData.type === 'credit' ? 'Credit Patient' : 'Cash Patient'} • ${patientDrawerData.code}`
                    : 'Loading...'}
              </p>
            </div>
            <button className="btn-close btn-close-on-dark" onClick={closePatientDrawer} aria-label="Close">
              <i className="fa-solid fa-xmark" />
            </button>
          </div>
        </div>
        <div className="patient-drawer-body">
          {patientDrawerError ? (
            <div style={{ textAlign: 'center', padding: 40, color: 'var(--alert-red)' }}>
              <strong>Error loading patient details</strong>
              <br />
              <span style={{ fontSize: 12 }}>{patientDrawerError}</span>
            </div>
          ) : patientDrawerLoading || !patientDrawerData ? (
            <div style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>Loading patient information...</div>
          ) : patientDrawerData.type === 'credit' ? (
            <>
              <div className="info-section-card" style={{ background: 'var(--green-100)', borderColor: 'var(--green-200)' }}>
                <div className="info-section-title" style={{ color: 'var(--green-600)' }}>
                  <i className="fa-solid fa-id-card" style={{ marginRight: 6 }} />
                  Patient Identity
                </div>
                <div className="patient-info-grid">
                  <div className="patient-info-item">
                    <label>Patient Code</label>
                    <div className="value">{patientDrawerData.code}</div>
                  </div>
                  <div className="patient-info-item">
                    <label>Age / Gender</label>
                    <div className="value">
                      {patientDrawerData.age} / {patientDrawerData.gender}
                    </div>
                  </div>
                  <div className="patient-info-item">
                    <label>Phone</label>
                    <div className="value">{patientDrawerData.phone}</div>
                  </div>
                  <div className="patient-info-item">
                    <label>Nationality</label>
                    <div className="value">{patientDrawerData.nationality}</div>
                  </div>
                </div>
              </div>
              <div className="info-section-card" style={{ background: '#f8fafc', borderColor: '#e2e8f0' }}>
                <div className="info-section-title" style={{ color: '#475569' }}>
                  <i className="fa-solid fa-truck-medical" style={{ marginRight: 6 }} />
                  Visit Details
                </div>
                <div className="patient-info-grid">
                  <div className="patient-info-item span-2">
                    <label>Visit Type</label>
                    <div className="value">Credit / Ambulance Visit</div>
                  </div>
                  <div className="patient-info-item">
                    <label>Arrival</label>
                    <div className="value">{patientDrawerData.arrival}</div>
                  </div>
                  <div className="patient-info-item">
                    <label>Discharge</label>
                    <div className="value">{patientDrawerData.discharge}</div>
                  </div>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="info-section-card" style={{ background: 'var(--gold-100)', borderColor: 'var(--gold-200)' }}>
                <div className="info-section-title" style={{ color: 'var(--gold-600)' }}>
                  <i className="fa-solid fa-id-card" style={{ marginRight: 6 }} />
                  Patient Identity
                </div>
                <div className="patient-info-grid">
                  <div className="patient-info-item">
                    <label>Patient Code</label>
                    <div className="value">{patientDrawerData.code}</div>
                  </div>
                  <div className="patient-info-item">
                    <label>Age / Gender</label>
                    <div className="value">
                      {patientDrawerData.age} / {patientDrawerData.gender}
                    </div>
                  </div>
                  <div className="patient-info-item">
                    <label>Phone</label>
                    <div className="value">{patientDrawerData.phone}</div>
                  </div>
                  <div className="patient-info-item">
                    <label>Patient BU</label>
                    <div className="value">{patientDrawerData.patientBu}</div>
                  </div>
                  <div className="patient-info-item span-2">
                    <label>Address</label>
                    <div className="value">{patientDrawerData.address}</div>
                  </div>
                </div>
              </div>
              <div className="info-section-card" style={{ background: '#f8fafc', borderColor: '#e2e8f0' }}>
                <div className="info-section-title" style={{ color: '#475569' }}>
                  <i className="fa-solid fa-hospital" style={{ marginRight: 6 }} />
                  Visit Details
                </div>
                <div className="patient-info-grid">
                  <div className="patient-info-item span-2">
                    <label>Latest Visit</label>
                    <div className="value">{patientDrawerData.visitLabel}</div>
                  </div>
                  <div className="patient-info-item">
                    <label>Visit Class</label>
                    <div className="value">{patientDrawerData.visitClass}</div>
                  </div>
                  <div className="patient-info-item">
                    <label>Effective Class</label>
                    <div className="value">{patientDrawerData.effectiveClass}</div>
                  </div>
                  <div className="patient-info-item">
                    <label>Actual Class</label>
                    <div className="value">{patientDrawerData.actualClass}</div>
                  </div>
                  <div className="patient-info-item">
                    <label>Bed</label>
                    <div className="value">{patientDrawerData.bed}</div>
                  </div>
                </div>
              </div>
              <div className="info-section-card" style={{ background: '#fffbeb', borderColor: '#fde68a' }}>
                <div className="info-section-title" style={{ color: '#b45309' }}>
                  <i className="fa-solid fa-calendar-check" style={{ marginRight: 6 }} />
                  Care Team &amp; Timeline
                </div>
                <div className="patient-info-grid">
                  <div className="patient-info-item span-2">
                    <label>Doctor</label>
                    <div className="value">{patientDrawerData.doctor}</div>
                  </div>
                  <div className="patient-info-item">
                    <label>Examination</label>
                    <div className="value">{patientDrawerData.examination}</div>
                  </div>
                  <div className="patient-info-item">
                    <label>Admission</label>
                    <div className="value">{patientDrawerData.admission}</div>
                  </div>
                  <div className="patient-info-item span-2">
                    <label>Discharge</label>
                    <div className="value">{patientDrawerData.discharge}</div>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Vital Limits Modal */}
      {limitsOpen && (
        <div className="modal-overlay-alert">
          <div className="modal-box">
            <h2 style={{ color: 'var(--primary)', marginBottom: 16 }}>
              <i className="fa-solid fa-sliders" /> Clinical Threshold Overrides
            </h2>
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 20 }}>
              Adjusting these limits will change how alerts are highlighted for this patient.
            </p>

            <div className="limits-form-grid">
              {LIMIT_FIELDS.map(({ id, label }) => (
                <div className="form-group" key={id}>
                  <label className="form-label">{label}</label>
                  <input
                    type="number"
                    className="form-input"
                    step={1}
                    value={limitsForm[id] ?? ''}
                    onChange={(e) => setLimitsForm((prev) => ({ ...prev, [id]: e.target.value }))}
                  />
                </div>
              ))}
            </div>

            {limitsError && (
              <div role="alert" style={{ color: 'var(--alert-red)', textAlign: 'center', marginTop: 16 }}>
                {limitsError}
              </div>
            )}

            <div style={{ display: 'flex', gap: 12, marginTop: 24 }}>
              <button className="btn btn-primary" style={{ flex: 1 }} onClick={saveLimits} disabled={limitsSaving}>
                <i className={`fa-solid ${limitsSaving ? 'fa-spinner fa-spin' : 'fa-check'}`} /> {limitsSaving ? 'Applying…' : 'Apply Thresholds'}
              </button>
              <button className="btn btn-secondary" style={{ flex: 1 }} onClick={closeLimitsModal} disabled={limitsSaving}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      <Toast toast={toast} />
    </div>
  );
}
