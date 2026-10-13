import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Ipd_patientsModel,
  Ipd_servicesModel,
  Vrt_visitmgtvisitsModel,
  Vrt_visitmgtvisit_ancsModel,
  Vrt_visitmgtvisitservice_amhsModel,
  Vrt_visitmgtvisitservice_ancsModel,
} from '../generated';
import {
  Ipd_patientsService,
  Ipd_servicesService,
  Ipd_visitsService,
  Vrt_visitmgtvisitsService,
  Vrt_visitmgtvisit_ancsService,
  Vrt_visitmgtvisitservice_amhsService,
  Vrt_visitmgtvisitservice_ancsService,
} from '../lib/crossEnvServices';
import { SkeletonRows } from '../components/SkeletonRows';
import { Pagination } from '../components/Pagination';
import { usePagination } from '../hooks/usePagination';
import { useOverlayDismiss } from '../hooks/useOverlayDismiss';
import { readSnapshot, writeSnapshot } from '../lib/pageSnapshot';
import { buildOrFilter, chunkArray } from '../lib/odataBatch';
import { cleanGuid, getLookupId } from '../lib/dataverseFields';
import './ServicesPortal.css';

// vrt_visitmgtvisitservice_amhs (Cairo) / vrt_visitmgtvisitservice_ancs (Alexandria) are the real
// native credit/ambulance service line-item tables — unlike the ipd_services credit block above,
// they carry no Dataverse relationship back to ipd_services or to vrt_visitmgtvisits(_ancs); the
// only link is a plain numeric `vrt_visitid` column matching the visit's own numeric Visit ID.
// There's no way to bulk-list "all credit services" from these tables, so they're only searched
// on demand once the user types a numeric Visit ID — see visitIdSearch* below. Adapted rows are
// tagged with `_syntheticVisitKey`/`_syntheticVisitLabel` so the existing ipd_services-shaped
// grouping/rendering code (getServiceVisitId, SpGroupRows) can handle them without a rewrite.
type ServiceRecord = Ipd_servicesModel.Ipd_services & { _syntheticVisitKey?: string };
type VisitServiceAmh = Vrt_visitmgtvisitservice_amhsModel.Vrt_visitmgtvisitservice_amhs;
type VisitServiceAnc = Vrt_visitmgtvisitservice_ancsModel.Vrt_visitmgtvisitservice_ancs;

// How many ids go into each OR-filter batch (`field eq id1 or field eq id2 ...`). Bigger batches
// mean fewer separate network round-trips for the same id list — with up to 5,000 cash visits
// loaded here, the batch count (not per-request latency) is the dominant load-time cost, since the
// browser only runs ~6 requests per origin at once and the rest queue up. Dataverse's Web API
// comfortably handles the longer resulting filter string at this size.
const CHUNK_SIZE = 90;

// Same server-side filter PatientPortal.tsx uses for its Cash-patient list
// (VIRTUAL_FLOOR_FILTER there) — ipd_floor is a plain text column, so
// `contains()` is reliable here, unlike the choice-field guesswork that
// blocked doing this server-side on VitalsPortal.tsx. Scopes Services to
// exactly the same patients the Patient page shows: active (not yet
// financially discharged), non-AHJ, virtual/10th-floor Cash visits.
const CASH_VISIT_FILTER =
  "(contains(ipd_floor,'Virtual') or contains(ipd_floor,'virtual') or contains(ipd_floor,'VIRTUAL') or contains(ipd_floor,'10-FLOOR') or contains(ipd_floor,'10-floor')) and ipd_bu ne 'AHJ' and ipd_visitbu ne 'AHJ' and ipd_financialdischargedate eq null";

const STATECODE_CANCELLED = 1;
const CREDIT_VISIT_ENTITY = 'vrt_visitmgtvisits';
// Alexandria mirror of vrt_visitmgtvisits — same relationship-discovery approach, resolved
// separately since ipd_services may link to it through a different lookup field (mirroring the
// hc_ambulancevisit / hc_ambulancevisit_alex field pairing PatientPortal.tsx already established
// for the Credit Patients tab).
const CREDIT_VISIT_ANC_ENTITY = 'vrt_visitmgtvisit_ancs';

const SERVICE_SELECT_BASE = [
  'ipd_serviceid',
  'ipd_name',
  'ipd_servicename',
  'ipd_externalserviceid',
  'ipd_servicecreateddate',
  'ipd_price',
  'ipd_quantity',
  'ipd_patientshare',
  'ipd_servicetaxdue',
  'ipd_companyshare',
  'ipd_packageshare',
  'statecode',
];

interface VisitInfo {
  visitId: string;
  visitLabel: string;
  patientName: string;
  isCredit?: boolean;
}

const VISIT_SERVICE_AMH_SELECT: (keyof VisitServiceAmh)[] = [
  'vrt_visitmgtvisitservice_amhid',
  'vrt_serviceenname',
  'vrt_servicearname',
  'vrt_serviceid',
  'vrt_price',
  'vrt_quantity',
  'vrt_patientshare',
  'vrt_servicetaxdue',
  'vrt_companyshare',
  'vrt_packageshare',
  'vrt_isdeleted',
  'vrt_documentdate',
  'vrt_visitid',
];

const VISIT_SERVICE_ANC_SELECT: (keyof VisitServiceAnc)[] = [
  'vrt_visitmgtvisitservice_ancid',
  'vrt_serviceenname',
  'vrt_servicearname',
  'vrt_serviceid',
  'vrt_price',
  'vrt_quantity',
  'vrt_patientshare',
  'vrt_servicetaxdue',
  'vrt_companyshare',
  'vrt_packageshare',
  'vrt_isdeleted',
  'vrt_documentdate',
  'vrt_visitid',
];

/** Adapts a vrt_visitmgtvisitservice_amhs/_ancs row into the ipd_services shape the rest of this
 *  page already renders, so SpGroupRows etc. need no special-casing for these two tables. */
function toSyntheticService(rec: VisitServiceAmh | VisitServiceAnc, site: 'amh' | 'anc', visitKey: string): ServiceRecord {
  const id = site === 'amh' ? (rec as VisitServiceAmh).vrt_visitmgtvisitservice_amhid : (rec as VisitServiceAnc).vrt_visitmgtvisitservice_ancid;
  return {
    ipd_serviceid: `${site}-${id}`,
    ipd_name: rec.vrt_serviceenname || rec.vrt_servicearname || 'Service',
    ipd_servicename: rec.vrt_serviceenname || rec.vrt_servicearname,
    ipd_externalserviceid: rec.vrt_serviceid,
    ipd_servicecreateddate: rec.vrt_documentdate,
    ipd_price: rec.vrt_price,
    ipd_quantity: rec.vrt_quantity,
    ipd_patientshare: rec.vrt_patientshare,
    ipd_servicetaxdue: rec.vrt_servicetaxdue,
    ipd_companyshare: rec.vrt_companyshare,
    ipd_packageshare: rec.vrt_packageshare,
    statecode: rec.vrt_isdeleted ? 1 : 0,
    _syntheticVisitKey: visitKey,
  } as unknown as ServiceRecord;
}

/** Normalizes the search box's raw text into the key the credit-service search (both the trigger
 *  effect and the "are these results still current" check) key off of: the VisitID column is a
 *  Dataverse Decimal field, so a copied value can read like "12,345.00" rather than a bare
 *  integer — strip separators and allow an optional decimal part (matching the `isNumber`
 *  convention PatientPortal.tsx's ambulance search already uses for the same kind of field).
 *  Credit search is Visit ID only — a non-numeric term is returned trimmed as-is, but nothing
 *  downstream treats it as searchable; see the debounced effect's `eligible` check below. */
