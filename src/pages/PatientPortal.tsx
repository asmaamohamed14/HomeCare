import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Hc_doctorfollowuptreatmentplansModel,
  Hc_nursingshifthandoversModel,
  Ipd_patientsModel,
  Ipd_visitsModel,
  Vrt_visitmgtvisit_ancsModel,
  Vrt_visitmgtvisitsModel,
} from '../generated';
import {
  Hc_doctorfollowuptreatmentplansService,
  Hc_nursingshifthandoversService,
  Ipd_patientsService,
  Ipd_visitsService,
  SystemusersService,
  Vrt_visitmgtvisit_ancsService,
  Vrt_visitmgtvisitsService,
} from '../lib/crossEnvServices';
import { SearchableSelect, type SearchableSelectOption } from '../components/SearchableSelect';
import { DateTimeField } from '../components/DateTimeField';
import { SkeletonRows } from '../components/SkeletonRows';
import { Pagination } from '../components/Pagination';
import { Toast } from '../components/Toast';
import { useToast } from '../hooks/useToast';
import { usePagination } from '../hooks/usePagination';
import { useOverlayDismiss } from '../hooks/useOverlayDismiss';
import { buildOrFilter, chunkArray } from '../lib/odataBatch';
import { cleanGuid, getLookupFormattedValue, getLookupId } from '../lib/dataverseFields';
import { readSnapshot, writeSnapshot } from '../lib/pageSnapshot';
import { getSystemUsersList } from '../lib/systemUsersCache';
import { useAccessControl } from '../lib/accessControl';
import { useAssignedVisitIds } from '../lib/assignedVisits';
import { invalidate, onInvalidate } from '../lib/dataInvalidation';
import './PatientPortal.css';

type VisitEntity = Ipd_visitsModel.Ipd_visits;
type ShiftEntity = Hc_nursingshifthandoversModel.Hc_nursingshifthandovers;
type FollowupEntity = Hc_doctorfollowuptreatmentplansModel.Hc_doctorfollowuptreatmentplans;
type AmbulanceEntity = Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits;
type AmbulanceAlexEntity = Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs;
type AmbSite = 'amh' | 'alex';
// Both Cairo (vrt_visitmgtvisits) and Alexandria (vrt_visitmgtvisit_ancs) rows get normalized
// into this same shape so the rest of the Credit Patients UI (grouping, rendering, detail nav)
// doesn't need to branch on which table a record came from — only `_ambSite` tracks that, for
// routing shift/follow-up lookups and save binds to the right field/table.
type AmbulanceRecord = AmbulanceEntity & { _ambSite: AmbSite };

// Both hc_nursingshifthandovers and hc_doctorfollowuptreatmentplans link to an ambulance
// (vrt_visitmgtvisit) "Credit Patient" visit through this same lookup field/nav-prop pair,
// per Hc_nursingshifthandoversModel.ts / Hc_doctorfollowuptreatmentplansModel.ts — same
// literal the source web resource discovered at runtime via ManyToOneRelationships, and the
// same constant DoctorFollowUpPortal.tsx already established for this table pairing.
const AMB_FIELD = 'hc_ambulancevisit';
const AMB_VALUE_KEY = `_${AMB_FIELD}_value`;
const AMB_BIND = 'hc_AmbulanceVisit@odata.bind';
// Alexandria site mirrors the same pattern through a second lookup field/table pair
// (vrt_visitmgtvisit_ancs), added alongside the Cairo (AMH) one above.
const AMB_ALEX_FIELD = 'hc_ambulancevisit_alex';
const AMB_ALEX_VALUE_KEY = `_${AMB_ALEX_FIELD}_value`;
const AMB_ALEX_BIND = 'hc_AmbulanceVisit_Alex@odata.bind';
// How many ids go into each OR-filter batch (`field eq id1 or field eq id2 ...`). Bigger batches
// mean fewer separate network round-trips for the same id list — with thousands of visits this
// page can chunk, the batch count (not per-request latency) is the dominant load-time cost, since
// the browser only runs ~6 requests per origin at once and the rest queue up. Dataverse's Web API
// comfortably handles the longer resulting filter string at this size.
const CHUNK_SIZE = 50;

const CARE_OPTIONS: SearchableSelectOption[] = Object.entries(
  Hc_nursingshifthandoversModel.Hc_nursingshifthandovershc_levelofcare,
).map(([value, text]) => ({ value, text }));

// ipd_floor is a plain text column (Ipd_visitsModel.ts declares it `ipd_floor?: string`, not a
// generated const-enum), so — unlike hc_levelofcare below — there is no option-set metadata to
// resolve at runtime. This mirrors the source file's own fallback text filter, used
// unconditionally instead of first attempting the EntityDefinitions/PicklistAttributeMetadata
// call it made (which would always fail against this non-picklist column anyway).
const VIRTUAL_FLOOR_FILTER =
  "(contains(ipd_floor,'Virtual') or contains(ipd_floor,'virtual') or contains(ipd_floor,'VIRTUAL') or contains(ipd_floor,'10-FLOOR') or contains(ipd_floor,'10-floor'))";

const AMB_SELECT_FIELDS: (keyof AmbulanceEntity)[] = [
  'vrt_visitmgtvisitid',
  'vrt_externalprimarykey',
  'vrt_patientcode',
  'vrt_patientenname',
  'vrt_patientarname',
  'vrt_invoicecode',
  'vrt_invoicedate',
  'vrt_arrivaldatetime',
  'vrt_patientphone',
  'vrt_genderenname',
  'vrt_genderarname',
  'vrt_dateofbirth',
];

const AMB_ALEX_SELECT_FIELDS: (keyof AmbulanceAlexEntity)[] = [
  'vrt_visitmgtvisit_ancid',
  'vrt_externalprimarykey',
  'vrt_patientcode',
  'vrt_patientenname',
  'vrt_patientarname',
  'vrt_invoicecode',
  'vrt_invoicedate',
  'vrt_arrivaldatetime',
  'vrt_patientphone',
  'vrt_genderenname',
  'vrt_genderarname',
  'vrt_dateofbirth',
];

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

// Resolves the odata.bind field + target entity set for whichever ambulance table a shift/
// follow-up record needs to point at.
function ambBind(site: AmbSite, visitId: string): { field: typeof AMB_BIND | typeof AMB_ALEX_BIND; value: string } {
  return site === 'alex'
    ? { field: AMB_ALEX_BIND, value: `/vrt_visitmgtvisit_ancs(${cleanGuid(visitId)})` }
    : { field: AMB_BIND, value: `/vrt_visitmgtvisits(${cleanGuid(visitId)})` };
}

interface PatientInfo {
  name?: string;
  code?: string;
  age?: number;
  gender?: string;
  phone?: string;
}

interface TeamInfo {
  nurse: string;
  doctor: string;
  care: string;
}

interface HeroData {
  name: string;
  code: string;
  floorLabel: string;
  isAmbulance: boolean;
  age: string;
  gender: string;
  phone: string;
  admission: string;
  nurse: string;
  doctor: string;
}

interface AmbVisitRow {
  record: AmbulanceRecord;
  nurse: string;
  doctor: string;
}

interface AmbGroup {
  key: string;
  code: string;
  enName: string;
  arName: string;
  phone: string;
  gender: string;
  dob: string;
  visits: AmbVisitRow[];
}

interface NursePanelState {
  open: boolean;
  mode: 'new' | 'edit';
  shiftId: string;
  nurseId: string;
  nurseLabel?: string;
  care: string;
  start: string;
  end: string;
  saving: boolean;
}

interface DoctorPanelState {
  open: boolean;
  mode: 'new' | 'edit';
  followupId: string;
  doctorId: string;
  doctorLabel?: string;
  visitDate: string;
  nextDate: string;
  saving: boolean;
}

const DEFAULT_NURSE_PANEL: NursePanelState = {
  open: false,
  mode: 'new',
  shiftId: '',
  nurseId: '',
  nurseLabel: undefined,
  care: '',
  start: '',
  end: '',
  saving: false,
};

const DEFAULT_DOCTOR_PANEL: DoctorPanelState = {
  open: false,
  mode: 'new',
  followupId: '',
  doctorId: '',
  doctorLabel: undefined,
  visitDate: '',
  nextDate: '',
  saving: false,
};

function getVisitPatientName(v: VisitEntity): string {
  return v.sickleav_patientname || getLookupFormattedValue(v, 'ipd_patient') || 'Unknown';
}

function getVisitPatientCode(v: VisitEntity): string {
  return v.ipd_patientcode || '';
}

function formatCare(v?: number | string | null): string {
  if (v === undefined || v === null || v === '') return '—';
  const num = typeof v === 'string' ? parseInt(v, 10) : v;
  const map = Hc_nursingshifthandoversModel.Hc_nursingshifthandovershc_levelofcare as Record<number, string>;
  return map[num] || '—';
}

