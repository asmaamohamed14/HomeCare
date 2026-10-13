import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Hc_nursingshifthandoversModel,
  Hc_vitalsesModel,
  Hc_alertsesModel,
  Ipd_patientsModel,
  Ipd_visitsModel,
  Vrt_visitmgtvisit_ancsModel,
  Vrt_visitmgtvisitsModel,
} from '../generated';
import {
  Hc_nursingshifthandoversService,
  Hc_doctorfollowuptreatmentplansService,
  Hc_vitalsesService,
  Hc_alertsesService,
  Ipd_patientsService,
  Ipd_visitsService,
  Vrt_visitmgtvisit_ancsService,
  Vrt_visitmgtvisitsService,
  SystemusersService,
} from '../lib/crossEnvServices';
import { SearchableSelect, type SearchableSelectOption } from '../components/SearchableSelect';
import { DateTimeField } from '../components/DateTimeField';
import { SkeletonRows } from '../components/SkeletonRows';
import { Pagination } from '../components/Pagination';
import { Toast } from '../components/Toast';
import { useToast } from '../hooks/useToast';
import { usePagination } from '../hooks/usePagination';
import { useOverlayDismiss } from '../hooks/useOverlayDismiss';
import { readSnapshot, writeSnapshot } from '../lib/pageSnapshot';
import { buildOrFilter, chunkArray } from '../lib/odataBatch';
import { cleanGuid, getLookupFormattedValue, getLookupId } from '../lib/dataverseFields';
import { getCurrentUser } from '../lib/currentUser';
import { getSystemUsersList } from '../lib/systemUsersCache';
import { invalidate, onInvalidate, consumeDirty } from '../lib/dataInvalidation';
import { useAccessControl } from '../lib/accessControl';
import { useAssignedVisitIds, matchesAssignedVisit } from '../lib/assignedVisits';
import './NursingHandoverPortal.css';

type HandoverRecord = Hc_nursingshifthandoversModel.Hc_nursingshifthandovers;
type VitalRecord = Hc_vitalsesModel.Hc_vitalses;

// hc_nursingshifthandovers links to a "Credit Patient" ambulance visit through either the
// original Cairo/AMH lookup (vrt_visitmgtvisits) or the newer Alexandria one
// (vrt_visitmgtvisit_ancs) — same field/table pairing PatientPortal.tsx already established.
type AmbSite = 'amh' | 'alex';
const AMB_FIELD = 'hc_ambulancevisit';
const AMB_VALUE_KEY = `_${AMB_FIELD}_value`;
const AMB_ALEX_FIELD = 'hc_ambulancevisit_alex';
const AMB_ALEX_VALUE_KEY = `_${AMB_ALEX_FIELD}_value`;
// How many ids go into each OR-filter batch (`field eq id1 or field eq id2 ...`). Bigger batches
// mean fewer separate network round-trips for the same id list — the batch count (not per-request
// latency) is the dominant load-time cost, since the browser only runs ~6 requests per origin at
// once and the rest queue up. Dataverse's Web API comfortably handles the longer resulting filter
// string at this size.
const CHUNK_SIZE = 110;

const LEVEL_OF_CARE_OPTIONS: SearchableSelectOption[] = Object.entries(
  Hc_nursingshifthandoversModel.Hc_nursingshifthandovershc_levelofcare,
).map(([value, text]) => ({ value, text }));

// Custom drawer labels (deliberately not the raw hc_alerttype option-set text),
// matching the source web resource's alert-type dropdown exactly.
const ALERT_TYPE_OPTIONS: SearchableSelectOption[] = [
  { value: '122990001', text: '🚑 Ambulance Request (Critical)' },
  { value: '122990000', text: '👨‍⚕️ Doctor Visit Request (Urgent)' },
  { value: '122990002', text: '📝 Note (Clinical)' },
];

interface VitalFieldConfig {
  field: string;
  label: string;
  minField: string;
  maxField: string;
}

const VITAL_FIELDS: VitalFieldConfig[] = [
  { field: 'hc_sbpactual', label: 'SBP', minField: 'hc_sbpmin', maxField: 'hc_sbpmax' },
  { field: 'hc_dbpactual', label: 'DBP', minField: 'hc_dbpmin', maxField: 'hc_dbpmax' },
  { field: 'hc_hractual', label: 'HR', minField: 'hc_hrmin', maxField: 'hc_hrmax' },
  { field: 'hc_rbgactual', label: 'RBG', minField: 'hc_rbgmin', maxField: 'hc_rbgmax' },
  { field: 'hc_rractual', label: 'RR', minField: 'hc_rrmin', maxField: 'hc_rrmax' },
  { field: 'hc_spo2actual', label: 'SPO2', minField: 'hc_spo2min', maxField: 'hc_spo2max' },
  { field: 'hc_tempactual', label: 'TEMP', minField: 'hc_tempmin', maxField: 'hc_tempmax' },
  { field: 'hc_gcseyeactual', label: 'GCS-E', minField: 'hc_gcseyemin', maxField: 'hc_gcseyemax' },
  { field: 'hc_gcsmotoractual', label: 'GCS-M', minField: 'hc_gcsmotormin', maxField: 'hc_gcsmotormax' },
  { field: 'hc_gcsverbalactual', label: 'GCS-V', minField: 'hc_gcsverbalmin', maxField: 'hc_gcsverbalmax' },
];

// Fallback normal ranges used only when a vital record has no per-record
// hc_*min/hc_*max override set. GCS fields have no fallback (matches source).
const VITAL_LIMITS: Record<string, { min: number; max: number }> = {
  hc_sbpactual: { min: 90, max: 160 },
  hc_dbpactual: { min: 60, max: 100 },
  hc_hractual: { min: 50, max: 100 },
  hc_tempactual: { min: 36, max: 38 },
  hc_rractual: { min: 10, max: 25 },
  hc_rbgactual: { min: 90, max: 200 },
  hc_spo2actual: { min: 92, max: 100 },
};

function toDateTimeLocalInput(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().substring(0, 16);
}

type PatientNameEntry =
  | { type: 'amb'; key: string }
  | { type: 'patient'; key: string }
  | { type: 'visit'; key: string }
  | { type: 'resolved'; name: string };

/**
 * Resolves a page of handover records' patient display names via a handful of
 * parallel OR-chunked queries (batched by ambulance-visit / direct-patient /
 * via-visit linkage) instead of one lookup per row.
 */
async function resolvePatientNamesBatch(
  entities: HandoverRecord[],
  nameCache: Map<string, string>,
): Promise<Map<string, string>> {
  const info = new Map<string, PatientNameEntry>();
  const ambIds = new Set<string>();
  const ambAlexIds = new Set<string>();
  const patientIds = new Set<string>();
  const visitIds = new Set<string>();

  entities.forEach((r) => {
    const pk = r.hc_nursingshifthandoverid;
    const ambId = getLookupId(r, AMB_FIELD);
    if (ambId) {
      ambIds.add(ambId);
      info.set(pk, { type: 'amb', key: ambId });
      return;
    }
    const ambAlexId = getLookupId(r, AMB_ALEX_FIELD);
    if (ambAlexId) {
      ambAlexIds.add(ambAlexId);
      info.set(pk, { type: 'amb', key: ambAlexId });
      return;
    }
    const directPatientId = getLookupId(r, 'hc_ipd_patient');
    if (directPatientId) {
      patientIds.add(directPatientId);
      info.set(pk, { type: 'patient', key: directPatientId });
      return;
    }
    const visitId = getLookupId(r, 'hc_ipd_visit');
    if (visitId) {
      visitIds.add(visitId);
      info.set(pk, { type: 'visit', key: visitId });
    } else {
      info.set(pk, { type: 'resolved', name: 'Not Set' });
    }
  });

  // The amb / ambAlex / direct-patient / via-visit lookups below don't depend on
  // each other's results, so they're fired together instead of one after another;
  // only the via-visit patient names (which need the visit rows' patient ids first)
  // stay sequenced after the visit fetch resolves.
  const ambNameMap = new Map<string, string>();
  const patientNameMap = new Map<string, string>();
  const fetchPatientNames = async (ids: string[]) => {
    const uniq = [...new Set(ids)].filter((id) => id && !patientNameMap.has(id));
    if (!uniq.length) return;
    const results = await Promise.all(
      chunkArray(uniq, CHUNK_SIZE).map((c) =>
        Ipd_patientsService.getAll({
          select: ['ipd_patientid', 'ipd_patientname'],
          filter: buildOrFilter('ipd_patientid', c),
        }).catch((e): { data: Ipd_patientsModel.Ipd_patients[] } => {
          console.warn('Patient name batch fetch failed:', e);
          return { data: [] };
        }),
      ),
    );
    results.forEach((res) =>
      (res.data || []).forEach((p) => {
        const id = cleanGuid(p.ipd_patientid);
        const name = p.ipd_patientname || p.ipd_patientid;
        patientNameMap.set(id, name);
        nameCache.set(id, name);
      }),
    );
  };

  const ambTask = ambIds.size
    ? Promise.all(
        chunkArray([...ambIds], CHUNK_SIZE).map((ids) =>
          Vrt_visitmgtvisitsService.getAll({
            select: ['vrt_visitmgtvisitid', 'vrt_patientenname', 'vrt_patientarname', 'vrt_patientcode'],
            filter: buildOrFilter('vrt_visitmgtvisitid', ids),
          }).catch((e): { data: Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits[] } => {
            console.warn('Ambulance name batch fetch failed:', e);
            return { data: [] };
          }),
        ),
      ).then((results) => {
        results.forEach((res) =>
          (res.data || []).forEach((v) => {
            const name = v.vrt_patientenname || v.vrt_patientarname || v.vrt_patientcode;
            ambNameMap.set(cleanGuid(v.vrt_visitmgtvisitid), name || v.vrt_visitmgtvisitid);
          }),
        );
      })
    : Promise.resolve();

  const ambAlexTask = ambAlexIds.size
    ? Promise.all(
        chunkArray([...ambAlexIds], CHUNK_SIZE).map((ids) =>
          Vrt_visitmgtvisit_ancsService.getAll({
            select: ['vrt_visitmgtvisit_ancid', 'vrt_patientenname', 'vrt_patientarname', 'vrt_patientcode'],
            filter: buildOrFilter('vrt_visitmgtvisit_ancid', ids),
          }).catch((e): { data: Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs[] } => {
            console.warn('Alexandria ambulance name batch fetch failed:', e);
            return { data: [] };
          }),
        ),
      ).then((results) => {
        results.forEach((res) =>
          (res.data || []).forEach((v) => {
            const name = v.vrt_patientenname || v.vrt_patientarname || v.vrt_patientcode;
            ambNameMap.set(cleanGuid(v.vrt_visitmgtvisit_ancid), name || v.vrt_visitmgtvisit_ancid);
          }),
        );
      })
    : Promise.resolve();

  const patientTask = fetchPatientNames([...patientIds]);

  const visitPatientMap = new Map<string, string>();
  const visitTask: Promise<string[]> = visitIds.size
    ? Promise.all(
        chunkArray([...visitIds], CHUNK_SIZE).map((ids) =>
          Ipd_visitsService.getAll({
            select: ['ipd_visitid', '_ipd_patient_value'],
            filter: buildOrFilter('ipd_visitid', ids),
          }).catch((e): { data: Ipd_visitsModel.Ipd_visits[] } => {
            console.warn('Visit batch fetch failed:', e);
            return { data: [] };
          }),
        ),
      ).then((results) => {
        const visitPatientIds: string[] = [];
        results.forEach((res) =>
          (res.data || []).forEach((v) => {
            const pid = getLookupId(v, 'ipd_patient');
            visitPatientMap.set(cleanGuid(v.ipd_visitid), pid);
            if (pid) visitPatientIds.push(pid);
          }),
        );
        return visitPatientIds;
      })
    : Promise.resolve([]);

  const [, , , visitPatientIds] = await Promise.all([ambTask, ambAlexTask, patientTask, visitTask]);
  if (visitPatientIds.length) await fetchPatientNames(visitPatientIds);

  const nameById = new Map<string, string>();
  info.forEach((entry, pk) => {
    if (entry.type === 'resolved') {
      nameById.set(pk, entry.name);
      return;
    }
    if (entry.type === 'amb') {
      nameById.set(pk, ambNameMap.get(entry.key) || 'Unknown Patient');
      return;
    }
    if (entry.type === 'patient') {
      nameById.set(pk, patientNameMap.get(entry.key) || 'Unknown Patient');
      return;
    }
    const pid = visitPatientMap.get(entry.key);
    if (!pid) {
      nameById.set(pk, 'Not Set');
      return;
    }
    nameById.set(pk, patientNameMap.get(pid) || 'Unknown Patient');
  });
  return nameById;
}