function creditSearchKey(rawSearch: string): string {
  const trimmed = rawSearch.trim();
  const stripped = trimmed.replace(/,/g, '');
  return /^\d+(\.\d+)?$/.test(stripped) ? stripped : trimmed;
}

/** The credit tables (vrt_visitmgtvisits/vrt_visitmgtvisit_ancs) are backed by a custom Dataverse
 *  connector plug-in (ConnectorRetrieveMultiplePlugin), not native storage — a failure there comes
 *  back as a raw, multi-paragraph JSON error blob (its own nested error/help-link/trace fields),
 *  useless to show a user searching for a patient. Pulls out just the inner `error.message` when
 *  the blob parses as JSON, and turns the specific "plug-in didn't finish within its 2-minute
 *  limit" case (this connector's response to a broad/slow query) into a plain-language message
 *  pointing at the actual fix (a more specific term), since that's the one failure mode a user can
 *  do something about. */
function friendlyConnectorError(raw: string): string {
  if (/timeoutexception|didn.t complete execution|2-minute limit/i.test(raw)) {
    return 'Search timed out on the server — try a more specific term.';
  }
  let message = raw;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim()) {
      message = parsed.error.message;
    }
  } catch {
    /* not JSON — fall through and use the raw string, truncated below */
  }
  return message.length > 160 ? `${message.slice(0, 160)}…` : message;
}

/**
 * Credit/Ambulance visits (vrt_visitmgtvisits) have no confirmed lookup
 * field pointing at ipd_services — unlike the clinical tables (Alerts,
 * Vitals, Nursing Handover, Doctor Follow-up), which do. Rather than
 * guessing a field name (risking silently wrong or empty results on
 * financial data), this discovers the real field at runtime via
 * ipd_services' own relationship metadata, the same way the source web
 * resource's resolveAmbulanceLookupFor() does through the classic Web API.
 * Returns null (and this app just skips credit services) if no such
 * relationship exists yet.
 */
// ipd_services' relationship metadata never changes mid-session, and both
// resolve*LookupField functions below need the exact same
// ManyToOneRelationships fetch — cached here (module-level, like
// currentUser.ts's `cached`) so the two run as one cross-env metadata call
// instead of two identical concurrent ones.
let manyToOneMetadataPromise: ReturnType<typeof Ipd_servicesService.getMetadata> | null = null;
function getIpdServicesManyToOneRelationships() {
  if (!manyToOneMetadataPromise) {
    manyToOneMetadataPromise = Ipd_servicesService.getMetadata({ schema: { manyToOne: true } }).catch((e) => {
      manyToOneMetadataPromise = null; // don't cache a failure — let the next call retry
      throw e;
    });
  }
  return manyToOneMetadataPromise;
}

async function resolveCreditVisitLookupField(): Promise<string | null> {
  try {
    const res = await getIpdServicesManyToOneRelationships();
    if (!res.success || !res.data) return null;
    const rel = (res.data.ManyToOneRelationships || []).find(
      (r) => (r.ReferencedEntity || '').toLowerCase() === CREDIT_VISIT_ENTITY,
    );
    return rel?.ReferencingAttribute || null;
  } catch (e) {
    console.warn('Could not resolve ipd_services -> vrt_visitmgtvisits relationship metadata:', e);
    return null;
  }
}

/** Alexandria counterpart of resolveCreditVisitLookupField() above — same relationship-metadata
 *  discovery, just targeting vrt_visitmgtvisit_ancs instead of vrt_visitmgtvisits. Returns null
 *  (and Alex credit services are just skipped) if no such relationship exists yet. */
async function resolveCreditVisitAncLookupField(): Promise<string | null> {
  try {
    const res = await getIpdServicesManyToOneRelationships();
    if (!res.success || !res.data) return null;
    const rel = (res.data.ManyToOneRelationships || []).find(
      (r) => (r.ReferencedEntity || '').toLowerCase() === CREDIT_VISIT_ANC_ENTITY,
    );
    return rel?.ReferencingAttribute || null;
  } catch (e) {
    console.warn('Could not resolve ipd_services -> vrt_visitmgtvisit_ancs relationship metadata:', e);
    return null;
  }
}

interface ServiceGroup {
  visitId: string;
  visitLabel: string;
  patientName: string;
  isCredit: boolean;
  services: ServiceRecord[];
  /** Sum of the patient-share amounts for this visit's services (shown in the
   *  group header). Total price feeds the page-level Revenue stat instead. */
  totalPatientShare: number;
}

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

