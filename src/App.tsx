import { useEffect, useLayoutEffect, useState } from 'react';
import { Sidebar, BottomNav, MobileBrandBar } from './components/Sidebar';
import { useVisibleNavItems, type NavKey } from './lib/navAccess';
import { PatientPortal } from './pages/PatientPortal';
import { VitalsPortal } from './pages/VitalsPortal';
import { AlertsPortal } from './pages/AlertsPortal';
import { NursingHandoverPortal } from './pages/NursingHandoverPortal';
import { DoctorFollowUpPortal } from './pages/DoctorFollowUpPortal';
import { ServicesPortal } from './pages/ServicesPortal';
import { PulseNavigation, createDataverseClient } from './vendor/pulse-shared-navigation';
import { MicrosoftDataverseService } from './generated/services/MicrosoftDataverseService';

const pulseClient = createDataverseClient(MicrosoftDataverseService);
const PULSE_APP_ID = 'b881f77c-b311-4d9d-8d52-d590c580a924';

// Background-warm order — the current page is always mounted first; the rest
// mount one at a time (staggered so their loads don't all fire at once) so
// that the first visit to any portal is instant instead of a cold fetch.
const PAGE_ORDER: NavKey[] = ['patient', 'alerts', 'vitals', 'services', 'nursing', 'doctor-followup'];

