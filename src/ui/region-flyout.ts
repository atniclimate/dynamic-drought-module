/**
 * The location list, opened to the side (owner, 2026-12-03).
 *
 * The native `<select id="region-select">` stays the visible button and the
 * holder of the value. On the desktop shell a press on it opens, instead of
 * the browser's own menu, a glass flyout to the right of the panel with every
 * location in the drop-down's own order and groups, centred on the drop-down.
 * A choice of a different location writes `select.value` and fires `change`, so
 * the sidebar's one handler does everything it does today (the camera, the
 * stores, the address bar); choosing the one already shown only closes the list,
 * as a native select does. The select points at the list (`aria-controls`) only
 * while the list is open.
 *
 * Off the desktop shell (a phone, an embed, a collapsed panel) `openFlyout`
 * answers null, nothing is intercepted, and the native picker opens as before.
 */

import { canOpenFlyout, openFlyout } from './flyout';
import type { FlyoutHandle } from './flyout';

const LIST_ID = 'region-flyout';
/** Keys that open a closed native select, or change its value in place. */
const OPENING_KEYS = new Set([' ', 'Enter', 'ArrowDown', 'ArrowUp', 'F4', 'Home', 'End', 'PageUp', 'PageDown']);
const TYPEAHEAD_MS = 600;

interface RegionFlyoutState {
  readonly select: HTMLSelectElement;
  readonly list: HTMLElement;
  handle: FlyoutHandle | null;
  rows: HTMLElement[];
  active: number;
  typed: string;
  typedAt: number;
}

function selectUsable(select: HTMLSelectElement): boolean {
  return !select.disabled && select.getAttribute('aria-disabled') !== 'true';
}

/** Build the rows from the select's own groups, as they are at this moment. */
function buildRows(state: RegionFlyoutState): void {
  const { select, list } = state;
  const rows: HTMLElement[] = [];
  const groups: HTMLElement[] = [];
  let index = 0;
  select.querySelectorAll('optgroup').forEach((optgroup, groupIndex) => {
    const options = Array.from(optgroup.querySelectorAll('option')).filter(
      (option) => !option.hidden && !option.disabled
    );
    if (options.length === 0) return;
    const group = document.createElement('div');
    group.className = 'region-flyout-group';
    group.setAttribute('role', 'group');
    const title = document.createElement('div');
    title.className = 'region-flyout-group-title';
    title.id = `${LIST_ID}-group-${groupIndex}`;
    title.textContent = optgroup.label;
    group.setAttribute('aria-labelledby', title.id);
    group.appendChild(title);
    for (const option of options) {
      const row = document.createElement('div');
      row.className = 'region-flyout-option';
      row.id = `${LIST_ID}-opt-${index}`;
      row.setAttribute('role', 'option');
      row.dataset.value = option.value;
      row.setAttribute('aria-selected', String(option.value === select.value));
      row.textContent = option.textContent ?? '';
      if (option.title) row.title = option.title;
      group.appendChild(row);
      rows.push(row);
      index += 1;
    }
    groups.push(group);
  });
  list.replaceChildren(...groups);
  state.rows = rows;
}

function setActive(state: RegionFlyoutState, next: number, reveal = true): void {
  if (state.rows.length === 0) return;
  const index = Math.min(Math.max(next, 0), state.rows.length - 1);
  state.rows.forEach((row, i) => row.classList.toggle('is-active', i === index));
  state.active = index;
  const row = state.rows[index];
  if (!row) return;
  state.list.setAttribute('aria-activedescendant', row.id);
  if (reveal) row.scrollIntoView({ block: 'nearest' });
}

