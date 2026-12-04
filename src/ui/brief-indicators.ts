/**
 * IMPACT BRIEF and the box of readings (owner, 2026-12-03), on the desktop
 * panel in Brief and in Console.
 *
 * THE BUTTON is the region panel's one briefing door (`#region-briefing-btn`,
 * built by the sidebar). Here it is shown for whatever is selected and hidden
 * in the default view, reads IMPACT BRIEF, and wears the fill the ladder gives
 * the selection's readings (`src/config/brief-ladder.ts`). Until the readings
 * have arrived it keeps the face it always had.
 *
 * THE BOX under it (`#region-indicators`) is empty in the default view and
 * filled when something is selected. Each row is a colour square and one line
 * of text (cut short by the style when it is long, with its full text in the
 * row's `title`), in one style, top to bottom:
 *   1. every fire in the selected place (a button: into the 3D view at the
 *      fire, and back out), in a list of their own that scrolls, with its
 *      scroll bar on the left, when the fires are taller than their room;
 *   2. the highest heat or fire weather product in effect (a button: zoom to
 *      where it is in effect, and back);
 *   3. the drought category;
 *   4. the seasonal precipitation outlook.
 * In ENSO the ocean's own rows follow these (`src/ui/ocean-box.ts`); the box
 * is drawn while it holds a row or the ocean's host is not hidden.
 *
 * THE PULSE. The button, the fire squares and the fire outlines keep one
 * clock: each takes its place in the cycle (`--brief-pulse-period` on the
 * root, in app.css) from the page's own clock when it starts (a negative
 * delay), so a row that appears later is in step.
 *
 * The phone, an embed and a collapsed panel keep today's button and words:
 * off the desktop panel this module stands down, a fly-in still on its way to
 * the 3D view is called off, and the sidebar's own labelling governs.
 */

import type * as maplibregl from 'maplibre-gl';

import { briefLadder } from '../config/brief-ladder';
import type { BriefLadder, IndicatorRow, ReadingBounds } from '../config/brief-ladder';
import { getPlaceReadings, onPlaceReadingsChange, refreshPlaceReadings, sameGround } from '../state/place-readings';
import type { BriefSubject } from '../state/place-readings';
import {
  getInvertedRow,
  onInvertedRowChange,
  pressFireRow,
  pressHeatRow,
  reconcileHeatRow,
  resetBriefCamera,
  standDownBriefCamera
} from './brief-camera';
import { desktopPanelShowing } from './desktop-shell';
import { mountOceanBox } from './ocean-box';

const BOX_ID = 'region-indicators';
/** Where the ocean's rows are drawn in ENSO (src/ui/ocean-box.ts); `hidden` while it has nothing to show. */
const OCEAN_HOST_ID = 'brief-ocean';
/** The pulse's cycle when `--brief-pulse-period` cannot be read. */
const FALLBACK_PULSE_MS = 3200;

let mapRef: maplibregl.Map | null = null;
let button: HTMLButtonElement | null = null;
let box: HTMLElement | null = null;
let rowsHost: HTMLElement | null = null;
let oceanHost: HTMLElement | null = null;

let drawnRows: readonly IndicatorRow[] = [];
/** The drawn rows by `rowKey`, for the press and the pressed state. */
let drawnByKey: ReadonlyMap<string, IndicatorRow> = new Map();
let drawnSignature = '';
let drawnSubject: BriefSubject | null = null;
let pulsing = false;

/** One cycle of the pulse, from `--brief-pulse-period` on the root (a time such as `3.2s`). */
function pulsePeriodMs(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--brief-pulse-period').trim();
  const match = /^(\d*\.?\d+)(ms|s)$/.exec(raw);
  const period = match === null ? Number.NaN : Number(match[1]) * (match[2] === 's' ? 1000 : 1);
  return Number.isFinite(period) && period > 0 ? period : FALLBACK_PULSE_MS;
}

/** The element's place in the shared pulse cycle, taken once, when its pulse starts. */
function keepStep(element: HTMLElement): void {
  element.style.setProperty('--brief-pulse-delay', `-${Math.round(performance.now() % pulsePeriodMs())}ms`);
}

/**
 * Build the box after the briefing button. Map-free, like the button itself:
 * called by the sidebar's shell builder, before any map exists. A second call
 * does nothing.
 */