function App() {
  const [page, setPage] = useState<NavKey>('patient');
  const [mounted, setMounted] = useState<Set<NavKey>>(() => new Set<NavKey>(['patient']));
  // Bumped every time navigation lands on 'patient'/'nursing'/'doctor-followup'/
  // 'services', so each of those portals can reset its own drilled-into
  // detail/edit view (and, for patient/services, its Cash/Credit tab) back
  // to its default — a portal stays mounted (see below) purely to avoid
  // refetching, not so it should keep showing whatever screen/tab the user
  // had open before leaving it.
  const [patientResetTick, setPatientResetTick] = useState(0);
  const [nursingResetTick, setNursingResetTick] = useState(0);
  const [doctorResetTick, setDoctorResetTick] = useState(0);
  const [servicesResetTick, setServicesResetTick] = useState(0);
  const [pulseOpen, setPulseOpen] = useState(false);
  const handleNavigate = (next: NavKey) => {
    setPage(next);
    if (next === 'patient') setPatientResetTick((t) => t + 1);
    if (next === 'nursing') setNursingResetTick((t) => t + 1);
    if (next === 'doctor-followup') setDoctorResetTick((t) => t + 1);
    if (next === 'services') setServicesResetTick((t) => t + 1);
  };

  // The page the user navigates to is mounted immediately if it wasn't already.
  useEffect(() => {
    setMounted((prev) => (prev.has(page) ? prev : new Set(prev).add(page)));
  }, [page]);

  // 'patient' is only a safe default once we know the signed-in role can
  // actually view it — once the role resolves, land on the first tab their
  // role grants instead if it can't.
  const visibleNavItems = useVisibleNavItems();
  useEffect(() => {
    if (visibleNavItems.length === 0) return; // still loading (or genuinely no access)
    if (visibleNavItems.some((item) => item.key === page)) return;
    setPage(visibleNavItems[0].key);
  }, [visibleNavItems, page]);

  // Progressively mount every other portal in the background, one at a time
  // (staggered so their loads don't all fire at once), after the initial page
  // has had a head start. Once mounted a portal stays mounted (hidden), so
  // switching tabs is instant and never triggers a fresh fetch.
  useEffect(() => {
    let i = 0;
    let timer = window.setTimeout(function step() {
      const next = PAGE_ORDER[i++];
      if (next) setMounted((prev) => (prev.has(next) ? prev : new Set(prev).add(next)));
      if (i < PAGE_ORDER.length) timer = window.setTimeout(step, 2500);
    }, 4000);
    return () => window.clearTimeout(timer);
  }, []);


  // The mobile shell is a fixed `height: var(--vh)` flex column. Inside the
  // Power Apps player the app is IFRAMED and the iframe is sized TALLER than the
  // visible area; every viewport API (`innerHeight`, `clientHeight`,
  // `visualViewport`, `svh`/`dvh`/`lvh`) reports the oversized iframe height,
  // and `outerHeight` is inconsistent across Android makers.
  //
  // Primary signal: an IntersectionObserver on a tall fixed sentinel. Its
  // `intersectionRect.height` is the sentinel clipped to what is ACTUALLY on
  // screen — i.e. the real visible height — computed by the engine itself,
  // accounting for the app being in a taller-than-screen iframe, on every
  // browser (Chrome/Edge/Samsung/Honor/Realme/Xiaomi/Firefox/Safari). A
  // cascade of `outerHeight` / `visualViewport` / parent-window is kept as a
  // fallback for any engine where IO doesn't yield a usable rect.
  useLayoutEffect(() => {
    const root = document.documentElement;
    let ioVal = 0;
    let cascadeVal = 0;

    // IO is the authoritative signal (accurate on every browser this was
    // tested on) — the cascade only fills in while IO hasn't reported a
    // usable rect yet. Previously this took the MIN of both whenever both
    // were present, which meant a slightly-under-reading cascade value
    // (outerHeight/visualViewport lagging the player iframe's final size on
    // some browsers) silently dragged the committed height below the real
    // visible height, leaving a blank gap under the bottom nav — one whose
    // size varied by browser since it tracked however far off that browser's
    // cascade reading happened to be, not anything about IO itself.
    const commit = () => {
      const inner = window.innerHeight || 0;
      const vh = ioVal > 240 ? ioVal : cascadeVal > 240 ? cascadeVal : inner || 700;
      root.style.setProperty('--vh', `${Math.round(vh)}px`);
    };

    const runCascade = () => {
      const inner = window.innerHeight || 0;
      const c: number[] = [];
      try {
        const t = window.top;
        if (t && t !== window && typeof t.innerHeight === 'number' && t.innerHeight > 240) c.push(t.innerHeight);
      } catch { /* cross-origin */ }
      if (window.outerHeight > 240 && window.outerHeight < inner) c.push(window.outerHeight);
      const vv = window.visualViewport;
      if (vv && vv.height > 240 && vv.height < inner) c.push(vv.height);
      cascadeVal = c.length ? Math.min(...c) : 0;
      commit();
    };

    const sentinel = document.createElement('div');
    sentinel.setAttribute('aria-hidden', 'true');
    sentinel.style.cssText =
      'position:fixed;top:0;left:0;width:1px;height:4000px;opacity:0;pointer-events:none;z-index:-1';
    document.body.appendChild(sentinel);

    let io: IntersectionObserver | null = null;
    if ('IntersectionObserver' in window) {
      io = new IntersectionObserver(
        (entries) => {
          const h = entries[entries.length - 1].intersectionRect.height;
          if (h > 240) {
            ioVal = h;
            commit();
          }
        },
        { threshold: Array.from({ length: 41 }, (_, i) => i / 40) },
      );
      io.observe(sentinel);
    }

    runCascade();
    const timers = [120, 400, 900, 1600].map((ms) => window.setTimeout(runCascade, ms));
    // A live window-border drag (as opposed to a single discrete size change)
    // fires a burst of `resize` events while the size is still changing, and
    // some engines coalesce or drop the very last one — the one that would
    // carry the truly-settled final size — under load. Every resize signal
    // reschedules a handful of re-checks over the following ~1.2s so the
    // final size still gets sampled even if the event carrying it didn't.
    let settleTimers: number[] = [];
    const onResize = () => {
      runCascade();
      if (io) {
        io.unobserve(sentinel);
        io.observe(sentinel);
      }
      settleTimers.forEach(window.clearTimeout);
      settleTimers = [80, 250, 600, 1200].map((ms) =>
        window.setTimeout(() => {
          runCascade();
          if (io) {
            io.unobserve(sentinel);
            io.observe(sentinel);
          }
        }, ms),
      );
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('scroll', onResize);
    // Belt-and-braces alongside the `resize` listener above: a ResizeObserver
    // on the root element fires on any layout-viewport size change, which has
    // proven more reliable than the `resize` event alone for some ways a
    // viewport can change size (browser DevTools' device-toolbar preset
    // switch among them).
    let ro: ResizeObserver | null = null;
    if ('ResizeObserver' in window) {
      ro = new ResizeObserver(onResize);
      ro.observe(root);
    }
    return () => {
      timers.forEach(window.clearTimeout);
      settleTimers.forEach(window.clearTimeout);
      io?.disconnect();
      ro?.disconnect();
      sentinel.remove();
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('scroll', onResize);
    };
  }, []);

  return (
    <div className="app-shell">
      <PulseNavigation
        client={pulseClient}
        isOpen={pulseOpen}
        onClose={() => setPulseOpen(false)}
        powerAppId={PULSE_APP_ID}
        variant="overlay"
      />
      <Sidebar active={page} onNavigate={handleNavigate} onOpenPulse={() => setPulseOpen(true)} />
      <main className="app-main">
        <MobileBrandBar onOpenPulse={() => setPulseOpen(true)} />
        {PAGE_ORDER.map((p) => {
          if (!mounted.has(p)) return null;
          const style = p === page ? undefined : { display: 'none' as const };
          return (
            <div key={p} style={style}>
              {p === 'patient' && <PatientPortal resetSignal={patientResetTick} />}
              {p === 'vitals' && <VitalsPortal active={p === page} />}
              {p === 'alerts' && <AlertsPortal active={p === page} />}
              {p === 'nursing' && <NursingHandoverPortal active={p === page} resetSignal={nursingResetTick} />}
              {p === 'doctor-followup' && <DoctorFollowUpPortal active={p === page} resetSignal={doctorResetTick} />}
              {p === 'services' && <ServicesPortal resetSignal={servicesResetTick} />}
            </div>
          );
        })}
      </main>
      <BottomNav active={page} onNavigate={handleNavigate} />
    </div>
  );
}

export default App;