function choose(state: RegionFlyoutState, row: HTMLElement | undefined): void {
  const value = row?.dataset.value;
  if (value === undefined) return;
  const { select } = state;
  state.handle?.close('caller');
  select.focus({ preventScroll: true });
  // As a native select does: choosing the entry already shown only closes the
  // list. The sidebar's one change handler does the rest for a new entry.
  if (value === select.value) return;
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

/** The row the list opens on: the key's own move from the location in effect. */
function openingRow(key: string | undefined, selected: number, count: number): number {
  const start = selected >= 0 ? selected : 0;
  switch (key) {
    case 'ArrowDown':
      return selected >= 0 ? start + 1 : start;
    case 'ArrowUp':
      return selected >= 0 ? start - 1 : start;
    // The Page keys go where they go inside the open list: first and last.
    case 'Home':
    case 'PageUp':
      return 0;
    case 'End':
    case 'PageDown':
      return count - 1;
    default:
      return start;
  }
}

function open(state: RegionFlyoutState, key?: string): boolean {
  const { select, list } = state;
  if (state.handle?.isOpen()) return true;
  if (!selectUsable(select) || !canOpenFlyout()) return false;

  buildRows(state);
  if (state.rows.length === 0) return false;
  // Every opening starts a fresh typeahead.
  state.typed = '';
  state.typedAt = 0;
  list.hidden = false;
  const handle = openFlyout({
    surface: list,
    anchor: select,
    fit: 'shift',
    onClose: () => {
      state.handle = null;
      list.hidden = true;
      list.removeAttribute('aria-activedescendant');
      // The native select speaks for itself again.
      select.removeAttribute('aria-expanded');
      select.removeAttribute('aria-controls');
    }
  });
  if (handle === null) {
    list.hidden = true;
    return false;
  }
  state.handle = handle;
  // The select points at the custom list only while that list is the one in use.
  select.setAttribute('aria-controls', LIST_ID);
  select.setAttribute('aria-expanded', 'true');

  const selected = state.rows.findIndex((row) => row.getAttribute('aria-selected') === 'true');
  setActive(state, openingRow(key, selected, state.rows.length), false);
  list.focus({ preventScroll: true });
  // The list is centred on the drop-down; reveal the active row only if the
  // band made the list scroll.
  state.rows[state.active]?.scrollIntoView({ block: 'nearest' });
  return true;
}

function typeahead(state: RegionFlyoutState, char: string): void {
  const now = Date.now();
  state.typed = now - state.typedAt > TYPEAHEAD_MS ? char : state.typed + char;
  state.typedAt = now;
  // One letter, alone or pressed again and again, steps through the rows that
  // start with it, from the row after the active one.
  const typed = state.typed.toLowerCase();
  const first = typed.charAt(0);
  const repeated = [...typed].every((c) => c === first);
  const needle = repeated ? first : typed;
  const count = state.rows.length;
  const from = repeated ? state.active + 1 : state.active;
  for (let step = 0; step < count; step += 1) {
    const index = (from + step) % count;
    const text = (state.rows[index]?.textContent ?? '').toLowerCase();
    if (text.startsWith(needle)) {
      setActive(state, index);
      return;
    }
  }
}

function isPrintable(event: KeyboardEvent): boolean {
  return event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
}

/**
 * Wire the side list onto the region select. Map-free: the select's `change`
 * handler keeps its own guard for a map that is not ready.
 */
export function wireRegionFlyout(select: HTMLSelectElement): void {
  if (document.getElementById(LIST_ID)) return;
  const list = document.createElement('div');
  list.id = LIST_ID;
  list.className = 'region-flyout';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', select.getAttribute('aria-label') ?? 'Jump to region');
  list.tabIndex = -1;
  list.hidden = true;
  select.insertAdjacentElement('afterend', list);

  const state: RegionFlyoutState = {
    select,
    list,
    handle: null,
    rows: [],
    active: 0,
    typed: '',
    typedAt: 0
  };

  // The press that would open the browser's menu opens the side list instead.
  select.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return;
    if (state.handle?.isOpen()) {
      event.preventDefault();
      state.handle.close('caller');
      select.focus({ preventScroll: true });
      return;
    }
    if (!canOpenFlyout() || !selectUsable(select)) return;
    event.preventDefault();
    select.focus({ preventScroll: true });
    open(state);
  });

  // A closed select opens on these keys, or changes its value in place on
  // arrows and letters; on the desktop shell they open the side list.
  select.addEventListener('keydown', (event) => {
    const opening = OPENING_KEYS.has(event.key);
    if (!opening && !isPrintable(event)) return;
    if (!canOpenFlyout() || !selectUsable(select)) return;
    event.preventDefault();
    if (!open(state, event.key)) return;
    if (!opening) typeahead(state, event.key);
  });

  list.addEventListener('keydown', (event) => {
    if (!state.handle?.isOpen()) return;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        setActive(state, state.active + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        setActive(state, state.active - 1);
        break;
      case 'Home':
      case 'PageUp':
        event.preventDefault();
        setActive(state, 0);
        break;
      case 'End':
      case 'PageDown':
        event.preventDefault();
        setActive(state, state.rows.length - 1);
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        choose(state, state.rows[state.active]);
        break;
      case 'Tab':
        // Focus returns to the drop-down and Tab then moves on from there.
        state.handle.close('caller');
        break;
      default:
        if (isPrintable(event)) {
          event.preventDefault();
          typeahead(state, event.key);
        }
    }
  });

  list.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const row = target?.closest<HTMLElement>('[role="option"]');
    if (row && list.contains(row)) choose(state, row);
  });
  list.addEventListener('pointermove', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const row = target?.closest<HTMLElement>('[role="option"]');
    const index = row ? state.rows.indexOf(row) : -1;
    if (index >= 0 && index !== state.active) setActive(state, index, false);
  });
}