function fmtDateLong(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function fmtDateShort(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
}

function fmtDateTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function toLocalISO(d: Date): string {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().substring(0, 16);
}

function isoToLocalInput(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return toLocalISO(d);
}

function truncateText(s: string | undefined, n: number): string {
  if (!s) return '';
  return s.length > n ? `${s.substring(0, n)}…` : s;
}

export function PatientPortal({ resetSignal }: { resetSignal?: number } = {}) {
  const access = useAccessControl();
  const canAssignNurse = access.can('shiftHandover', 'create');
  const canAssignDoctor = access.can('doctorFollowUp', 'create');
  const canEditShiftFromPatients = access.can('shiftHandover', 'edit');
  const canEditFollowUpFromPatients = access.can('doctorFollowUp', 'edit');
  // A doctor or nurse only sees the patients actually assigned to them —
  // see useAssignedVisitIds for how. `null` means "no restriction" (every
  // other role, or still loading).
  const assignedVisitIds = useAssignedVisitIds();

  // ── Tab / view navigation ──────────────────────────────────────────
  const [mainTab, setMainTab] = useState<'visits' | 'credit'>('visits');
  const [view, setView] = useState<'list' | 'detail'>('list');
  const [lastPortalTab, setLastPortalTab] = useState<'visits' | 'credit'>('visits');
  // Sidebar/bottom-nav navigation back into this portal (from any other
  // portal) always lands on the main list, on the default Cash Patients
  // tab — without this, a patient detail view drilled into earlier would
  // still be showing, and (since lastPortalTab tracks whichever tab was
  // most recently selected, for "Back to Portal" to return to it — not a
  // default to fall back to) Credit would stay selected too. Adjusted
  // during render (React's supported pattern for "reset when a prop
  // changes", same as usePagination's resetKey) rather than in an effect,
  // to avoid the extra cascading render setState-in-effect would cause.
  const [seenResetSignal, setSeenResetSignal] = useState(resetSignal);
  if (resetSignal !== undefined && !Object.is(seenResetSignal, resetSignal)) {
    setSeenResetSignal(resetSignal);
    setView('list');
    setMainTab('visits');
    setLastPortalTab('visits');
  }
  const [teamSubTab, setTeamSubTab] = useState<'nurse' | 'doctor'>('nurse');

  // ── Toast ───────────────────────────────────────────────────────────
  const { toast, showToast } = useToast();

  // Shared across both tabs: set whenever any batch fetch (patient/shift/follow-up enrichment)
  // fails outright, so "nothing assigned" in the UI can be told apart from "we couldn't load
  // everything" — a dismissible banner surfaces this instead of the failure being silent.
  const [batchFetchWarning, setBatchFetchWarning] = useState<string | null>(null);

  // ── Cash Patients (ipd_visit) list ────────────────────────────────
  // Seed from the last successful load this session so navigating back to this
  // page paints instantly while the refresh below runs in the background.
  const [allVisits, setAllVisits] = useState<VisitEntity[]>(() => readSnapshot<VisitEntity[]>('pp:visits') ?? []);
  const [loadingVisits, setLoadingVisits] = useState(() => readSnapshot<VisitEntity[]>('pp:visits') === undefined);
  const [visitsError, setVisitsError] = useState<string | null>(null);
  // Set when the active-visits load hits its `top: 5000` cap, matching ServicesPortal's
  // showNotice — lets older visits beyond the cap be found via search instead of vanishing.
  const [visitsTruncated, setVisitsTruncated] = useState(false);
  const [searchVisits, setSearchVisits] = useState('');
  const [region, setRegion] = useState<'all' | 'cairo' | 'alex'>('all');
  const [loadButtonBusy, setLoadButtonBusy] = useState(false);
  const [patientMap, setPatientMap] = useState<Map<string, PatientInfo>>(new Map());
  const [teamMap, setTeamMap] = useState<Map<string, TeamInfo>>(new Map());
  // Visit ids whose patient + care-team detail has already been fetched, so
  // paging back to an earlier page (or re-filtering) never re-requests it.
  const enrichedVisitIdsRef = useRef<Set<string>>(new Set());
  // Mobile cards start collapsed to just the patient name/code — tap the
  // chevron to reveal Visit Ref/Admission/Floor/Level of Care/Assigned Staff
  // without navigating away, so a long list stays scannable.
  const [expandedVisits, setExpandedVisits] = useState<Set<string>>(new Set());

  // Enriches ONLY the visits handed in (the rows currently on screen) rather
  // than the whole 5,000-row result set — the old approach fired hundreds of
  // chunked lookup requests up front and was the main reason the page took so
  // long to settle. Now it's ~3 requests per 15-row page, and results are
  // merged into the shared maps + remembered so each visit is fetched once.
  const enrichVisitsBatch = useCallback(async (allPageVisits: VisitEntity[]) => {
    const visits = allPageVisits.filter((v) => !enrichedVisitIdsRef.current.has(cleanGuid(v.ipd_visitid)));
    if (!visits.length) return;
    visits.forEach((v) => enrichedVisitIdsRef.current.add(cleanGuid(v.ipd_visitid)));
    const patientIds = [...new Set(visits.map((v) => getLookupId(v, 'ipd_patient')).filter(Boolean))];
    const visitIds = visits.map((v) => v.ipd_visitid);

    const [patientResults, shiftResults, followResults] = await Promise.all([
      Promise.all(
        chunkArray(patientIds, CHUNK_SIZE).map((ids) =>
          Ipd_patientsService.getAll({
            select: ['ipd_patientid', 'ipd_patientname', 'ipd_patientcode', 'ipd_age', 'ipd_gender', 'ipd_phonenumber'],
            filter: buildOrFilter('ipd_patientid', ids),
          }).catch((e): { data: Ipd_patientsModel.Ipd_patients[] } => {
            console.warn('Patient batch fetch failed:', e);
            setBatchFetchWarning('Some patient, shift, or follow-up data may be missing — a batch request failed. Try refreshing.');
            return { data: [] };
          }),
        ),
      ),
      Promise.all(
        chunkArray(visitIds, CHUNK_SIZE).map((ids) =>
          Hc_nursingshifthandoversService.getAll({
            select: ['_hc_ipd_visit_value', '_hc_assignednurse_value', 'hc_levelofcare'],
            filter: buildOrFilter('_hc_ipd_visit_value', ids),
            orderBy: ['createdon desc'],
          }).catch((e): { data: ShiftEntity[] } => {
            console.warn('Shift batch fetch failed:', e);
            setBatchFetchWarning('Some patient, shift, or follow-up data may be missing — a batch request failed. Try refreshing.');
            return { data: [] };
          }),
        ),
      ),
      Promise.all(
        chunkArray(visitIds, CHUNK_SIZE).map((ids) =>
          Hc_doctorfollowuptreatmentplansService.getAll({
            select: ['_hc_ipd_visit_value', '_hc_assigneddoctor_value'],
            filter: buildOrFilter('_hc_ipd_visit_value', ids),
            orderBy: ['createdon desc'],
          }).catch((e): { data: FollowupEntity[] } => {
            console.warn('Followup batch fetch failed:', e);
            setBatchFetchWarning('Some patient, shift, or follow-up data may be missing — a batch request failed. Try refreshing.');
            return { data: [] };
          }),
        ),
      ),
    ]);

    const pMap = new Map<string, PatientInfo>();
    patientResults.forEach((r) =>
      (r.data || []).forEach((p) => {
        pMap.set(cleanGuid(p.ipd_patientid), {
          name: p.ipd_patientname,
          code: p.ipd_patientcode,
          age: p.ipd_age,
          gender: p.ipd_gender,
          phone: p.ipd_phonenumber,
        });
      }),
    );

    // Each chunk is already ordered createdon desc and visit ids never span more than one
    // chunk, so the first match seen per visit id is the latest record for that visit.
    const shiftByVisit = new Map<string, ShiftEntity>();
    shiftResults.forEach((r) =>
      (r.data || []).forEach((s) => {
        const vid = getLookupId(s, 'hc_ipd_visit');
        if (vid && !shiftByVisit.has(vid)) shiftByVisit.set(vid, s);
      }),
    );
    const followByVisit = new Map<string, FollowupEntity>();
    followResults.forEach((r) =>
      (r.data || []).forEach((f) => {
        const vid = getLookupId(f, 'hc_ipd_visit');
        if (vid && !followByVisit.has(vid)) followByVisit.set(vid, f);
      }),
    );

    const tMap = new Map<string, TeamInfo>();
    visitIds.forEach((vid) => {
      const cvid = cleanGuid(vid);
      const s = shiftByVisit.get(cvid);
      const f = followByVisit.get(cvid);
      tMap.set(cvid, {
        nurse: s ? getLookupFormattedValue(s, 'hc_assignednurse') || '—' : '—',
        care: s ? formatCare(s.hc_levelofcare) : '—',
        doctor: f ? getLookupFormattedValue(f, 'hc_assigneddoctor') || '—' : '—',
      });
    });

    setPatientMap((prev) => new Map([...prev, ...pMap]));
    setTeamMap((prev) => new Map([...prev, ...tMap]));
  }, []);

  const loadActiveVisits = useCallback(async () => {
    // Spinner only when there's nothing cached to show; a refresh over an
    // existing snapshot runs silently in the background.
    setLoadingVisits(readSnapshot<VisitEntity[]>('pp:visits') === undefined);
    setVisitsError(null);
    // New result set — drop the per-visit enrichment cache and maps so the
    // freshly loaded rows are enriched from scratch, page by page.
    enrichedVisitIdsRef.current = new Set();
    setPatientMap(new Map());
    setTeamMap(new Map());
    try {
      const res = await Ipd_visitsService.getAll({
        select: [
          'ipd_visitid',
          'ipd_patientcode',
          'ipd_name',
          'ipd_floor',
          'ipd_visitbu',
          'ipd_bu',
          'ipd_accommodationstartdate',
          'sickleav_patientname',
          '_ipd_patient_value',
        ],
        filter: `${VIRTUAL_FLOOR_FILTER} and ipd_bu ne 'AHJ' and ipd_visitbu ne 'AHJ' and ipd_financialdischargedate eq null`,
        orderBy: ['createdon desc'],
        top: 5000,
      });
      if (!res.success) throw new Error(res.error?.message || 'Failed to load visits.');
      const visits = res.data || [];
      setVisitsTruncated(visits.length >= 5000);
      setAllVisits(visits);
      writeSnapshot('pp:visits', visits);
      setLoadingVisits(false);
      // Enrichment now happens per visible page (see the effect below), not here.
    } catch (e) {
      console.error('Load visits error:', e);
      setVisitsError(e instanceof Error ? e.message : String(e));
      // Keep the last-known list on screen if a background refresh failed;
      // only blank out when there was nothing cached to fall back to.
      if (readSnapshot<VisitEntity[]>('pp:visits') === undefined) {
        setAllVisits([]);
        setVisitsTruncated(false);
      }
      setLoadingVisits(false);
    }
  }, []);

  useEffect(() => {
    (async () => {
      await loadActiveVisits();
    })();
  }, [loadActiveVisits]);

  const handleApplyRegion = useCallback(async () => {
    setLoadButtonBusy(true);
    try {
      await loadActiveVisits();
    } finally {
      setLoadButtonBusy(false);
    }
  }, [loadActiveVisits]);

  // Was recomputed unmemoized on every render (every keystroke, every unrelated
  // state change) over up to 5,000 rows — memoized so it only reruns when the
  // actual inputs (the loaded visits, region filter, or search term) change.
  const filteredVisits = useMemo(() => {
    let result = allVisits;
    if (assignedVisitIds) {
      result = result.filter((v) => assignedVisitIds.has(cleanGuid(v.ipd_visitid)));
    }
    if (region === 'cairo') {
      result = result.filter(
        (v) => (v.ipd_bu || '').toUpperCase().includes('AMH') || (v.ipd_visitbu || '').toUpperCase().includes('AMH'),
      );
    } else if (region === 'alex') {
      result = result.filter(
        (v) => !(v.ipd_bu || '').toUpperCase().includes('AMH') && !(v.ipd_visitbu || '').toUpperCase().includes('AMH'),
      );
    }
    if (searchVisits.trim()) {
      const term = searchVisits.trim().toUpperCase();
      result = result.filter((v) =>
        `${getVisitPatientName(v)} ${getVisitPatientCode(v)} ${v.ipd_name || ''}`.toUpperCase().includes(term),
      );
    }
    return result;
  }, [allVisits, region, searchVisits, assignedVisitIds]);

  const visitsPage = usePagination(filteredVisits, 15, `${region}|${searchVisits}`);

  // Enrich just the visits on the current page. Re-runs when the page slice
  // changes (paging, searching, filtering, or the initial load resolving);
  // enrichVisitsBatch skips any visit it has already fetched.
  const { pageItems: visitsPageItems } = visitsPage;
  useEffect(() => {
    if (visitsPageItems.length) void enrichVisitsBatch(visitsPageItems);
  }, [visitsPageItems, enrichVisitsBatch]);

  const visitsResultText = loadingVisits
    ? 'Loading visits…'
    : visitsError
      ? 'Load failed'
      : `${filteredVisits.length} visit${filteredVisits.length !== 1 ? 's' : ''} shown`;

  // ── System users (Nurse / Doctor dropdowns) ───────────────────────
  // Fetched lazily the first time an assign panel is opened rather than on
  // every list-page load — the dropdowns don't exist until then.
  const [systemUserOptions, setSystemUserOptions] = useState<SearchableSelectOption[]>([]);
  const systemUsersLoadedRef = useRef(false);
  const ensureSystemUsers = useCallback(async () => {
    if (systemUsersLoadedRef.current) return;
    systemUsersLoadedRef.current = true;
    try {
      setSystemUserOptions(await getSystemUsersList());
    } catch (e) {
      console.error('System users load error:', e);
      systemUsersLoadedRef.current = false; // allow a retry on the next open
      showToast('Could not load the Nurse/Doctor list — assignment dropdowns may be empty. Try refreshing.', 'error');
    }
  }, [showToast]);

  const searchSystemUsers = useCallback(async (query: string): Promise<SearchableSelectOption[]> => {
    const escaped = query.replace(/'/g, "''");
    const res = await SystemusersService.getAll({
      select: ['systemuserid', 'fullname', 'internalemailaddress'],
      filter: `contains(fullname, '${escaped}') or contains(internalemailaddress, '${escaped}')`,
      orderBy: ['fullname asc'],
      top: 50,
    });
    return (res.data || []).map((u) => ({
      value: cleanGuid(u.systemuserid),
      text: u.internalemailaddress ? `${u.fullname} (${u.internalemailaddress})` : u.fullname || u.systemuserid,
    }));
  }, []);

  // ── Detail view (hero + subgrids), shared by Cash & Credit patients ──
  const [currentVisitId, setCurrentVisitId] = useState<string | null>(null);
  const [currentPatientId, setCurrentPatientId] = useState<string | null>(null);
  const [ambulanceSite, setAmbulanceSite] = useState<AmbSite | null>(null);
  const [hero, setHero] = useState<HeroData | null>(null);
  // Request-sequence guards for the three detail loaders below (same technique as
  // ambRequestSeqRef for ambulance search) — each loader bumps its own counter at call start,
  // captures that value, and only applies its response if the counter still matches once the
  // request resolves. Opening visit A then quickly opening visit B bumps the counter again, so
  // a slower response for A that lands after B's is discarded instead of overwriting B's screen.
  const teamInfoSeqRef = useRef(0);
  const shiftsSeqRef = useRef(0);
  const followupsSeqRef = useRef(0);

  const [shifts, setShifts] = useState<ShiftEntity[]>([]);
  const [loadingShifts, setLoadingShifts] = useState(false);
  const [shiftsError, setShiftsError] = useState<string | null>(null);
  const [assignedNurseId, setAssignedNurseId] = useState<string | null>(null);

  const [followups, setFollowups] = useState<FollowupEntity[]>([]);
  const [loadingFollowups, setLoadingFollowups] = useState(false);
  const [followupsError, setFollowupsError] = useState<string | null>(null);

  const [nursePanel, setNursePanel] = useState<NursePanelState>(DEFAULT_NURSE_PANEL);
  const [doctorPanel, setDoctorPanel] = useState<DoctorPanelState>(DEFAULT_DOCTOR_PANEL);
  // The "edit" mode of these panels (opened by clicking an existing shift/
  // follow-up row) previously had no permission check at all — only the
  // "new assignment" entry buttons were gated. Anyone who could view the
  // Patients list could open an existing assignment and change its nurse/
  // doctor. This locks the whole panel (not just the Save button) down to
  // the same create/edit rules as everywhere else.
  const nurseFormReadOnly = nursePanel.mode === 'edit' ? !canEditShiftFromPatients || access.isReadOnlyRecord('shiftHandover', nursePanel.nurseId) : !canAssignNurse;
  const doctorFormReadOnly = doctorPanel.mode === 'edit' ? !canEditFollowUpFromPatients || access.isReadOnlyRecord('doctorFollowUp', doctorPanel.doctorId) : !canAssignDoctor;
  const [nurseErrors, setNurseErrors] = useState<{ nurseId?: string; care?: string; start?: string; end?: string }>({});
  const [doctorErrors, setDoctorErrors] = useState<{ doctorId?: string; visitDate?: string; nextDate?: string }>({});

  const loadDetailTeamInfo = useCallback(async (visitId: string, site: AmbSite | null) => {
    const seq = ++teamInfoSeqRef.current;
    try {
      const filterField = site === 'amh' ? AMB_VALUE_KEY : site === 'alex' ? AMB_ALEX_VALUE_KEY : '_hc_ipd_visit_value';
      const filter = `${filterField} eq ${cleanGuid(visitId)}`;
      const [sr, fr] = await Promise.all([
        Hc_nursingshifthandoversService.getAll({
          select: [filterField, '_hc_assignednurse_value'] as string[],
          filter,
          orderBy: ['createdon desc'],
          top: 1,
        }),
        Hc_doctorfollowuptreatmentplansService.getAll({
          select: [filterField, '_hc_assigneddoctor_value'] as string[],
          filter,
          orderBy: ['createdon desc'],
          top: 1,
        }),
      ]);
      // Discard if a newer call to this same loader has started since — the user opened a
      // different visit while this request was in flight, so its data is already stale.
      if (teamInfoSeqRef.current !== seq) return;
      const nurse = sr.data?.[0] ? getLookupFormattedValue(sr.data[0], 'hc_assignednurse') || '—' : '—';
      const doctor = fr.data?.[0] ? getLookupFormattedValue(fr.data[0], 'hc_assigneddoctor') || '—' : '—';
      setHero((h) => (h ? { ...h, nurse, doctor } : h));
      setAssignedNurseId(sr.data?.[0] ? getLookupId(sr.data[0], 'hc_assignednurse') || null : null);
    } catch (e) {
      console.warn('Team info load failed:', e);
    }
  }, []);

  const loadShifts = useCallback(async (visitId: string, site: AmbSite | null) => {
    const seq = ++shiftsSeqRef.current;
    setLoadingShifts(true);
    setShiftsError(null);
    try {
      const filterField = site === 'amh' ? AMB_VALUE_KEY : site === 'alex' ? AMB_ALEX_VALUE_KEY : '_hc_ipd_visit_value';
      const res = await Hc_nursingshifthandoversService.getAll({
        select: ['hc_nursingshifthandoverid', 'hc_shiftid', '_hc_assignednurse_value', 'hc_shiststarttime', 'hc_shiftendtime'],
        filter: `${filterField} eq ${cleanGuid(visitId)}`,
        orderBy: ['hc_shiststarttime desc'],
        top: 50,
      });
      // Same "still the latest call?" guard as loadDetailTeamInfo above.
      if (shiftsSeqRef.current !== seq) return;
      if (!res.success) throw new Error(res.error?.message || 'Failed to load nursing shifts.');
      setShifts(res.data || []);
    } catch (e) {
      if (shiftsSeqRef.current !== seq) return;
      console.error('Load shifts error:', e);
      setShiftsError(e instanceof Error ? e.message : String(e));
      setShifts([]);
    } finally {
      if (shiftsSeqRef.current === seq) setLoadingShifts(false);
    }
  }, []);

  // Currently assigned nurse's shift(s) surface first; the rest stay ordered by shift start time.
  const orderedShifts = useMemo(() => {
    if (!assignedNurseId) return shifts;
    const assigned = shifts.filter((s) => getLookupId(s, 'hc_assignednurse') === assignedNurseId);
    const rest = shifts.filter((s) => getLookupId(s, 'hc_assignednurse') !== assignedNurseId);
    return [...assigned, ...rest];
  }, [shifts, assignedNurseId]);

  // Pagination for the two per-visit tables in the detail view — reset to page 1
  // whenever a different visit is opened.
  const nurseShiftsPage = usePagination(orderedShifts, 15, currentVisitId);
  const followupsPage = usePagination(followups, 15, currentVisitId);

  const loadFollowups = useCallback(async (visitId: string, site: AmbSite | null) => {
    const seq = ++followupsSeqRef.current;
    setLoadingFollowups(true);
    setFollowupsError(null);
    try {
      const filterField = site === 'amh' ? AMB_VALUE_KEY : site === 'alex' ? AMB_ALEX_VALUE_KEY : '_hc_ipd_visit_value';
      const res = await Hc_doctorfollowuptreatmentplansService.getAll({
        select: ['hc_doctorfollowuptreatmentplanid', '_hc_assigneddoctor_value', 'hc_visitdate', 'hc_nextfollowupdate', 'hc_diagnosis'],
        filter: `${filterField} eq ${cleanGuid(visitId)}`,
        orderBy: ['hc_visitdate desc'],
        top: 50,
      });
      // Same "still the latest call?" guard as loadShifts/loadDetailTeamInfo above.
      if (followupsSeqRef.current !== seq) return;
      if (!res.success) throw new Error(res.error?.message || 'Failed to load follow-ups.');
      setFollowups(res.data || []);
    } catch (e) {
      if (followupsSeqRef.current !== seq) return;
      console.error('Load followups error:', e);
      setFollowupsError(e instanceof Error ? e.message : String(e));
      setFollowups([]);
    } finally {
      if (followupsSeqRef.current === seq) setLoadingFollowups(false);
    }
  }, []);

  // Nurse/doctor assignments made elsewhere (Nursing Handover Portal /
  // Doctor Follow-up Portal write to these same tables) leave this detail
  // view stale until this refetches — only while a patient detail for the
  // affected visit is actually open, so this stays a no-op the rest of the
  // time. See dataInvalidation.ts.
  useEffect(
    () =>
      onInvalidate('nursingshifthandovers', () => {
        if (view === 'detail' && currentVisitId) loadShifts(currentVisitId, ambulanceSite);
      }),
    [view, currentVisitId, ambulanceSite, loadShifts],
  );
  useEffect(
    () =>
      onInvalidate('doctorfollowuptreatmentplans', () => {
        if (view === 'detail' && currentVisitId) loadFollowups(currentVisitId, ambulanceSite);
      }),
    [view, currentVisitId, ambulanceSite, loadFollowups],
  );

  const handleOpenVisitDetail = useCallback(
    (v: VisitEntity) => {
      const pid = getLookupId(v, 'ipd_patient');
      const patient = patientMap.get(pid);
      setAmbulanceSite(null);
      setLastPortalTab('visits');
      setCurrentVisitId(v.ipd_visitid);
      setCurrentPatientId(pid || null);
      setNursePanel(DEFAULT_NURSE_PANEL);
      setDoctorPanel(DEFAULT_DOCTOR_PANEL);
      setHero({
        name: patient?.name || getVisitPatientName(v) || 'Unknown Patient',
        code: patient?.code || getVisitPatientCode(v),
        floorLabel: v.ipd_floor || '—',
        isAmbulance: false,
        age: patient?.age ? `${patient.age} yrs` : '—',
        gender: patient?.gender || '—',
        phone: patient?.phone || '—',
        admission: fmtDateLong(v.ipd_accommodationstartdate),
        nurse: '—',
        doctor: '—',
      });
      setView('detail');
      loadDetailTeamInfo(v.ipd_visitid, null);
      loadShifts(v.ipd_visitid, null);
      loadFollowups(v.ipd_visitid, null);
    },
    [patientMap, loadDetailTeamInfo, loadShifts, loadFollowups],
  );

  const handleBackToPortal = useCallback(() => {
    setView('list');
    setMainTab(lastPortalTab);
  }, [lastPortalTab]);

  // ── Credit Patients (ambulance / vrt_visitmgtvisit) ───────────────
  const [ambSearch, setAmbSearch] = useState('');
  const [ambRegion, setAmbRegion] = useState<'all' | 'cairo' | 'alex'>('all');
  // Raw fetch results + resolved staff, kept separately from the region-filtered/grouped view
  // below so switching Cairo/Alexandria/All doesn't require re-hitting the network.
  const [ambRecordsAll, setAmbRecordsAll] = useState<AmbulanceRecord[]>([]);
  const [ambStaffMaps, setAmbStaffMaps] = useState<{ nurseMap: Map<string, string>; doctorMap: Map<string, string> }>({
    nurseMap: new Map(),
    doctorMap: new Map(),
  });
  const [ambRecordCount, setAmbRecordCount] = useState(0);
  const [loadingAmb, setLoadingAmb] = useState(false);
  const [ambError, setAmbError] = useState<string | null>(null);
  const [ambLoadedOnce, setAmbLoadedOnce] = useState(false);
  const [ambQueryWasEmpty, setAmbQueryWasEmpty] = useState(true);
  // Set when the ambulance-history queries (no search term) hit their `top` cap, so older
  // credit-patient history beyond that cap doesn't just silently vanish from the list.
  const [ambHistoryTruncated, setAmbHistoryTruncated] = useState(false);
  // Credit-patient group cards start collapsed (like the Cash-patient cards),
  // showing just the header until the user opts to expand one.
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const ambSearchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped on every loadAmbulanceVisits call; a response only gets applied if this still
  // matches the sequence number it was issued under — otherwise a slower, superseded search
  // (e.g. the previous keystroke's debounced request) has landed after a newer one and is
  // discarded instead of clobbering the newer results.
  const ambRequestSeqRef = useRef(0);

  // Shared by both sites — fetches shift/follow-up staff for a batch of ambulance visit ids
  // through whichever lookup field (Cairo's hc_ambulancevisit or Alexandria's
  // hc_ambulancevisit_alex) actually points at that table.
  const fetchAmbStaffFor = useCallback(async (ids: string[], field: string, valueKey: string) => {
    const nurseMap = new Map<string, string>();
    const doctorMap = new Map<string, string>();
    if (!ids.length) return { nurseMap, doctorMap };
    const idChunks = chunkArray(ids, CHUNK_SIZE);
    const [shiftResults, followResults] = await Promise.all([
      Promise.all(
        idChunks.map((c) =>
          Hc_nursingshifthandoversService.getAll({
            select: [valueKey, '_hc_assignednurse_value'],
            filter: buildOrFilter(valueKey, c),
            orderBy: ['createdon desc'],
          }).catch((e): { data: ShiftEntity[] } => {
            console.warn('Ambulance shift batch fetch failed:', e);
            setBatchFetchWarning('Some patient, shift, or follow-up data may be missing — a batch request failed. Try refreshing.');
            return { data: [] };
          }),
        ),
      ),
      Promise.all(
        idChunks.map((c) =>
          Hc_doctorfollowuptreatmentplansService.getAll({
            select: [valueKey, '_hc_assigneddoctor_value'],
            filter: buildOrFilter(valueKey, c),
            orderBy: ['createdon desc'],
          }).catch((e): { data: FollowupEntity[] } => {
            console.warn('Ambulance followup batch fetch failed:', e);
            setBatchFetchWarning('Some patient, shift, or follow-up data may be missing — a batch request failed. Try refreshing.');
            return { data: [] };
          }),
        ),
      ),
    ]);
    shiftResults.forEach((r) =>
      (r.data || []).forEach((s) => {
        const vid = getLookupId(s, field);
        if (vid && !nurseMap.has(vid)) nurseMap.set(vid, getLookupFormattedValue(s, 'hc_assignednurse') || '—');
      }),
    );
    followResults.forEach((r) =>
      (r.data || []).forEach((f) => {
        const vid = getLookupId(f, field);
        if (vid && !doctorMap.has(vid)) doctorMap.set(vid, getLookupFormattedValue(f, 'hc_assigneddoctor') || '—');
      }),
    );
    return { nurseMap, doctorMap };
  }, []);

  const enrichAmbulanceStaff = useCallback(
    async (records: AmbulanceRecord[]) => {
      const amhIds = records.filter((r) => r._ambSite === 'amh').map((r) => cleanGuid(r.vrt_visitmgtvisitid));
      const alexIds = records.filter((r) => r._ambSite === 'alex').map((r) => cleanGuid(r.vrt_visitmgtvisitid));
      const [amh, alex] = await Promise.all([
        fetchAmbStaffFor(amhIds, AMB_FIELD, AMB_VALUE_KEY),
        fetchAmbStaffFor(alexIds, AMB_ALEX_FIELD, AMB_ALEX_VALUE_KEY),
      ]);
      return {
        nurseMap: new Map([...amh.nurseMap, ...alex.nurseMap]),
        doctorMap: new Map([...amh.doctorMap, ...alex.doctorMap]),
      };
    },
    [fetchAmbStaffFor],
  );

  // Cairo (AMH) — vrt_visitmgtvisits
  const loadAmhAmbulanceVisits = useCallback(async (trimmed: string): Promise<AmbulanceRecord[]> => {
    if (!trimmed) {
      // "History" — ambulance visits that already have a nursing shift or doctor
      // follow-up pointing at them.
      const [shiftRes, followRes] = await Promise.all([
        Hc_nursingshifthandoversService.getAll({
          select: [AMB_VALUE_KEY],
          filter: `${AMB_VALUE_KEY} ne null`,
          orderBy: ['createdon desc'],
          top: 2000,
        }),
        Hc_doctorfollowuptreatmentplansService.getAll({
          select: [AMB_VALUE_KEY],
          filter: `${AMB_VALUE_KEY} ne null`,
          orderBy: ['createdon desc'],
          top: 2000,
        }),
      ]);
      // Either query hitting its `top: 2000` cap means older history rows beyond that
      // cap were silently left out — surface that instead of the list just looking complete.
      if ((shiftRes.data?.length || 0) >= 2000 || (followRes.data?.length || 0) >= 2000) {
        setAmbHistoryTruncated(true);
      }
      const activeIds = new Set<string>();
      (shiftRes.data || []).forEach((s) => {
        const id = getLookupId(s, AMB_FIELD);
        if (id) activeIds.add(id);
      });
      (followRes.data || []).forEach((f) => {
        const id = getLookupId(f, AMB_FIELD);
        if (id) activeIds.add(id);
      });
      if (!activeIds.size) return [];
      const chunkResults = await Promise.all(
        chunkArray([...activeIds], CHUNK_SIZE).map((ids) =>
          Vrt_visitmgtvisitsService.getAll({
            select: AMB_SELECT_FIELDS,
            filter: `(${buildOrFilter('vrt_visitmgtvisitid', ids)}) and vrt_visitclassificationid eq 3`,
            orderBy: ['vrt_createddate desc'],
          }).catch((e): { data: AmbulanceEntity[] } => {
            console.warn('Ambulance history batch fetch failed (Cairo):', e);
            setBatchFetchWarning('Some patient, shift, or follow-up data may be missing — a batch request failed. Try refreshing.');
            return { data: [] };
          }),
        ),
      );
      return chunkResults.flatMap((r) => (r.data || []).map((rec) => toAmbRecord(rec, 'amh')));
    }
    const escaped = trimmed.replace(/'/g, "''");
    const isGuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(trimmed);
    const isNumber = /^\d+(\.\d+)?$/.test(trimmed);
    let cond = `contains(vrt_patientcode, '${escaped}') or contains(vrt_patientenname, '${escaped}') or contains(vrt_patientarname, '${escaped}') or contains(vrt_invoicecode, '${escaped}') or contains(vrt_patientphone, '${escaped}')`;
    if (isGuid) cond += ` or vrt_visitmgtvisitid eq ${trimmed}`;
    if (isNumber) {
      const n = parseFloat(trimmed);
      cond += ` or vrt_externalprimarykey eq ${n} or vrt_externalprimarykey eq ${n.toFixed(2)}`;
    }
    const res = await Vrt_visitmgtvisitsService.getAll({
      select: AMB_SELECT_FIELDS,
      filter: `(${cond}) and (vrt_visitclassificationid eq 3 or vrt_visitclassificationid eq null)`,
      orderBy: ['vrt_createddate desc'],
      top: 150,
    });
    if (!res.success) throw new Error(res.error?.message || 'Search failed (Cairo).');
    return (res.data || []).map((rec) => toAmbRecord(rec, 'amh'));
  }, []);

  // Alexandria — vrt_visitmgtvisit_ancs (same shape/rules as Cairo above, through the
  // hc_ambulancevisit_alex lookup and its own table).
  const loadAlexAmbulanceVisits = useCallback(async (trimmed: string): Promise<AmbulanceRecord[]> => {
    if (!trimmed) {
      const [shiftRes, followRes] = await Promise.all([
        Hc_nursingshifthandoversService.getAll({
          select: [AMB_ALEX_VALUE_KEY],
          filter: `${AMB_ALEX_VALUE_KEY} ne null`,
          orderBy: ['createdon desc'],
          top: 2000,
        }),
        Hc_doctorfollowuptreatmentplansService.getAll({
          select: [AMB_ALEX_VALUE_KEY],
          filter: `${AMB_ALEX_VALUE_KEY} ne null`,
          orderBy: ['createdon desc'],
          top: 2000,
        }),
      ]);
      // Either query hitting its `top: 2000` cap means older history rows beyond that
      // cap were silently left out — surface that instead of the list just looking complete.
      if ((shiftRes.data?.length || 0) >= 2000 || (followRes.data?.length || 0) >= 2000) {
        setAmbHistoryTruncated(true);
      }
      const activeIds = new Set<string>();
      (shiftRes.data || []).forEach((s) => {
        const id = getLookupId(s, AMB_ALEX_FIELD);
        if (id) activeIds.add(id);
      });
      (followRes.data || []).forEach((f) => {
        const id = getLookupId(f, AMB_ALEX_FIELD);
        if (id) activeIds.add(id);
      });
      if (!activeIds.size) return [];
      const chunkResults = await Promise.all(
        chunkArray([...activeIds], CHUNK_SIZE).map((ids) =>
          Vrt_visitmgtvisit_ancsService.getAll({
            select: AMB_ALEX_SELECT_FIELDS,
            filter: `(${buildOrFilter('vrt_visitmgtvisit_ancid', ids)}) and vrt_visitclassificationid eq 3`,
            orderBy: ['vrt_createddate desc'],
          }).catch((e): { data: AmbulanceAlexEntity[] } => {
            console.warn('Ambulance history batch fetch failed (Alexandria):', e);
            setBatchFetchWarning('Some patient, shift, or follow-up data may be missing — a batch request failed. Try refreshing.');
            return { data: [] };
          }),
        ),
      );
      return chunkResults.flatMap((r) => (r.data || []).map((rec) => toAmbRecord(rec, 'alex')));
    }
    const escaped = trimmed.replace(/'/g, "''");
    const isGuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(trimmed);
    const isNumber = /^\d+(\.\d+)?$/.test(trimmed);
    let cond = `contains(vrt_patientcode, '${escaped}') or contains(vrt_patientenname, '${escaped}') or contains(vrt_patientarname, '${escaped}') or contains(vrt_invoicecode, '${escaped}') or contains(vrt_patientphone, '${escaped}')`;
    if (isGuid) cond += ` or vrt_visitmgtvisit_ancid eq ${trimmed}`;
    if (isNumber) {
      const n = parseFloat(trimmed);
      cond += ` or vrt_externalprimarykey eq ${n} or vrt_externalprimarykey eq ${n.toFixed(2)}`;
    }
    const res = await Vrt_visitmgtvisit_ancsService.getAll({
      select: AMB_ALEX_SELECT_FIELDS,
      filter: `(${cond}) and (vrt_visitclassificationid eq 3 or vrt_visitclassificationid eq null)`,
      orderBy: ['vrt_createddate desc'],
      top: 150,
    });
    if (!res.success) throw new Error(res.error?.message || 'Search failed (Alexandria).');
    return (res.data || []).map((rec) => toAmbRecord(rec, 'alex'));
  }, []);

  const loadAmbulanceVisits = useCallback(
    async (query: string) => {
      // Capture this call's sequence number now — if a newer call starts before this one's
      // response lands, ambRequestSeqRef.current will have moved on and we discard silently.
      const seq = ++ambRequestSeqRef.current;
      setLoadingAmb(true);
      setAmbError(null);
      const trimmed = query.trim();
      setAmbQueryWasEmpty(!trimmed);
      setAmbHistoryTruncated(false);
      try {
        const [amhRecords, alexRecords] = await Promise.all([
          loadAmhAmbulanceVisits(trimmed).catch((e): AmbulanceRecord[] => {
            console.warn('Cairo ambulance load failed:', e);
            setBatchFetchWarning('Some patient, shift, or follow-up data may be missing — a batch request failed. Try refreshing.');
            return [];
          }),
          loadAlexAmbulanceVisits(trimmed).catch((e): AmbulanceRecord[] => {
            console.warn('Alexandria ambulance load failed:', e);
            setBatchFetchWarning('Some patient, shift, or follow-up data may be missing — a batch request failed. Try refreshing.');
            return [];
          }),
        ]);
        const records = [...amhRecords, ...alexRecords];

        // A newer search superseded this one while the network round-trip above was in
        // flight — its results are already in state (or on the way), so drop these.
        if (ambRequestSeqRef.current !== seq) return;

        setAmbRecordCount(records.length);
        const { nurseMap, doctorMap } = await enrichAmbulanceStaff(records);
        if (ambRequestSeqRef.current !== seq) return;
        setAmbRecordsAll(records);
        setAmbStaffMaps({ nurseMap, doctorMap });
      } catch (e) {
        if (ambRequestSeqRef.current !== seq) return;
        console.error('Load ambulance visits error:', e);
        setAmbError(e instanceof Error ? e.message : String(e));
        setAmbRecordsAll([]);
        setAmbRecordCount(0);
      } finally {
        if (ambRequestSeqRef.current === seq) {
          setLoadingAmb(false);
          setAmbLoadedOnce(true);
        }
      }
    },
    [enrichAmbulanceStaff, loadAmhAmbulanceVisits, loadAlexAmbulanceVisits],
  );

  // Region filter (All / Cairo / Alexandria) is applied client-side against the already-fetched
  // records — same pattern as the Cash Patients tab's `region` filter — so switching it doesn't
  // re-hit the network.
  const ambGroups = useMemo(() => {
    const { nurseMap, doctorMap } = ambStaffMaps;
    let filtered =
      ambRegion === 'all' ? ambRecordsAll : ambRecordsAll.filter((r) => (ambRegion === 'cairo' ? r._ambSite === 'amh' : r._ambSite === 'alex'));
    if (assignedVisitIds) {
      filtered = filtered.filter((r) => assignedVisitIds.has(cleanGuid(r.vrt_visitmgtvisitid)));
    }
    const groupMap = new Map<string, AmbGroup>();
    filtered.forEach((r) => {
      const key = r.vrt_patientcode || `${r.vrt_patientenname || ''}|${r.vrt_patientarname || ''}`;
      if (!groupMap.has(key)) {
        groupMap.set(key, {
          key,
          code: r.vrt_patientcode || '',
          enName: r.vrt_patientenname || '',
          arName: r.vrt_patientarname || '',
          phone: r.vrt_patientphone || '',
          gender: r.vrt_genderenname || r.vrt_genderarname || '',
          dob: r.vrt_dateofbirth || '',
          visits: [],
        });
      }
      const gid = cleanGuid(r.vrt_visitmgtvisitid);
      groupMap.get(key)!.visits.push({ record: r, nurse: nurseMap.get(gid) || '—', doctor: doctorMap.get(gid) || '—' });
    });
    return [...groupMap.values()];
  }, [ambRecordsAll, ambStaffMaps, ambRegion, assignedVisitIds]);

  // 15 credit patients per page — the same slice drives both the grouped
  // (<=900px) and flat (desktop) renderings of this list.
  const ambPage = usePagination(ambGroups, 15, `${ambRegion}|${ambSearch}`);

  const handleAmbSearchChange = useCallback(
    (val: string) => {
      setAmbSearch(val);
      if (ambSearchDebounceRef.current) clearTimeout(ambSearchDebounceRef.current);
      ambSearchDebounceRef.current = setTimeout(() => {
        loadAmbulanceVisits(val);
      }, 400);
    },
    [loadAmbulanceVisits],
  );

  useEffect(
    () => () => {
      if (ambSearchDebounceRef.current) clearTimeout(ambSearchDebounceRef.current);
    },
    [],
  );

  const handleSwitchTab = useCallback(
    (tab: 'visits' | 'credit') => {
      setMainTab(tab);
      setView('list');
      setLastPortalTab(tab);
      if (tab === 'credit') loadAmbulanceVisits(ambSearch);
    },
    [ambSearch, loadAmbulanceVisits],
  );

  const toggleAmbGroup = useCallback((key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handleOpenAmbulanceVisit = useCallback(
    (record: AmbulanceRecord) => {
      const visitId = record.vrt_visitmgtvisitid;
      const enName = record.vrt_patientenname || '';
      const arName = record.vrt_patientarname || '';
      const displayName = enName && arName ? `${enName} / ${arName}` : enName || arName || 'Unknown Patient';
      const genderEn = record.vrt_genderenname || record.vrt_genderarname || '';
      const dob = record.vrt_dateofbirth ? new Date(record.vrt_dateofbirth) : null;
      const age = dob && !Number.isNaN(dob.getTime()) ? `${Math.floor((Date.now() - dob.getTime()) / 31557600000)} yrs` : '—';

      setAmbulanceSite(record._ambSite);
      setLastPortalTab('credit');
      setCurrentVisitId(visitId);
      setCurrentPatientId(visitId); // sentinel — not a real ipd_patient id, only used to know a patient context exists
      setNursePanel(DEFAULT_NURSE_PANEL);
      setDoctorPanel(DEFAULT_DOCTOR_PANEL);
      setHero({
        name: displayName,
        code: record.vrt_patientcode || '',
        floorLabel: record._ambSite === 'alex' ? 'Ambulance Visit — Alexandria' : 'Ambulance Visit — Cairo',
        isAmbulance: true,
        age,
        gender: genderEn || '—',
        phone: record.vrt_patientphone || '—',
        admission: fmtDateLong(record.vrt_arrivaldatetime),
        nurse: '—',
        doctor: '—',
      });
      setView('detail');
      loadDetailTeamInfo(visitId, record._ambSite);
      loadShifts(visitId, record._ambSite);
      loadFollowups(visitId, record._ambSite);
    },
    [loadDetailTeamInfo, loadShifts, loadFollowups],
  );

  // ── Nurse shift panel ──────────────────────────────────────────────
  const handleAssignNurseClick = useCallback(() => {
    void ensureSystemUsers();
    setNurseErrors({});
    setNursePanel((p) => {
      if (p.open) return { ...p, open: false };
      return { ...DEFAULT_NURSE_PANEL, open: true, mode: 'new', start: toLocalISO(new Date()) };
    });
  }, [ensureSystemUsers]);

  const handleCloseNursePanel = useCallback(() => {
    setNurseErrors({});
    setNursePanel((p) => ({ ...p, open: false }));
  }, []);
  useOverlayDismiss(nursePanel.open, handleCloseNursePanel);

  const handleEditNurseShift = useCallback(async (id: string) => {
    setNurseErrors({});
    setNursePanel({ ...DEFAULT_NURSE_PANEL, open: true, mode: 'edit', shiftId: id });
    try {
      const res = await Hc_nursingshifthandoversService.get(id, {
        select: ['hc_shiststarttime', 'hc_shiftendtime', '_hc_assignednurse_value', 'hc_levelofcare'],
      });
      if (!res.success || !res.data) throw new Error(res.error?.message || 'Failed to load shift.');
      const r = res.data;
      setNursePanel((p) => ({
        ...p,
        nurseId: getLookupId(r, 'hc_assignednurse'),
        nurseLabel: getLookupFormattedValue(r, 'hc_assignednurse'),
        care: r.hc_levelofcare !== undefined && r.hc_levelofcare !== null ? String(r.hc_levelofcare) : '',
        start: isoToLocalInput(r.hc_shiststarttime),
        end: isoToLocalInput(r.hc_shiftendtime),
      }));
    } catch (e) {
      showToast(`Load failed: ${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  }, [showToast]);

  const handleSaveNurseShift = useCallback(async () => {
    const { shiftId, nurseId, care, start, end } = nursePanel;
    const errors: typeof nurseErrors = {};
    if (!nurseId) errors.nurseId = 'Please select a nurse.';
    if (!care) errors.care = 'Level of Care is required.';
    if (!start) errors.start = 'Shift Start is required.';
    if (end && start && new Date(end).getTime() <= new Date(start).getTime()) {
      errors.end = 'Shift End must be after Shift Start.';
    }
    setNurseErrors(errors);
    if (Object.keys(errors).length > 0) {
      showToast('Please fix the highlighted fields.', 'error');
      return;
    }
    // A new (non-ambulance) shift needs a patient to bind to — without one it would still
    // save successfully but with no link to any patient, silently.
    if (!shiftId && !ambulanceSite && !currentPatientId) {
      showToast('Could not resolve a patient for this visit — cannot save.', 'error');
      return;
    }
    setNursePanel((p) => ({ ...p, saving: true }));
    try {
      if (shiftId) {
        const payload: Partial<Hc_nursingshifthandoversModel.Hc_nursingshifthandoversBase> = {
          'hc_AssignedNurse@odata.bind': `/systemusers(${cleanGuid(nurseId)})`,
        };
        // Shift End is only unlocked in edit mode while it's still unset (see the
        // DateTimeField's `disabled` prop below) — once set it's locked again, so this
        // only ever fires for a newly-entered value, never an edit of an existing one.
        if (end) payload.hc_shiftendtime = new Date(end).toISOString();
        const result = await Hc_nursingshifthandoversService.update(shiftId, payload);
        if (!result.success) throw new Error(result.error?.message || 'Update failed.');
        showToast('Nurse assignment updated.', 'success');
      } else {
        const payload: Partial<Hc_nursingshifthandoversModel.Hc_nursingshifthandoversBase> = {
          hc_shiststarttime: new Date(start).toISOString(),
          hc_levelofcare: parseInt(care, 10) as Hc_nursingshifthandoversModel.Hc_nursingshifthandovershc_levelofcare,
        };
        if (end) payload.hc_shiftendtime = new Date(end).toISOString();
        if (ambulanceSite && currentVisitId) {
          const bind = ambBind(ambulanceSite, currentVisitId);
          payload[bind.field] = bind.value;
        } else if (currentVisitId) {
          payload['hc_ipd_Visit@odata.bind'] = `/ipd_visits(${cleanGuid(currentVisitId)})`;
          if (currentPatientId) payload['hc_ipd_Patient@odata.bind'] = `/ipd_patients(${cleanGuid(currentPatientId)})`;
        }
        payload['hc_AssignedNurse@odata.bind'] = `/systemusers(${cleanGuid(nurseId)})`;
        const result = await Hc_nursingshifthandoversService.create(
          payload as Omit<Hc_nursingshifthandoversModel.Hc_nursingshifthandoversBase, 'hc_nursingshifthandoverid'>,
        );
        if (!result.success) throw new Error(result.error?.message || 'Save failed.');
        showToast('Shift saved.', 'success');
      }
      invalidate('nursingshifthandovers');
      setNursePanel((p) => ({ ...p, open: false, saving: false }));
      if (currentVisitId) {
        await Promise.all([loadShifts(currentVisitId, ambulanceSite), loadDetailTeamInfo(currentVisitId, ambulanceSite)]);
      }
    } catch (e) {
      showToast(`Save failed: ${e instanceof Error ? e.message : String(e)}`, 'error');
      setNursePanel((p) => ({ ...p, saving: false }));
    }
  }, [nursePanel, ambulanceSite, currentVisitId, currentPatientId, loadShifts, loadDetailTeamInfo, showToast]);

  // ── Doctor follow-up panel ─────────────────────────────────────────
  const handleAssignDoctorClick = useCallback(() => {
    void ensureSystemUsers();
    setDoctorErrors({});
    setDoctorPanel((p) => {
      if (p.open) return { ...p, open: false };
      return { ...DEFAULT_DOCTOR_PANEL, open: true, mode: 'new', visitDate: new Date().toISOString().split('T')[0] };
    });
  }, [ensureSystemUsers]);

  const handleCloseDoctorPanel = useCallback(() => {
    setDoctorErrors({});
    setDoctorPanel((p) => ({ ...p, open: false }));
  }, []);
  useOverlayDismiss(doctorPanel.open, handleCloseDoctorPanel);

  const handleEditDoctorFollowup = useCallback(async (id: string) => {
    setDoctorErrors({});
    setDoctorPanel({ ...DEFAULT_DOCTOR_PANEL, open: true, mode: 'edit', followupId: id });
    try {
      const res = await Hc_doctorfollowuptreatmentplansService.get(id, {
        select: ['hc_visitdate', 'hc_nextfollowupdate', '_hc_assigneddoctor_value'],
      });
      if (!res.success || !res.data) throw new Error(res.error?.message || 'Failed to load follow-up.');
      const r = res.data;
      setDoctorPanel((p) => ({
        ...p,
        doctorId: getLookupId(r, 'hc_assigneddoctor'),
        doctorLabel: getLookupFormattedValue(r, 'hc_assigneddoctor'),
        visitDate: r.hc_visitdate ? r.hc_visitdate.split('T')[0] : '',
        nextDate: r.hc_nextfollowupdate ? r.hc_nextfollowupdate.split('T')[0] : '',
      }));
    } catch (e) {
      showToast(`Load failed: ${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  }, [showToast]);

  const handleSaveDoctorFollowup = useCallback(async () => {
    const { followupId, doctorId, visitDate, nextDate } = doctorPanel;
    const errors: typeof doctorErrors = {};
    if (!doctorId) errors.doctorId = 'Please select a doctor.';
    if (!visitDate) errors.visitDate = 'Visit Date is required.';
    if (nextDate && visitDate && nextDate < visitDate) {
      errors.nextDate = 'Next Follow-up cannot be before Visit Date.';
    }
    setDoctorErrors(errors);
    if (Object.keys(errors).length > 0) {
      showToast('Please fix the highlighted fields.', 'error');
      return;
    }
    // A new (non-ambulance) follow-up needs a patient to bind to — without one it would still
    // save successfully but with no link to any patient, silently.
    if (!followupId && !ambulanceSite && !currentPatientId) {
      showToast('Could not resolve a patient for this visit — cannot save.', 'error');
      return;
    }
    setDoctorPanel((p) => ({ ...p, saving: true }));
    try {
      if (followupId) {
        const payload: Partial<Hc_doctorfollowuptreatmentplansModel.Hc_doctorfollowuptreatmentplansBase> = {
          'hc_AssignedDoctor@odata.bind': `/systemusers(${cleanGuid(doctorId)})`,
        };
        // Next Follow-up is only unlocked in edit mode while it's still unset (see the
        // DateTimeField's `disabled` prop below) — once set it's locked again, so this
        // only ever fires for a newly-entered value, never an edit of an existing one.
        if (nextDate) payload.hc_nextfollowupdate = nextDate;
        const result = await Hc_doctorfollowuptreatmentplansService.update(followupId, payload);
        if (!result.success) throw new Error(result.error?.message || 'Update failed.');
        showToast('Doctor assignment updated.', 'success');
      } else {
        const payload: Partial<Hc_doctorfollowuptreatmentplansModel.Hc_doctorfollowuptreatmentplansBase> = {
          hc_visitdate: visitDate,
        };
        if (nextDate) payload.hc_nextfollowupdate = nextDate;
        if (ambulanceSite && currentVisitId) {
          const bind = ambBind(ambulanceSite, currentVisitId);
          payload[bind.field] = bind.value;
        } else if (currentVisitId) {
          payload['hc_ipd_Visit@odata.bind'] = `/ipd_visits(${cleanGuid(currentVisitId)})`;
          if (currentPatientId) payload['hc_ipd_Patient@odata.bind'] = `/ipd_patients(${cleanGuid(currentPatientId)})`;
        }
        payload['hc_AssignedDoctor@odata.bind'] = `/systemusers(${cleanGuid(doctorId)})`;
        const result = await Hc_doctorfollowuptreatmentplansService.create(
          payload as Omit<Hc_doctorfollowuptreatmentplansModel.Hc_doctorfollowuptreatmentplansBase, 'hc_doctorfollowuptreatmentplanid'>,
        );
        if (!result.success) throw new Error(result.error?.message || 'Save failed.');
        showToast('Follow-up saved.', 'success');
      }
      invalidate('doctorfollowuptreatmentplans');
      setDoctorPanel((p) => ({ ...p, open: false, saving: false }));
      if (currentVisitId) {
        await Promise.all([loadFollowups(currentVisitId, ambulanceSite), loadDetailTeamInfo(currentVisitId, ambulanceSite)]);
      }
    } catch (e) {
      showToast(`Save failed: ${e instanceof Error ? e.message : String(e)}`, 'error');
      setDoctorPanel((p) => ({ ...p, saving: false }));
    }
  }, [doctorPanel, ambulanceSite, currentVisitId, currentPatientId, loadFollowups, loadDetailTeamInfo, showToast]);

  // ── Render ──────────────────────────────────────────────────────────
  return (
    <div>
      <div className="pp-tabswitch">
        <div className="pp-main-nav">
          <button
            type="button"
            className={`pp-nav-tab${mainTab === 'visits' ? ' active' : ''}`}
            onClick={() => handleSwitchTab('visits')}
          >
            <i className="fa-solid fa-hospital-user" />
            <span className="pp-nav-tab-label">Cash Patients</span>
            {allVisits.length > 0 && <span className="pp-nav-count">{allVisits.length}</span>}
          </button>
          <button
            type="button"
            className={`pp-nav-tab pp-nav-tab-credit${mainTab === 'credit' ? ' active' : ''}`}
            onClick={() => handleSwitchTab('credit')}
          >
            <i className="fa-solid fa-truck-medical" />
            <span className="pp-nav-tab-label">Credit Patients</span>
            {ambRecordCount > 0 && <span className="pp-nav-count">{ambRecordCount}</span>}
          </button>
        </div>
      </div>

      {batchFetchWarning && (
        <div className="pp-notice pp-notice-warn">
          <span>
            <i className="fa-solid fa-triangle-exclamation" /> {batchFetchWarning}
          </span>
          <button
            type="button"
            className="pp-notice-dismiss"
            onClick={() => setBatchFetchWarning(null)}
            aria-label="Dismiss warning"
          >
            <i className="fa-solid fa-xmark" />
          </button>
        </div>
      )}

      {view === 'list' && mainTab === 'visits' && (
        <div>
          <header className="header">
            <div className="header-title">
              <h1>
                <i className="fa-solid fa-users-gear" style={{ color: '#fff' }} /> Clinical Assignment Portal
              </h1>
              <p>Managing Active Virtual Care Visits &amp; Team Attribution</p>
            </div>
            <div className="search-wrapper">
              <input
                type="text"
                className="search-input"
                placeholder="Search by patient name or ID…"
                value={searchVisits}
                onChange={(e) => setSearchVisits(e.target.value)}
              />
              <i className="fa-solid fa-magnifying-glass search-icon search-icon--on-dark" />
            </div>
            <div className="header-actions">
              <div className="pp-filter-segments">
                <button type="button" className={`pp-segment${region === 'all' ? ' active' : ''}`} onClick={() => setRegion('all')}>
                  All Sites
                </button>
                <button type="button" className={`pp-segment${region === 'cairo' ? ' active' : ''}`} onClick={() => setRegion('cairo')}>
                  Cairo (AMH)
                </button>
                <button type="button" className={`pp-segment${region === 'alex' ? ' active' : ''}`} onClick={() => setRegion('alex')}>
                  Alexandria
                </button>
              </div>
              <button
                className="btn"
                style={{ background: 'rgba(255,255,255,0.2)', border: '1px solid rgba(255,255,255,0.3)', color: 'white' }}
                onClick={handleApplyRegion}
                disabled={loadButtonBusy}
              >
                <i className={`fa-solid ${loadButtonBusy ? 'fa-spinner fa-spin' : 'fa-rotate'}`} /> {loadButtonBusy ? 'Loading…' : 'Load'}
              </button>
            </div>
          </header>

          {visitsTruncated && (
            <div className="pp-notice">
              <i className="fa-solid fa-circle-info" /> Showing the most recent 5,000 matching visits. Use search to find older entries.
            </div>
          )}

          <div className="content-card">
            <div className="content-card-toolbar">
              <div className="result-count">{visitsResultText}</div>
            </div>
            <div className="table-container">
              <table className="records-table">
                <thead>
                  <tr>
                    <th>Patient</th>
                    <th>Visit Ref</th>
                    <th>Admission</th>
                    <th>Floor</th>
                    <th>Level of Care</th>
                    <th>Assigned Staff</th>
                  </tr>
                </thead>
                <tbody>
                  {loadingVisits ? (
                    <SkeletonRows colSpan={6} rows={6} />
                  ) : visitsError ? (
                    <tr>
                      <td colSpan={6} style={{ color: 'var(--alert-red)', textAlign: 'center', padding: 40 }}>
                        Error loading visits: {visitsError}
                      </td>
                    </tr>
                  ) : filteredVisits.length === 0 ? (
                    <tr>
                      <td colSpan={6} style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>
                        <div className="table-empty-icon">
                          <i className="fa-solid fa-user-nurse" />
                        </div>
                        <div>No visits found for the selected criteria.</div>
                      </td>
                    </tr>
                  ) : (
                    visitsPage.pageItems.map((v) => {
                      const pid = getLookupId(v, 'ipd_patient');
                      const patient = patientMap.get(pid);
                      const patientName = patient?.name || getVisitPatientName(v);
                      const patientCode = patient?.code || getVisitPatientCode(v);
                      const team = teamMap.get(cleanGuid(v.ipd_visitid));
                      const isExpanded = expandedVisits.has(v.ipd_visitid);
                      return (
                        <tr
                          key={v.ipd_visitid}
                          className={isExpanded ? undefined : 'pp-row-collapsed'}
                          onClick={() => handleOpenVisitDetail(v)}
                        >
                          <td data-label="Patient" className="pp-cell-patient">
                            <div className="pp-patient-avatar">
                              <i className="fa-solid fa-user" />
                            </div>
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div style={{ fontWeight: 700, fontSize: 14 }}>{patientName}</div>
                              <div className="pp-patient-code" style={{ fontSize: 11, marginTop: 2 }}>{patientCode}</div>
                            </div>
                            <button
                              type="button"
                              className="pp-row-expand-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                setExpandedVisits((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(v.ipd_visitid)) next.delete(v.ipd_visitid);
                                  else next.add(v.ipd_visitid);
                                  return next;
                                });
                              }}
                              aria-label={isExpanded ? 'Collapse details' : 'Expand details'}
                              aria-expanded={isExpanded}
                            >
                              <i className={`fa-solid fa-chevron-down${isExpanded ? ' pp-row-expand-icon-open' : ''}`} />
                            </button>
                          </td>
                          <td data-label="Visit Ref">
                            <span className="badge pp-badge-id">
                              <i className="fa-solid fa-hashtag" /> {v.ipd_visitbu || v.ipd_name || '—'}
                            </span>
                          </td>
                          <td data-label="Admission" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                            {v.ipd_accommodationstartdate ? v.ipd_accommodationstartdate.split('T')[0] : '—'}
                          </td>
                          <td data-label="Floor">
                            <span className="badge pp-badge-floor">
                              <i className="fa-solid fa-layer-group" /> <span className="pp-badge-wrap">{v.ipd_floor || '—'}</span>
                            </span>
                          </td>
                          <td data-label="Level of Care">
                            {team ? (
                              <span className="badge pp-badge-care">
                                <i className="fa-solid fa-heart-pulse" /> {team.care}
                              </span>
                            ) : (
                              <span className="pp-skel-pill" />
                            )}
                          </td>
                          <td data-label="Assigned Staff" className="wrap-cell">
                            {team ? (
                              <div className="pp-assigned-wrap" style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                                <span className="badge pp-badge-nurse">
                                  <i className="fa-solid fa-user-nurse" /> <span className="pp-badge-name">{team.nurse}</span>
                                </span>
                                <span className="badge pp-badge-doctor">
                                  <i className="fa-solid fa-user-doctor" /> <span className="pp-badge-name">{team.doctor}</span>
                                </span>
                              </div>
                            ) : (
                              <div style={{ display: 'flex', gap: 5 }}>
                                <span className="pp-skel-pill" />
                                <span className="pp-skel-pill" />
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            {!loadingVisits && !visitsError && (
              <Pagination
                page={visitsPage.page}
                pageCount={visitsPage.pageCount}
                onPageChange={visitsPage.setPage}
                rangeStart={visitsPage.rangeStart}
                rangeEnd={visitsPage.rangeEnd}
                total={visitsPage.total}
                unit="visit"
              />
            )}
          </div>
        </div>
      )}

      {view === 'list' && mainTab === 'credit' && (
        <div>
          <header className="header" style={{ background: 'var(--green-gradient)' }}>
            <div className="header-title">
              <h1>
                <i className="fa-solid fa-truck-medical" style={{ color: '#fff' }} /> Credit Patients
              </h1>
              <p>Ambulance Visits &amp; Credit Lookup</p>
            </div>
            <div className="search-wrapper">
              <input
                type="text"
                className="search-input"
                placeholder="Search by name, patient code, or visit ID…"
                value={ambSearch}
                onChange={(e) => handleAmbSearchChange(e.target.value)}
              />
              <i className="fa-solid fa-magnifying-glass search-icon search-icon--on-dark" />
            </div>
            <div className="header-actions">
              <div className="pp-filter-segments">
                <button type="button" className={`pp-segment${ambRegion === 'all' ? ' active' : ''}`} onClick={() => setAmbRegion('all')}>
                  All Sites
                </button>
                <button type="button" className={`pp-segment${ambRegion === 'cairo' ? ' active' : ''}`} onClick={() => setAmbRegion('cairo')}>
                  Cairo (AMH)
                </button>
                <button type="button" className={`pp-segment${ambRegion === 'alex' ? ' active' : ''}`} onClick={() => setAmbRegion('alex')}>
                  Alexandria
                </button>
              </div>
              <button
                className="btn"
                style={{ background: 'white', color: '#166534', boxShadow: 'var(--shadow-sm)' }}
                onClick={() => loadAmbulanceVisits(ambSearch)}
                disabled={loadingAmb}
              >
                <i className={`fa-solid ${loadingAmb ? 'fa-spinner fa-spin' : 'fa-rotate'}`} /> {loadingAmb ? 'Loading…' : 'Refresh'}
              </button>
            </div>
          </header>

          {ambHistoryTruncated && (
            <div className="pp-notice">
              <i className="fa-solid fa-circle-info" /> Showing the most recent 2,000 shift/follow-up records for the history view — some older credit
              patients may not appear. Use search to find a specific patient.
            </div>
          )}

          <div className="content-card pp-credit-grouped-view">
            <div className="table-container">
              <table className="records-table pp-credit-table">
                <thead>
                  <tr>
                    <th style={{ paddingLeft: 40 }}>Visit ID</th>
                    <th>Arrival Date</th>
                    <th>Assigned Staff</th>
                  </tr>
                </thead>
                <tbody>
                  {loadingAmb ? (
                    <SkeletonRows colSpan={3} rows={5} />
                  ) : ambError ? (
                    <tr>
                      <td colSpan={3} style={{ textAlign: 'center', padding: 40, color: 'var(--alert-red)' }}>
                        Error loading credit patients: {ambError}
                      </td>
                    </tr>
                  ) : !ambLoadedOnce ? (
                    <tr>
                      <td colSpan={3} style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)' }}>
                        <div className="table-empty-icon">
                          <i className="fa-solid fa-search" />
                        </div>
                        <div>Type a Patient Name, Code, or Visit ID to search for Credit Patients.</div>
                      </td>
                    </tr>
                  ) : ambGroups.length === 0 ? (
                    <tr>
                      <td colSpan={3} style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>
                        {ambQueryWasEmpty ? (
                          <>
                            <div className="table-empty-icon">
                              <i className="fa-solid fa-history" />
                            </div>
                            <div>No history of credit patients found. Type a name to search.</div>
                          </>
                        ) : (
                          <>
                            <div className="table-empty-icon">
                              <i className="fa-solid fa-filter-circle-xmark" />
                            </div>
                            <div>No credit patients found matching that search.</div>
                          </>
                        )}
                      </td>
                    </tr>
                  ) : (
                    ambPage.pageItems.map((grp) => {
                      const displayName = grp.enName && grp.arName ? `${grp.enName} / ${grp.arName}` : grp.enName || grp.arName || 'Unknown Patient';
                      const dobStr = grp.dob ? new Date(grp.dob).toLocaleDateString('en-GB') : '';
                      const collapsed = !expandedGroups.has(grp.key);
                      // Matches the Cash Patients card header's exact layout (avatar + bold name /
                      // muted code, expand button on the right) instead of its own bespoke two-row
                      // design — same shapes/sizes as .pp-cell-patient/.pp-patient-avatar/
                      // .pp-row-expand-btn, just in the green credit palette via dedicated classes
                      // (that pair's own colored styling is mobile-media-gated, but this grouped
                      // credit view can render up to 900px wide, so it needs its own ungated rules).
                      // Gender is left out of this summary line — it's still shown in full once you
                      // open a visit (the patient detail panel's own Gender field).
                      const metaBits = [grp.code, grp.phone, dobStr].filter(Boolean);
                      const metaLine = [`${grp.visits.length} visit${grp.visits.length !== 1 ? 's' : ''}`, ...metaBits].join(' · ');
                      const rows: ReactNode[] = [
                        <tr
                          key={`hdr-${grp.key}`}
                          className={`pp-credit-header-row${collapsed ? ' collapsed' : ''}`}
                          onClick={() => toggleAmbGroup(grp.key)}
                          title="Click to expand / collapse"
                        >
                          <td colSpan={3} className="pp-credit-cell-patient">
                            <div className="pp-credit-avatar">
                              <i className="fa-solid fa-user" />
                            </div>
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div className="pp-credit-name" title={displayName}>
                                {displayName}
                              </div>
                              <div className="pp-credit-meta">{metaLine}</div>
                            </div>
                            <button
                              type="button"
                              className="pp-credit-expand-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleAmbGroup(grp.key);
                              }}
                              aria-label={collapsed ? 'Expand details' : 'Collapse details'}
                              aria-expanded={!collapsed}
                            >
                              <i className={`fa-solid fa-chevron-down${!collapsed ? ' pp-row-expand-icon-open' : ''}`} />
                            </button>
                          </td>
                        </tr>,
                      ];
                      if (!collapsed) {
                        grp.visits.forEach((row, idx) => {
                          const r = row.record;
                          const visitId = r.vrt_externalprimarykey || r.vrt_patientcode || r.vrt_visitmgtvisitid || '—';
                          const isLast = idx === grp.visits.length - 1;
                          const rowClass = `pp-credit-visit-row${idx > 0 ? ' pp-credit-row-divider' : ''}${isLast ? ' pp-credit-row-last' : ''}`;
                          // handleOpenAmbulanceVisit only reads its request-sequence refs
                          // (teamInfoSeqRef/shiftsSeqRef/followupsSeqRef) inside async continuations after a
                          // network await, never synchronously during render.
                          rows.push(
                            <tr key={r.vrt_visitmgtvisitid} className={rowClass} onClick={() => handleOpenAmbulanceVisit(r)} style={{ cursor: 'pointer' }}>
                              <td data-label="Visit ID" className="pp-visit-indent">
                                <span className="badge pp-badge-id">
                                  <i className="fa-solid fa-hashtag" /> {visitId}
                                </span>
                              </td>
                              <td data-label="Arrival Date" style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                                {fmtDateLong(r.vrt_arrivaldatetime)}
                              </td>
                              <td data-label="Assigned Staff" className="wrap-cell" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                                <div className="pp-assigned-wrap" style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                                  <span className="badge pp-badge-nurse">
                                    <i className="fa-solid fa-user-nurse" />
                                    <span className="pp-badge-name">{row.nurse}</span>
                                  </span>
                                  <span className="badge pp-badge-doctor">
                                    <i className="fa-solid fa-user-doctor" />
                                    <span className="pp-badge-name">{row.doctor}</span>
                                  </span>
                                </div>
                              </td>
                            </tr>,
                          );
                        });
                      }
                      return rows;
                    })
                  )}
                </tbody>
              </table>
            </div>
            {!loadingAmb && !ambError && ambLoadedOnce && (
              <Pagination
                page={ambPage.page}
                pageCount={ambPage.pageCount}
                onPageChange={ambPage.setPage}
                rangeStart={ambPage.rangeStart}
                rangeEnd={ambPage.rangeEnd}
                total={ambPage.total}
                unit="patient"
              />
            )}
          </div>

          {/* Desktop: a plain flat table, one row per visit — same shape as
              the Cash Patients table — instead of the collapsible grouped
              cards used at narrower widths. */}
          <div className="content-card pp-credit-flat-view">
            <div className="table-container">
              <table className="records-table">
                <thead>
                  <tr>
                    <th>Patient</th>
                    <th>Visit ID</th>
                    <th>Arrival Date</th>
                    <th>Assigned Staff</th>
                  </tr>
                </thead>
                <tbody>
                  {loadingAmb ? (
                    <SkeletonRows colSpan={4} rows={5} />
                  ) : ambError ? (
                    <tr>
                      <td colSpan={4} style={{ textAlign: 'center', padding: 40, color: 'var(--alert-red)' }}>
                        Error loading credit patients: {ambError}
                      </td>
                    </tr>
                  ) : !ambLoadedOnce ? (
                    <tr>
                      <td colSpan={4} style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)' }}>
                        <div className="table-empty-icon">
                          <i className="fa-solid fa-search" />
                        </div>
                        <div>Type a Patient Name, Code, or Visit ID to search for Credit Patients.</div>
                      </td>
                    </tr>
                  ) : ambGroups.length === 0 ? (
                    <tr>
                      <td colSpan={4} style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>
                        {ambQueryWasEmpty ? (
                          <>
                            <div className="table-empty-icon">
                              <i className="fa-solid fa-history" />
                            </div>
                            <div>No history of credit patients found. Type a name to search.</div>
                          </>
                        ) : (
                          <>
                            <div className="table-empty-icon">
                              <i className="fa-solid fa-filter-circle-xmark" />
                            </div>
                            <div>No credit patients found matching that search.</div>
                          </>
                        )}
                      </td>
                    </tr>
                  ) : (
                    ambPage.pageItems.flatMap((grp) => {
                      const displayName = grp.enName && grp.arName ? `${grp.enName} / ${grp.arName}` : grp.enName || grp.arName || 'Unknown Patient';
                      return grp.visits.map((row) => {
                        const r = row.record;
                        const visitId = r.vrt_externalprimarykey || r.vrt_patientcode || r.vrt_visitmgtvisitid || '—';
                        return (
                          <tr key={r.vrt_visitmgtvisitid} onClick={() => handleOpenAmbulanceVisit(r)}>
                            <td data-label="Patient" className="pp-cell-patient">
                              <div className="pp-patient-avatar">
                                <i className="fa-solid fa-user" />
                              </div>
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ fontWeight: 700, fontSize: 14 }}>{displayName}</div>
                                {grp.code && <div className="pp-patient-code" style={{ fontSize: 11, marginTop: 2 }}>{grp.code}</div>}
                              </div>
                            </td>
                            <td data-label="Visit ID">
                              <span className="badge pp-badge-id">
                                <i className="fa-solid fa-hashtag" /> {visitId}
                              </span>
                            </td>
                            <td data-label="Arrival Date" style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                              {fmtDateLong(r.vrt_arrivaldatetime)}
                            </td>
                            <td data-label="Assigned Staff" className="wrap-cell">
                              <div className="pp-assigned-wrap" style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                                <span className="badge pp-badge-nurse">
                                  <i className="fa-solid fa-user-nurse" />
                                  <span className="pp-badge-name">{row.nurse}</span>
                                </span>
                                <span className="badge pp-badge-doctor">
                                  <i className="fa-solid fa-user-doctor" />
                                  <span className="pp-badge-name">{row.doctor}</span>
                                </span>
                              </div>
                            </td>
                          </tr>
                        );
                      });
                    })
                  )}
                </tbody>
              </table>
            </div>
            {!loadingAmb && !ambError && ambLoadedOnce && (
              <Pagination
                page={ambPage.page}
                pageCount={ambPage.pageCount}
                onPageChange={ambPage.setPage}
                rangeStart={ambPage.rangeStart}
                rangeEnd={ambPage.rangeEnd}
                total={ambPage.total}
                unit="patient"
              />
            )}
          </div>
        </div>
      )}

      {view === 'detail' && hero && (
        <div>
          <button type="button" className="btn btn-secondary" style={{ marginBottom: 20 }} onClick={handleBackToPortal}>
            <i className="fa-solid fa-arrow-left" /> Back to Portal
          </button>

          <div className={`pp-hero${hero.isAmbulance ? ' pp-hero-amb' : ''}`}>
            <div className="pp-hero-top">
              <div className="pp-hero-left">
                <div className="pp-hero-avatar">
                  <i className="fa-solid fa-user-injured" />
                </div>
                <div>
                  <div className="pp-hero-name">{hero.name}</div>
                  <div className="pp-hero-meta">
                    {hero.code && <span className="pp-hero-chip">{hero.code}</span>}
                    <span className="pp-hero-chip">
                      <i className={`fa-solid ${hero.isAmbulance ? 'fa-truck-medical' : 'fa-building'}`} style={{ marginRight: 4, fontSize: 9, opacity: 0.7 }} />
                      {hero.floorLabel}
                    </span>
                  </div>
                </div>
              </div>
            </div>
            <div className="pp-hero-grid">
              <div className="pp-hero-stat">
                <div className="pp-slbl">Age</div>
                <div className="pp-sval">{hero.age}</div>
              </div>
              <div className="pp-hero-stat">
                <div className="pp-slbl">Gender</div>
                <div className="pp-sval">{hero.gender}</div>
              </div>
              <div className="pp-hero-stat">
                <div className="pp-slbl">Phone</div>
                <div className="pp-sval">{hero.phone}</div>
              </div>
              <div className="pp-hero-stat">
                <div className="pp-slbl">Admission</div>
                <div className="pp-sval">{hero.admission}</div>
              </div>
              <div className="pp-hero-stat">
                <div className="pp-slbl">Assigned Nurse</div>
                <div className="pp-sval">{hero.nurse}</div>
              </div>
              <div className="pp-hero-stat">
                <div className="pp-slbl">Assigned Doctor</div>
                <div className="pp-sval">{hero.doctor}</div>
              </div>
            </div>
          </div>

          <div className="pp-main-nav pp-team-switch">
            <button type="button" className={`pp-nav-tab${teamSubTab === 'nurse' ? ' active' : ''}`} onClick={() => setTeamSubTab('nurse')}>
              <i className="fa-solid fa-user-nurse" />
              <span className="pp-nav-tab-label">Nursing</span>
              <span className="pp-nav-count">{loadingShifts ? '—' : shifts.length}</span>
            </button>
            <button type="button" className={`pp-nav-tab${teamSubTab === 'doctor' ? ' active' : ''}`} onClick={() => setTeamSubTab('doctor')}>
              <i className="fa-solid fa-user-doctor" />
              <span className="pp-nav-tab-label">Doctor</span>
              <span className="pp-nav-count">{loadingFollowups ? '—' : followups.length}</span>
            </button>
          </div>

          <div className="pp-team-panel">
            {/* NURSING SHIFTS */}
            {teamSubTab === 'nurse' && (
            <div className="pp-sg-card">
              <div className="pp-sg-head">
                <div className="pp-sg-head-left">
                  <div className="pp-sg-icon pp-sg-icon-nurse">
                    <i className="fa-solid fa-user-nurse" />
                  </div>
                  <div>
                    <div className="pp-sg-head-title">Nursing Shifts</div>
                    <div className="pp-sg-head-count">{loadingShifts ? '—' : shifts.length ? `${shifts.length} record${shifts.length !== 1 ? 's' : ''}` : 'No records'}</div>
                  </div>
                </div>
                {canAssignNurse && (
                  <button type="button" className="pp-sg-add-btn pp-sg-add-nurse" onClick={handleAssignNurseClick}>
                    <i className="fa-solid fa-plus" /> Assign Nurse
                  </button>
                )}
              </div>

              {nursePanel.open && (
              <div className="pp-modal-overlay" onClick={handleCloseNursePanel}>
              <div className="pp-modal-box" onClick={(e) => e.stopPropagation()}>
                <div className="pp-panel-title pp-nurse-title">
                  <i className="fa-solid fa-user-nurse" />
                  <span>{nursePanel.mode === 'edit' ? 'Locked Nurse Assignment' : 'Assign Nurse to New Shift'}</span>
                </div>
                <div className="pp-assign-row">
                  <div className="pp-assign-field">
                    <label>
                      Nurse <span className="pp-req">*</span>
                    </label>
                    <SearchableSelect
                      value={nursePanel.nurseId}
                      onChange={(v, opt) => {
                        setNursePanel((p) => ({ ...p, nurseId: v, nurseLabel: opt?.text }));
                        setNurseErrors((er) => ({ ...er, nurseId: undefined }));
                      }}
                      options={systemUserOptions}
                      selectedLabel={nursePanel.nurseLabel}
                      placeholder="— Select Nurse —"
                      searchPlaceholder="Search by name or email…"
                      disabled={nurseFormReadOnly}
                      onSearch={searchSystemUsers}
                      invalid={!!nurseErrors.nurseId}
                    />
                    {nurseErrors.nurseId && (
                      <div className="field-error-text">
                        <i className="fa-solid fa-circle-exclamation" />
                        {nurseErrors.nurseId}
                      </div>
                    )}
                  </div>
                  <div className="pp-assign-field">
                    <label>
                      Level of Care {nursePanel.mode !== 'edit' && <span className="pp-req">*</span>}
                    </label>
                    <SearchableSelect
                      value={nursePanel.care}
                      onChange={(v) => {
                        setNursePanel((p) => ({ ...p, care: v }));
                        setNurseErrors((er) => ({ ...er, care: undefined }));
                      }}
                      options={CARE_OPTIONS}
                      placeholder="— Select Level —"
                      searchable={false}
                      disabled={nursePanel.mode === 'edit' || nurseFormReadOnly}
                      invalid={!!nurseErrors.care}
                    />
                    {nurseErrors.care && (
                      <div className="field-error-text">
                        <i className="fa-solid fa-circle-exclamation" />
                        {nurseErrors.care}
                      </div>
                    )}
                  </div>
                  <div className="pp-assign-field">
                    <label>
                      Shift Start {nursePanel.mode !== 'edit' && <span className="pp-req">*</span>}
                    </label>
                    <DateTimeField
                      mode="datetime"
                      invalid={!!nurseErrors.start}
                      value={nursePanel.start}
                      disabled={nursePanel.mode === 'edit' || nurseFormReadOnly}
                      onChange={(v) => {
                        setNursePanel((p) => ({ ...p, start: v }));
                        setNurseErrors((er) => ({ ...er, start: undefined, end: undefined }));
                      }}
                    />
                    {nurseErrors.start && (
                      <div className="field-error-text">
                        <i className="fa-solid fa-circle-exclamation" />
                        {nurseErrors.start}
                      </div>
                    )}
                  </div>
                  <div className="pp-assign-field">
                    <label>Shift End</label>
                    <DateTimeField
                      mode="datetime"
                      invalid={!!nurseErrors.end}
                      value={nursePanel.end}
                      min={nursePanel.start || undefined}
                      disabled={(nursePanel.mode === 'edit' && !!nursePanel.end) || nurseFormReadOnly}
                      onChange={(v) => {
                        setNursePanel((p) => ({ ...p, end: v }));
                        setNurseErrors((er) => ({ ...er, end: undefined }));
                      }}
                    />
                    {nurseErrors.end && (
                      <div className="field-error-text">
                        <i className="fa-solid fa-circle-exclamation" />
                        {nurseErrors.end}
                      </div>
                    )}
                  </div>
                  <div className="pp-assign-actions">
                    <button type="button" className="btn btn-primary" onClick={handleSaveNurseShift} disabled={nursePanel.saving || nurseFormReadOnly}>
                      <i className={`fa-solid ${nursePanel.saving ? 'fa-spinner fa-spin' : 'fa-check'}`} />
                      <span>{nursePanel.saving ? 'Saving…' : 'Save'}</span>
                    </button>
                    <button type="button" className="btn btn-secondary" onClick={handleCloseNursePanel}>
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
              </div>
              )}

              <div className="table-container">
                <table className="records-table pp-nurse-table">
                  <thead>
                    <tr>
                      <th>Shift ID</th>
                      <th>Nurse</th>
                      <th>Start</th>
                      <th>End</th>
                    </tr>
                  </thead>
                  <tbody>
                    {loadingShifts ? (
                      <SkeletonRows colSpan={4} rows={3} />
                    ) : shiftsError ? (
                      <tr>
                        <td colSpan={4} style={{ textAlign: 'center', padding: 20, color: 'var(--alert-red)', fontSize: 12 }}>
                          Error: {shiftsError}
                        </td>
                      </tr>
                    ) : orderedShifts.length === 0 ? (
                      <tr>
                        <td colSpan={4}>
                          <div className="pp-sg-empty">
                            <i className="fa-solid fa-clipboard-list" />
                            <p>
                              No nursing shifts yet.
                              <br />
                              Use the button above to assign a nurse.
                            </p>
                          </div>
                        </td>
                      </tr>
                    ) : (
                      nurseShiftsPage.pageItems.map((s) => (
                        <tr key={s.hc_nursingshifthandoverid} onClick={() => handleEditNurseShift(s.hc_nursingshifthandoverid)} title="Locked after creation">
                          <td data-label="Shift ID">
                            <code style={{ fontSize: 10, color: 'var(--text-muted)' }}>{s.hc_shiftid || '—'}</code>
                          </td>
                          <td data-label="Nurse" className="wrap-cell">
                            <span className="badge pp-badge-nurse">
                              <i className="fa-solid fa-lock" style={{ fontSize: 8 }} />
                              <span className="pp-badge-name">{getLookupFormattedValue(s, 'hc_assignednurse') || '—'}</span>
                            </span>
                          </td>
                          <td data-label="Start" style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                            {fmtDateTime(s.hc_shiststarttime)}
                          </td>
                          <td data-label="End" style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                            {fmtDateTime(s.hc_shiftendtime)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              {!loadingShifts && !shiftsError && orderedShifts.length > 0 && (
                <Pagination
                  page={nurseShiftsPage.page}
                  pageCount={nurseShiftsPage.pageCount}
                  onPageChange={nurseShiftsPage.setPage}
                  rangeStart={nurseShiftsPage.rangeStart}
                  rangeEnd={nurseShiftsPage.rangeEnd}
                  total={nurseShiftsPage.total}
                  unit="shift"
                />
              )}
            </div>
            )}

            {/* DOCTOR FOLLOW-UPS */}
            {teamSubTab === 'doctor' && (
            <div className="pp-sg-card">
              <div className="pp-sg-head">
                <div className="pp-sg-head-left">
                  <div className="pp-sg-icon pp-sg-icon-doctor">
                    <i className="fa-solid fa-user-doctor" />
                  </div>
                  <div>
                    <div className="pp-sg-head-title">Doctor Follow-ups</div>
                    <div className="pp-sg-head-count">
                      {loadingFollowups ? '—' : followups.length ? `${followups.length} record${followups.length !== 1 ? 's' : ''}` : 'No records'}
                    </div>
                  </div>
                </div>
                {canAssignDoctor && (
                  <button type="button" className="pp-sg-add-btn pp-sg-add-doctor" onClick={handleAssignDoctorClick}>
                    <i className="fa-solid fa-plus" /> Assign Doctor
                  </button>
                )}
              </div>

              {doctorPanel.open && (
              <div className="pp-modal-overlay" onClick={handleCloseDoctorPanel}>
              <div className="pp-modal-box" onClick={(e) => e.stopPropagation()}>
                <div className="pp-panel-title pp-doctor-title">
                  <i className="fa-solid fa-user-doctor" />
                  <span>{doctorPanel.mode === 'edit' ? 'Locked Doctor Assignment' : 'Assign Doctor to New Follow-up'}</span>
                </div>
                <div className="pp-assign-row">
                  <div className="pp-assign-field">
                    <label>
                      Doctor <span className="pp-req">*</span>
                    </label>
                    <SearchableSelect
                      value={doctorPanel.doctorId}
                      onChange={(v, opt) => {
                        setDoctorPanel((p) => ({ ...p, doctorId: v, doctorLabel: opt?.text }));
                        setDoctorErrors((er) => ({ ...er, doctorId: undefined }));
                      }}
                      options={systemUserOptions}
                      selectedLabel={doctorPanel.doctorLabel}
                      placeholder="— Select Doctor —"
                      searchPlaceholder="Search by name or email…"
                      disabled={doctorFormReadOnly}
                      onSearch={searchSystemUsers}
                      invalid={!!doctorErrors.doctorId}
                    />
                    {doctorErrors.doctorId && (
                      <div className="field-error-text">
                        <i className="fa-solid fa-circle-exclamation" />
                        {doctorErrors.doctorId}
                      </div>
                    )}
                  </div>
                  <div className="pp-assign-field">
                    <label>
                      Visit Date {doctorPanel.mode !== 'edit' && <span className="pp-req">*</span>}
                    </label>
                    <DateTimeField
                      invalid={!!doctorErrors.visitDate}
                      value={doctorPanel.visitDate}
                      disabled={doctorPanel.mode === 'edit' || doctorFormReadOnly}
                      onChange={(v) => {
                        setDoctorPanel((p) => ({ ...p, visitDate: v }));
                        setDoctorErrors((er) => ({ ...er, visitDate: undefined, nextDate: undefined }));
                      }}
                    />
                    {doctorErrors.visitDate && (
                      <div className="field-error-text">
                        <i className="fa-solid fa-circle-exclamation" />
                        {doctorErrors.visitDate}
                      </div>
                    )}
                  </div>
                  <div className="pp-assign-field">
                    <label>Next Follow-up</label>
                    <DateTimeField
                      invalid={!!doctorErrors.nextDate}
                      value={doctorPanel.nextDate}
                      min={doctorPanel.visitDate || undefined}
                      disabled={(doctorPanel.mode === 'edit' && !!doctorPanel.nextDate) || doctorFormReadOnly}
                      onChange={(v) => {
                        setDoctorPanel((p) => ({ ...p, nextDate: v }));
                        setDoctorErrors((er) => ({ ...er, nextDate: undefined }));
                      }}
                    />
                    {doctorErrors.nextDate && (
                      <div className="field-error-text">
                        <i className="fa-solid fa-circle-exclamation" />
                        {doctorErrors.nextDate}
                      </div>
                    )}
                  </div>
                  <div className="pp-assign-actions">
                    <button type="button" className="btn btn-primary" onClick={handleSaveDoctorFollowup} disabled={doctorPanel.saving || doctorFormReadOnly}>
                      <i className={`fa-solid ${doctorPanel.saving ? 'fa-spinner fa-spin' : 'fa-check'}`} />
                      <span>{doctorPanel.saving ? 'Saving…' : 'Save'}</span>
                    </button>
                    <button type="button" className="btn btn-secondary" onClick={handleCloseDoctorPanel}>
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
              </div>
              )}

              <div className="table-container">
                <table className="records-table pp-doctor-table">
                  <thead>
                    <tr>
                      <th>Doctor</th>
                      <th>Patient</th>
                      <th>Visit Date</th>
                      <th>Diagnosis</th>
                      <th>Next</th>
                    </tr>
                  </thead>
                  <tbody>
                    {loadingFollowups ? (
                      <SkeletonRows colSpan={5} rows={3} />
                    ) : followupsError ? (
                      <tr>
                        <td colSpan={5} style={{ textAlign: 'center', padding: 20, color: 'var(--alert-red)', fontSize: 12 }}>
                          Error: {followupsError}
                        </td>
                      </tr>
                    ) : followups.length === 0 ? (
                      <tr>
                        <td colSpan={5}>
                          <div className="pp-sg-empty">
                            <i className="fa-solid fa-stethoscope" />
                            <p>
                              No follow-ups yet.
                              <br />
                              Use the button above to assign a doctor.
                            </p>
                          </div>
                        </td>
                      </tr>
                    ) : (
                      followupsPage.pageItems.map((f) => (
                        <tr
                          key={f.hc_doctorfollowuptreatmentplanid}
                          onClick={() => handleEditDoctorFollowup(f.hc_doctorfollowuptreatmentplanid)}
                          title="Locked after creation"
                        >
                          <td data-label="Doctor" className="wrap-cell">
                            <span className="badge pp-badge-doctor">
                              <i className="fa-solid fa-lock" style={{ fontSize: 8 }} />
                              <span className="pp-badge-name">Dr. {getLookupFormattedValue(f, 'hc_assigneddoctor') || '—'}</span>
                            </span>
                          </td>
                          <td
                            data-label="Patient"
                            style={{ fontSize: 11, color: 'var(--text-muted)', maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          >
                            {hero.name}
                          </td>
                          <td data-label="Visit Date" style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                            {fmtDateLong(f.hc_visitdate)}
                          </td>
                          <td
                            data-label="Diagnosis"
                            style={{ fontSize: 11, color: 'var(--text-muted)', maxWidth: 130, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          >
                            {truncateText(f.hc_diagnosis, 48) || '—'}
                          </td>
                          <td data-label="Next Follow-up" style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                            {fmtDateShort(f.hc_nextfollowupdate)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              {!loadingFollowups && !followupsError && followups.length > 0 && (
                <Pagination
                  page={followupsPage.page}
                  pageCount={followupsPage.pageCount}
                  onPageChange={followupsPage.setPage}
                  rangeStart={followupsPage.rangeStart}
                  rangeEnd={followupsPage.rangeEnd}
                  total={followupsPage.total}
                  unit="follow-up"
                />
              )}
            </div>
            )}
          </div>
        </div>
      )}

      <Toast toast={toast} />
    </div>
  );
}
