import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface DateTimeFieldProps {
  /** `YYYY-MM-DD` in date mode, `YYYY-MM-DDTHH:mm` in datetime mode — same shape as the native inputs. */
  value: string;
  onChange: (value: string) => void;
  mode?: 'date' | 'datetime';
  /** Earliest selectable day (same format as `value`); days before it are greyed out. */
  min?: string;
  /** Latest selectable day (same format as `value`). */
  max?: string;
  disabled?: boolean;
  /** Shows a red border on the trigger, for form validation errors. */
  invalid?: boolean;
  placeholder?: string;
}

/**
 * Date / date-time picker rendered inside the page instead of `<input type="date">`.
 *
 * The native picker is drawn by the browser at OS level, so inside the small
 * Power Apps host iframe it opens far larger than the surface it belongs to and
 * spills outside it. This one is plain DOM, portaled to `document.body` as a
 * centered dialog (not anchored to the field), so it is never clipped by a
 * scrolling ancestor (e.g. the modal it lives in) and always fits the viewport
 * at any screen size instead of overflowing off-screen.
 */

type CloseHandler = () => void;
// Opening one picker closes any other, matching SearchableSelect's behavior.
const openInstances = new Set<CloseHandler>();
function closeAllExcept(except: CloseHandler) {
  openInstances.forEach((close) => {
    if (close !== except) close();
  });
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const WEEKDAY_NAMES = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
/** Buttons nudge minutes in 5-minute steps (shifts are scheduled that way); typing still allows any minute. */
const MINUTE_STEP = 5;

const pad2 = (n: number) => String(n).padStart(2, '0');

type Period = 'AM' | 'PM';

/** 24h → {1-12, AM/PM}. */
function to12(hh24: number): { h12: number; period: Period } {
  const period: Period = hh24 >= 12 ? 'PM' : 'AM';
  const h12 = hh24 % 12 === 0 ? 12 : hh24 % 12;
  return { h12, period };
}
/** {1-12, AM/PM} → 24h, for storage/serialization. */
function to24(h12: number, period: Period): number {
  const base = h12 % 12;
  return period === 'PM' ? base + 12 : base;
}

/** Month is 0-based here, like `Date`, and only converted back to 1-based when serializing. */
interface Parts {
  y: number;
  m: number;
  d: number;
  hh: number;
  mi: number;
}

function parseValue(value: string | undefined): Parts | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(value ?? '');
  if (!m) return null;
  const parts: Parts = {
    y: Number(m[1]),
    m: Number(m[2]) - 1,
    d: Number(m[3]),
    hh: m[4] ? Number(m[4]) : 0,
    mi: m[5] ? Number(m[5]) : 0,
  };
  if (parts.m < 0 || parts.m > 11 || parts.d < 1 || parts.d > 31) return null;
  if (parts.hh > 23 || parts.mi > 59) return null;
  return parts;
}

function serialize(p: Parts, mode: 'date' | 'datetime'): string {
  const day = `${p.y}-${pad2(p.m + 1)}-${pad2(p.d)}`;
  return mode === 'datetime' ? `${day}T${pad2(p.hh)}:${pad2(p.mi)}` : day;
}

/** Sortable day key, so min/max comparisons never build a Date (and never hit a timezone). */
const dayKey = (p: Parts) => p.y * 10000 + p.m * 100 + p.d;

function formatDisplay(p: Parts, mode: 'date' | 'datetime'): string {
  const day = new Date(p.y, p.m, p.d).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  if (mode !== 'datetime') return day;
  const { h12, period } = to12(p.hh);
  return `${day} · ${h12}:${pad2(p.mi)} ${period}`;
}

function nowParts(): Parts {
  const now = new Date();
  return {
    y: now.getFullYear(),
    m: now.getMonth(),
    d: now.getDate(),
    hh: now.getHours(),
    mi: Math.floor(now.getMinutes() / MINUTE_STEP) * MINUTE_STEP,
  };
}