type NhpSnapshot = { records: HandoverRecord[]; patientNames: Map<string, string> };

export function NursingHandoverPortal({ active = true, resetSignal }: { active?: boolean; resetSignal?: number } = {}) {
  const access = useAccessControl();
  const canCreateHandover = access.can('shiftHandover', 'create');
  const canEditHandover = access.can('shiftHandover', 'edit');
  const canCreateAlert = access.can('alerts', 'create');
  const assignedVisitIds = useAssignedVisitIds();
  const { toast, showToast } = useToast();
  const nhpSnap = readSnapshot<NhpSnapshot>('nhp:list');
  const [view, setView] = useState<'list' | 'edit'>('list');
  // Sidebar/bottom-nav navigation back into this portal (from any other
  // portal) always lands on the main list — without this, a shift's edit
  // view drilled into earlier would still be showing. Adjusted during
  // render (React's supported pattern for "reset when a prop changes")
  // rather than in an effect, to avoid the extra cascading render
  // setState-in-effect would cause.
  const [seenResetSignal, setSeenResetSignal] = useState(resetSignal);
  if (resetSignal !== undefined && !Object.is(seenResetSignal, resetSignal)) {
    setSeenResetSignal(resetSignal);
    setView('list');
  }
  const [records, setRecords] = useState<HandoverRecord[]>(nhpSnap?.records ?? []);
  const [patientNames, setPatientNames] = useState<Map<string, string>>(nhpSnap?.patientNames ?? new Map());
  const [loadingList, setLoadingList] = useState(nhpSnap === undefined);
  const [listError, setListError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState('');

  const [defaultPatientOptions, setDefaultPatientOptions] = useState<SearchableSelectOption[]>([]);
  const [nurseOptions, setNurseOptions] = useState<SearchableSelectOption[]>([]);
  const patientNameCacheRef = useRef<Map<string, string>>(new Map());
  const nurseNameCacheRef = useRef<Map<string, string>>(new Map());
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);

  // Edit form state
  const [recordId, setRecordId] = useState<string | null>(null);
  // Tracks which "Credit Patient" table (if any) the currently-open handover's patient
  // context resolved through, so filters/binds route to the matching lookup field/table.
  const [ambulanceSite, setAmbulanceSite] = useState<AmbSite | null>(null);
  const isAmbulanceRecord = ambulanceSite !== null;
  const [handoverVisitId, setHandoverVisitId] = useState('');
  const [shiftId, setShiftId] = useState('');
  const [documentationDate, setDocumentationDate] = useState('');
  const [patientId, setPatientId] = useState('');
  const [patientLabel, setPatientLabel] = useState<string | undefined>(undefined);
  const [assignedNurseId, setAssignedNurseId] = useState('');
  const [assignedNurseLabel, setAssignedNurseLabel] = useState<string | undefined>(undefined);
  const [handoverFromId, setHandoverFromId] = useState('');
  const [handoverFromLabel, setHandoverFromLabel] = useState<string | undefined>(undefined);
  const [levelOfCare, setLevelOfCare] = useState('');
  const [latestAssignedDoctor, setLatestAssignedDoctor] = useState('');
  const [assignedDoctorId, setAssignedDoctorId] = useState<string | null>(null);
  const [latestFollowupId, setLatestFollowupId] = useState<string | null>(null);
  const [doctorOrdersVisible, setDoctorOrdersVisible] = useState(false);
  const [doctorOrdersDiagnosis, setDoctorOrdersDiagnosis] = useState('');
  const [doctorOrdersTreatment, setDoctorOrdersTreatment] = useState('');
  const [shiftStartTime, setShiftStartTime] = useState('');
  const [shiftEndTime, setShiftEndTime] = useState('');
  const [cvcSite, setCvcSite] = useState('');
  const [cvcDateInserted, setCvcDateInserted] = useState('');
  const [cvcStatus, setCvcStatus] = useState('');
  const [sucSite, setSucSite] = useState('');
  const [sucDateInserted, setSucDateInserted] = useState('');
  const [sucStatus, setSucStatus] = useState('');
  const [ttSite, setTtSite] = useState('');
  const [ttDateInserted, setTtDateInserted] = useState('');
  const [ttStatus, setTtStatus] = useState('');
  const [extraDeviceName, setExtraDeviceName] = useState('');
  const [extraDeviceSite, setExtraDeviceSite] = useState('');
  const [extraDeviceDateInserted, setExtraDeviceDateInserted] = useState('');
  const [extraDeviceStatus, setExtraDeviceStatus] = useState('');
  const [intake, setIntake] = useState('');
  const [output, setOutput] = useState('');
  const [painScore, setPainScore] = useState('');
  const [notes, setNotes] = useState('');
  const [formErrors, setFormErrors] = useState<{
    assignedNurseId?: string;
    shiftStartTime?: string;
    shiftEndTime?: string;
    notes?: string;
    levelOfCare?: string;
    patientId?: string;
    painScore?: string;
    intake?: string;
    output?: string;
  }>({});
  const [plan, setPlan] = useState('');
  const [signature, setSignature] = useState('');

  const [formLoading, setFormLoading] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Vitals
  const [vitals, setVitals] = useState<VitalRecord[]>([]);
  const [loadingVitals, setLoadingVitals] = useState(false);
  const [pendingVitals, setPendingVitals] = useState<Record<string, Record<string, string>>>({});
  const [vitalsFilterFlagged, setVitalsFilterFlagged] = useState(false);
  const [expandedLimitIds, setExpandedLimitIds] = useState<Set<string>>(new Set());

  // Alert drawer
  const [alertOpen, setAlertOpen] = useState(false);
  const [alertType, setAlertType] = useState('122990001');
  const [alertMessage, setAlertMessage] = useState('');
  const [sendingAlert, setSendingAlert] = useState(false);
  const alertMessageRef = useRef<HTMLTextAreaElement>(null);

  const loadRecords = useCallback(async () => {
    setLoadingList(readSnapshot('nhp:list') === undefined);
    setListError(null);
    try {
      const res = await Hc_nursingshifthandoversService.getAll({
        select: [
          'hc_nursingshifthandoverid',
          'hc_shiftid',
          'hc_levelofcare',
          'hc_shiststarttime',
          'hc_shiftendtime',
          '_hc_assignednurse_value',
          '_hc_ipd_patient_value',
          '_hc_ipd_visit_value',
          '_hc_ambulancevisit_value',
          '_hc_ambulancevisit_alex_value',
        ],
        orderBy: ['createdon desc'],
        top: 50,
      });
      if (!res.success) throw new Error(res.error?.message || 'Failed to load handovers.');
      const entities = res.data || [];
      setRecords(entities);
      const names = await resolvePatientNamesBatch(entities, patientNameCacheRef.current);
      setPatientNames(names);
      writeSnapshot('nhp:list', { records: entities, patientNames: names });
    } catch (e) {
      console.error('Load Error:', e);
      setListError(e instanceof Error ? e.message : String(e));
      if (readSnapshot('nhp:list') === undefined) setRecords([]);
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // Loads only the first 30 patients (by name) instead of the entire
        // patient table on every page open — typing in the field searches the
        // server for the rest, via SearchableSelect's onSearch.
        const res = await Ipd_patientsService.getAll({
          select: ['ipd_patientid', 'ipd_patientname'],
          orderBy: ['ipd_patientname asc'],
          top: 30,
        });
        if (!cancelled) {
          const opts = (res.data || []).map((p) => ({ value: cleanGuid(p.ipd_patientid), text: p.ipd_patientname || p.ipd_patientid }));
          opts.forEach((o) => patientNameCacheRef.current.set(o.value, o.text));
          setDefaultPatientOptions(opts);
        }
      } catch (e) {
        console.error('Patient dropdown init error:', e);
      }
    })();
    (async () => {
      // The patient-name cache this batch-resolver writes to is never read
      // from here, so this doesn't actually need the patient dropdown fetch
      // above to finish first — kicked off in its own IIFE so it overlaps
      // with that fetch instead of waiting on it. The leading microtask await
      // keeps its setState calls an async continuation rather than running
      // synchronously within the effect body.
      await Promise.resolve();
      if (!cancelled) await loadRecords();
    })();
    (async () => {
      try {
        const opts = await getSystemUsersList();
        if (!cancelled) {
          opts.forEach((o) => nurseNameCacheRef.current.set(o.value, o.text));
          setNurseOptions(opts);
        }
      } catch (e) {
        console.error('User load error:', e);
      }
    })();
    (async () => {
      const user = await getCurrentUser();
      if (!cancelled) setCurrentUserId(user?.systemUserId ?? null);
    })();
    return () => {
      cancelled = true;
    };
  }, [loadRecords]);

  // A nurse assignment made elsewhere (Patient Portal's assign-nurse panel
  // writes to this same table) leaves this portal — already mounted in the
  // background — showing a stale list until this refetches. See
  // dataInvalidation.ts for why a plain effect-on-mount refetch isn't enough.
  useEffect(() => onInvalidate('nursingshifthandovers', loadRecords), [loadRecords]);
  // Fallback for the above: refetch once more the moment this portal
  // actually becomes the visible tab, if a change came in while it was
  // hidden and hasn't been picked up yet.
  useEffect(() => {
    if (!active || !consumeDirty('nursingshifthandovers')) return;
    // Leading microtask await keeps loadRecords' setState calls an async
    // continuation rather than a synchronous call within the effect body.
    void (async () => {
      await Promise.resolve();
      await loadRecords();
    })();
  }, [active, loadRecords]);

  const searchPatients = useCallback(async (query: string): Promise<SearchableSelectOption[]> => {
    const escaped = query.replace(/'/g, "''");
    const res = await Ipd_patientsService.getAll({
      select: ['ipd_patientid', 'ipd_patientname'],
      filter: `contains(ipd_patientname, '${escaped}')`,
      orderBy: ['ipd_patientname asc'],
      top: 50,
    });
    const opts = (res.data || []).map((p) => ({ value: cleanGuid(p.ipd_patientid), text: p.ipd_patientname || p.ipd_patientid }));
    opts.forEach((o) => patientNameCacheRef.current.set(o.value, o.text));
    return opts;
  }, []);

  const searchNurses = useCallback(async (query: string): Promise<SearchableSelectOption[]> => {
    const escaped = query.replace(/'/g, "''");
    const res = await SystemusersService.getAll({
      select: ['systemuserid', 'fullname', 'internalemailaddress'],
      filter: `contains(fullname, '${escaped}') or contains(internalemailaddress, '${escaped}')`,
      orderBy: ['fullname asc'],
      top: 50,
    });
    return (res.data || []).map((u) => {
      const value = cleanGuid(u.systemuserid);
      const email = u.internalemailaddress || '';
      const fullname = u.fullname || u.systemuserid;
      if (u.fullname) nurseNameCacheRef.current.set(value, u.fullname);
      return { value, text: email ? `${fullname} (${email})` : fullname };
    });
  }, []);

  const resolveNurseName = useCallback(async (userId: string): Promise<string> => {
    if (!userId) return '';
    const cached = nurseNameCacheRef.current.get(userId);
    if (cached) return cached;
    try {
      const res = await SystemusersService.get(userId, { select: ['fullname'] });
      const name = res.data?.fullname || '';
      if (name) nurseNameCacheRef.current.set(userId, name);
      return name;
    } catch (e) {
      console.warn('Nurse fullname lookup failed:', e);
      return '';
    }
  }, []);

  const refreshRecords = useCallback(async () => {
    setRefreshing(true);
    try {
      await loadRecords();
    } finally {
      setRefreshing(false);
    }
  }, [loadRecords]);

  // Resolves the display patient linked to a handover: ambulance visit (via
  // vrt_visitmgtvisit) > direct ipd_patient lookup > patient resolved through
  // the handover's own ipd_visit link, in that priority order.
  const resolvePatientForRecord = useCallback(
    async (r: HandoverRecord): Promise<{ id: string; name: string; site: AmbSite | null } | null> => {
      const ambId = getLookupId(r, AMB_FIELD);
      if (ambId) {
        try {
          const amb = await Vrt_visitmgtvisitsService.get(ambId, { select: ['vrt_patientenname', 'vrt_patientarname'] });
          const name = amb.data?.vrt_patientenname || amb.data?.vrt_patientarname || ambId;
          return { id: ambId, name, site: 'amh' };
        } catch (e) {
          console.warn('Ambulance patient fetch failed in form:', e);
          return { id: ambId, name: ambId, site: 'amh' };
        }
      }

      const ambAlexId = getLookupId(r, AMB_ALEX_FIELD);
      if (ambAlexId) {
        try {
          const amb = await Vrt_visitmgtvisit_ancsService.get(ambAlexId, { select: ['vrt_patientenname', 'vrt_patientarname'] });
          const name = amb.data?.vrt_patientenname || amb.data?.vrt_patientarname || ambAlexId;
          return { id: ambAlexId, name, site: 'alex' };
        } catch (e) {
          console.warn('Alexandria ambulance patient fetch failed in form:', e);
          return { id: ambAlexId, name: ambAlexId, site: 'alex' };
        }
      }

      const directPatientId = getLookupId(r, 'hc_ipd_patient');
      if (directPatientId) {
        try {
          const patient = await Ipd_patientsService.get(directPatientId, { select: ['ipd_patientname'] });
          return { id: directPatientId, name: patient.data?.ipd_patientname || directPatientId, site: null };
        } catch (e) {
          console.warn('Direct patient fetch failed in form:', e);
          return { id: directPatientId, name: directPatientId, site: null };
        }
      }

      const visitId = getLookupId(r, 'hc_ipd_visit');
      if (!visitId) return null;
      try {
        const visit = await Ipd_visitsService.get(visitId, { select: ['_ipd_patient_value', 'sickleav_patientname'] });
        const pid = visit.data ? getLookupId(visit.data, 'ipd_patient') : '';
        if (!pid) return null;
        let patientName = visit.data?.sickleav_patientname || pid;
        try {
          const patient = await Ipd_patientsService.get(pid, { select: ['ipd_patientname'] });
          patientName = patient.data?.ipd_patientname || patientName;
        } catch (e) {
          console.warn('Visit patient fetch failed in form:', e);
        }
        return { id: pid, name: patientName, site: null };
      } catch (e) {
        console.warn('Visit fetch failed in form:', e);
        return null;
      }
    },
    [],
  );

  // Combines the source web resource's loadDoctorOrders / loadLatestAssignedDoctor /
  // findLatestFollowupId into a single query — they all fetched the exact same
  // "latest hc_doctorfollowuptreatmentplan for this patient/visit/ambulance-visit"
  // record from three separate network round trips.
  const loadPatientContext = useCallback(async (pid: string, visitIdRaw: string, ambIdRaw: string, ambAlexIdRaw: string) => {
    const cleanPatientId = cleanGuid(pid);
    const cleanVisitId = cleanGuid(visitIdRaw);
    const cleanAmbId = cleanGuid(ambIdRaw);
    const cleanAmbAlexId = cleanGuid(ambAlexIdRaw);

    if (!cleanPatientId && !cleanVisitId && !cleanAmbId && !cleanAmbAlexId) {
      setDoctorOrdersVisible(false);
      setAssignedDoctorId(null);
      setLatestFollowupId(null);
      setLatestAssignedDoctor('');
      return;
    }

    let filter: string;
    if (cleanAmbId) filter = `${AMB_VALUE_KEY} eq ${cleanAmbId}`;
    else if (cleanAmbAlexId) filter = `${AMB_ALEX_VALUE_KEY} eq ${cleanAmbAlexId}`;
    else if (cleanVisitId) filter = `_hc_ipd_visit_value eq ${cleanVisitId}`;
    else filter = `_hc_ipd_patient_value eq ${cleanPatientId}`;

    try {
      const res = await Hc_doctorfollowuptreatmentplansService.getAll({
        select: ['hc_doctorfollowuptreatmentplanid', 'hc_diagnosis', 'hc_treatmentplan', '_hc_assigneddoctor_value', 'createdon'],
        filter,
        orderBy: ['createdon desc'],
        top: 1,
      });
      const latest = res.data?.[0];
      setDoctorOrdersVisible(true);
      if (latest) {
        setDoctorOrdersDiagnosis(latest.hc_diagnosis || 'Unspecified');
        setDoctorOrdersTreatment(latest.hc_treatmentplan || 'No orders found.');
        setLatestFollowupId(latest.hc_doctorfollowuptreatmentplanid);
        const doctorId = getLookupId(latest, 'hc_assigneddoctor');
        setAssignedDoctorId(doctorId || null);
        let doctorName = getLookupFormattedValue(latest, 'hc_assigneddoctor');
        if (!doctorName && doctorId) {
          try {
            const u = await SystemusersService.get(doctorId, { select: ['fullname'] });
            doctorName = u.data?.fullname;
          } catch (e) {
            console.warn('Doctor fullname lookup failed:', e);
          }
        }
        setLatestAssignedDoctor(doctorName || 'No assigned doctor');
      } else {
        setDoctorOrdersDiagnosis('');
        setDoctorOrdersTreatment('');
        setLatestFollowupId(null);
        setAssignedDoctorId(null);
        setLatestAssignedDoctor('No assigned doctor');
      }
    } catch (e) {
      console.error('Patient context load error:', e);
    }
  }, []);

  const loadVitals = useCallback(async (handoverId: string) => {
    if (!handoverId) {
      setVitals([]);
      return;
    }
    setLoadingVitals(true);
    try {
      const res = await Hc_vitalsesService.getAll({
        select: [
          'hc_vitalsid',
          'modifiedon',
          'hc_flag',
          'hc_sbpactual', 'hc_sbpmin', 'hc_sbpmax',
          'hc_dbpactual', 'hc_dbpmin', 'hc_dbpmax',
          'hc_hractual', 'hc_hrmin', 'hc_hrmax',
          'hc_rbgactual', 'hc_rbgmin', 'hc_rbgmax',
          'hc_rractual', 'hc_rrmin', 'hc_rrmax',
          'hc_spo2actual', 'hc_spo2min', 'hc_spo2max',
          'hc_tempactual', 'hc_tempmin', 'hc_tempmax',
          'hc_gcseyeactual', 'hc_gcseyemin', 'hc_gcseyemax',
          'hc_gcsmotoractual', 'hc_gcsmotormin', 'hc_gcsmotormax',
          'hc_gcsverbalactual', 'hc_gcsverbalmin', 'hc_gcsverbalmax',
        ],
        filter: `_hc_nursingshifthandover_value eq ${cleanGuid(handoverId)}`,
        orderBy: ['modifiedon asc'],
      });
      if (!res.success) throw new Error(res.error?.message || 'Failed to load vitals.');
      setVitals(res.data || []);
    } catch (e) {
      console.error('Load Vitals Error:', e);
      setVitals([]);
    } finally {
      setLoadingVitals(false);
    }
  }, []);

  const openForm = useCallback(
    async (id?: string) => {
      setFormError(null);
      setFormErrors({});
      setView('edit');
      setRecordId(id ?? null);

      // Reset all form fields (matches the source's blanket input-clear on open).
      setShiftId('');
      setDocumentationDate('');
      setPatientId('');
      setPatientLabel(undefined);
      setAssignedNurseId('');
      setAssignedNurseLabel(undefined);
      setHandoverFromId('');
      setHandoverFromLabel(undefined);
      setLevelOfCare('');
      setLatestAssignedDoctor('');
      setAssignedDoctorId(null);
      setLatestFollowupId(null);
      setDoctorOrdersVisible(false);
      setDoctorOrdersDiagnosis('');
      setDoctorOrdersTreatment('');
      setShiftStartTime('');
      setShiftEndTime('');
      setCvcSite('');
      setCvcDateInserted('');
      setCvcStatus('');
      setSucSite('');
      setSucDateInserted('');
      setSucStatus('');
      setTtSite('');
      setTtDateInserted('');
      setTtStatus('');
      setExtraDeviceName('');
      setExtraDeviceSite('');
      setExtraDeviceDateInserted('');
      setExtraDeviceStatus('');
      setIntake('');
      setOutput('');
      setPainScore('');
      setNotes('');
      setPlan('');
      setSignature('');
      setAmbulanceSite(null);
      setHandoverVisitId('');
      setVitals([]);
      setPendingVitals({});
      setExpandedLimitIds(new Set());
      setVitalsFilterFlagged(false);

      if (!id) return;

      setFormLoading(true);
      try {
        const res = await Hc_nursingshifthandoversService.get(id, {
          select: [
            'hc_nursingshifthandoverid', 'hc_shiftid', 'hc_documentationdate', 'hc_shiststarttime', 'hc_shiftendtime',
            'hc_levelofcare', 'hc_notes', 'hc_plan', 'hc_intake', 'hc_output', 'hc_painscore',
            'hc_cvc_site', 'hc_cvc_dateinserted', 'hc_cvc_status',
            'hc_suc_site', 'hc_suc_dateinserted', 'hc_suc_status',
            'hc_tt_site', 'hc_tt_dateinserted', 'hc_tt_status',
            'hc_extradevicename', 'hc_extradevicesite', 'hc_extradevicedateinserted', 'hc_extradevicestatus',
            'hc_signature',
            '_hc_assignednurse_value', '_hc_handoverfrom_value', '_hc_ipd_patient_value', '_hc_ipd_visit_value',
            '_hc_ambulancevisit_value', '_hc_ambulancevisit_alex_value',
          ],
        });
        if (!res.success || !res.data) throw new Error(res.error?.message || 'Failed to load handover.');
        const r = res.data;

        setShiftId(r.hc_shiftid || '');
        setDocumentationDate(r.hc_documentationdate ? r.hc_documentationdate.split('T')[0] : '');
        setShiftStartTime(toDateTimeLocalInput(r.hc_shiststarttime));
        setShiftEndTime(toDateTimeLocalInput(r.hc_shiftendtime));
        setCvcSite(r.hc_cvc_site || '');
        setCvcDateInserted(toDateTimeLocalInput(r.hc_cvc_dateinserted));
        setCvcStatus(r.hc_cvc_status || '');
        setSucSite(r.hc_suc_site || '');
        setSucDateInserted(toDateTimeLocalInput(r.hc_suc_dateinserted));
        setSucStatus(r.hc_suc_status || '');
        setTtSite(r.hc_tt_site || '');
        setTtDateInserted(toDateTimeLocalInput(r.hc_tt_dateinserted));
        setTtStatus(r.hc_tt_status || '');
        setExtraDeviceName(r.hc_extradevicename || '');
        setExtraDeviceSite(r.hc_extradevicesite || '');
        setExtraDeviceDateInserted(toDateTimeLocalInput(r.hc_extradevicedateinserted));
        setExtraDeviceStatus(r.hc_extradevicestatus || '');
        setIntake(r.hc_intake || '');
        setOutput(r.hc_output || '');
        setPainScore(r.hc_painscore || '');
        setNotes(r.hc_notes || '');
        setPlan(r.hc_plan || '');
        setSignature(r.hc_signature || '');
        if (r.hc_levelofcare !== undefined && r.hc_levelofcare !== null) setLevelOfCare(String(r.hc_levelofcare));

        const nurseId = getLookupId(r, 'hc_assignednurse');
        const nurseNameFormatted = getLookupFormattedValue(r, 'hc_assignednurse');
        const fromId = getLookupId(r, 'hc_handoverfrom');
        const fromNameFormatted = getLookupFormattedValue(r, 'hc_handoverfrom');

        const rawVisitId = getLookupId(r, 'hc_ipd_visit');
        const rawAmbId = getLookupId(r, AMB_FIELD);
        const rawAmbAlexId = getLookupId(r, AMB_ALEX_FIELD);
        setHandoverVisitId(rawVisitId);

        // These three lookups all only need `r` (not each other's results), so
        // they're resolved concurrently instead of one after another.
        const [nurseName, fromName, patientInfo] = await Promise.all([
          nurseId && !nurseNameFormatted ? resolveNurseName(nurseId) : Promise.resolve(nurseNameFormatted),
          fromId && !fromNameFormatted ? resolveNurseName(fromId) : Promise.resolve(fromNameFormatted),
          resolvePatientForRecord(r),
        ]);
        setAssignedNurseId(nurseId);
        setAssignedNurseLabel(nurseName || undefined);
        setHandoverFromId(fromId);
        setHandoverFromLabel(fromName || undefined);
        if (patientInfo) {
          setPatientId(patientInfo.id);
          setPatientLabel(patientInfo.name);
          setAmbulanceSite(patientInfo.site);
        }

        await Promise.all([loadPatientContext(patientInfo?.id || '', rawVisitId, rawAmbId, rawAmbAlexId), loadVitals(id)]);
      } catch (e) {
        console.error('Open Form Error:', e);
        setFormError(e instanceof Error ? e.message : String(e));
      } finally {
        setFormLoading(false);
      }
    },
    [resolveNurseName, resolvePatientForRecord, loadPatientContext, loadVitals],
  );

  const updateVital = useCallback((id: string, field: string, value: string) => {
    setPendingVitals((prev) => ({ ...prev, [id]: { ...prev[id], [field]: value } }));
  }, []);

  const toggleLimitEditor = useCallback((id: string) => {
    setExpandedLimitIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const saveAllVitals = useCallback(async (pending: Record<string, Record<string, string>>): Promise<string[]> => {
    const failures: string[] = [];
    for (const [id, fields] of Object.entries(pending)) {
      try {
        const numericFields: Record<string, number | string> = {};
        for (const [key, val] of Object.entries(fields)) {
          const n = parseFloat(val);
          numericFields[key] = isNaN(n) ? val : n;
        }
        const result = await Hc_vitalsesService.update(id, numericFields as Partial<Hc_vitalsesModel.Hc_vitalsesBase>);
        if (!result.success) {
          console.error('Batch Vital Update Error:', result.error);
          failures.push(result.error?.message || id);
        }
      } catch (e) {
        console.error('Batch Vital Update Error:', e);
        failures.push(e instanceof Error ? e.message : String(e));
      }
    }
    if (Object.keys(pending).length > 0) invalidate('vitals');
    return failures;
  }, []);

  const saveRecord = useCallback(async () => {
    if (saving) return;

    const errors: typeof formErrors = {};
    if (!assignedNurseId) errors.assignedNurseId = 'Assigned Nurse missing.';
    if (!shiftStartTime) errors.shiftStartTime = 'Shift Start missing.';
    if (!notes) errors.notes = 'Observation Notes missing.';
    if (!levelOfCare) errors.levelOfCare = 'Level of Care missing.';
    if (!ambulanceSite && !patientId) errors.patientId = 'Patient Registry selection missing.';
    if (shiftEndTime && shiftStartTime && new Date(shiftEndTime).getTime() <= new Date(shiftStartTime).getTime()) {
      errors.shiftEndTime = 'Shift End must be after Shift Start.';
    }
    if (painScore) {
      const n = Number(painScore);
      if (isNaN(n) || n < 0 || n > 10) errors.painScore = 'Pain Score must be between 0 and 10.';
    }
    if (intake) {
      const n = Number(intake);
      if (isNaN(n) || n < 0) errors.intake = 'Total Intake must be a non-negative number.';
    }
    if (output) {
      const n = Number(output);
      if (isNaN(n) || n < 0) errors.output = 'Total Output must be a non-negative number.';
    }
    setFormErrors(errors);
    if (Object.keys(errors).length > 0) {
      showToast('Please fix the highlighted fields.', 'error');
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      const payload: Partial<Hc_nursingshifthandoversModel.Hc_nursingshifthandoversBase> = {
        hc_shiststarttime: new Date(shiftStartTime).toISOString(),
        hc_notes: notes.trim(),
        hc_levelofcare: parseInt(levelOfCare, 10) as Hc_nursingshifthandoversModel.Hc_nursingshifthandovershc_levelofcare,
      };
      if (documentationDate) payload.hc_documentationdate = documentationDate;
      if (shiftEndTime) payload.hc_shiftendtime = new Date(shiftEndTime).toISOString();
      if (cvcSite) payload.hc_cvc_site = cvcSite.trim();
      if (cvcDateInserted) payload.hc_cvc_dateinserted = new Date(cvcDateInserted).toISOString();
      if (cvcStatus) payload.hc_cvc_status = cvcStatus.trim();
      if (sucSite) payload.hc_suc_site = sucSite.trim();
      if (sucDateInserted) payload.hc_suc_dateinserted = new Date(sucDateInserted).toISOString();
      if (sucStatus) payload.hc_suc_status = sucStatus.trim();
      if (ttSite) payload.hc_tt_site = ttSite.trim();
      if (ttDateInserted) payload.hc_tt_dateinserted = new Date(ttDateInserted).toISOString();
      if (ttStatus) payload.hc_tt_status = ttStatus.trim();
      if (extraDeviceName) payload.hc_extradevicename = extraDeviceName.trim();
      if (extraDeviceSite) payload.hc_extradevicesite = extraDeviceSite.trim();
      // Treated consistently with the other three invasive-line date/time fields
      // above (converted to a full ISO string) — the source sent this one as a
      // raw, unconverted <input type="datetime-local"> string instead, which
      // looked like an oversight rather than intentional differing behavior.
      if (extraDeviceDateInserted) payload.hc_extradevicedateinserted = new Date(extraDeviceDateInserted).toISOString();
      if (extraDeviceStatus) payload.hc_extradevicestatus = extraDeviceStatus.trim();
      if (intake) payload.hc_intake = intake.trim();
      if (output) payload.hc_output = output.trim();
      if (painScore) payload.hc_painscore = painScore.trim();
      if (plan) payload.hc_plan = plan.trim();

      payload['hc_AssignedNurse@odata.bind'] = `/systemusers(${assignedNurseId})`;
      if (handoverFromId) payload['hc_HandoverFrom@odata.bind'] = `/systemusers(${handoverFromId})`;
      if (!isAmbulanceRecord && patientId) payload['hc_ipd_Patient@odata.bind'] = `/ipd_patients(${patientId})`;

      let id = recordId;
      if (id) {
        const result = await Hc_nursingshifthandoversService.update(id, payload);
        if (!result.success) throw new Error(result.error?.message || 'Save failed.');
      } else {
        const result = await Hc_nursingshifthandoversService.create(
          payload as Omit<Hc_nursingshifthandoversModel.Hc_nursingshifthandoversBase, 'hc_nursingshifthandoverid'>,
        );
        if (!result.success) throw new Error(result.error?.message || 'Save failed.');
        id = result.data?.hc_nursingshifthandoverid || null;
        if (id) {
          setRecordId(id);
          try {
            const fresh = await Hc_nursingshifthandoversService.get(id, { select: ['hc_shiftid'] });
            if (fresh.data?.hc_shiftid) setShiftId(fresh.data.hc_shiftid);
          } catch (e) {
            console.warn('Shift id refresh failed:', e);
          }
        }
      }

      invalidate('nursingshifthandovers');

      const vitalsFailures = await saveAllVitals(pendingVitals);
      setPendingVitals({});

      if (vitalsFailures.length > 0) {
        showToast(`Handover saved, but ${vitalsFailures.length} vitals update(s) failed: ${vitalsFailures.join('; ')}`, 'error');
      }

      setView('list');
      await loadRecords();
    } catch (e) {
      console.error('Clinical Sync Failure:', e);
      setFormError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }, [
    saving, assignedNurseId, shiftStartTime, notes, levelOfCare, documentationDate, shiftEndTime,
    cvcSite, cvcDateInserted, cvcStatus, sucSite, sucDateInserted, sucStatus,
    ttSite, ttDateInserted, ttStatus, extraDeviceName, extraDeviceSite, extraDeviceDateInserted, extraDeviceStatus,
    intake, output, painScore, plan, handoverFromId, isAmbulanceRecord, ambulanceSite, patientId, recordId,
    pendingVitals, saveAllVitals, loadRecords, showToast,
  ]);

  const openAlertModal = useCallback(() => {
    if (!patientId) {
      showToast('Please select a patient first.', 'error');
      return;
    }
    setAlertType('122990001');
    setAlertMessage('');
    setAlertOpen(true);
  }, [patientId, showToast]);

  const closeAlertModal = useCallback(() => {
    setAlertOpen(false);
  }, []);
  useOverlayDismiss(alertOpen, closeAlertModal);

  useEffect(() => {
    if (alertOpen) {
      const t = setTimeout(() => alertMessageRef.current?.focus(), 50);
      return () => clearTimeout(t);
    }
  }, [alertOpen]);

  const createManualAlert = useCallback(async () => {
    const message = alertMessage.trim();
    if (!message) {
      showToast('Please enter an alert message.', 'error');
      return;
    }
    if (!recordId) {
      showToast('Please save the shift first before sending a manual alert.', 'error');
      return;
    }

    setSendingAlert(true);
    try {
      const directPatientId = isAmbulanceRecord ? '' : patientId;
      const ambId = isAmbulanceRecord ? patientId : '';
      if (!directPatientId && !ambId) throw new Error('This shift is not linked to a patient.');
      if (!handoverVisitId && !ambId) throw new Error('This shift is not linked to a visit.');

      const payload: Partial<Hc_alertsesModel.Hc_alertsesBase> = {
        hc_message: `[Shift: ${shiftId || '---'}] ${message}`,
        hc_alerttype: parseInt(alertType, 10) as Hc_alertsesModel.Hc_alertseshc_alerttype,
        hc_alertstatus: 122990000 as Hc_alertsesModel.Hc_alertseshc_alertstatus,
        'hc_NursingShiftHandover@odata.bind': `/hc_nursingshifthandovers(${recordId})`,
      };
      if (directPatientId) payload['hc_ipd_Patient@odata.bind'] = `/ipd_patients(${directPatientId})`;
      if (handoverVisitId) payload['hc_ipd_Visit@odata.bind'] = `/ipd_visits(${handoverVisitId})`;
      // hc_alertses only carries a Cairo/AMH ambulance-visit lookup (no Alexandria
      // equivalent), so only bind it for that site — an Alexandria alert is still created
      // and linked to the handover, just without a direct ambulance-visit bind.
      if (ambulanceSite === 'amh' && ambId) payload['hc_AmbulanceVisit@odata.bind'] = `/vrt_visitmgtvisits(${ambId})`;
      if (latestFollowupId) payload['hc_DoctorFollowupTreatmentPlan@odata.bind'] = `/hc_doctorfollowuptreatmentplans(${latestFollowupId})`;

      const result = await Hc_alertsesService.create(payload as Omit<Hc_alertsesModel.Hc_alertsesBase, 'hc_alertsid'>);
      if (!result.success) throw new Error(result.error?.message || 'Failed to send alert.');
      invalidate('alerts');

      closeAlertModal();
      showToast('Alert Sent Successfully! The clinical team has been notified.', 'success');
    } catch (e) {
      console.error('Alert Error:', e);
      showToast('Failed to send alert: ' + (e instanceof Error ? e.message : String(e)), 'error');
    } finally {
      setSendingAlert(false);
    }
  }, [
    alertMessage, recordId, isAmbulanceRecord, ambulanceSite, patientId, handoverVisitId, shiftId, alertType,
    latestFollowupId, closeAlertModal, showToast,
  ]);

  const filteredRecords = useMemo(() => {
    const result = assignedVisitIds ? records.filter((r) => matchesAssignedVisit(r as unknown as Record<string, unknown>, assignedVisitIds)) : records;
    if (!search.trim()) return result;
    const term = search.trim().toUpperCase();
    return result.filter((r) => {
      const nurse = getLookupFormattedValue(r, 'hc_assignednurse') || '';
      const patient = patientNames.get(r.hc_nursingshifthandoverid) || '';
      const care =
        r.hc_levelofcare !== undefined && r.hc_levelofcare !== null
          ? Hc_nursingshifthandoversModel.Hc_nursingshifthandovershc_levelofcare[r.hc_levelofcare] || ''
          : '';
      const start = r.hc_shiststarttime ? new Date(r.hc_shiststarttime).toLocaleString() : '';
      return `${r.hc_shiftid || ''} ${nurse} ${patient} ${care} ${start}`.toUpperCase().includes(term);
    });
  }, [records, patientNames, search, assignedVisitIds]);

  const recordsPage = usePagination(filteredRecords, 15, search);

  const resultCountText = loadingList
    ? 'Loading handovers…'
    : listError
      ? 'Load failed'
      : `${filteredRecords.length} handover${filteredRecords.length !== 1 ? 's' : ''} shown`;

  const isExistingRecord = !!recordId;
  const isSigned = !!signature.trim();
  const isDoctorMode = !!assignedDoctorId && !!currentUserId && assignedDoctorId === currentUserId;

  const visibleVitals = useMemo(() => {
    if (!vitalsFilterFlagged) return vitals;
    return vitals.filter((v) => v.hc_flag === true);
  }, [vitals, vitalsFilterFlagged]);

  return (
    <div className="nhp">
      {view === 'list' ? (
        <div>
          <header className="header">
            <div className="header-title">
              <h1>
                <i className="fa-solid fa-hospital" style={{ color: '#fff' }} /> Nursing Shift Handover
              </h1>
              <p>Clinical coordination &amp; continuity of care</p>
            </div>
            <div className="search-wrapper">
              <input
                type="text"
                className="search-input"
                placeholder="Search by patient or shift ID..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <i className="fa-solid fa-magnifying-glass search-icon search-icon--on-dark" />
            </div>
            <div className="header-actions">
              <button
                className="btn"
                style={{ background: 'rgba(255,255,255,0.2)', border: '1px solid rgba(255,255,255,0.3)', color: 'white' }}
                onClick={refreshRecords}
                disabled={refreshing}
              >
                <i className={`fa-solid ${refreshing ? 'fa-rotate fa-spin' : 'fa-rotate'}`} /> {refreshing ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>
          </header>

          <div className="content-card">
            <div className="content-card-toolbar">
              <div className="result-count">{resultCountText}</div>
            </div>
            <div className="table-container">
              <table className="records-table">
                <thead>
                  <tr>
                    <th>Shift ID</th>
                    <th>Care Team</th>
                    <th>Patient</th>
                    <th>Level of Care</th>
                    <th>Timeline</th>
                  </tr>
                </thead>
                <tbody>
                  {loadingList ? (
                    <SkeletonRows colSpan={5} rows={5} />
                  ) : listError ? (
                    <tr>
                      <td colSpan={5} style={{ color: 'var(--alert-red)', textAlign: 'center', padding: 40 }}>
                        Critical Sync Error: {listError}
                      </td>
                    </tr>
                  ) : filteredRecords.length === 0 ? (
                    <tr>
                      <td colSpan={5} style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>
                        <div className="table-empty-icon">
                          <i className="fa-solid fa-clipboard-user" />
                        </div>
                        <div>No handovers found.</div>
                      </td>
                    </tr>
                  ) : (
                    recordsPage.pageItems.map((r) => {
                      const pk = r.hc_nursingshifthandoverid;
                      const nurse = getLookupFormattedValue(r, 'hc_assignednurse') || '---';
                      const patient = patientNames.get(pk) || 'Not Set';
                      const care =
                        r.hc_levelofcare !== undefined && r.hc_levelofcare !== null
                          ? Hc_nursingshifthandoversModel.Hc_nursingshifthandovershc_levelofcare[r.hc_levelofcare] || '---'
                          : '---';
                      const start = r.hc_shiststarttime
                        ? new Date(r.hc_shiststarttime).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })
                        : '---';
                      const end = r.hc_shiftendtime
                        ? new Date(r.hc_shiftendtime).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })
                        : '---';
                      return (
                        <tr key={pk} onClick={() => openForm(pk)}>
                          <td data-label="Shift ID" style={{ fontFamily: 'monospace', fontWeight: 600 }}>
                            {r.hc_shiftid || '---'}
                          </td>
                          <td data-label="Care Team" className="wrap-cell" style={{ fontSize: 13 }}>
                            <span className="badge badge-id">
                              <i className="fa-solid fa-user-nurse" /> {nurse}
                            </span>
                          </td>
                          <td data-label="Patient" className="wrap-cell">
                            <span className="badge badge-patient">
                              <i className="fa-solid fa-hospital-user" /> {patient}
                            </span>
                          </td>
                          <td data-label="Level of Care">
                            <span className="badge badge-care">
                              <i className="fa-solid fa-heart-pulse" /> {care}
                            </span>
                          </td>
                          <td data-label="Timeline" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            {start} → {end}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            {!loadingList && !listError && (
              <Pagination
                page={recordsPage.page}
                pageCount={recordsPage.pageCount}
                onPageChange={recordsPage.setPage}
                rangeStart={recordsPage.rangeStart}
                rangeEnd={recordsPage.rangeEnd}
                total={recordsPage.total}
                unit="handover"
              />
            )}
          </div>
        </div>
      ) : (
        <div>
          <button type="button" className="btn btn-secondary" style={{ marginBottom: 20 }} onClick={() => setView('list')}>
            <i className="fa-solid fa-arrow-left" /> Back to Portal
          </button>
          <header className="header">
            <div className="header-title">
              <h1>
                <i className="fa-solid fa-file-medical" style={{ color: '#fff' }} /> {recordId ? `Shift: ${shiftId || 'H-000'}` : 'New Handover'}
              </h1>
              <p>{formLoading ? 'Loading handover…' : 'Clinical Documentation & Transition'}</p>
            </div>
            <div className="header-actions">
              {canCreateAlert && (
                <button className="btn btn-alert-trigger" onClick={openAlertModal} disabled={!recordId}>
                  <i className="fa-solid fa-triangle-exclamation" /> Initiate Alert
                </button>
              )}
            </div>
          </header>

          {formLoading ? (
            <div className="content-card" style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)' }}>
              Loading handover…
            </div>
          ) : (
            <>
              {doctorOrdersVisible && (
                <div className="doctor-orders">
                  <h4>
                    <i className="fa-solid fa-user-doctor" /> Active Medical Orders / Clinical Decision
                  </h4>
                  <div style={{ lineHeight: 1.6 }}>
                    {doctorOrdersDiagnosis || doctorOrdersTreatment ? (
                      <>
                        <strong>Diagnosis:</strong> {doctorOrdersDiagnosis || 'Unspecified'}
                        <br />
                        <strong>Orders:</strong> {doctorOrdersTreatment || 'No orders found.'}
                      </>
                    ) : (
                      'No recent treatment plan for this patient.'
                    )}
                  </div>
                  {isDoctorMode && (
                    <div style={{ marginTop: 12, fontWeight: 700, color: '#7c3aed' }}>⚡ Doctor Mode Active: Range limits unlocked.</div>
                  )}
                </div>
              )}

              <div className="form-container">
                <div className="form-section-card">
                  <div className="form-section-header">
                    <i className="fa-solid fa-id-card" /> Shift Identification
                  </div>
                  <div className="form-section-fields">
                    <div className="field">
                      <label>Shift Reference ID</label>
                      <input type="text" readOnly value={shiftId} style={{ background: 'var(--gold-50)', fontFamily: 'monospace' }} />
                    </div>
                    <div className="field">
                      <label>Documentation Date</label>
                      <DateTimeField
                        mode="date"
                        value={documentationDate}
                        onChange={setDocumentationDate}
                        disabled={isSigned}
                      />
                    </div>
                    <div className="field">
                      <label>
                        Patient Registry {!isExistingRecord && <span className="required-mark">*</span>}
                      </label>
                      <SearchableSelect
                        value={patientId}
                        onChange={(v) => {
                          setPatientId(v);
                          setPatientLabel(undefined);
                          setAmbulanceSite(null);
                          setFormErrors((er) => ({ ...er, patientId: undefined }));
                          loadPatientContext(v, '', '', '');
                        }}
                        options={defaultPatientOptions}
                        selectedLabel={patientLabel}
                        placeholder="-- Choose Patient --"
                        searchPlaceholder="Search patient..."
                        disabled={isExistingRecord}
                        onSearch={searchPatients}
                        invalid={!!formErrors.patientId}
                      />
                      {formErrors.patientId && (
                        <div className="field-error-text">
                          <i className="fa-solid fa-circle-exclamation" />
                          {formErrors.patientId}
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                <div className="form-section-card">
                  <div className="form-section-header">
                    <i className="fa-solid fa-user-nurse" /> Care Team
                  </div>
                  <div className="form-section-fields">
                    <div className="field">
                      <label>
                        Assigned Nurse {!isExistingRecord && <span className="required-mark">*</span>}
                      </label>
                      <SearchableSelect
                        value={assignedNurseId}
                        onChange={(v, opt) => {
                          setAssignedNurseId(v);
                          setAssignedNurseLabel(opt?.text);
                          setFormErrors((er) => ({ ...er, assignedNurseId: undefined }));
                        }}
                        options={nurseOptions}
                        selectedLabel={assignedNurseLabel}
                        placeholder="-- Select Nurse --"
                        searchPlaceholder="Search by name or email..."
                        disabled={isExistingRecord}
                        onSearch={searchNurses}
                        invalid={!!formErrors.assignedNurseId}
                      />
                      {formErrors.assignedNurseId && (
                        <div className="field-error-text">
                          <i className="fa-solid fa-circle-exclamation" />
                          {formErrors.assignedNurseId}
                        </div>
                      )}
                    </div>
                    <div className="field">
                      <label>Handover From</label>
                      <SearchableSelect
                        value={handoverFromId}
                        onChange={(v, opt) => {
                          setHandoverFromId(v);
                          setHandoverFromLabel(opt?.text);
                        }}
                        options={nurseOptions}
                        selectedLabel={handoverFromLabel}
                        placeholder="-- Select Nurse --"
                        searchPlaceholder="Search by name or email..."
                        onSearch={searchNurses}
                      />
                    </div>
                    <div className="field">
                      <label>
                        Level of Care {!isExistingRecord && <span className="required-mark">*</span>}
                      </label>
                      <SearchableSelect
                        value={levelOfCare}
                        onChange={(v) => {
                          setLevelOfCare(v);
                          setFormErrors((er) => ({ ...er, levelOfCare: undefined }));
                        }}
                        options={LEVEL_OF_CARE_OPTIONS}
                        placeholder="-- Select Level --"
                        searchable={false}
                        disabled={isExistingRecord}
                        invalid={!!formErrors.levelOfCare}
                      />
                      {formErrors.levelOfCare && (
                        <div className="field-error-text">
                          <i className="fa-solid fa-circle-exclamation" />
                          {formErrors.levelOfCare}
                        </div>
                      )}
                    </div>
                    <div className="field span-3">
                      <label>Latest Assigned Doctor</label>
                      <input
                        type="text"
                        readOnly
                        value={latestAssignedDoctor}
                        placeholder="No assigned doctor"
                        style={{ background: 'var(--gold-50)', fontWeight: 500 }}
                      />
                    </div>
                  </div>
                </div>

                <div className="form-section-card">
                  <div className="form-section-header">
                    <i className="fa-solid fa-timeline" /> Operational Timeline
                  </div>
                  <div className="form-section-fields">
                    <div className="field">
                      <label>
                        Shift Start {!isExistingRecord && <span className="required-mark">*</span>}
                      </label>
                      <DateTimeField
                        mode="datetime"
                        invalid={!!formErrors.shiftStartTime}
                        value={shiftStartTime}
                        onChange={(v) => {
                          setShiftStartTime(v);
                          setFormErrors((er) => ({ ...er, shiftStartTime: undefined, shiftEndTime: undefined }));
                        }}
                        disabled={isExistingRecord}
                      />
                      {formErrors.shiftStartTime && (
                        <div className="field-error-text">
                          <i className="fa-solid fa-circle-exclamation" />
                          {formErrors.shiftStartTime}
                        </div>
                      )}
                    </div>
                    <div className="field">
                      <label>Shift End</label>
                      <DateTimeField
                        mode="datetime"
                        invalid={!!formErrors.shiftEndTime}
                        value={shiftEndTime}
                        min={shiftStartTime || undefined}
                        onChange={(v) => {
                          setShiftEndTime(v);
                          setFormErrors((er) => ({ ...er, shiftEndTime: undefined }));
                        }}
                        disabled={isSigned}
                      />
                      {formErrors.shiftEndTime && (
                        <div className="field-error-text">
                          <i className="fa-solid fa-circle-exclamation" />
                          {formErrors.shiftEndTime}
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                <div className="form-section-card">
                  <div className="form-section-header">
                    <i className="fa-solid fa-kit-medical" /> Clinical Access &amp; Invasive Lines
                  </div>
                  <div className="form-section-fields">
                    <div className="clinical-access-group">
                      <h5>IV Site / Access</h5>
                      <div className="field">
                        <label>IV Site</label>
                        <input type="text" value={cvcSite} onChange={(e) => setCvcSite(e.target.value)} />
                      </div>
                      <div className="field">
                        <label>IV Date &amp; Time</label>
                        <DateTimeField mode="datetime" value={cvcDateInserted} onChange={setCvcDateInserted} />
                      </div>
                      <div className="field">
                        <label>IV Status</label>
                        <input type="text" value={cvcStatus} onChange={(e) => setCvcStatus(e.target.value)} />
                      </div>
                    </div>
                    <div className="clinical-access-group">
                      <h5>SUC Site / Access</h5>
                      <div className="field">
                        <label>SUC Site</label>
                        <input type="text" value={sucSite} onChange={(e) => setSucSite(e.target.value)} />
                      </div>
                      <div className="field">
                        <label>SUC Date &amp; Time</label>
                        <DateTimeField mode="datetime" value={sucDateInserted} onChange={setSucDateInserted} />
                      </div>
                      <div className="field">
                        <label>SUC Status</label>
                        <input type="text" value={sucStatus} onChange={(e) => setSucStatus(e.target.value)} />
                      </div>
                    </div>
                    <div className="clinical-access-group">
                      <h5>TT Site / Access</h5>
                      <div className="field">
                        <label>TT Site</label>
                        <input type="text" value={ttSite} onChange={(e) => setTtSite(e.target.value)} />
                      </div>
                      <div className="field">
                        <label>TT Date &amp; Time</label>
                        <DateTimeField mode="datetime" value={ttDateInserted} onChange={setTtDateInserted} />
                      </div>
                      <div className="field">
                        <label>TT Status</label>
                        <input type="text" value={ttStatus} onChange={(e) => setTtStatus(e.target.value)} />
                      </div>
                    </div>
                    <div className="clinical-access-group span-3">
                      <h5>Extra Device</h5>
                      <div className="extra-device-grid">
                        <div className="field">
                          <label>Device Name</label>
                          <input type="text" value={extraDeviceName} onChange={(e) => setExtraDeviceName(e.target.value)} />
                        </div>
                        <div className="field">
                          <label>Device Site</label>
                          <input type="text" value={extraDeviceSite} onChange={(e) => setExtraDeviceSite(e.target.value)} />
                        </div>
                        <div className="field">
                          <label>Date &amp; Time</label>
                          <DateTimeField mode="datetime" value={extraDeviceDateInserted} onChange={setExtraDeviceDateInserted} />
                        </div>
                        <div className="field">
                          <label>Status</label>
                          <input type="text" value={extraDeviceStatus} onChange={(e) => setExtraDeviceStatus(e.target.value)} />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="form-section-card">
                  <div className="form-section-header">
                    <i className="fa-solid fa-notes-medical" /> Clinical Data
                  </div>
                  <div className="form-section-fields">
                    <div className="field">
                      <label>Total Intake (ml)</label>
                      <input
                        type="text"
                        className={formErrors.intake ? 'field-invalid' : undefined}
                        value={intake}
                        onChange={(e) => {
                          setIntake(e.target.value);
                          setFormErrors((er) => ({ ...er, intake: undefined }));
                        }}
                      />
                      {formErrors.intake && (
                        <div className="field-error-text">
                          <i className="fa-solid fa-circle-exclamation" />
                          {formErrors.intake}
                        </div>
                      )}
                    </div>
                    <div className="field">
                      <label>Total Output (ml)</label>
                      <input
                        type="text"
                        className={formErrors.output ? 'field-invalid' : undefined}
                        value={output}
                        onChange={(e) => {
                          setOutput(e.target.value);
                          setFormErrors((er) => ({ ...er, output: undefined }));
                        }}
                      />
                      {formErrors.output && (
                        <div className="field-error-text">
                          <i className="fa-solid fa-circle-exclamation" />
                          {formErrors.output}
                        </div>
                      )}
                    </div>
                    <div className="field">
                      <label>Pain Score (0-10)</label>
                      <input
                        type="number"
                        min={0}
                        max={10}
                        className={formErrors.painScore ? 'field-invalid' : undefined}
                        value={painScore}
                        onChange={(e) => {
                          setPainScore(e.target.value);
                          setFormErrors((er) => ({ ...er, painScore: undefined }));
                        }}
                      />
                      {formErrors.painScore && (
                        <div className="field-error-text">
                          <i className="fa-solid fa-circle-exclamation" />
                          {formErrors.painScore}
                        </div>
                      )}
                    </div>
                    <div className="field span-3">
                      <label>
                        Observation Notes <span className="required-mark">*</span>
                      </label>
                      <textarea
                        rows={3}
                        className={formErrors.notes ? 'field-invalid' : undefined}
                        placeholder="General shift observations..."
                        value={notes}
                        onChange={(e) => {
                          setNotes(e.target.value);
                          setFormErrors((er) => ({ ...er, notes: undefined }));
                        }}
                      />
                      {formErrors.notes && (
                        <div className="field-error-text">
                          <i className="fa-solid fa-circle-exclamation" />
                          {formErrors.notes}
                        </div>
                      )}
                    </div>
                    <div className="field span-3">
                      <label>Clinical Care Plan</label>
                      <textarea rows={3} placeholder="Care plan for next shift..." value={plan} onChange={(e) => setPlan(e.target.value)} />
                    </div>
                  </div>
                </div>

                <div className="form-section-card">
                  <div className="form-section-header">
                    <i className="fa-solid fa-chart-line" /> Live Vitals Monitoring
                    <span style={{ fontSize: 11, fontWeight: 'normal', color: 'var(--text-muted)', marginLeft: 8 }}>
                      (Real-time Dataverse Sync)
                    </span>
                  </div>
                  <div className="table-container">
                    <table className="vitals-table">
                      <thead>
                        <tr>
                          <th>Time</th>
                          {VITAL_FIELDS.map((f) => (
                            <th key={f.field}>{f.label}</th>
                          ))}
                          <th>
                            FLAG{' '}
                            <i
                              className="fa-solid fa-filter"
                              role="button"
                              tabIndex={0}
                              aria-pressed={vitalsFilterFlagged}
                              aria-label={vitalsFilterFlagged ? 'Show All Vitals' : 'Filter Flagged Only'}
                              style={{
                                cursor: 'pointer',
                                marginLeft: 4,
                                fontSize: 10,
                                color: vitalsFilterFlagged ? 'var(--alert-red)' : 'var(--text-muted)',
                              }}
                              onClick={() => setVitalsFilterFlagged((v) => !v)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  setVitalsFilterFlagged((v) => !v);
                                }
                              }}
                              title={vitalsFilterFlagged ? 'Show All Vitals' : 'Filter Flagged Only'}
                            />
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {loadingVitals ? (
                          <SkeletonRows colSpan={12} rows={3} />
                        ) : !recordId ? (
                          <tr>
                            <td colSpan={12} style={{ padding: 24, textAlign: 'center' }}>
                              Save shift to start monitoring.
                            </td>
                          </tr>
                        ) : visibleVitals.length === 0 ? (
                          <tr>
                            <td colSpan={12} style={{ padding: 24, color: 'var(--text-muted)', textAlign: 'center' }}>
                              {vitalsFilterFlagged ? 'No flagged vital entries found.' : 'No vital entries found for this shift.'}
                            </td>
                          </tr>
                        ) : (
                          visibleVitals.map((v) => {
                            const pending = pendingVitals[v.hc_vitalsid] || {};
                            const vr = v as unknown as Record<string, unknown>;
                            const getVal = (field: string): string => {
                              if (pending[field] !== undefined) return pending[field];
                              const raw = vr[field];
                              return raw === undefined || raw === null ? '' : String(raw);
                            };
                            const isAlertField = (field: string, minField: string, maxField: string): boolean => {
                              const val = parseFloat(getVal(field));
                              if (isNaN(val)) return false;
                              const customMin = parseFloat(pending[minField] ?? String(vr[minField] ?? ''));
                              const customMax = parseFloat(pending[maxField] ?? String(vr[maxField] ?? ''));
                              if (!isNaN(customMin) || !isNaN(customMax)) {
                                return (!isNaN(customMin) && val < customMin) || (!isNaN(customMax) && val > customMax);
                              }
                              const std = VITAL_LIMITS[field];
                              return std ? val < std.min || val > std.max : false;
                            };
                            const time = v.modifiedon
                              ? new Date(v.modifiedon).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                              : '---';
                            const flagged = v.hc_flag === true;
                            const expanded = expandedLimitIds.has(v.hc_vitalsid);
                            return (
                              <Fragment key={v.hc_vitalsid}>
                                <tr>
                                  <td style={{ color: 'var(--text-muted)', fontWeight: 500, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                    <span>{time}</span>
                                    {isDoctorMode && (
                                      <i
                                        className="fa-solid fa-gear"
                                        role="button"
                                        tabIndex={0}
                                        aria-label="Edit Alarm Limits"
                                        aria-expanded={expanded}
                                        style={{ cursor: 'pointer', marginLeft: 6, color: 'var(--text-muted)' }}
                                        onClick={() => toggleLimitEditor(v.hc_vitalsid)}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter' || e.key === ' ') {
                                            e.preventDefault();
                                            toggleLimitEditor(v.hc_vitalsid);
                                          }
                                        }}
                                        title="Edit Alarm Limits"
                                      />
                                    )}
                                  </td>
                                  {VITAL_FIELDS.map(({ field, minField, maxField }) => (
                                    <td key={field}>
                                      <input
                                        type="text"
                                        inputMode="decimal"
                                        className={isAlertField(field, minField, maxField) ? 'alert-input' : ''}
                                        value={getVal(field)}
                                        onChange={(e) => updateVital(v.hc_vitalsid, field, e.target.value)}
                                      />
                                    </td>
                                  ))}
                                  <td>
                                    <span className={`badge ${flagged ? 'badge-alert' : 'badge-id'}`}>
                                      <i className={`fa-solid ${flagged ? 'fa-triangle-exclamation' : 'fa-circle-check'}`} /> {flagged ? 'Yes' : 'No'}
                                    </span>
                                  </td>
                                </tr>
                                {expanded && (
                                  <tr style={{ background: 'var(--gold-50)' }}>
                                    <td colSpan={12} style={{ padding: 16 }}>
                                      <div style={{ display: 'flex', gap: 20, fontSize: 11, alignItems: 'center', flexWrap: 'wrap' }}>
                                        <strong>Doctor Override:</strong>
                                        <span>
                                          SBP:{' '}
                                          <input
                                            style={{ width: 50 }}
                                            inputMode="numeric"
                                            value={getVal('hc_sbpmin')}
                                            onChange={(e) => updateVital(v.hc_vitalsid, 'hc_sbpmin', e.target.value)}
                                          />{' '}
                                          -{' '}
                                          <input
                                            style={{ width: 50 }}
                                            inputMode="numeric"
                                            value={getVal('hc_sbpmax')}
                                            onChange={(e) => updateVital(v.hc_vitalsid, 'hc_sbpmax', e.target.value)}
                                          />
                                        </span>
                                        <span>
                                          HR:{' '}
                                          <input
                                            style={{ width: 50 }}
                                            inputMode="numeric"
                                            value={getVal('hc_hrmin')}
                                            onChange={(e) => updateVital(v.hc_vitalsid, 'hc_hrmin', e.target.value)}
                                          />{' '}
                                          -{' '}
                                          <input
                                            style={{ width: 50 }}
                                            inputMode="numeric"
                                            value={getVal('hc_hrmax')}
                                            onChange={(e) => updateVital(v.hc_vitalsid, 'hc_hrmax', e.target.value)}
                                          />
                                        </span>
                                        <button
                                          className="btn btn-primary"
                                          style={{ padding: '4px 12px', fontSize: 10 }}
                                          onClick={() => toggleLimitEditor(v.hc_vitalsid)}
                                        >
                                          Close
                                        </button>
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </Fragment>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              {formError && (
                <div role="alert" style={{ color: 'var(--alert-red)', textAlign: 'center', marginBottom: 12 }}>
                  {formError}
                </div>
              )}

              <div className="bottom-actions-card">
                <button
                  className="btn btn-primary"
                  onClick={saveRecord}
                  disabled={saving || (isExistingRecord ? !canEditHandover || access.isReadOnlyRecord('shiftHandover', assignedNurseId) : !canCreateHandover)}
                >
                  <i className={`fa-solid ${saving ? 'fa-spinner fa-spin' : 'fa-floppy-disk'}`} />
                  <span>{saving ? 'Saving…' : 'Save Handover Records'}</span>
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={() => {
                    if (window.confirm('Discard changes to this handover record? Anything you entered will be lost.')) {
                      setView('list');
                    }
                  }}
                >
                  Discard Changes
                </button>
              </div>
            </>
          )}
        </div>
      )}

      <div className={`drawer-overlay${alertOpen ? ' open' : ''}`} onClick={closeAlertModal} />
      <div className={`drawer${alertOpen ? ' open' : ''}`}>
        <div className="drawer-header">
          <h2 style={{ color: 'var(--alert-red)', margin: 0 }}>
            <i className="fa-solid fa-triangle-exclamation" /> Manual Clinical Alert
          </h2>
          <button className="btn-close" onClick={closeAlertModal} aria-label="Close">
            <i className="fa-solid fa-xmark" />
          </button>
        </div>
        <div className="drawer-body">
          <p style={{ color: 'var(--text-muted)', fontSize: 14, marginBottom: 24 }}>
            This will immediately notify the clinical team via the central monitoring system.
          </p>
          <div className="field" style={{ marginBottom: 20 }}>
            <label>Alert Type</label>
            <SearchableSelect value={alertType} onChange={(v) => setAlertType(v || '122990001')} options={ALERT_TYPE_OPTIONS} searchable={false} />
          </div>
          <div className="field" style={{ marginBottom: 20 }}>
            <label>
              Alert Message / Reason <span style={{ color: 'var(--alert-red)' }}>*</span>
            </label>
            <textarea
              ref={alertMessageRef}
              rows={6}
              required
              style={{ width: '100%' }}
              placeholder="Type critical observation or reason for alert..."
              value={alertMessage}
              onChange={(e) => setAlertMessage(e.target.value)}
            />
          </div>
        </div>
        <div className="drawer-footer">
          <button
            className="btn btn-primary"
            style={{ flex: 1, background: 'var(--alert-red)' }}
            onClick={createManualAlert}
            disabled={sendingAlert || !alertMessage.trim() || !canCreateAlert}
          >
            {sendingAlert ? 'Sending…' : 'Send Critical Alert'}
          </button>
          <button className="btn btn-secondary" style={{ flex: 1 }} onClick={closeAlertModal}>
            Cancel
          </button>
        </div>
      </div>

      <Toast toast={toast} />
    </div>
  );
}
