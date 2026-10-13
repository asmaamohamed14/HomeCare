import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Hc_doctorfollowuptreatmentplansModel,
  Ipd_patientsModel,
  Ipd_visitsModel,
  Vrt_visitmgtvisit_ancsModel,
  Vrt_visitmgtvisitsModel,
} from '../generated';
import {
  Hc_doctorfollowuptreatmentplansService,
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
import { readSnapshot, writeSnapshot } from '../lib/pageSnapshot';
import { invalidate, onInvalidate, consumeDirty } from '../lib/dataInvalidation';
import { buildOrFilter, chunkArray } from '../lib/odataBatch';
import { cleanGuid, getLookupFormattedValue, getLookupId } from '../lib/dataverseFields';
import { getCurrentUser } from '../lib/currentUser';
import { useAccessControl } from '../lib/accessControl';
import { useAssignedVisitIds, matchesAssignedVisit } from '../lib/assignedVisits';

type FollowUpRecord = Hc_doctorfollowuptreatmentplansModel.Hc_doctorfollowuptreatmentplans;
// Tri-state site indicator for a follow-up's ambulance/credit-patient linkage — mirrors
// PatientPortal.tsx's `AmbSite` — `null` means the record is tied to an ipd_patient/visit instead.
type AmbSite = 'amh' | 'alex' | null;

const AMB_FIELD = 'hc_ambulancevisit';
const AMB_VALUE_KEY = `_${AMB_FIELD}_value`;
const AMB_BIND = 'hc_AmbulanceVisit@odata.bind';
// Alexandria site mirrors the same pattern through a second lookup field/table pair
// (vrt_visitmgtvisit_ancs), per PatientPortal.tsx.
const AMB_ALEX_FIELD = 'hc_ambulancevisit_alex';
const AMB_ALEX_VALUE_KEY = `_${AMB_ALEX_FIELD}_value`;
const AMB_ALEX_BIND = 'hc_AmbulanceVisit_Alex@odata.bind';
// How many ids go into each OR-filter batch (`field eq id1 or field eq id2 ...`). Bigger batches
// mean fewer separate network round-trips for the same id list — the batch count (not per-request
// latency) is the dominant load-time cost, since the browser only runs ~6 requests per origin at
// once and the rest queue up. Dataverse's Web API comfortably handles the longer resulting filter
// string at this size.
const CHUNK_SIZE = 110;

const ROUNDUP_OPTIONS: SearchableSelectOption[] = Object.entries(
  Hc_doctorfollowuptreatmentplansModel.Hc_doctorfollowuptreatmentplanshc_rounduptype,
).map(([value, text]) => ({ value, text }));

type PatientNameEntry =
  | { type: 'amb'; key: string }
  | { type: 'ambAlex'; key: string }
  | { type: 'patient'; key: string }
  | { type: 'visit'; key: string }
  | { type: 'resolved'; name: string };

/**
 * Resolves a page of follow-up records' patient display names via a handful of
 * parallel OR-chunked queries (batched by ambulance-visit / direct-patient /
 * via-visit linkage) instead of one lookup per row.
 */
async function resolvePatientNamesBatch(
  entities: FollowUpRecord[],
  nameCache: Map<string, string>,
): Promise<Map<string, string>> {
  const info = new Map<string, PatientNameEntry>();
  const ambIds = new Set<string>();
  const ambAlexIds = new Set<string>();
  const patientIds = new Set<string>();
  const visitIds = new Set<string>();

  entities.forEach((r) => {
    const pk = r.hc_doctorfollowuptreatmentplanid;
    const ambId = getLookupId(r, AMB_FIELD);
    if (ambId) {
      ambIds.add(ambId);
      info.set(pk, { type: 'amb', key: ambId });
      return;
    }
    const ambAlexId = getLookupId(r, AMB_ALEX_FIELD);
    if (ambAlexId) {
      ambAlexIds.add(ambAlexId);
      info.set(pk, { type: 'ambAlex', key: ambAlexId });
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
      info.set(pk, { type: 'resolved', name: '---' });
    }
  });

  const ambNameMap = new Map<string, string>();
  const fetchAmbNames = async () => {
    if (!ambIds.size) return;
    const results = await Promise.all(
      chunkArray([...ambIds], CHUNK_SIZE).map((ids) =>
        Vrt_visitmgtvisitsService.getAll({
          select: ['vrt_visitmgtvisitid', 'vrt_patientenname', 'vrt_patientarname', 'vrt_patientcode'],
          filter: buildOrFilter('vrt_visitmgtvisitid', ids),
        }).catch((e): { data: Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits[] } => {
          console.warn('Ambulance name batch fetch failed:', e);
          return { data: [] };
        }),
      ),
    );
    results.forEach((res) =>
      (res.data || []).forEach((v) => {
        const name = v.vrt_patientenname || v.vrt_patientarname || v.vrt_patientcode;
        ambNameMap.set(cleanGuid(v.vrt_visitmgtvisitid), name || v.vrt_visitmgtvisitid);
      }),
    );
  };

  const ambAlexNameMap = new Map<string, string>();
  const fetchAmbAlexNames = async () => {
    if (!ambAlexIds.size) return;
    const results = await Promise.all(
      chunkArray([...ambAlexIds], CHUNK_SIZE).map((ids) =>
        Vrt_visitmgtvisit_ancsService.getAll({
          select: ['vrt_visitmgtvisit_ancid', 'vrt_patientenname', 'vrt_patientarname', 'vrt_patientcode'],
          filter: buildOrFilter('vrt_visitmgtvisit_ancid', ids),
        }).catch((e): { data: Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs[] } => {
          console.warn('Ambulance (Alexandria) name batch fetch failed:', e);
          return { data: [] };
        }),
      ),
    );
    results.forEach((res) =>
      (res.data || []).forEach((v) => {
        const name = v.vrt_patientenname || v.vrt_patientarname || v.vrt_patientcode;
        ambAlexNameMap.set(cleanGuid(v.vrt_visitmgtvisit_ancid), name || v.vrt_visitmgtvisit_ancid);
      }),
    );
  };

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

  const fetchVisits = async (): Promise<{ data: Ipd_visitsModel.Ipd_visits[] }[]> => {
    if (!visitIds.size) return [];
    return Promise.all(
      chunkArray([...visitIds], CHUNK_SIZE).map((ids) =>
        Ipd_visitsService.getAll({
          select: ['ipd_visitid', '_ipd_patient_value', 'sickleav_patientname'],
          filter: buildOrFilter('ipd_visitid', ids),
        }).catch((e): { data: Ipd_visitsModel.Ipd_visits[] } => {
          console.warn('Visit batch fetch failed:', e);
          return { data: [] };
        }),
      ),
    );
  };

  // The ambulance-name, Alexandria-ambulance-name, direct-patient-name, and visit
  // batches are all independent of one another (each only depends on `entities`),
  // so run them concurrently instead of one after another.
  const [, , , visitResults] = await Promise.all([
    fetchAmbNames(),
    fetchAmbAlexNames(),
    fetchPatientNames([...patientIds]),
    fetchVisits(),
  ]);

  const visitPatientMap = new Map<string, { patientId: string; fallbackName: string }>();
  if (visitIds.size) {
    const visitPatientIds: string[] = [];
    visitResults.forEach((res) =>
      (res.data || []).forEach((v) => {
        const pid = getLookupId(v, 'ipd_patient');
        visitPatientMap.set(cleanGuid(v.ipd_visitid), { patientId: pid, fallbackName: v.sickleav_patientname || '' });
        if (pid) visitPatientIds.push(pid);
      }),
    );
    // Depends on visitResults above, so this one stays sequential.
    await fetchPatientNames(visitPatientIds);
  }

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
    if (entry.type === 'ambAlex') {
      nameById.set(pk, ambAlexNameMap.get(entry.key) || 'Unknown Patient');
      return;
    }
    if (entry.type === 'patient') {
      nameById.set(pk, patientNameMap.get(entry.key) || 'Unknown Patient');
      return;
    }
    const vp = visitPatientMap.get(entry.key);
    if (!vp) {
      nameById.set(pk, '---');
      return;
    }
    nameById.set(pk, (vp.patientId && patientNameMap.get(vp.patientId)) || vp.fallbackName || 'Unknown Patient');
  });
  return nameById;
}