interface DayCell {
  y: number;
  m: number;
  d: number;
  outside: boolean;
}

function buildMonthGrid(year: number, month: number): DayCell[] {
  const leading = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const daysInPrev = new Date(year, month, 0).getDate();
  const cells: DayCell[] = [];
  for (let i = leading - 1; i >= 0; i--) {
    const prev = new Date(year, month - 1, daysInPrev - i);
    cells.push({ y: prev.getFullYear(), m: prev.getMonth(), d: prev.getDate(), outside: true });
  }
  for (let d = 1; d <= daysInMonth; d++) cells.push({ y: year, m: month, d, outside: false });
  for (let d = 1; cells.length < 42; d++) {
    const next = new Date(year, month + 1, d);
    cells.push({ y: next.getFullYear(), m: next.getMonth(), d: next.getDate(), outside: true });
  }
  return cells;
}

export function DateTimeField({
  value,
  onChange,
  mode = 'date',
  min,
  max,
  disabled = false,
  invalid = false,
  placeholder,
}: DateTimeFieldProps) {
  const [open, setOpen] = useState(false);
  const [hhText, setHhText] = useState('');
  const [miText, setMiText] = useState('');
  const [period, setPeriod] = useState<Period>('AM');
  const triggerRef = useRef<HTMLDivElement>(null);

  const selected = useMemo(() => parseValue(value), [value]);
  const minParts = useMemo(() => parseValue(min), [min]);
  const maxParts = useMemo(() => parseValue(max), [max]);
  const today = useMemo(() => nowParts(), []);

  const [view, setView] = useState(() => {
    const base = selected ?? today;
    return { y: base.y, m: base.m };
  });

  useEffect(() => {
    const close = () => setOpen(false);
    openInstances.add(close);
    return () => {
      openInstances.delete(close);
    };
  }, []);

  // The picker is a full-viewport overlay, so lock background scroll while it's
  // open — same idea as useOverlayDismiss, but self-contained (saving/restoring
  // the exact prior value rather than a shared counter) so it can't fight with
  // a parent modal's own lock, and so Escape can stay on the capture-phase
  // handler below without a second bubble-phase handler racing it.
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  // Capture-phase, so Escape closes the picker without also reaching the modal's
  // own Escape handler (useOverlayDismiss) and closing the whole dialog behind it.
  useEffect(() => {
    if (!open) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      (triggerRef.current as HTMLElement | null)?.focus();
    }
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [open]);

  const toggle = () => {
    if (disabled) return;
    if (open) {
      setOpen(false);
      return;
    }
    // Re-centre on the current value every time it opens, so reopening an existing
    // record lands on that record's month rather than the last one browsed.
    const base = selected ?? nowParts();
    const { h12, period: p } = to12(base.hh);
    setView({ y: base.y, m: base.m });
    setHhText(pad2(h12));
    setMiText(pad2(base.mi));
    setPeriod(p);
    closeAllExcept(() => setOpen(false));
    setOpen(true);
  };

  const commit = useCallback(
    (next: Parts) => {
      onChange(serialize(next, mode));
    },
    [mode, onChange],
  );

  const isDayDisabled = useCallback(
    (cell: DayCell) => {
      const key = cell.y * 10000 + cell.m * 100 + cell.d;
      if (minParts && key < dayKey(minParts)) return true;
      if (maxParts && key > dayKey(maxParts)) return true;
      return false;
    },
    [minParts, maxParts],
  );

  const selectDay = (cell: DayCell) => {
    if (isDayDisabled(cell)) return;
    const base = selected ?? nowParts();
    commit({ y: cell.y, m: cell.m, d: cell.d, hh: base.hh, mi: base.mi });
    setView({ y: cell.y, m: cell.m });
    // In datetime mode the panel stays open so the time can be set in the same pass.
    if (mode === 'date') setOpen(false);
  };

  /** `syncText` is off while the user is typing, so their partial digits aren't re-padded under them. */
  const setTime = (hh: number, mi: number, syncText = true) => {
    const base = selected ?? nowParts();
    commit({ ...base, hh, mi });
    if (syncText) {
      const { h12, period: p } = to12(hh);
      setHhText(pad2(h12));
      setMiText(pad2(mi));
      setPeriod(p);
    }
  };

  const stepTime = (unit: 'hh' | 'mi', delta: number) => {
    const base = selected ?? nowParts();
    if (unit === 'hh') {
      setTime((base.hh + delta + 24) % 24, base.mi);
    } else {
      const total = base.hh * 60 + base.mi + delta * MINUTE_STEP;
      const wrapped = ((total % 1440) + 1440) % 1440;
      setTime(Math.floor(wrapped / 60), wrapped % 60);
    }
  };

  const handleHourText = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 2);
    setHhText(digits);
    if (digits === '') return;
    const n = Number(digits);
    if (n < 1 || n > 12) return;
    const base = selected ?? nowParts();
    setTime(to24(n, period), base.mi, false);
  };

  const handleMinuteText = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 2);
    setMiText(digits);
    if (digits === '') return;
    const n = Number(digits);
    if (n > 59) return;
    const base = selected ?? nowParts();
    setTime(base.hh, n, false);
  };

  const handleTimeBlur = () => {
    const base = selected ?? nowParts();
    const { h12, period: p } = to12(base.hh);
    setHhText(pad2(h12));
    setMiText(pad2(base.mi));
    setPeriod(p);
  };

  const setPeriodValue = (p: Period) => {
    if (p === period) return;
    const base = selected ?? nowParts();
    const h12 = Number(hhText) || to12(base.hh).h12;
    setPeriod(p);
    setTime(to24(h12, p), base.mi);
  };

  const shiftMonth = (delta: number) => {
    setView((v) => {
      const next = new Date(v.y, v.m + delta, 1);
      return { y: next.getFullYear(), m: next.getMonth() };
    });
  };
  const shiftYear = (delta: number) => setView((v) => ({ ...v, y: v.y + delta }));

  const jumpToToday = () => {
    const now = nowParts();
    setView({ y: now.y, m: now.m });
    const cell: DayCell = { y: now.y, m: now.m, d: now.d, outside: false };
    if (isDayDisabled(cell)) return;
    commit(mode === 'datetime' ? now : { ...now, hh: 0, mi: 0 });
    const { h12, period: p } = to12(now.hh);
    setHhText(pad2(h12));
    setMiText(pad2(now.mi));
    setPeriod(p);
    if (mode === 'date') setOpen(false);
  };

  const clear = () => {
    onChange('');
    setOpen(false);
  };

  const cells = useMemo(() => buildMonthGrid(view.y, view.m), [view]);
  const selectedKey = selected ? dayKey(selected) : null;
  const todayKey = dayKey(today);
  const emptyLabel = placeholder ?? (mode === 'datetime' ? 'Select date & time' : 'Select date');

  return (
    <div className={`dtf-container${disabled ? ' is-disabled' : ''}`} aria-disabled={disabled}>
      <div
        ref={triggerRef}
        className={`dtf-trigger${invalid ? ' field-invalid' : ''}${selected ? '' : ' is-empty'}${open ? ' active' : ''}`}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggle();
          }
        }}
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-invalid={invalid}
        aria-label={emptyLabel}
      >
        <span>{selected ? formatDisplay(selected, mode) : emptyLabel}</span>
        <i className={`fa-solid ${mode === 'datetime' ? 'fa-calendar-days' : 'fa-calendar'}`} />
      </div>

      {open &&
        createPortal(
          <div className="dtf-overlay" onClick={() => setOpen(false)}>
            <div className="dtf-popup" role="dialog" aria-modal="true" aria-label={emptyLabel} onClick={(e) => e.stopPropagation()}>
              <div className="dtf-head">
                <button type="button" className="dtf-nav" onClick={() => shiftYear(-1)} aria-label="Previous year">
                  <i className="fa-solid fa-angles-left" />
                </button>
                <button type="button" className="dtf-nav" onClick={() => shiftMonth(-1)} aria-label="Previous month">
                  <i className="fa-solid fa-angle-left" />
                </button>
                <div className="dtf-title" aria-live="polite">
                  {MONTH_NAMES[view.m]} {view.y}
                </div>
                <button type="button" className="dtf-nav" onClick={() => shiftMonth(1)} aria-label="Next month">
                  <i className="fa-solid fa-angle-right" />
                </button>
                <button type="button" className="dtf-nav" onClick={() => shiftYear(1)} aria-label="Next year">
                  <i className="fa-solid fa-angles-right" />
                </button>
              </div>

              <div className="dtf-weekdays" aria-hidden="true">
                {WEEKDAY_NAMES.map((w) => (
                  <span key={w}>{w}</span>
                ))}
              </div>

              <div className="dtf-grid" role="grid">
                {cells.map((cell) => {
                  const key = cell.y * 10000 + cell.m * 100 + cell.d;
                  const off = isDayDisabled(cell);
                  return (
                    <button
                      key={key}
                      type="button"
                      className={
                        'dtf-day' +
                        (cell.outside ? ' outside' : '') +
                        (key === selectedKey ? ' selected' : '') +
                        (key === todayKey ? ' today' : '')
                      }
                      disabled={off}
                      aria-selected={key === selectedKey}
                      onClick={() => selectDay(cell)}
                    >
                      {cell.d}
                    </button>
                  );
                })}
              </div>

              {mode === 'datetime' && (
                <div className="dtf-time">
                  <span className="dtf-time-label">Time</span>
                  <div className="dtf-time-controls">
                    <div className="dtf-spin">
                      <button type="button" className="dtf-nav" onClick={() => stepTime('hh', 1)} aria-label="Hour up">
                        <i className="fa-solid fa-angle-up" />
                      </button>
                      <input
                        className="dtf-time-input"
                        inputMode="numeric"
                        value={hhText}
                        aria-label="Hour"
                        onChange={(e) => handleHourText(e.target.value)}
                        onBlur={handleTimeBlur}
                      />
                      <button type="button" className="dtf-nav" onClick={() => stepTime('hh', -1)} aria-label="Hour down">
                        <i className="fa-solid fa-angle-down" />
                      </button>
                    </div>
                    <span className="dtf-colon">:</span>
                    <div className="dtf-spin">
                      <button type="button" className="dtf-nav" onClick={() => stepTime('mi', 1)} aria-label="Minute up">
                        <i className="fa-solid fa-angle-up" />
                      </button>
                      <input
                        className="dtf-time-input"
                        inputMode="numeric"
                        value={miText}
                        aria-label="Minute"
                        onChange={(e) => handleMinuteText(e.target.value)}
                        onBlur={handleTimeBlur}
                      />
                      <button type="button" className="dtf-nav" onClick={() => stepTime('mi', -1)} aria-label="Minute down">
                        <i className="fa-solid fa-angle-down" />
                      </button>
                    </div>
                    <div className="dtf-period" role="group" aria-label="AM or PM">
                      <button
                        type="button"
                        className={`dtf-period-btn${period === 'AM' ? ' selected' : ''}`}
                        onClick={() => setPeriodValue('AM')}
                      >
                        AM
                      </button>
                      <button
                        type="button"
                        className={`dtf-period-btn${period === 'PM' ? ' selected' : ''}`}
                        onClick={() => setPeriodValue('PM')}
                      >
                        PM
                      </button>
                    </div>
                  </div>
                </div>
              )}

              <div className="dtf-foot">
                <button type="button" className="dtf-link" onClick={clear}>
                  Clear
                </button>
                <button type="button" className="dtf-link" onClick={jumpToToday}>
                  {mode === 'datetime' ? 'Now' : 'Today'}
                </button>
                <button type="button" className="dtf-done" onClick={() => setOpen(false)}>
                  Done
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
