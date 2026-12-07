import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import {
  getHighlightSegments,
  kindLabel,
  matchesTokens,
  orderTargets,
  parseTarget,
  serializeTarget,
  targetLabel
} from '../api.js';

const KIND_TABS = [
  { key: 'all', label: '全部' },
  { key: 'group', label: '代理组' },
  { key: 'node', label: '节点' },
  { key: 'direct', label: '直连' }
];

const GROUP_HEADERS = {
  direct: '直连',
  group: '代理组',
  node: '具体节点'
};

function kindPillClass(kind) {
  if (kind === 'group') return 'kind-pill is-group';
  if (kind === 'direct') return 'kind-pill is-direct';
  return 'kind-pill';
}

function HighlightedText({ text, query }) {
  const segments = useMemo(() => getHighlightSegments(text, query), [text, query]);
  return segments.map((seg, i) =>
    seg.match ? <mark key={i}>{seg.text}</mark> : <span key={i}>{seg.text}</span>
  );
}

export function TargetSelect({
  providerName,
  targets,
  value,
  disabled,
  isOpen,
  onOpenChange,
  onSelect,
  applyNow,
  onApplyNowChange,
  triggerRef: externalTriggerRef
}) {
  const internalTriggerRef = useRef(null);
  const triggerRef = externalTriggerRef || internalTriggerRef;
  const popoverRef = useRef(null);
  const searchRef = useRef(null);
  const listRef = useRef(null);
  const listboxId = useId();

  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('all');
  const [activeIndex, setActiveIndex] = useState(0);
  const [placement, setPlacement] = useState('down');

  const ordered = useMemo(() => orderTargets(targets), [targets]);

  const counts = useMemo(() => {
    let group = 0;
    let node = 0;
    let direct = 0;
    for (const item of ordered) {
      if (item.kind === 'group') group++;
      else if (item.kind === 'node') node++;
      else if (item.kind === 'direct') direct++;
    }
    return { all: ordered.length, group, node, direct };
  }, [ordered]);

  const filtered = useMemo(() => {
    return ordered.filter((target) => {
      if (kind !== 'all' && target.kind !== kind) return false;
      if (!query.trim()) return true;
      const haystack =
        targetLabel(target) +
        ' ' +
        target.name +
        (target.kind === 'direct' ? ' direct 直连' : target.kind === 'group' ? ' group 代理组' : ' node 节点');
      return matchesTokens(haystack, query);
    });
  }, [ordered, kind, query]);

  const selectedTarget = useMemo(() => {
    const parsed = parseTarget(value);
    if (!parsed) return null;
    const match = ordered.find((t) => serializeTarget(t) === value);
    return match || null;
  }, [ordered, value]);

  const positionPopover = useCallback(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;

    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 10;
    const gap = 6;

    const width = Math.min(Math.max(rect.width, 304), vw - margin * 2);
    const left = Math.max(margin, Math.min(rect.left, vw - width - margin));

    const spaceBelow = vh - rect.bottom - margin - gap;
    const spaceAbove = rect.top - margin - gap;
    const openUp = spaceBelow < 260 && spaceAbove > spaceBelow;
    const avail = Math.max(180, openUp ? spaceAbove : spaceBelow);
    const listMaxH = Math.max(120, Math.min(276, avail - 134));

    popover.style.width = `${Math.round(width)}px`;
    popover.style.left = `${Math.round(left)}px`;
    if (openUp) {
      popover.style.top = 'auto';
      popover.style.bottom = `${Math.round(vh - rect.top + gap)}px`;
    } else {
      popover.style.bottom = 'auto';
      popover.style.top = `${Math.round(rect.bottom + gap)}px`;
    }
    if (listRef.current) {
      listRef.current.style.maxHeight = `${Math.round(listMaxH)}px`;
    }
    setPlacement(openUp ? 'up' : 'down');
  }, [triggerRef]);

  // Reset search/tab & locate current selection when opening
  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    setKind('all');
    const selectedIdx = value ? ordered.findIndex((t) => serializeTarget(t) === value) : -1;
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : 0);
  }, [isOpen, ordered, value]);

  // Clamp activeIndex if filtered list shrinks
  useEffect(() => {
    if (activeIndex >= filtered.length) {
      setActiveIndex(filtered.length > 0 ? 0 : -1);
    }
  }, [filtered.length, activeIndex]);

  // Position, focus search, and bind outside-click / scroll / resize listeners
  useLayoutEffect(() => {
    if (!isOpen) return;
    positionPopover();

    const focusTimer = requestAnimationFrame(() => {
      searchRef.current?.focus({ preventScroll: true });
      const selectedEl = listRef.current?.querySelector('.select-option.is-selected');
      if (selectedEl) {
        selectedEl.scrollIntoView({ block: 'nearest' });
      }
    });

    let rafId = 0;
    const handleReposition = (event) => {
      if (event?.target instanceof Node && popoverRef.current?.contains(event.target)) return;
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        const rect = triggerRef.current?.getBoundingClientRect();
        if (!rect || rect.bottom < 0 || rect.top > window.innerHeight) {
          onOpenChange(false);
          return;
        }
        positionPopover();
      });
    };

    const handlePointerDown = (event) => {
      const target = event.target;
      if (target instanceof Node && (popoverRef.current?.contains(target) || triggerRef.current?.contains(target))) {
        return;
      }
      onOpenChange(false);
    };

    const handleGlobalKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onOpenChange(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };

    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleGlobalKey);

    return () => {
      cancelAnimationFrame(focusTimer);
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleGlobalKey);
    };
  }, [isOpen, onOpenChange, positionPopover, triggerRef]);

  const scrollOptionIntoView = (index) => {
    const node = listRef.current?.querySelector(`.select-option[data-index="${index}"]`);
    if (node) node.scrollIntoView({ block: 'nearest' });
  };

  const commitSelection = (target) => {
    const serialized = serializeTarget(target);
    onSelect(serialized, { applyNow });
    onOpenChange(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const handleTriggerKeyDown = (event) => {
    if (disabled) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onOpenChange(!isOpen);
    }
  };

  const handlePopoverKeyDown = (event) => {
    if (!filtered.length) {
      if (event.key === 'Tab') onOpenChange(false);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = (activeIndex + 1 + filtered.length) % filtered.length;
      setActiveIndex(next);
      scrollOptionIntoView(next);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const next = (activeIndex - 1 + filtered.length) % filtered.length;
      setActiveIndex(next);
      scrollOptionIntoView(next);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
      scrollOptionIntoView(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      const last = filtered.length - 1;
      setActiveIndex(last);
      scrollOptionIntoView(last);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const chosen = filtered[activeIndex];
      if (chosen) commitSelection(chosen);
    } else if (event.key === 'Tab') {
      onOpenChange(false);
    }
  };

  // Build rows with subtle section dividers when viewing "all"
  const renderedRows = useMemo(() => {
    const rows = [];
    let lastKind = '';
    filtered.forEach((target, index) => {
      if (kind === 'all' && target.kind !== lastKind) {
        lastKind = target.kind;
        rows.push({ type: 'header', key: `hdr-${target.kind}`, label: GROUP_HEADERS[target.kind] || target.kind });
      }
      rows.push({ type: 'option', key: `${target.kind}:${target.name}`, target, index });
    });
    return rows;
  }, [filtered, kind]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-label={`${providerName}的出口`}
        data-value={value}
        disabled={disabled}
        className={`select-trigger${isOpen ? ' is-open' : ''}${selectedTarget ? ' has-value' : ''}`}
        onClick={() => !disabled && onOpenChange(!isOpen)}
        onKeyDown={handleTriggerKeyDown}
      >
        {selectedTarget ? (
          <span className="select-trigger-value">
            <span className={kindPillClass(selectedTarget.kind)}>{kindLabel(selectedTarget.kind)}</span>
            <span className="select-trigger-name" title={targetLabel(selectedTarget)}>
              {targetLabel(selectedTarget)}
            </span>
          </span>
        ) : (
          <span className="select-placeholder">选择出口</span>
        )}
        <ChevronDown
          className={`icon select-chevron${isOpen ? ' is-open' : ''}`}
          strokeWidth={1.8}
          aria-hidden="true"
        />
      </button>

      {isOpen &&
        createPortal(
          <div
            ref={popoverRef}
            className={`select-popover is-${placement}`}
            onKeyDown={handlePopoverKeyDown}
          >
            <div className="popover-search-wrap">
              <Search className="icon search-icon" strokeWidth={1.75} aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActiveIndex(0);
                }}
                placeholder={`搜索 ${ordered.length} 个可用出口…`}
                autoComplete="off"
                aria-label="搜索节点或代理组"
              />
              {query && (
                <button
                  type="button"
                  className="icon-clear"
                  aria-label="清除搜索"
                  onClick={() => {
                    setQuery('');
                    setActiveIndex(0);
                    searchRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <X className="icon" strokeWidth={1.8} aria-hidden="true" />
                </button>
              )}
            </div>

            <div className="popover-tabs" role="tablist" aria-label="出口分类">
              {KIND_TABS.map((tab) => {
                const active = kind === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`popover-tab${active ? ' is-active' : ''}`}
                    onClick={() => {
                      setKind(tab.key);
                      setActiveIndex(0);
                      searchRef.current?.focus({ preventScroll: true });
                    }}
                  >
                    <span>{tab.label}</span>
                    <span className="popover-tab-count">{counts[tab.key]}</span>
                  </button>
                );
              })}
            </div>

            <div
              ref={listRef}
              id={listboxId}
              className="popover-list"
              role="listbox"
              aria-label={`${providerName}可用出口列表`}
            >
              {!renderedRows.length ? (
                <p className="popover-empty">找不到匹配的节点或代理组</p>
              ) : (
                renderedRows.map((row) => {
                  if (row.type === 'header') {
                    return (
                      <div key={row.key} className="popover-group-label" role="presentation">
                        {row.label}
                      </div>
                    );
                  }
                  const { target, index } = row;
                  const serialized = serializeTarget(target);
                  const isSelected = serialized === value;
                  const isFocused = index === activeIndex;
                  const label = targetLabel(target);
                  return (
                    <button
                      key={row.key}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-index={index}
                      title={label}
                      className={`select-option${isSelected ? ' is-selected' : ''}${isFocused ? ' is-focused' : ''}`}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => commitSelection(target)}
                    >
                      <span className="select-option-main">
                        <span className={kindPillClass(target.kind)}>{kindLabel(target.kind)}</span>
                        <span className="select-option-name">
                          <HighlightedText text={label} query={query} />
                        </span>
                      </span>
                      {isSelected && (
                        <Check className="icon option-check" strokeWidth={2.2} aria-hidden="true" />
                      )}
                    </button>
                  );
                })
              )}
            </div>

            <div className="popover-footer">
              <label className="popover-auto-apply">
                <input
                  type="checkbox"
                  checked={applyNow}
                  onChange={(e) => onApplyNowChange(e.target.checked)}
                />
                <span>选中后立即应用</span>
              </label>
              <span className="popover-kbd-hint">
                <kbd className="kbd">↑</kbd>
                <kbd className="kbd">↓</kbd>
                <span>·</span>
                <kbd className="kbd">Enter</kbd>
              </span>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