type DfuSnapshot = { records: FollowUpRecord[]; patientNames: Map<string, string> };

export function DoctorFollowUpPortal({ active = true, resetSignal }: { active?: boolean; resetSignal?: number } = {}) {
  const access = useAccessControl();
  const canCreateFollowUp = access.can('doctorFollowUp', 'create');
  const canEditFollowUp = access.can('doctorFollowUp', 'edit');
  const assignedVisitIds = useAssignedVisitIds();
  const { toast, showToast } = useToast();
  const dfuSnap = readSnapshot<DfuSnapshot>('dfu:list');
  const [view, setView] = useState<'list' | 'edit'>('list');
  // Sidebar/bottom-nav navigation back into this portal (from any other
  // portal) always lands on the main list — without this, a follow-up's
  // edit view drilled into earlier would still be showing. Adjusted during
  // render (React's supported pattern for "reset when a prop changes")
  // rather than in an effect, to avoid the extra cascading render
  // setState-in-effect would cause.
  const [seenResetSignal, setSeenResetSignal] = useState(resetSignal);
  if (resetSignal !== undefined && !Object.is(seenResetSignal, resetSignal)) {
    setSeenResetSignal(resetSignal);
    setView('list');
  }
  const [records, setRecords] = useState<FollowUpRecord[]>(dfuSnap?.records ?? []);
  const [patientNames, setPatientNames] = useState<Map<string, string>>(dfuSnap?.patientNames ?? new Map());
  const [loadingList, setLoadingList] = useState(dfuSnap === undefined);
  const [listError, setListError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState('');

  const [defaultPatientOptions, setDefaultPatientOptions] = useState<SearchableSelectOption[]>([]);
  const patientNameCacheRef = useRef<Map<string, string>>(new Map());

  const [recordId, setRecordId] = useState<string | null>(null);
  const isFormReadOnly = recordId ? !canEditFollowUp : !canCreateFollowUp;
  // Tri-state: which ambulance/"Credit Patient" table (if any) this follow-up's patient
  // context resolves to — 'amh' (Cairo), 'alex' (Alexandria), or null (ipd_patient/visit).
  const [ambSite, setAmbSite] = useState<AmbSite>(null);
  const [doctorDisplay, setDoctorDisplay] = useState('');
  const [patientId, setPatientId] = useState('');
  const [patientLabel, setPatientLabel] = useState<string | undefined>(undefined);
  const [visitDate, setVisitDate] = useState('');
  const [nextFollowupDate, setNextFollowupDate] = useState('');
  const [diagnosis, setDiagnosis] = useState('');
  const [treatmentPlan, setTreatmentPlan] = useState('');
  const [rounduptype, setRounduptype] = useState('');
  const [recommendations, setRecommendations] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formErrors, setFormErrors] = useState<{
    patientId?: string;
    visitDate?: string;
    diagnosis?: string;
    nextFollowupDate?: string;
  }>({});
  // Bumped on every openForm() call; a stale in-flight call's resolveDoctorName/resolvePatientContext
  // checks its captured token against this ref before applying state, so reopening the form for a
  // different record while an earlier resolution is still in flight can't overwrite the newer one's state.
  const openFormTokenRef = useRef(0);

  const loadRecords = useCallback(async () => {
    setLoadingList(readSnapshot('dfu:list') === undefined);
    setListError(null);
    try {
      const res = await Hc_doctorfollowuptreatmentplansService.getAll({
        select: [
          'hc_visitdate',
          'hc_diagnosis',
          '_hc_assigneddoctor_value',
          '_hc_ipd_patient_value',
          '_hc_ipd_visit_value',
          AMB_VALUE_KEY,
          AMB_ALEX_VALUE_KEY,
          'hc_doctorfollowuptreatmentplanid',
        ],
        orderBy: ['createdon desc'],
        top: 100,
      });
      if (!res.success) throw new Error(res.error?.message || 'Failed to load follow-ups.');
      const entities = res.data || [];
      setRecords(entities);
      const names = await resolvePatientNamesBatch(entities, patientNameCacheRef.current);
      setPatientNames(names);
      writeSnapshot('dfu:list', { records: entities, patientNames: names });
    } catch (e) {
      console.error('Load Error:', e);
      setListError(e instanceof Error ? e.message : String(e));
      if (readSnapshot('dfu:list') === undefined) setRecords([]);
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // Loads only the first 30 patients (by name) instead of the entire patient
      // table on every page open — typing in the field searches the server for
      // the rest, via SearchableSelect's onSearch.
      // This doesn't depend on (or get depended on by) loadRecords, so run both
      // requests concurrently instead of waiting for the dropdown before loading
      // the list.
      const [patientRes] = await Promise.all([
        Ipd_patientsService.getAll({
          select: ['ipd_patientid', 'ipd_patientname'],
          orderBy: ['ipd_patientname asc'],
          top: 30,
        }).catch((e) => {
          console.error('Patient dropdown init error:', e);
          return null;
        }),
        loadRecords(),
      ]);
      if (!cancelled && patientRes) {
        const opts = (patientRes.data || []).map((p) => ({ value: cleanGuid(p.ipd_patientid), text: p.ipd_patientname || p.ipd_patientid }));
        opts.forEach((o) => patientNameCacheRef.current.set(o.value, o.text));
        setDefaultPatientOptions(opts);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadRecords]);

  // A doctor assignment made elsewhere (Patient Portal's assign-doctor
  // panel writes to this same table) leaves this portal — already mounted
  // in the background — showing a stale list until this refetches. See
  // dataInvalidation.ts for why a plain effect-on-mount refetch isn't enough.
  useEffect(() => onInvalidate('doctorfollowuptreatmentplans', loadRecords), [loadRecords]);
  // Fallback for the above: refetch once more the moment this portal
  // actually becomes the visible tab, if a change came in while it was
  // hidden and hasn't been picked up yet.
  useEffect(() => {
    if (!active || !consumeDirty('doctorfollowuptreatmentplans')) return;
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

  const refreshRecords = useCallback(async () => {
    setRefreshing(true);
    try {
      await loadRecords();
    } finally {
      setRefreshing(false);
    }
  }, [loadRecords]);

  const openForm = useCallback(async (id?: string) => {
    const token = ++openFormTokenRef.current;
    setFormError(null);
    setFormErrors({});
    setView('edit');
    setRecordId(id ?? null);
    setAmbSite(null);
    setPatientId('');
    setPatientLabel(undefined);
    setVisitDate('');
    setNextFollowupDate('');
    setDiagnosis('');
    setTreatmentPlan('');
    setRounduptype('');
    setRecommendations('');
    setDoctorDisplay('');

    if (!id) {
      const user = await getCurrentUser();
      if (token !== openFormTokenRef.current) return;
      setDoctorDisplay(user?.fullName || 'Current Specialist');
      return;
    }

    try {
      const res = await Hc_doctorfollowuptreatmentplansService.get(id, {
        select: [
          'hc_visitdate',
          'hc_nextfollowupdate',
          'hc_diagnosis',
          'hc_treatmentplan',
          'hc_rounduptype',
          'hc_recommendations',
          '_hc_assigneddoctor_value',
          '_hc_ipd_visit_value',
          AMB_VALUE_KEY,
          AMB_ALEX_VALUE_KEY,
        ],
      });
      if (!res.success || !res.data) throw new Error(res.error?.message || 'Failed to load follow-up.');
      const r = res.data;

      // Doctor-name resolution and patient-context resolution both only depend on
      // `r` (the just-fetched record) — neither depends on the other's result —
      // so resolve them concurrently instead of one after the other.
      const resolveDoctorName = async () => {
        let doctorName = getLookupFormattedValue(r, 'hc_assigneddoctor');
        if (!doctorName) {
          const doctorId = getLookupId(r, 'hc_assigneddoctor');
          if (doctorId) {
            try {
              const u = await SystemusersService.get(doctorId, { select: ['fullname'] });
              doctorName = u.data?.fullname;
            } catch (e) {
              console.warn('Doctor fullname lookup failed:', e);
            }
          }
        }
        if (token !== openFormTokenRef.current) return;
        setDoctorDisplay(doctorName || 'Not Assigned');
      };

      const resolvePatientContext = async () => {
        let resolvedPatientId = '';
        let resolvedPatientName = '';
        let resolvedAmbSite: AmbSite = null;
        const ambId = getLookupId(r, AMB_FIELD);
        const ambAlexId = getLookupId(r, AMB_ALEX_FIELD);
        if (ambId) {
          resolvedAmbSite = 'amh';
          resolvedPatientId = ambId;
          try {
            const amb = await Vrt_visitmgtvisitsService.get(ambId, { select: ['vrt_patientenname', 'vrt_patientarname'] });
            if (!amb.success) console.warn('Ambulance patient fetch failed in form:', amb.error);
            resolvedPatientName = amb.data?.vrt_patientenname || amb.data?.vrt_patientarname || ambId;
          } catch (e) {
            console.warn('Ambulance patient fetch failed in form:', e);
            resolvedPatientName = ambId;
          }
        } else if (ambAlexId) {
          resolvedAmbSite = 'alex';
          resolvedPatientId = ambAlexId;
          try {
            const amb = await Vrt_visitmgtvisit_ancsService.get(ambAlexId, { select: ['vrt_patientenname', 'vrt_patientarname'] });
            if (!amb.success) console.warn('Ambulance (Alexandria) patient fetch failed in form:', amb.error);
            resolvedPatientName = amb.data?.vrt_patientenname || amb.data?.vrt_patientarname || ambAlexId;
          } catch (e) {
            console.warn('Ambulance (Alexandria) patient fetch failed in form:', e);
            resolvedPatientName = ambAlexId;
          }
        } else {
          const directPatientId = getLookupId(r, 'hc_ipd_patient');
          if (directPatientId) {
            resolvedPatientId = directPatientId;
            try {
              const patient = await Ipd_patientsService.get(directPatientId, { select: ['ipd_patientname'] });
              if (!patient.success) console.warn('Direct patient fetch failed in form:', patient.error);
              resolvedPatientName = patient.data?.ipd_patientname || directPatientId;
            } catch (e) {
              console.warn('Direct patient fetch failed in form:', e);
              resolvedPatientName = directPatientId;
            }
          } else {
            const visitId = getLookupId(r, 'hc_ipd_visit');
            if (visitId) {
              try {
                const visit = await Ipd_visitsService.get(visitId, { select: ['_ipd_patient_value', 'sickleav_patientname'] });
                if (!visit.success) console.warn('Visit fetch failed in form:', visit.error);
                const pid = visit.data ? getLookupId(visit.data, 'ipd_patient') : '';
                if (pid) {
                  resolvedPatientId = pid;
                  resolvedPatientName = visit.data?.sickleav_patientname || pid;
                  try {
                    const patient = await Ipd_patientsService.get(pid, { select: ['ipd_patientname'] });
                    if (!patient.success) console.warn('Visit patient fetch failed in form:', patient.error);
                    resolvedPatientName = patient.data?.ipd_patientname || resolvedPatientName;
                  } catch (e) {
                    console.warn('Visit patient fetch failed in form:', e);
                  }
                }
              } catch (e) {
                console.warn('Visit fetch failed in form:', e);
              }
            }
          }
        }

        if (token !== openFormTokenRef.current) return;
        setAmbSite(resolvedAmbSite);
        if (resolvedPatientId) {
          setPatientId(resolvedPatientId);
          setPatientLabel(resolvedPatientName || 'Unknown');
        }
      };

      await Promise.all([resolveDoctorName(), resolvePatientContext()]);
      if (token !== openFormTokenRef.current) return;

      setVisitDate(r.hc_visitdate ? r.hc_visitdate.split('T')[0] : '');
      setNextFollowupDate(r.hc_nextfollowupdate ? r.hc_nextfollowupdate.split('T')[0] : '');
      setDiagnosis(r.hc_diagnosis || '');
      setTreatmentPlan(r.hc_treatmentplan || '');
      setRounduptype(r.hc_rounduptype !== undefined && r.hc_rounduptype !== null ? String(r.hc_rounduptype) : '');
      setRecommendations(r.hc_recommendations || '');
    } catch (e) {
      console.error('Open Error:', e);
      if (token !== openFormTokenRef.current) return;
      setFormError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const saveRecord = useCallback(async () => {
    const errors: typeof formErrors = {};
    if (!patientId) errors.patientId = 'Patient is required.';
    if (!visitDate) errors.visitDate = 'Visit Date is required.';
    if (!diagnosis) errors.diagnosis = 'Diagnosis is required.';
    if (visitDate && nextFollowupDate && nextFollowupDate < visitDate) {
      errors.nextFollowupDate = 'Next Follow-up date cannot be before the Visit Date.';
    }
    setFormErrors(errors);
    if (Object.keys(errors).length > 0) {
      showToast('Please fix the highlighted fields.', 'error');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const user = await getCurrentUser();
      if (!user) throw new Error('Could not resolve the current user against Dataverse (systemusers).');

      const payload: Partial<Hc_doctorfollowuptreatmentplansModel.Hc_doctorfollowuptreatmentplansBase> = {
        hc_visitdate: visitDate,
        hc_diagnosis: diagnosis,
      };
      if (treatmentPlan) payload.hc_treatmentplan = treatmentPlan;
      if (recommendations) payload.hc_recommendations = recommendations;
      if (nextFollowupDate) payload.hc_nextfollowupdate = nextFollowupDate;
      if (rounduptype) {
        payload.hc_rounduptype = parseInt(
          rounduptype,
          10,
        ) as Hc_doctorfollowuptreatmentplansModel.Hc_doctorfollowuptreatmentplanshc_rounduptype;
      }

      payload['hc_AssignedDoctor@odata.bind'] = `/systemusers(${user.systemUserId})`;
      if (ambSite === 'alex') {
        payload[AMB_ALEX_BIND] = `/vrt_visitmgtvisit_ancs(${patientId})`;
      } else if (ambSite === 'amh') {
        payload[AMB_BIND] = `/vrt_visitmgtvisits(${patientId})`;
      } else {
        payload['hc_ipd_Patient@odata.bind'] = `/ipd_patients(${patientId})`;
      }

      const result = recordId
        ? await Hc_doctorfollowuptreatmentplansService.update(recordId, payload)
        : await Hc_doctorfollowuptreatmentplansService.create(
            payload as Omit<Hc_doctorfollowuptreatmentplansModel.Hc_doctorfollowuptreatmentplansBase, 'hc_doctorfollowuptreatmentplanid'>,
          );

      if (!result.success) throw new Error(result.error?.message || 'Save failed.');
      invalidate('doctorfollowuptreatmentplans');

      showToast('Follow-up saved.', 'success');
      setView('list');
      await loadRecords();
    } catch (e) {
      console.error('Save Error:', e);
      setFormError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }, [patientId, visitDate, diagnosis, treatmentPlan, recommendations, nextFollowupDate, rounduptype, ambSite, recordId, loadRecords, showToast]);

  const filteredRecords = useMemo(() => {
    const result = assignedVisitIds ? records.filter((r) => matchesAssignedVisit(r as unknown as Record<string, unknown>, assignedVisitIds)) : records;
    if (!search.trim()) return result;
    const term = search.trim().toUpperCase();
    return result.filter((r) => {
      const doctor = getLookupFormattedValue(r, 'hc_assigneddoctor') || '';
      const patient = patientNames.get(r.hc_doctorfollowuptreatmentplanid) || '';
      const date = r.hc_visitdate ? new Date(r.hc_visitdate).toLocaleDateString() : '';
      const diag = r.hc_diagnosis || '';
      return `${doctor} ${patient} ${date} ${diag}`.toUpperCase().includes(term);
    });
  }, [records, patientNames, search, assignedVisitIds]);

  const recordsPage = usePagination(filteredRecords, 15, search);

  const resultCountText = loadingList
    ? 'Loading follow-ups…'
    : listError
      ? 'Load failed'
      : `${filteredRecords.length} follow-up${filteredRecords.length !== 1 ? 's' : ''} shown`;

  return (
    <div>
      {view === 'list' ? (
        <div>
          <header className="header">
            <div className="header-title">
              <h1>
                <i className="fa-solid fa-user-doctor" style={{ color: '#fff' }} /> Doctor Follow-ups
              </h1>
              <p>Clinical Appointments &amp; Treatment Care Plans</p>
            </div>
            <div className="search-wrapper">
              <input
                type="text"
                className="search-input"
                placeholder="Search Patient or Diagnosis..."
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
                <i className={`fa-solid ${refreshing ? 'fa-spinner fa-spin' : 'fa-rotate'}`} /> {refreshing ? 'Refreshing…' : 'Refresh'}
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
                    <th>Clinical Team</th>
                    <th>Patient Name</th>
                    <th>Visit Date</th>
                    <th>Diagnosis Summary</th>
                  </tr>
                </thead>
                <tbody>
                  {loadingList ? (
                    <SkeletonRows colSpan={4} rows={5} />
                  ) : listError ? (
                    <tr>
                      <td colSpan={4} style={{ color: 'var(--alert-red)', textAlign: 'center' }}>
                        Clinical Load Failure: {listError}
                      </td>
                    </tr>
                  ) : filteredRecords.length === 0 ? (
                    <tr>
                      <td colSpan={4} style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>
                        <div className="table-empty-icon">
                          <i className="fa-solid fa-user-doctor" />
                        </div>
                        <div>No specialist records found.</div>
                      </td>
                    </tr>
                  ) : (
                    recordsPage.pageItems.map((r) => {
                      const pk = r.hc_doctorfollowuptreatmentplanid;
                      const doctorName = getLookupFormattedValue(r, 'hc_assigneddoctor') || '---';
                      const patientName = patientNames.get(pk) || 'Unknown Patient';
                      return (
                        <tr key={pk} onClick={() => openForm(pk)}>
                          <td data-label="Clinical Team">
                            <span className="badge badge-doctor">
                              <i className="fa-solid fa-user-doctor" /> Dr. {doctorName}
                            </span>
                          </td>
                          <td data-label="Patient Name">
                            <span className="badge badge-patient">
                              <i className="fa-solid fa-hospital-user" /> {patientName}
                            </span>
                          </td>
                          <td data-label="Visit Date" style={{ fontWeight: 600, fontSize: 13, whiteSpace: 'nowrap' }}>
                            {r.hc_visitdate ? new Date(r.hc_visitdate).toLocaleDateString() : '---'}
                          </td>
                          <td
                            data-label="Diagnosis Summary"
                            className="wrap-cell truncate-cell"
                            style={{
                              color: 'var(--text-muted)',
                              fontSize: 13,
                              maxWidth: 300,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {r.hc_diagnosis || '---'}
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
                unit="follow-up"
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
                <i className="fa-solid fa-file-medical" style={{ color: '#fff' }} /> {recordId ? 'Edit Follow-up' : 'New Follow-up'}
              </h1>
              <p>Specialist Diagnosis &amp; Planning</p>
            </div>
          </header>

          <div className="form-container">
            <div className="form-section-card">
              <div className="form-section-header">
                <i className="fa-solid fa-id-card" /> Clinical Identification
              </div>
              <div className="form-section-fields">
                <div className="field">
                  <label>
                    Patient Name {!recordId && <span className="required-mark">*</span>}
                  </label>
                  <SearchableSelect
                    value={patientId}
                    onChange={(v, opt) => {
                      setPatientId(v);
                      setPatientLabel(opt?.text);
                      setFormErrors((er) => ({ ...er, patientId: undefined }));
                    }}
                    options={defaultPatientOptions}
                    selectedLabel={patientLabel}
                    placeholder="-- Choose Patient --"
                    searchPlaceholder="Search by name..."
                    disabled={!!recordId || isFormReadOnly}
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
                <div className="field">
                  <label>Assigned Specialist</label>
                  <input type="text" readOnly value={doctorDisplay} style={{ background: 'var(--gold-50)', fontWeight: 500 }} />
                </div>
              </div>
            </div>

            <div className="form-section-card">
              <div className="form-section-header">
                <i className="fa-solid fa-timeline" /> Appointment Timeline
              </div>
              <div className="form-section-fields">
                <div className="field">
                  <label>
                    Visit Date <span className="required-mark">*</span>
                  </label>
                  <DateTimeField
                    mode="date"
                    invalid={!!formErrors.visitDate}
                    value={visitDate}
                    disabled={isFormReadOnly}
                    onChange={(v) => {
                      setVisitDate(v);
                      setFormErrors((er) => ({ ...er, visitDate: undefined }));
                    }}
                  />
                  {formErrors.visitDate && (
                    <div className="field-error-text">
                      <i className="fa-solid fa-circle-exclamation" />
                      {formErrors.visitDate}
                    </div>
                  )}
                </div>
                <div className="field">
                  <label>Next Follow-up Plan</label>
                  <DateTimeField
                    mode="date"
                    invalid={!!formErrors.nextFollowupDate}
                    min={visitDate || undefined}
                    value={nextFollowupDate}
                    disabled={isFormReadOnly}
                    onChange={(v) => {
                      setNextFollowupDate(v);
                      setFormErrors((er) => ({ ...er, nextFollowupDate: undefined }));
                    }}
                  />
                  {formErrors.nextFollowupDate && (
                    <div className="field-error-text">
                      <i className="fa-solid fa-circle-exclamation" />
                      {formErrors.nextFollowupDate}
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="form-section-card">
              <div className="form-section-header">
                <i className="fa-solid fa-clipboard-list" /> Clinical Assessment &amp; Planning
              </div>
              <div className="form-section-fields">
                <div className="field span-2">
                  <label>
                    Primary Diagnosis <span className="required-mark">*</span>
                  </label>
                  <textarea
                    rows={3}
                    className={formErrors.diagnosis ? 'field-invalid' : undefined}
                    placeholder="Enter clinical diagnosis..."
                    value={diagnosis}
                    readOnly={isFormReadOnly}
                    onChange={(e) => {
                      setDiagnosis(e.target.value);
                      setFormErrors((er) => ({ ...er, diagnosis: undefined }));
                    }}
                  />
                  {formErrors.diagnosis && (
                    <div className="field-error-text">
                      <i className="fa-solid fa-circle-exclamation" />
                      {formErrors.diagnosis}
                    </div>
                  )}
                </div>
                <div className="field span-2">
                  <label>Treatment Care Plan</label>
                  <textarea
                    rows={3}
                    placeholder="Outline specific treatment steps..."
                    value={treatmentPlan}
                    readOnly={isFormReadOnly}
                    onChange={(e) => setTreatmentPlan(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Round Up Type</label>
                  <SearchableSelect
                    value={rounduptype}
                    onChange={(v) => setRounduptype(v)}
                    options={ROUNDUP_OPTIONS}
                    placeholder="-- Select Type --"
                    searchable={false}
                    disabled={isFormReadOnly}
                  />
                </div>
                <div className="field">
                  <label>Clinical Recommendations</label>
                  <textarea
                    rows={3}
                    placeholder="Additional specialist advice..."
                    value={recommendations}
                    readOnly={isFormReadOnly}
                    onChange={(e) => setRecommendations(e.target.value)}
                  />
                </div>
              </div>
            </div>
          </div>

          {formError && (
            <div role="alert" style={{ color: 'var(--alert-red)', textAlign: 'center', marginBottom: 12 }}>
              {formError}
            </div>
          )}

          {!isFormReadOnly && (
          <div className="bottom-actions-card">
            <button
              className="btn btn-primary"
              onClick={saveRecord}
              disabled={saving}
            >
              <i className={`fa-solid ${saving ? 'fa-spinner fa-spin' : 'fa-floppy-disk'}`} />
              <span>{saving ? 'Saving…' : 'Save Specialist Record'}</span>
            </button>
          </div>
          )}
        </div>
      )}

      <Toast toast={toast} />
    </div>
  );
}