export function mountBriefIndicators(briefingBtn: HTMLButtonElement): void {
  if (button !== null) return;
  button = briefingBtn;
  box = document.createElement('div');
  box.id = BOX_ID;
  box.className = 'region-indicators';
  box.hidden = true;
  rowsHost = document.createElement('div');
  rowsHost.className = 'brief-rows';
  oceanHost = document.createElement('div');
  oceanHost.id = OCEAN_HOST_ID;
  oceanHost.className = 'brief-ocean';
  oceanHost.hidden = true;
  box.replaceChildren(rowsHost, oceanHost);
  briefingBtn.insertAdjacentElement('afterend', box);
  // The ocean's rows, and DETAIL's body with them, exist from this first build.
  mountOceanBox(oceanHost);

  box.addEventListener('click', onRowPress);
  // The ocean's rows come and go on their own; the box is drawn while anything is in it.
  new MutationObserver(syncBoxShown).observe(oceanHost, { attributes: true, attributeFilter: ['hidden'] });
}

/** Drawn on the desktop panel while it holds a row or the ocean's host is shown; a hidden host has no content. */
function syncBoxShown(): void {
  if (!box || !rowsHost || !oceanHost) return;
  box.hidden = !desktopPanelShowing() || (rowsHost.childElementCount === 0 && oceanHost.hidden);
}

function rowKey(row: IndicatorRow): string {
  return row.kind === 'fire' || row.kind === 'heat' ? `${row.kind}:${row.key}` : row.kind;
}

function onRowPress(event: MouseEvent): void {
  const map = mapRef;
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>('button.brief-row') : null;
  if (!map || !target || !rowsHost?.contains(target)) return;
  const key = target.dataset['rowKey'];
  const row = key === undefined ? undefined : drawnByKey.get(key);
  if (!row) return;
  if (row.kind === 'fire') {
    const allFires = drawnRows.flatMap((candidate): ReadingBounds[] =>
      candidate.kind === 'fire' ? [candidate.bounds] : []
    );
    pressFireRow(map, row, allFires);
  } else if (row.kind === 'heat') {
    // The queued expiry timer may not have run before this event.
    const current = briefLadder(getPlaceReadings().readings).rows.find(
      (candidate) => candidate.kind === 'heat' && candidate.key === row.key
    );
    if (current?.kind === 'heat') pressHeatRow(map, current);
  }
}

function swatch(): HTMLSpanElement {
  const square = document.createElement('span');
  square.className = 'brief-swatch';
  square.setAttribute('aria-hidden', 'true');
  return square;
}

function rowText(text: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = 'brief-row-text';
  span.textContent = text;
  return span;
}

function buildRow(row: IndicatorRow): HTMLElement {
  const pressable = row.kind === 'fire' || row.kind === 'heat';
  const element = document.createElement(pressable ? 'button' : 'p');
  element.className = `brief-row brief-row--${row.kind}`;
  element.dataset['rowKey'] = rowKey(row);
  // The line is cut short by the style when it is long: the whole text stays in reach.
  element.title = row.text;
  if (element instanceof HTMLButtonElement) element.type = 'button';
  if (row.kind === 'fire') {
    // Every fire row starts its pulse here, in step with the button's.
    keepStep(element);
  } else {
    element.style.setProperty('--row-color', row.color);
  }
  element.append(swatch(), rowText(row.text));
  return element;
}

/** The pressed (inverted) state and the words a screen reader hears for each pressable row. */
function syncPressed(): void {
  if (!rowsHost) return;
  const inverted = getInvertedRow();
  for (const element of rowsHost.querySelectorAll<HTMLButtonElement>('button.brief-row')) {
    const key = element.dataset['rowKey'];
    const row = key === undefined ? undefined : drawnByKey.get(key);
    if (!row || (row.kind !== 'fire' && row.kind !== 'heat')) continue;
    const pressed = inverted !== null && inverted.kind === row.kind && inverted.key === row.key;
    element.setAttribute('aria-pressed', String(pressed));
    element.setAttribute(
      'aria-label',
      row.kind === 'fire'
        ? pressed
          ? `${row.text}. Back to the flat map, with every fire here in view`
          : `${row.text}. Go to this fire in the 3D view`
        : pressed
          ? `${row.text}. Back to where the map was`
          : `${row.text}. Zoom to where it is in effect`
    );
  }
}

