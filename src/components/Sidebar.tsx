import { useEffect, useState } from 'react';
import { getCurrentUser } from '../lib/currentUser';
import { useAccessControl } from '../lib/accessControl';
import { useVisibleNavItems, type NavKey } from '../lib/navAccess';

export type { NavKey };

const COLLAPSE_STORAGE_KEY = 'homecare.sidebarCollapsed';

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

interface SidebarProps {
  active: NavKey;
  onNavigate: (key: NavKey) => void;
  /** Opens the Andalusia Pulse app-switcher drawer. Omitted from `BottomNav`. */
  onOpenPulse?: () => void;
}

/** Inline so this nav item never depends on the Font Awesome icon font. */
function PulseLayersIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m12 3 8.5 4.6L12 12.2 3.5 7.6 12 3Z" />
      <path d="m3.5 12 8.5 4.6L20.5 12" />
      <path d="m3.5 16.4 8.5 4.6 8.5-4.6" />
    </svg>
  );
}

export function Sidebar({ active, onNavigate, onOpenPulse }: SidebarProps) {
  const visibleItems = useVisibleNavItems();
  const access = useAccessControl();
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(COLLAPSE_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [userName, setUserName] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getCurrentUser()
      .then((u) => {
        if (!cancelled && u) setUserName(u.fullName);
      })
      .catch((e) => console.warn('Sidebar: current user resolution failed:', e));
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(COLLAPSE_STORAGE_KEY, next ? '1' : '0');
      } catch {
        /* ignore storage failures (e.g. private browsing) */
      }
      return next;
    });
  };

  return (
    <>
      {/* Desktop/tablet (≥900px): fixed left sidebar, collapsible to icons.
          The mobile brand bar is rendered by App INSIDE <main> so it scrolls
          with the page on mobile — see <MobileBrandBar>. */}

      <aside className={`sidebar${collapsed ? ' collapsed' : ''}`}>
        <div className="sidebar-header">
          <div className="sidebar-brand">
            <i className="fa-solid fa-house-medical" style={{ color: 'var(--primary)' }} />
            <span>HomeCare</span>
          </div>
          <button type="button" className="sidebar-collapse-btn" onClick={toggleCollapsed} aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'} title={collapsed ? 'Expand' : 'Collapse'}>
            <i className="fa-solid fa-bars" />
          </button>
        </div>

        <nav className="sidebar-nav">
          {onOpenPulse && (
            <button type="button" className="sidebar-link sidebar-link-pulse" onClick={onOpenPulse} aria-label="Pulse Apps" title="Pulse Apps">
              <PulseLayersIcon />
              <span>Pulse Apps</span>
            </button>
          )}
          {visibleItems.map((item) => (
            <button
              key={item.key}
              type="button"
              className={`sidebar-link${active === item.key ? ' active' : ''}`}
              onClick={() => onNavigate(item.key)}
              aria-label={item.label}
              title={item.label}
            >
              <i className={item.icon} />
              <span>{item.label}</span>
            </button>
          ))}
          {!access.loading && visibleItems.length === 0 && (
            <div className="sidebar-no-access">
              {access.roleId
                ? 'Your role has no accessible modules.'
                : 'No recognized security role found for your account — contact an administrator.'}
            </div>
          )}
        </nav>

        <div className="sidebar-user" title={userName || 'Signed-in specialist'}>
          <div className="sidebar-user-avatar">{userName ? initials(userName) : <i className="fa-solid fa-user" />}</div>
          <span className="sidebar-user-name">{userName || 'Loading…'}</span>
        </div>
      </aside>
    </>
  );
}

/**
 * Mobile (<900px) brand bar. Rendered by App as the FIRST child INSIDE
 * `<main className="app-main">` so it scrolls away with the page content
 * (visible on first load, gone once you scroll). `display: none` on desktop.
 */
export function MobileBrandBar({ onOpenPulse }: { onOpenPulse?: () => void }) {
  return (
    <header className="mobile-topbar">
      <div className="sidebar-brand">
        <i className="fa-solid fa-house-medical" style={{ color: 'var(--primary)' }} />
        HomeCare
      </div>
      {onOpenPulse && (
        <button type="button" className="mobile-topbar-pulse-btn" onClick={onOpenPulse} aria-label="Pulse Apps" title="Pulse Apps">
          <PulseLayersIcon />
        </button>
      )}
    </header>
  );
}

/**
 * Mobile (<900px) bottom tab bar — replaces the sidebar entirely on small
 * screens. Rendered by App as the LAST child of `.app-shell` (after `<main>`),
 * the fixed `flex: 0 0 auto` bottom row of the mobile flex-column shell.
 */
export function BottomNav({ active, onNavigate }: SidebarProps) {
  const visibleItems = useVisibleNavItems();
  return (
    <nav className="bottom-navbar">
      {visibleItems.map((item) => (
        <button
          key={item.key}
          type="button"
          className={`bottom-nav-link${active === item.key ? ' active' : ''}`}
          onClick={() => onNavigate(item.key)}
          aria-label={item.label}
          title={item.label}
        >
          <span className="bottom-nav-icon">
            <i className={item.icon} />
          </span>
          <span>{item.shortLabel || item.label}</span>
        </button>
      ))}
    </nav>
  );
}
