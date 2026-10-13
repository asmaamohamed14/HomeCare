import { useEffect, useRef, useState } from 'react';

export interface SearchableSelectOption {
  value: string;
  text: string;
}

export interface SearchableSelectProps {
  value: string;
  onChange: (value: string, option: SearchableSelectOption | null) => void;
  /** Default/local option list (e.g. the first page of records, loaded once). */
  options: SearchableSelectOption[];
  /**
   * Label to show for `value` when it isn't present in `options` — e.g. when
   * editing a record whose linked option wasn't part of the initial page.
   */
  selectedLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  /** Shows the search box and (optionally) queries the server as the user types. Default true. */
  searchable?: boolean;
  searchPlaceholder?: string;
  /** Debounced (300ms) server-side search, matching the searchable dropdowns in the source web resources. */
  onSearch?: (query: string) => Promise<SearchableSelectOption[]>;
  maxVisible?: number;
  /** Shows a red border on the trigger, for form validation errors. */
  invalid?: boolean;
}

type CloseHandler = () => void;
// Mirrors the original closeAllCustomDropdowns() behavior: opening one dropdown closes any others.
const openInstances = new Set<CloseHandler>();
function closeAllExcept(except: CloseHandler) {
  openInstances.forEach((close) => {
    if (close !== except) close();
  });
}

export function SearchableSelect({
  value,
  onChange,
  options,
  selectedLabel,
  placeholder = 'Select...',
  disabled = false,
  searchable = true,
  searchPlaceholder = 'Search...',
  onSearch,
  maxVisible = 150,
  invalid = false,
}: SearchableSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [serverOptions, setServerOptions] = useState<SearchableSelectOption[] | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const close = () => setOpen(false);
    openInstances.add(close);
    return () => {
      openInstances.delete(close);
    };
  }, []);

  useEffect(() => {
    function handleOutsideClick(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('click', handleOutsideClick);
    return () => document.removeEventListener('click', handleOutsideClick);
  }, []);

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  const toggle = () => {
    if (disabled) return;
    if (!open) {
      closeAllExcept(() => setOpen(false));
      if (debounceRef.current) clearTimeout(debounceRef.current);
      setQuery('');
      setServerOptions(null);
      setOpen(true);
      setTimeout(() => searchInputRef.current?.focus(), 50);
    } else {
      setOpen(false);
    }
  };

  const handleQueryChange = (q: string) => {
    setQuery(q);
    if (!onSearch) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!q) {
      setServerOptions(null);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      try {
        const results = await onSearch(q);
        setServerOptions(results);
      } catch (e) {
        console.error('SearchableSelect: server search failed', e);
      }
    }, 300);
  };

  const selectedOption = options.find((o) => o.value === value);
  const displayText = value ? (selectedOption?.text ?? selectedLabel ?? value) : placeholder;

  const baseList = serverOptions ?? options;
  const queryUpper = query.trim().toUpperCase();
  const filtered = queryUpper ? baseList.filter((o) => o.text.toUpperCase().includes(queryUpper)) : baseList;

  // Keep the current selection visible even if it fell outside the filtered/search set.
  const withSelected =
    value && !filtered.some((o) => o.value === value)
      ? [{ value, text: selectedOption?.text ?? selectedLabel ?? value }, ...filtered]
      : filtered;

  const visible = withSelected.slice(0, maxVisible);
  const overflowCount = withSelected.length - visible.length;

  const select = (opt: SearchableSelectOption | null) => {
    onChange(opt?.value ?? '', opt);
    setOpen(false);
  };

  return (
    <div
      className={`custom-select-container${open ? ' active' : ''}${disabled ? ' is-disabled' : ''}`}
      aria-disabled={disabled}
      ref={containerRef}
    >
      <div
        className={`custom-select-trigger${invalid ? ' field-invalid' : ''}`}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggle();
          }
        }}
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-invalid={invalid}
        aria-label={placeholder}
      >
        <span>{displayText}</span>
        <i className="fa-solid fa-chevron-down" />
      </div>
      <div className="custom-dropdown-menu">
        {searchable && (
          <div className="custom-search-wrap">
            <i className="fa-solid fa-magnifying-glass select-search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              className="custom-select-search"
              placeholder={searchPlaceholder}
              value={query}
              onChange={(e) => handleQueryChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setOpen(false);
                }
              }}
            />
          </div>
        )}
        <div className="custom-options-list" role="listbox">
          <div className="custom-option placeholder-option" role="option" aria-selected={!value} onClick={() => select(null)}>
            {placeholder}
          </div>
          {visible.length === 0 ? (
            <div className="custom-option no-results">No results found</div>
          ) : (
            visible.map((opt) => (
              <div
                key={opt.value}
                className={`custom-option${opt.value === value ? ' selected' : ''}`}
                role="option"
                aria-selected={opt.value === value}
                onClick={() => select(opt)}
              >
                {opt.text}
              </div>
            ))
          )}
          {overflowCount > 0 && (
            <div className="custom-option no-results" style={{ fontSize: 11 }}>
              + {overflowCount} more. Type to search...
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