function drawRows(rows: readonly IndicatorRow[], subjectLabel: string): void {
  if (!rowsHost) return;
  const signature = JSON.stringify(
    rows.map((row) => [rowKey(row), row.text, row.kind === 'fire' ? '' : row.color])
  );
  drawnRows = rows;
  drawnByKey = new Map(rows.map((row): [string, IndicatorRow] => [rowKey(row), row]));
  if (signature !== drawnSignature) {
    drawnSignature = signature;
    // A rebuild keeps the focus on the row it was on and the fire list where it was scrolled.
    const active = document.activeElement;
    const focusedKey =
      active instanceof HTMLElement && rowsHost.contains(active) ? (active.dataset['rowKey'] ?? null) : null;
    const scrolled = rowsHost.querySelector<HTMLElement>('.brief-fires')?.scrollTop ?? 0;

    const fires = rows.filter((row) => row.kind === 'fire');
    const rest = rows.filter((row) => row.kind !== 'fire');
    const children: HTMLElement[] = [];
    if (fires.length > 0) {
      const list = document.createElement('div');
      list.className = 'brief-fires';
      list.setAttribute('role', 'group');
      list.append(...fires.map(buildRow));
      children.push(list);
    }
    children.push(...rest.map(buildRow));
    rowsHost.replaceChildren(...children);

    const list = rowsHost.querySelector<HTMLElement>('.brief-fires');
    if (list) list.scrollTop = scrolled;
    if (focusedKey !== null) {
      // A row that is gone leaves the focus on the door it belongs to, not on nothing.
      const same = [...rowsHost.querySelectorAll<HTMLElement>('[data-row-key]')].find(
        (candidate) => candidate.dataset['rowKey'] === focusedKey
      );
      (same ?? (button?.hidden === false ? button : null))?.focus({ preventScroll: true });
    }
  }
  // The group's name follows the place even when the fires in it are the same.
  rowsHost.querySelector('.brief-fires')?.setAttribute('aria-label', `Fires: ${subjectLabel}`);
  syncPressed();
}

function drawButton(label: string, ladder: BriefLadder): void {
  if (!button) return;
  button.hidden = false;
  button.dataset['briefFill'] = ladder.fill;
  if (button.textContent !== 'IMPACT BRIEF') button.textContent = 'IMPACT BRIEF';
  // The name starts with the visible words and adds the place and what was found.
  button.setAttribute(
    'aria-label',
    `Impact brief: ${label}${ladder.spoken === '' ? '' : `. ${ladder.spoken}`}`
  );
  const nowPulsing = ladder.fill === 'pulse';
  if (nowPulsing && !pulsing) keepStep(button);
  pulsing = nowPulsing;
}

function render(): void {
  if (!button || !box || !desktopPanelShowing()) return;
  const { subject, readings } = getPlaceReadings();
  if (!sameGround(subject, drawnSubject)) {
    // A new selection owns nothing of the last one's: no inverted row, no 3D view it asked for.
    resetBriefCamera();
  }
  drawnSubject = subject;
  if (subject === null) {
    button.hidden = true;
    delete button.dataset['briefFill'];
    pulsing = false;
    drawRows([], '');
  } else {
    const ladder = briefLadder(readings);
    // Reopening the panel briefly leaves the readings pending.
    if (readings.alerts.state !== 'pending') {
      reconcileHeatRow(ladder.rows.find((row) => row.kind === 'heat')?.key);
    }
    drawButton(subject.label, ladder);
    drawRows(ladder.rows, subject.label);
  }
  syncBoxShown();
}

/** Hand the button back to the sidebar's own labelling (the phone, an embed, a collapsed panel). */
function standDown(): void {
  if (button) {
    delete button.dataset['briefFill'];
    button.style.removeProperty('--brief-pulse-delay');
  }
  pulsing = false;
  if (rowsHost) {
    drawnRows = [];
    drawnByKey = new Map();
    drawnSignature = '';
    rowsHost.replaceChildren();
  }
  if (box) box.hidden = true;
  // `drawnSubject` is kept: when the panel returns to the same selection, the
  // row a person inverted (and the 3D view or return position it holds) is
  // still theirs; a selection that changed meanwhile is reset by `render`.
  standDownBriefCamera();
}

/**
 * Follow what is selected. True when the desktop panel is showing and this
 * module has drawn the button; false when the caller's own labelling governs.
 * Called by the sidebar wherever it used to relabel the door: a region, a
 * framing, a place, a mode or an ocean view chosen, and the panel coming or
 * going.
 */
export function refreshBrief(): boolean {
  const desktop = desktopPanelShowing();
  if (mapRef) refreshPlaceReadings(mapRef, desktop);
  if (!desktop) {
    standDown();
    return false;
  }
  render();
  return true;
}

/** The map is ready: start reading for what is selected. A second call does nothing. */
export function initBriefIndicators(map: maplibregl.Map): void {
  if (mapRef !== null) return;
  mapRef = map;
  onPlaceReadingsChange(render);
  onInvertedRowChange(syncPressed);
  refreshBrief();
}