function money(val?: number | null): string {
  if (val === null || val === undefined) return '---';
  return val.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDate(value?: string | null): string {
  return value ? new Date(value).toLocaleDateString() : '---';
}

/** A service record links to either ipd_visits (always), or, if discovered, exactly one of
 *  vrt_visitmgtvisits (Cairo) / vrt_visitmgtvisit_ancs (Alexandria) via its own dynamically-
 *  resolved credit field — never more than one of the three. */
function getServiceVisitId(
  service: ServiceRecord,
  creditField: string | null,
  creditAncField: string | null,
): string {
  if (service._syntheticVisitKey) return service._syntheticVisitKey;
  const cashId = getLookupId(service, 'ipd_visitid');
  if (cashId) return cashId;
  const creditId = creditField ? getLookupId(service, creditField) : '';
  if (creditId) return creditId;
  return creditAncField ? getLookupId(service, creditAncField) : '';
}

/** Cairo credit/ambulance-visit services for the bulk list — extracted to module scope (out of
 *  loadServices) purely so it can run in a Promise.all alongside its Alexandria counterpart and
 *  the cash-visit pipeline, instead of the three running one after another. */
async function loadCreditAmhServices(resolvedCreditField: string | null): Promise<{ services: ServiceRecord[]; visits: [string, VisitInfo][]; warned: boolean }> {
  if (!resolvedCreditField) return { services: [], visits: [], warned: false };
  let warned = false;
  const creditValueKey = `_${resolvedCreditField}_value`;
  const creditRes = await Ipd_servicesService.getAll({
    select: [...SERVICE_SELECT_BASE, creditValueKey],
    filter: `${creditValueKey} ne null`,
    orderBy: ['createdon desc'],
    top: 5000,
  }).catch((e): { data: ServiceRecord[] } => {
    console.warn('Credit-visit service fetch failed:', e);
    warned = true;
    return { data: [] };
  });
  const creditServices = creditRes.data || [];
  if (creditServices.length === 0) return { services: [], visits: [], warned };

  const ambIds = [...new Set(creditServices.map((s) => getLookupId(s, resolvedCreditField)).filter(Boolean))];
  const ambResults = await Promise.all(
    chunkArray(ambIds, CHUNK_SIZE).map((ids) =>
      Vrt_visitmgtvisitsService.getAll({
        select: ['vrt_visitmgtvisitid', 'vrt_patientenname', 'vrt_patientarname', 'vrt_patientcode'],
        filter: buildOrFilter('vrt_visitmgtvisitid', ids),
      }).catch((e): { data: Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits[] } => {
        console.warn('Credit visit batch fetch failed:', e);
        warned = true;
        return { data: [] };
      }),
    ),
  );
  const ambMap = new Map<string, Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits>();
  ambResults.forEach((res) =>
    (res.data || []).forEach((a) => {
      const id = cleanGuid(a.vrt_visitmgtvisitid);
      if (id && !ambMap.has(id)) ambMap.set(id, a);
    }),
  );
  const visits: [string, VisitInfo][] = ambIds.map((ambId) => {
    const amb = ambMap.get(ambId);
    return [
      ambId,
      {
        visitId: ambId,
        visitLabel: firstNonEmpty(amb?.vrt_patientcode, ambId),
        patientName: firstNonEmpty(amb?.vrt_patientenname, amb?.vrt_patientarname, 'Credit Patient'),
        isCredit: true,
      },
    ];
  });
  return { services: creditServices, visits, warned };
}

/** Alexandria counterpart of loadCreditAmhServices() above — same shape, targeting
 *  vrt_visitmgtvisit_ancs through its own separately-discovered lookup field. */
async function loadCreditAncServices(resolvedCreditAncField: string | null): Promise<{ services: ServiceRecord[]; visits: [string, VisitInfo][]; warned: boolean }> {
  if (!resolvedCreditAncField) return { services: [], visits: [], warned: false };
  let warned = false;
  const creditAncValueKey = `_${resolvedCreditAncField}_value`;
  const creditAncRes = await Ipd_servicesService.getAll({
    select: [...SERVICE_SELECT_BASE, creditAncValueKey],
    filter: `${creditAncValueKey} ne null`,
    orderBy: ['createdon desc'],
    top: 5000,
  }).catch((e): { data: ServiceRecord[] } => {
    console.warn('Alex credit-visit service fetch failed:', e);
    warned = true;
    return { data: [] };
  });
  const creditAncServices = creditAncRes.data || [];
  if (creditAncServices.length === 0) return { services: [], visits: [], warned };

  const ambAncIds = [...new Set(creditAncServices.map((s) => getLookupId(s, resolvedCreditAncField)).filter(Boolean))];
  const ambAncResults = await Promise.all(
    chunkArray(ambAncIds, CHUNK_SIZE).map((ids) =>
      Vrt_visitmgtvisit_ancsService.getAll({
        select: ['vrt_visitmgtvisit_ancid', 'vrt_patientenname', 'vrt_patientarname', 'vrt_patientcode'],
        filter: buildOrFilter('vrt_visitmgtvisit_ancid', ids),
      }).catch((e): { data: Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs[] } => {
        console.warn('Alex credit visit batch fetch failed:', e);
        warned = true;
        return { data: [] };
      }),
    ),
  );
  const ambAncMap = new Map<string, Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs>();
  ambAncResults.forEach((res) =>
    (res.data || []).forEach((a) => {
      const id = cleanGuid(a.vrt_visitmgtvisit_ancid);
      if (id && !ambAncMap.has(id)) ambAncMap.set(id, a);
    }),
  );
  const visits: [string, VisitInfo][] = ambAncIds.map((ambId) => {
    const amb = ambAncMap.get(ambId);
    return [
      ambId,
      {
        visitId: ambId,
        visitLabel: firstNonEmpty(amb?.vrt_patientcode, ambId),
        patientName: firstNonEmpty(amb?.vrt_patientenname, amb?.vrt_patientarname, 'Credit Patient'),
        isCredit: true,
      },
    ];
  });
  return { services: creditAncServices, visits, warned };
}

type SpCashSnapshot = { services: ServiceRecord[]; visitMap: Map<string, VisitInfo> };

export function ServicesPortal({ resetSignal }: { resetSignal?: number } = {}) {
  // Cash (ipd_visits-linked) services — loaded on mount, matching PatientPortal's
  // default "Cash Patients" tab. Seeded from the last successful load this
  // session so navigating back paints instantly while a refresh runs.
  const spCashSnap = readSnapshot<SpCashSnapshot>('sp:cash');
  const [loading, setLoading] = useState(spCashSnap === undefined);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [services, setServices] = useState<ServiceRecord[]>(spCashSnap?.services ?? []);
  const [visitMap, setVisitMap] = useState<Map<string, VisitInfo>>(spCashSnap?.visitMap ?? new Map());
  const [showNotice, setShowNotice] = useState(false);
  // Set whenever the chunked batch fetches below fell back to an empty array instead of
  // throwing — totals/revenue may be quietly incomplete with no other indication, since
  // those fallbacks otherwise only console.warn.
  const [bulkLoadWarning, setBulkLoadWarning] = useState<string | null>(null);

  // Credit/ambulance-visit services — mirrors PatientPortal's "Credit Patients" tab:
  // not fetched until the user actually switches to this tab (loadCreditServicesTab,
  // below), since resolving both sites' lookup fields and pulling up to three separate
  // 5,000-row queries on every page load was needless work for anyone only looking at
  // cash services.
  const [serviceTab, setServiceTab] = useState<'cash' | 'credit'>('cash');
  const [seenResetSignal, setSeenResetSignal] = useState(resetSignal);
  const [creditLoading, setCreditLoading] = useState(false);
  const [creditLoadedOnce, setCreditLoadedOnce] = useState(false);
  const [creditError, setCreditError] = useState<string | null>(null);
  const [creditServices, setCreditServices] = useState<ServiceRecord[]>([]);
  const [creditVisitMap, setCreditVisitMap] = useState<Map<string, VisitInfo>>(new Map());
  const [creditBulkWarning, setCreditBulkWarning] = useState<string | null>(null);
  // Set once loadCreditServicesTab discovers a real ipd_services -> vrt_visitmgtvisits
  // lookup field; null means either not-yet-loaded or genuinely not found.
  const [creditField, setCreditField] = useState<string | null>(null);
  // Alexandria counterpart of creditField above (ipd_services -> vrt_visitmgtvisit_ancs).
  const [creditAncField, setCreditAncField] = useState<string | null>(null);

  const [tab, setTab] = useState<'added' | 'cancelled'>('added');
  const [search, setSearch] = useState('');
  // Sidebar/bottom-nav navigation back into this portal (from any other
  // portal) always lands on the default Cash Services tab with an empty
  // search box — without this, Credit and/or a leftover search term would
  // stay selected from before the user left. Adjusted during render
  // (React's supported pattern for "reset when a prop changes") rather
  // than in an effect, to avoid the extra cascading render setState-in-
  // effect would cause.
  if (resetSignal !== undefined && !Object.is(seenResetSignal, resetSignal)) {
    setSeenResetSignal(resetSignal);
    setServiceTab('cash');
    setSearch('');
  }
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  // Tracks which `visitMap` the collapse state above was last derived from, so
  // it can be reset during render (see below) instead of via a post-commit
  // effect — an effect would paint one frame with every group expanded before
  // immediately re-collapsing them.
  const [collapsedGroupsSource, setCollapsedGroupsSource] = useState(visitMap);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerService, setDrawerService] = useState<ServiceRecord | null>(null);
  const [drawerVisit, setDrawerVisit] = useState<VisitInfo | null>(null);

  // Search-by-Visit-ID results from vrt_visitmgtvisitservice_amhs/_ancs — kept separate from the
  // bulk `services`/`visitMap` state above (which never touches these two tables) and merged in
  // via `allServices`/`allVisitMap` below, so a Visit ID search doesn't disturb the normal load.
  const [visitIdSearchServices, setVisitIdSearchServices] = useState<ServiceRecord[]>([]);
  const [visitIdSearchVisits, setVisitIdSearchVisits] = useState<Map<string, VisitInfo>>(new Map());
  // The exact search term the two states above were fetched for — lets the memos below decide
  // whether to include them without needing an effect to clear stale results imperatively.
  const [visitIdSearchTerm, setVisitIdSearchTerm] = useState<string | null>(null);
  const [visitIdSearchLoading, setVisitIdSearchLoading] = useState(false);
  // Whether the most recently *completed* credit search failed outright (a connector error/
  // timeout, not just "matched nothing") — flagged, not the raw error text, so a real failure still
  // reads as "this didn't work, here's why" instead of silently looking like "no such patient" (the
  // console.warn calls below still carry the full detail for debugging).
  const [visitIdSearchFailed, setVisitIdSearchFailed] = useState(false);
  const visitIdSearchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSearchedVisitIdRef = useRef<string | null>(null);

  const loadCashServices = useCallback(async () => {
    // Spinner only when nothing is cached yet; later loads refresh silently.
    setLoading(readSnapshot('sp:cash') === undefined);
    setError(null);
    setBulkLoadWarning(null);
    let warned = false;
    try {
      const visitsRes = await Ipd_visitsService.getAll({
        select: ['ipd_visitid', 'ipd_name', 'ipd_floor', 'ipd_bu', 'ipd_visitbu', 'sickleav_patientname', '_ipd_patient_value'],
        filter: CASH_VISIT_FILTER,
        orderBy: ['createdon desc'],
        top: 5000,
      });
      if (!visitsRes.success) throw new Error(visitsRes.error?.message || 'Failed to load visits.');

      const scopedVisits = visitsRes.data || [];
      setShowNotice(scopedVisits.length >= 5000);

      if (scopedVisits.length === 0) {
        setServices([]);
        setVisitMap(new Map());
        return;
      }

      const patientIds = [...new Set(scopedVisits.map((v) => getLookupId(v, 'ipd_patient')).filter(Boolean))];
      // visitIds only needs the raw visit rows, not the patient names resolved below — so the
      // patient batch fetch and the service batch fetch (both scoped by these same visits) are
      // independent of each other and can run together instead of one waiting on the other.
      const visitIds = scopedVisits.map((v) => cleanGuid(v.ipd_visitid));
      const select = [...SERVICE_SELECT_BASE, '_ipd_visitid_value'];

      const [patientResults, serviceResults] = await Promise.all([
        patientIds.length > 0
          ? Promise.all(
              chunkArray(patientIds, CHUNK_SIZE).map((ids) =>
                Ipd_patientsService.getAll({
                  select: ['ipd_patientid', 'ipd_patientname'],
                  filter: buildOrFilter('ipd_patientid', ids),
                }).catch((e): { data: Ipd_patientsModel.Ipd_patients[] } => {
                  console.warn('Patient batch fetch failed:', e);
                  warned = true;
                  return { data: [] };
                }),
              ),
            )
          : Promise.resolve([]),
        Promise.all(
          chunkArray(visitIds, CHUNK_SIZE).map((ids) =>
            Ipd_servicesService.getAll({
              select,
              filter: buildOrFilter('_ipd_visitid_value', ids),
              orderBy: ['createdon desc'],
              top: 5000,
            }).catch((e): { data: ServiceRecord[] } => {
              console.warn('Service batch fetch failed:', e);
              warned = true;
              return { data: [] };
            }),
          ),
        ),
      ]);

      const patientMap = new Map<string, Ipd_patientsModel.Ipd_patients>();
      patientResults.forEach((res) =>
        (res.data || []).forEach((p) => {
          const pid = cleanGuid(p.ipd_patientid);
          if (pid && !patientMap.has(pid)) patientMap.set(pid, p);
        }),
      );

      const vMap = new Map<string, VisitInfo>();
      scopedVisits.forEach((vis) => {
        const visitId = cleanGuid(vis.ipd_visitid);
        const patientId = getLookupId(vis, 'ipd_patient');
        const patient = patientId ? patientMap.get(patientId) : undefined;
        vMap.set(visitId, {
          visitId,
          visitLabel: firstNonEmpty(vis.ipd_visitbu, vis.ipd_name, vis.ipd_visitid),
          patientName: firstNonEmpty(patient?.ipd_patientname, vis.sickleav_patientname, 'Unknown Patient'),
        });
      });

      const allServices: ServiceRecord[] = [];
      serviceResults.forEach((res) => allServices.push(...(res.data || [])));

      setVisitMap(vMap);
      setServices(allServices);
      writeSnapshot('sp:cash', { services: allServices, visitMap: vMap });
      if (warned) setBulkLoadWarning('Some services may be missing — a data source failed to load.');
    } catch (e) {
      console.error('Load cash services error:', e);
      setError(e instanceof Error ? e.message : String(e));
      if (readSnapshot('sp:cash') === undefined) setServices([]);
    } finally {
      setLoading(false);
    }
  }, []);

  // Mirrors PatientPortal's handleSwitchTab('credit') —  loadAmbulanceVisits: only fetched
  // once the Credit tab is actually opened, not on every page load.
  const loadCreditServicesTab = useCallback(async () => {
    setCreditLoading(true);
    setCreditError(null);
    setCreditBulkWarning(null);
    try {
      const [resolvedCreditField, resolvedCreditAncField] = await Promise.all([
        resolveCreditVisitLookupField(),
        resolveCreditVisitAncLookupField(),
      ]);
      setCreditField(resolvedCreditField);
      setCreditAncField(resolvedCreditAncField);

      // Cairo and Alexandria credit/ambulance-visit services are independent of each other —
      // only attempted if their respective lookup field was actually discovered above; otherwise
      // silently skipped (console warning only, from inside each loader).
      const [amh, anc] = await Promise.all([loadCreditAmhServices(resolvedCreditField), loadCreditAncServices(resolvedCreditAncField)]);
      const vMap = new Map<string, VisitInfo>();
      amh.visits.forEach(([id, info]) => vMap.set(id, info));
      anc.visits.forEach(([id, info]) => vMap.set(id, info));

      setCreditVisitMap(vMap);
      setCreditServices([...amh.services, ...anc.services]);
      if (amh.warned || anc.warned) setCreditBulkWarning('Some credit services may be missing — a data source failed to load.');
    } catch (e) {
      console.error('Load credit services error:', e);
      setCreditError(e instanceof Error ? e.message : String(e));
      setCreditServices([]);
    } finally {
      setCreditLoading(false);
      setCreditLoadedOnce(true);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!cancelled) await loadCashServices();
    })();
    return () => {
      cancelled = true;
    };
  }, [loadCashServices]);

  const handleSwitchServiceTab = useCallback(
    (next: 'cash' | 'credit') => {
      setServiceTab(next);
      // Cash and Credit search completely different things (Cash filters
      // already-loaded services by name/code; Credit resolves a numeric
      // Visit ID against separate ambulance tables) — a term left over from
      // the other tab is rarely meaningful here and just shows a confusing
      // "No services found" until it's cleared by hand.
      setSearch('');
      if (next === 'credit' && !creditLoadedOnce) void loadCreditServicesTab();
    },
    [creditLoadedOnce, loadCreditServicesTab],
  );

  // Refreshes whichever tab is currently active — a Credit-tab refresh shouldn't
  // silently re-trigger the (comparatively expensive) Cash load and vice versa.
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      if (serviceTab === 'credit') await loadCreditServicesTab();
      else await loadCashServices();
    } finally {
      setRefreshing(false);
    }
  }, [serviceTab, loadCashServices, loadCreditServicesTab]);

  const activeVisitMap = serviceTab === 'credit' ? creditVisitMap : visitMap;

  // Every visit group starts collapsed — re-derived whenever fresh visit data
  // comes in (initial load, refresh, or switching tabs), so newly-loaded groups
  // default closed instead of inheriting whatever the previous data set's groups
  // had. Reset during render (React's "adjusting state when a prop changes"
  // pattern) rather than in an effect, so the reset applies before this render
  // paints instead of flashing every group open for one frame first.
  if (activeVisitMap !== collapsedGroupsSource) {
    setCollapsedGroupsSource(activeVisitMap);
    setCollapsedGroups(new Set(activeVisitMap.keys()));
  }

  // Looks up services directly from the native credit/ambulance service tables
  // (vrt_visitmgtvisitservice_amhs for Cairo, vrt_visitmgtvisitservice_ancs for Alexandria), which
  // carry no patient fields of their own and no relationship back to ipd_services — the only way
  // in is by numeric Visit ID (`vrt_visitid`). A text term is therefore resolved in two hops:
  // first find matching visits by patient name/code in vrt_visitmgtvisits / vrt_visitmgtvisit_ancs
  // (which DO carry patient fields), then fetch each matched visit's services by its
  // `vrt_externalprimarykey`. `key` is the already-normalized value from creditSearchKey().
  const searchCreditServices = useCallback(async (key: string) => {
    // Visit ID only — the debounced effect below gates on this same numeric check, so a
    // non-numeric key should never actually reach here, but bail defensively rather than
    // silently proceeding with `Number(key)` as NaN if it ever does.
    if (!/^\d+(\.\d+)?$/.test(key)) return;
    const n = Number(key);
    if (!Number.isFinite(n)) return;
    // Guards against a pasted number large enough that `.toFixed(2)` below switches to
    // exponential notation (roughly >= 1e21) or otherwise loses integer precision — either
    // would splice a malformed value straight into the OData filter string.
    if (!Number.isSafeInteger(n) && n > 1e15) return;

    // `site` disambiguates which independently-numbered table (`vrt_visitmgtvisits` for Cairo vs
    // `vrt_visitmgtvisit_ancs` for Alexandria) a match came from — the same bare number can exist
    // as two unrelated real visits, one per site, so every key derived from a match must include
    // it (never just `n` alone) to avoid merging two different patients' visits together.
    type VisitMatch = { n: number; site: 'amh' | 'anc'; patientName: string; patientCode: string };
    type VisitNameInfo = { vrt_patientenname?: string; vrt_patientarname?: string; vrt_patientcode?: string };

    // Builds and applies the merged service list for whatever visit-name info is available so
    // far (undefined the first time, filled in once the slow lookup below resolves).
    const applyResults = (amhVisit?: VisitNameInfo, ancVisit?: VisitNameInfo, amhServices: VisitServiceAmh[] = [], ancServices: VisitServiceAnc[] = []) => {
      const matches: VisitMatch[] = [];
      if (amhVisit || amhServices.length > 0) {
        matches.push({
          n,
          site: 'amh',
          patientName: firstNonEmpty(amhVisit?.vrt_patientenname, amhVisit?.vrt_patientarname),
          patientCode: amhVisit?.vrt_patientcode || '',
        });
      }
      if (ancVisit || ancServices.length > 0) {
        matches.push({
          n,
          site: 'anc',
          patientName: firstNonEmpty(ancVisit?.vrt_patientenname, ancVisit?.vrt_patientarname),
          patientCode: ancVisit?.vrt_patientcode || '',
        });
      }
      if (matches.length === 0) {
        setVisitIdSearchServices([]);
        setVisitIdSearchVisits(new Map());
        setVisitIdSearchTerm(key);
        return;
      }
      // Site-qualified (`${site}:${n}`) throughout — never bare `n` — so a Cairo service batch and
      // an Alexandria service batch for the same number never land in the same group.
      const matchByNumber = new Map(matches.map((m) => [`${m.site}:${m.n}`, m]));
      const servicesByVisit = new Map<string, ServiceRecord[]>();
      amhServices.forEach((rec) => {
        const visitN = rec.vrt_visitid;
        if (visitN == null) return;
        const siteKey = `amh:${visitN}`;
        if (!servicesByVisit.has(siteKey)) servicesByVisit.set(siteKey, []);
        servicesByVisit.get(siteKey)!.push(toSyntheticService(rec, 'amh', `svcvisit:${siteKey}`));
      });
      ancServices.forEach((rec) => {
        const visitN = rec.vrt_visitid;
        if (visitN == null) return;
        const siteKey = `anc:${visitN}`;
        if (!servicesByVisit.has(siteKey)) servicesByVisit.set(siteKey, []);
        servicesByVisit.get(siteKey)!.push(toSyntheticService(rec, 'anc', `svcvisit:${siteKey}`));
      });
      const merged: ServiceRecord[] = [];
      const nextVisits = new Map<string, VisitInfo>();
      const newKeys: string[] = [];
      servicesByVisit.forEach((svcs, siteKey) => {
        merged.push(...svcs);
        const m = matchByNumber.get(siteKey);
        const visitKey = `svcvisit:${siteKey}`;
        newKeys.push(visitKey);
        nextVisits.set(visitKey, {
          visitId: visitKey,
          visitLabel: firstNonEmpty(m?.patientCode, m ? String(m.n) : siteKey),
          patientName: firstNonEmpty(m?.patientName, 'Credit Patient'),
          isCredit: true,
        });
      });
      setVisitIdSearchServices(merged);
      setVisitIdSearchVisits(nextVisits);
      setVisitIdSearchTerm(key);
      // Newly-found groups should show up already expanded, not swallowed by the collapse-all
      // default the bulk load applies to `visitMap`.
      setCollapsedGroups((prev) => {
        if (!newKeys.some((k) => prev.has(k))) return prev;
        const next = new Set(prev);
        newKeys.forEach((k) => next.delete(k));
        return next;
      });
    };

    setVisitIdSearchLoading(true);
    setVisitIdSearchFailed(false);
    try {
      // vrt_visitmgtvisitservice_amhs/_ancs (the actual service line items — what this search is
      // for) are native Dataverse storage and fast. vrt_visitmgtvisits/vrt_visitmgtvisit_ancs (the
      // visit lookup, only needed to enrich the result with a patient name/code) are backed by a
      // slow custom ISV connector plug-in that's been observed taking over a minute per call.
      // Awaiting just the fast service queries first — instead of everything together — means the
      // actual search result shows as soon as it's ready instead of being held hostage by the
      // slow lookup for a display name it doesn't strictly need. The slow lookup still runs, just
      // in the background, and patches the name in once (if ever) it resolves.
      const [amhServiceRes, ancServiceRes] = await Promise.all([
        Vrt_visitmgtvisitservice_amhsService.getAll({
          select: VISIT_SERVICE_AMH_SELECT,
          filter: `vrt_visitid eq ${n}`,
          top: 500,
        }).catch((e): { success: false; data: VisitServiceAmh[]; error: Error } => {
          console.warn('Cairo credit service search threw:', e);
          return { success: false, data: [], error: e instanceof Error ? e : new Error(String(e)) };
        }),
        Vrt_visitmgtvisitservice_ancsService.getAll({
          select: VISIT_SERVICE_ANC_SELECT,
          filter: `vrt_visitid eq ${n}`,
          top: 500,
        }).catch((e): { success: false; data: VisitServiceAnc[]; error: Error } => {
          console.warn('Alexandria credit service search threw:', e);
          return { success: false, data: [], error: e instanceof Error ? e : new Error(String(e)) };
        }),
      ]);
      const serviceErrors: string[] = [];
      if (!amhServiceRes.success) serviceErrors.push(`Cairo: ${amhServiceRes.error?.message ? friendlyConnectorError(amhServiceRes.error.message) : 'query failed'}`);
      if (!ancServiceRes.success) serviceErrors.push(`Alexandria: ${ancServiceRes.error?.message ? friendlyConnectorError(ancServiceRes.error.message) : 'query failed'}`);
      if (serviceErrors.length > 0) {
        console.warn('Credit service search errors:', serviceErrors.join(' · '));
        setVisitIdSearchFailed(true);
      }
      const amhServices = amhServiceRes.data || [];
      const ancServices = ancServiceRes.data || [];
      applyResults(undefined, undefined, amhServices, ancServices);
      setVisitIdSearchLoading(false);

      // Only bother with the slow name lookup at all if the fast pass actually found something to
      // label — no point waiting on it just to confirm "no services" a second time.
      if (amhServices.length === 0 && ancServices.length === 0) return;

      const nFixed = n.toFixed(2);
      const visitLookupCatch = (label: string) => (e: unknown) => {
        console.warn(`${label} numeric Visit ID lookup threw:`, e);
        return { success: false as const, data: [], error: e instanceof Error ? e : new Error(String(e)) };
      };
      // Two plain `eq` queries per site (integer form + decimal form) instead of one
      // `or`-combined filter, on the chance the combined filter was forcing a slower evaluation
      // path on this connector — a plain equality is the simplest shape it can be asked to do.
      const [amhVisitIntRes, amhVisitDecRes, ancVisitIntRes, ancVisitDecRes] = await Promise.all([
        Vrt_visitmgtvisitsService.getAll({
          select: ['vrt_patientenname', 'vrt_patientarname', 'vrt_patientcode', 'vrt_externalprimarykey'],
          filter: `vrt_externalprimarykey eq ${n}`,
          top: 1,
        }).catch(visitLookupCatch('Cairo')) as Promise<{ success: true; data: Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits[] } | { success: false; data: never[]; error: Error }>,
        Vrt_visitmgtvisitsService.getAll({
          select: ['vrt_patientenname', 'vrt_patientarname', 'vrt_patientcode', 'vrt_externalprimarykey'],
          filter: `vrt_externalprimarykey eq ${nFixed}`,
          top: 1,
        }).catch(visitLookupCatch('Cairo')) as Promise<{ success: true; data: Vrt_visitmgtvisitsModel.Vrt_visitmgtvisits[] } | { success: false; data: never[]; error: Error }>,
        Vrt_visitmgtvisit_ancsService.getAll({
          select: ['vrt_patientenname', 'vrt_patientarname', 'vrt_patientcode', 'vrt_externalprimarykey'],
          filter: `vrt_externalprimarykey eq ${n}`,
          top: 1,
        }).catch(visitLookupCatch('Alexandria')) as Promise<{ success: true; data: Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs[] } | { success: false; data: never[]; error: Error }>,
        Vrt_visitmgtvisit_ancsService.getAll({
          select: ['vrt_patientenname', 'vrt_patientarname', 'vrt_patientcode', 'vrt_externalprimarykey'],
          filter: `vrt_externalprimarykey eq ${nFixed}`,
          top: 1,
        }).catch(visitLookupCatch('Alexandria')) as Promise<{ success: true; data: Vrt_visitmgtvisit_ancsModel.Vrt_visitmgtvisit_ancs[] } | { success: false; data: never[]; error: Error }>,
      ]);
      // A search for a NEWER term may have started (and finished) while this background lookup
      // was still in flight — applying a stale one now would clobber it, so bail if so.
      if (lastSearchedVisitIdRef.current !== key) return;
      const amhVisit = amhVisitIntRes.data?.[0] ?? amhVisitDecRes.data?.[0];
      const ancVisit = ancVisitIntRes.data?.[0] ?? ancVisitDecRes.data?.[0];
      if (amhVisit || ancVisit) applyResults(amhVisit, ancVisit, amhServices, ancServices);
    } catch (e) {
      console.warn('Credit visit search threw:', e);
      setVisitIdSearchFailed(true);
    } finally {
      setVisitIdSearchLoading(false);
    }
  }, []);

  // Debounced: fires once a numeric Visit ID search term settles. Results are left in place
  // once fetched — the `allServices`/`allVisitMap` memos below only fold them in while the
  // current search term still normalizes to the same `visitIdSearchTerm` key, so changing the
  // search just stops including them (no imperative clearing needed). Only relevant on the
  // Credit tab — the tables it queries (vrt_visitmgtvisitservice_amhs/_ancs) are exclusively
  // credit/ambulance data, so there's nothing to search while on the Cash tab. Visit ID only,
  // deliberately — patient name/code search against these tables previously ran through a
  // slow, occasionally-timing-out bulk-directory fallback; Visit ID is the fast, reliable path.
  useEffect(() => {
    if (serviceTab !== 'credit') return;
    const key = creditSearchKey(search);
    if (visitIdSearchDebounceRef.current) clearTimeout(visitIdSearchDebounceRef.current);
    const eligible = /^\d+(\.\d+)?$/.test(key);
    if (!eligible) return;
    if (key === lastSearchedVisitIdRef.current) return;
    visitIdSearchDebounceRef.current = setTimeout(() => {
      lastSearchedVisitIdRef.current = key;
      void searchCreditServices(key);
    }, 400);
    return () => {
      if (visitIdSearchDebounceRef.current) clearTimeout(visitIdSearchDebounceRef.current);
    };
  }, [search, searchCreditServices, serviceTab]);

  const visitIdSearchActive = serviceTab === 'credit' && visitIdSearchTerm !== null && visitIdSearchTerm === creditSearchKey(search);

  // True for the ~400ms between typing an eligible search term and the debounced
  // searchCreditServices actually starting (visitIdSearchLoading only flips to true once
  // it starts). Without this, `groups` below — filtered from data that doesn't include
  // this search's results yet — reads as empty for that window, flashing "No services
  // found" before the real skeleton/result ever shows. `!visitIdSearchActive` (state,
  // not a ref — refs can't be read during render) covers it just as well as comparing
  // against the last-searched key: it's only true once loaded results actually match
  // the current search term.
  const creditSearchKeyPending = (() => {
    if (serviceTab !== 'credit') return false;
    const eligible = /^\d+(\.\d+)?$/.test(creditSearchKey(search));
    return eligible && !visitIdSearchActive;
  })();

  // Tab-scoped: the Cash tab never touches credit data and vice versa. The Visit-ID search
  // results (visitIdSearchServices/Visits) only ever apply to the Credit tab — see the debounced
  // effect above — so they only get folded in there.
  const tabServices = serviceTab === 'credit' ? creditServices : services;
  const tabVisitMap = serviceTab === 'credit' ? creditVisitMap : visitMap;

  const allServices = useMemo(
    () => (visitIdSearchActive && visitIdSearchServices.length > 0 ? [...tabServices, ...visitIdSearchServices] : tabServices),
    [tabServices, visitIdSearchServices, visitIdSearchActive],
  );
  const allVisitMap = useMemo(() => {
    if (!visitIdSearchActive || visitIdSearchVisits.size === 0) return tabVisitMap;
    const merged = new Map(tabVisitMap);
    visitIdSearchVisits.forEach((v, k) => merged.set(k, v));
    return merged;
  }, [tabVisitMap, visitIdSearchVisits, visitIdSearchActive]);

  const groups = useMemo<ServiceGroup[]>(() => {
    const term = search.trim().toLowerCase();
    const terms = term ? term.split(/\s+/) : [];

    const filtered = allServices.filter((s) => {
      const cancelled = Number(s.statecode) === STATECODE_CANCELLED;
      if (tab === 'cancelled' ? !cancelled : cancelled) return false;
      if (terms.length === 0) return true;
      // Visit-id search results were already server-filtered to the exact numeric Visit ID the
      // user searched — re-matching them against that same term as a substring of visitLabel/
      // patientName would wrongly drop them whenever the resolved visitLabel shows a patient code
      // instead of the raw number (the usual case once a matching visit record is found).
      if (s._syntheticVisitKey) return true;
      const visitId = getServiceVisitId(s, creditField, creditAncField);
      const visit = allVisitMap.get(visitId);
      const hay = [
        visit?.visitLabel,
        visit?.patientName,
        s.ipd_name,
        s.ipd_servicename,
        s.ipd_externalserviceid != null ? String(s.ipd_externalserviceid) : '',
      ].map((x) => (x || '').toString().toLowerCase());
      return terms.every((t) => hay.some((h) => h.includes(t)));
    });

    const byVisit = new Map<string, ServiceGroup>();
    filtered.forEach((s) => {
      const visitId = getServiceVisitId(s, creditField, creditAncField);
      const visit = allVisitMap.get(visitId);
      const key = visitId || 'unknown';
      if (!byVisit.has(key)) {
        byVisit.set(key, {
          visitId: key,
          visitLabel: visit?.visitLabel || 'Unknown Visit',
          patientName: visit?.patientName || 'Unknown Patient',
          isCredit: !!visit?.isCredit,
          services: [],
          totalPatientShare: 0,
        });
      }
      const grp = byVisit.get(key)!;
      grp.services.push(s);
      grp.totalPatientShare += s.ipd_patientshare || 0;
    });
    return [...byVisit.values()];
  }, [allServices, allVisitMap, tab, search, creditField, creditAncField]);

  // Stats reflect whichever tab is active — Added/Cancelled/Revenue for Cash services
  // while on the Cash tab, for Credit services while on the Credit tab.
  const stats = useMemo(() => {
    let addedCount = 0;
    let cancelledCount = 0;
    let revenue = 0;
    allServices.forEach((s) => {
      const cancelled = Number(s.statecode) === STATECODE_CANCELLED;
      if (cancelled) {
        cancelledCount += 1;
      } else {
        addedCount += 1;
        revenue += s.ipd_price || 0;
      }
    });
    return { addedCount, cancelledCount, revenue };
  }, [allServices]);

  const activeLoading = serviceTab === 'credit' ? creditLoading : loading;
  const activeError = serviceTab === 'credit' ? creditError : error;

  const groupsPage = usePagination(groups, 15, `${serviceTab}|${search}`);

  const resultCountText = activeLoading
    ? 'Loading services…'
    : activeError
      ? 'Load failed'
      : `${groups.reduce((n, g) => n + g.services.length, 0)} service${groups.length === 1 && groups[0]?.services.length === 1 ? '' : 's'} across ${groups.length} visit${groups.length !== 1 ? 's' : ''}` +
        (visitIdSearchLoading ? ' · searching credit records for this Visit ID…' : '');

  const toggleGroup = useCallback((visitId: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(visitId)) next.delete(visitId);
      else next.add(visitId);
      return next;
    });
  }, []);

  const openDrawer = useCallback(
    (service: ServiceRecord) => {
      const visitId = getServiceVisitId(service, creditField, creditAncField);
      setDrawerService(service);
      setDrawerVisit(allVisitMap.get(visitId) || null);
      setDrawerOpen(true);
    },
    [allVisitMap, creditField, creditAncField],
  );

  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  useOverlayDismiss(drawerOpen, closeDrawer);

  return (
    <div className="sp">
      {/* Cash / Credit tab switcher — mirrors PatientPortal's Cash/Credit split. Credit
          services aren't fetched until this tab is actually opened (see
          handleSwitchServiceTab), so switching here is what triggers that first load. */}
      <div className="pp-tabswitch">
        <div className="pp-main-nav">
          <button
            type="button"
            className={`pp-nav-tab${serviceTab === 'cash' ? ' active' : ''}`}
            onClick={() => handleSwitchServiceTab('cash')}
          >
            <i className="fa-solid fa-money-bill-wave" />
            <span className="pp-nav-tab-label">Cash Services</span>
            {services.length > 0 && <span className="pp-nav-count">{services.length}</span>}
          </button>
          <button
            type="button"
            className={`pp-nav-tab sp-nav-tab-credit${serviceTab === 'credit' ? ' active' : ''}`}
            onClick={() => handleSwitchServiceTab('credit')}
          >
            <i className="fa-solid fa-truck-medical" />
            <span className="pp-nav-tab-label">Credit Services</span>
            {creditServices.length > 0 && <span className="pp-nav-count">{creditServices.length}</span>}
          </button>
        </div>
      </div>

      <header className="header" style={serviceTab === 'credit' ? { background: 'var(--green-gradient)' } : undefined}>
        <div className="header-title">
          <h1>
            <i className="fa-solid fa-file-invoice-dollar" style={{ color: '#fff' }} /> Services
          </h1>
          <p>Clinical service documentation, grouped by visit</p>
        </div>
        <div className="search-wrapper">
          <i className="fa-solid fa-magnifying-glass search-icon search-icon--on-dark" />
          <input
            type="text"
            className="search-input"
            placeholder={serviceTab === 'credit' ? 'Search by Visit ID…' : 'Search by patient, service, or visit ID…'}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="header-actions">
          <button
            className="btn"
            style={{ background: 'rgba(255,255,255,0.2)', border: '1px solid rgba(255,255,255,0.3)', color: 'white' }}
            onClick={refresh}
            disabled={refreshing}
          >
            <i className={`fa-solid ${refreshing ? 'fa-spinner fa-spin' : 'fa-rotate'}`} /> {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </header>

      {serviceTab === 'cash' && showNotice && (
        <div className="sp-notice">
          <i className="fa-solid fa-circle-info" /> Showing the most recent 5,000 non-AHJ visits. Use search to find older entries.
        </div>
      )}

      {serviceTab === 'cash' && bulkLoadWarning && (
        <div className="sp-notice" style={{ color: 'var(--alert-red)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <span>
            <i className="fa-solid fa-triangle-exclamation" /> {bulkLoadWarning}
          </span>
          <button
            type="button"
            className="btn-close"
            onClick={() => setBulkLoadWarning(null)}
            aria-label="Dismiss warning"
          >
            <i className="fa-solid fa-xmark" />
          </button>
        </div>
      )}

      {serviceTab === 'credit' && creditBulkWarning && (
        <div className="sp-notice" style={{ color: 'var(--alert-red)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <span>
            <i className="fa-solid fa-triangle-exclamation" /> {creditBulkWarning}
          </span>
          <button
            type="button"
            className="btn-close"
            onClick={() => setCreditBulkWarning(null)}
            aria-label="Dismiss warning"
          >
            <i className="fa-solid fa-xmark" />
          </button>
        </div>
      )}

      <div className="summary-strip">
        <button type="button" className={`summary-chip${tab === 'added' ? ' active' : ''}`} onClick={() => setTab('added')}>
          <div className="summary-chip-icon icon-stable">
            <i className="fa-solid fa-circle-check" />
          </div>
          <div>
            <span className="label">Added</span>
            <div className="value">{stats.addedCount}</div>
          </div>
        </button>
        <button type="button" className={`summary-chip${tab === 'cancelled' ? ' active' : ''}`} onClick={() => setTab('cancelled')}>
          <div className="summary-chip-icon icon-neutral">
            <i className="fa-solid fa-ban" />
          </div>
          <div>
            <span className="label">Cancelled</span>
            <div className="value">{stats.cancelledCount}</div>
          </div>
        </button>
        <button type="button" className="summary-chip summary-chip--static">
          <div className="summary-chip-icon icon-neutral">
            <i className="fa-solid fa-sack-dollar" />
          </div>
          <div>
            <span className="label">Revenue</span>
            <div className="value">{money(stats.revenue)}</div>
          </div>
        </button>
      </div>

      {serviceTab === 'credit' && visitIdSearchFailed && (
        <div className="sp-notice">
          <i className="fa-solid fa-circle-info" /> This Visit ID lookup didn't complete — the credit system is having trouble right now. Try again in a moment.
        </div>
      )}

      <div className="content-card">
        <div className="content-card-toolbar">
          <div className="result-count">{resultCountText}</div>
        </div>
        <div className="table-container">
          <table className="records-table">
            <thead>
              <tr>
                <th>Service</th>
                <th>Price</th>
                <th>Qty</th>
                <th>Patient Share</th>
              </tr>
            </thead>
            <tbody>
              {activeLoading || (serviceTab === 'credit' && (visitIdSearchLoading || creditSearchKeyPending)) ? (
                <SkeletonRows colSpan={4} rows={6} />
              ) : activeError ? (
                <tr>
                  <td colSpan={4} style={{ color: 'var(--alert-red)', textAlign: 'center', padding: 40 }}>
                    Error loading services: {activeError}
                  </td>
                </tr>
              ) : groups.length === 0 ? (
                <tr>
                  <td colSpan={4} style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>
                    <div className="table-empty-icon">
                      <i className="fa-solid fa-file-invoice-dollar" />
                    </div>
                    <div>No services found.</div>
                  </td>
                </tr>
              ) : (
                groupsPage.pageItems.map((grp) => {
                  const collapsed = collapsedGroups.has(grp.visitId);
                  return (
                    <SpGroupRows
                      key={grp.visitId}
                      group={grp}
                      collapsed={collapsed}
                      onToggle={() => toggleGroup(grp.visitId)}
                      onOpenService={openDrawer}
                    />
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {!activeLoading && !activeError && (
          <Pagination
            page={groupsPage.page}
            pageCount={groupsPage.pageCount}
            onPageChange={groupsPage.setPage}
            rangeStart={groupsPage.rangeStart}
            rangeEnd={groupsPage.rangeEnd}
            total={groupsPage.total}
            unit="visit"
          />
        )}
      </div>

      {/* Service Detail modal (read-only) */}
      {drawerOpen && drawerService && (
        <div className="sp-modal-overlay" onClick={closeDrawer}>
          <div className="sp-modal-box" onClick={(e) => e.stopPropagation()}>
            <div className="sp-modal-header">
              <div>
                <h2>{drawerService.ipd_name || drawerService.ipd_servicename || 'Service Details'}</h2>
                <p>{drawerVisit?.visitLabel || 'Visit'}</p>
              </div>
              <button className="btn-close" onClick={closeDrawer} aria-label="Close">
                <i className="fa-solid fa-xmark" />
              </button>
            </div>
            <div className="sp-modal-body">
              <div className="sp-lock-notice">
                <i className="fa-solid fa-lock" /> This service record is read-only.
              </div>
              <div className="sp-detail-grid">
                <div className="sp-detail-item">
                  <label>Patient</label>
                  <div className="value">{drawerVisit?.patientName || '---'}</div>
                </div>
                <div className="sp-detail-item">
                  <label>Visit</label>
                  <div className="value">{drawerVisit?.visitLabel || '---'}</div>
                </div>
                <div className="sp-detail-item">
                  <label>Service ID</label>
                  <div className="value">{drawerService.ipd_externalserviceid ?? '---'}</div>
                </div>
                <div className="sp-detail-item">
                  <label>Date / Time</label>
                  <div className="value">{formatDate(drawerService.ipd_servicecreateddate)}</div>
                </div>
                <div className="sp-detail-item">
                  <label>Quantity</label>
                  <div className="value">{drawerService.ipd_quantity ?? '---'}</div>
                </div>
                <div className="sp-detail-item">
                  <label>Status</label>
                  <div className="value">{Number(drawerService.statecode) === STATECODE_CANCELLED ? 'Cancelled' : 'Added'}</div>
                </div>
                <div className="sp-detail-item">
                  <label>Price</label>
                  <div className="value">{money(drawerService.ipd_price)}</div>
                </div>
                <div className="sp-detail-item">
                  <label>Patient Share</label>
                  <div className="value">{money(drawerService.ipd_patientshare)}</div>
                </div>
                <div className="sp-detail-item">
                  <label>Patient Taxes</label>
                  <div className="value">{money(drawerService.ipd_servicetaxdue)}</div>
                </div>
                <div className="sp-detail-item">
                  <label>Insurer Share</label>
                  <div className="value">{money(drawerService.ipd_companyshare)}</div>
                </div>
                <div className="sp-detail-item">
                  <label>Package Share</label>
                  <div className="value">{money(drawerService.ipd_packageshare)}</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function SpGroupRows({
  group,
  collapsed,
  onToggle,
  onOpenService,
}: {
  group: ServiceGroup;
  collapsed: boolean;
  onToggle: () => void;
  onOpenService: (service: ServiceRecord) => void;
}) {
  return (
    <>
      <tr className={`sp-group-header-row${group.isCredit ? ' credit' : ''}`} onClick={onToggle}>
        <td colSpan={4}>
          <div className="sp-group-header-inner">
            <div
              className="sp-group-header-main"
              style={{ display: 'flex', alignItems: 'flex-start', gap: 12, minWidth: 0, flex: '1 1 220px' }}
            >
              <i
                className={`fa-solid fa-chevron-down sp-fold-icon${collapsed ? ' collapsed' : ''}`}
                style={{ marginTop: 4 }}
              />
              <div className="sp-group-avatar" style={{ marginTop: 2 }}>
                <i className={`fa-solid ${group.isCredit ? 'fa-truck-medical' : 'fa-user'}`} />
              </div>
              <div className="sp-group-header-title">
                <span className="sp-group-patient-name">{group.patientName}</span>
                <div className="sp-group-header-sub">
                  <span className="sp-group-visit-label">Visit #{group.visitLabel}</span>
                  {group.isCredit && <span className="sp-credit-tag">Credit</span>}
                </div>
              </div>
            </div>
            <div className="sp-group-header-meta">
              <span className="sp-money-total">{money(group.totalPatientShare)}</span>
              <span className="sp-group-count-chip">
                {group.services.length} service{group.services.length !== 1 ? 's' : ''}
              </span>
            </div>
          </div>
        </td>
      </tr>
      {!collapsed &&
        group.services.map((s) => {
          const meta = [
            s.ipd_servicecreateddate ? formatDate(s.ipd_servicecreateddate) : null,
            s.ipd_externalserviceid != null ? `ID: ${s.ipd_externalserviceid}` : null,
          ].filter(Boolean);
          return (
            <tr key={s.ipd_serviceid} onClick={() => onOpenService(s)}>
              <td data-label="Service" className="wrap-cell">
                <div style={{ fontWeight: 700 }}>{s.ipd_name || s.ipd_servicename || '---'}</div>
                {meta.length > 0 && (
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>{meta.join(' · ')}</div>
                )}
              </td>
              <td data-label="Price" style={{ fontWeight: 700, fontFamily: 'var(--mono)' }}>
                {money(s.ipd_price)}
              </td>
              <td data-label="Qty">{s.ipd_quantity ?? '---'}</td>
              <td data-label="Patient Share" style={{ fontFamily: 'var(--mono)' }}>
                {money(s.ipd_patientshare)}
              </td>
            </tr>
          );
        })}
    </>
  );
}
