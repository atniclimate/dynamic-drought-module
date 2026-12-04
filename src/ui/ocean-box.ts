/**
 * The ocean's rows in the box under IMPACT BRIEF (owner, 2026-12-03): ENSO,
 * on the desktop panel.
 *
 * A click on the ocean on the map fills the box:
 *   - THE OCEAN ROW: a square in the colour of the clicked spot on the ocean
 *     temperature scale, and the scale's own words for it ("Warmer than
 *     usual"). Just those words.
 *   - THE GRAPH under it: the index named in full, the baseline as a thin
 *     white line, the history as a dotted line coloured by the same scale,
 *     and the level now shown against the baseline. No "retrieved", no count
 *     of seasons.
 *   - DETAIL at the bottom: a button with a white outline and white text. It
 *     opens a glass flyout as wide as the Key drop-down, from the top of the
 *     band, holding the full ENSO chain (the heading, the five-link strip,
 *     the notes and the five links). When a flyout cannot open, DETAIL
 *     expands below the button in the panel.
 *
 * Before a click on the ocean the box shows none of this. Only a click on the
 * ocean counts: a click on land shows nothing new, and the Pacific, Arctic
 * and Atlantic choices move the camera and read nothing. Known ocean water
 * shows the graph and DETAIL without the ocean row when its pixel cannot be
 * read. A failed read on an unverified surface leaves the box alone. When
 * the map's frame changes the ocean row clears and a read still in flight is
 * dropped; when the surface leaves, everything does. The box exists only in
 * ENSO on the desktop panel (`oceanBoxActive`): a read that finishes after
 * the person left either publishes nothing. The phone keeps its Guide door
 * and sheet.
 *
 * The chain's one node is seated in DETAIL's body by `src/ui/enso-chain.ts`
 * while the box is active; that body exists from the first paint and is never
 * rebuilt, so the chain keeps its listeners. Closed, DETAIL is
 * `display: none`, so the chain's place links ask their sources only while it
 * is open.
 */

import { getSelectedHazard, onCommittedSnapshotChange } from '../state/cluster-service';
import { onViewModeChange } from '../state/view-mode';
import { desktopPanelShowing, onDesktopPanelChange } from './desktop-shell';
import { openFlyout } from './flyout';
import type { FlyoutHandle } from './flyout';
import type { SstPoint } from './sst-point-read';

/** DETAIL's body: the seat `src/ui/enso-chain.ts` looks for. */
export const ENSO_DETAIL_ID = 'enso-detail';
/** The DETAIL button: where focus returns when a link in DETAIL opens something else. */
export const ENSO_DETAIL_BUTTON_ID = 'enso-detail-btn';

const SST_POINT_EVENT = 'ddm:sst-point';
const SST_SNAPSHOT_EVENT = 'ddm:sst-snapshot';
const ENSO_CHAIN_EVENT = 'ddm:enso-chain';

/** The index spelled out, with no acronym. */
const INDEX_NAME = 'Relative Oceanic Niño Index';
const INDEX_PLAIN =
  'How warm or cool the central tropical Pacific is compared with the rest of the tropics, three months at a time.';
const BASELINE_LABEL = 'baseline';
const PRELIMINARY_NOTE = 'The latest estimate may be revised.';

/** The first month of each three-month season code the index uses. */
const SEASON_START: Readonly<Record<string, number>> = {
  DJF: 11, JFM: 0, FMA: 1, MAM: 2, AMJ: 3, MJJ: 4, JJA: 5, JAS: 6, ASO: 7, SON: 8, OND: 9, NDJ: 10
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/**
 * "ASO", 2026 as "Aug to Oct 2026": a season code in months a person reads.
 * CPC dates a season by its middle month (public/data/enso-indices.json runs
 * OND 2023, NDJ 2023, DJF 2024), so NDJ 2023 is Nov 2023 to Jan 2024 and DJF
 * 2024 is Dec 2023 to Feb 2024: a season across New Year carries both years.
 */
function seasonWords(seas: string, year: number): string {
  const start = SEASON_START[seas.toUpperCase()];
  if (start === undefined) return `${seas} ${year}`;
  const end = (start + 2) % 12;
  const startYear = start === 11 ? year - 1 : year;
  const endYear = start === 10 ? year + 1 : year;
  return startYear === endYear
    ? `${MONTHS[start]} to ${MONTHS[end]} ${year}`
    : `${MONTHS[start]} ${startYear} to ${MONTHS[end]} ${endYear}`;
}

function signed(value: number): string {
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}`;
}

/** The ocean box and DETAIL exist in ENSO on the desktop panel, and nowhere else. */
export function oceanBoxActive(): boolean {
  return getSelectedHazard() === 'enso' && desktopPanelShowing();
}

let host: HTMLElement | null = null;
let rowEl: HTMLElement | null = null;
let rowSwatch: HTMLElement | null = null;
let rowText: HTMLElement | null = null;
let graphEl: HTMLElement | null = null;
let chartEl: HTMLElement | null = null;
let noteEl: HTMLElement | null = null;
let detailBtn: HTMLButtonElement | null = null;
let detailEl: HTMLElement | null = null;

/** True once a click on the ocean has filled the box, until the surface leaves. */
let shown = false;
let row: { readonly color: string; readonly words: string } | null = null;
let lastWaterPoint: Pick<SstPoint, 'lng' | 'lat'> | null = null;
let chainMounted = false;
let frameDate: string | null | undefined;
let readGeneration = 0;
let readController: AbortController | null = null;
let graphController: AbortController | null = null;
let graphDrawn = false;
let detailFlyout: FlyoutHandle | null = null;

export function closeEnsoDetail(): void {
  if (!detailBtn || !detailEl || detailEl.hidden) return;
  if (detailFlyout) {
    detailFlyout.close('caller');
    return;
  }
  const hadFocus = detailEl.contains(document.activeElement);
  detailEl.hidden = true;
  detailBtn.setAttribute('aria-expanded', 'false');
  if (hadFocus) detailBtn.focus({ preventScroll: true });
}

function onInlineDetailKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || detailFlyout || !detailEl || detailEl.hidden) return;
  event.preventDefault();
  event.stopPropagation();
  closeEnsoDetail();
}

/** Drop the click read in flight, if any: whatever it finds publishes nothing. */
function retireRead(): void {
  readGeneration += 1;
  readController?.abort();
  readController = null;
}

function render(): void {
  if (!host || !rowEl || !rowSwatch || !rowText || !detailBtn) return;
  const active = oceanBoxActive();
  if (!active) {
    // Left ENSO or the desktop panel: a read still in flight is dropped.
    retireRead();
  }
  if (!active || !shown || !chainMounted) closeEnsoDetail();
  rowEl.hidden = row === null;
  if (row !== null) {
    rowSwatch.style.setProperty('--row-color', row.color);
    rowText.textContent = row.words;
    // Every row in the box is one line, cut by the style when long: the whole text stays in reach.
    rowEl.title = row.words;
  }
  // DETAIL holds the chain, so it is offered while there is a chain to hold.
  detailBtn.hidden = !chainMounted;
  // The host is drawn only while something in it is: never as an empty frame.
  host.hidden = !(active && shown && (row !== null || graphDrawn || chainMounted));
}

/** Draw the graph once per visit to ENSO; the series is the page's one shared read. */
function ensureGraph(): void {
  if (graphDrawn || graphController || !chartEl || !graphEl || !noteEl) return;
  const controller = new AbortController();
  graphController = controller;
  const chart = chartEl;
  const figure = graphEl;
  const note = noteEl;
  void Promise.all([import('./enso-box-popup'), import('./charts'), import('./sst-anomaly-legend')])
    .then(async ([box, charts, legend]) => {
      const read = await box.loadEnsoBoxSnapshot(controller.signal);
      if (controller.signal.aborted || read.kind !== 'ready') return;
      // The graph, its newest value, its season labels and its note all come
      // from the series' own last point, so none can describe another.
      const series = read.snapshot.roni.values.filter((point) => Number.isFinite(point.anom));
      const first = series[0];
      const last = series[series.length - 1];
      if (!first || !last) return;
      const fromWords = seasonWords(first.seas, first.year);
      const toWords = seasonWords(last.seas, last.year);
      const svg = charts.levelGraphSvg(series, {
        title: `${INDEX_NAME}, ${fromWords} through ${toWords}. Latest reading ${signed(last.anom)} degrees Celsius.`,
        scale: legend.sstScaleClasses(),
        baselineLabel: BASELINE_LABEL,
        nowLabel: `${signed(last.anom)} °C`,
        fromLabel: fromWords,
        toLabel: toWords
      });
      if (svg === '') return;
      chart.innerHTML = svg;
      note.textContent = last.preliminary === true ? PRELIMINARY_NOTE : '';
      note.hidden = note.textContent === '';
      figure.hidden = false;
      graphDrawn = true;
      render();
    })
    .catch((err: unknown) => {
      if (!controller.signal.aborted) console.warn('[ocean-box] the index graph could not be drawn.', err);
    })
    .finally(() => {
      if (graphController === controller) graphController = null;
    });
}

/** Fill the box from a click that was read: a row, or null for water that could not be read. */
function publish(next: { readonly color: string; readonly words: string } | null): void {
  shown = true;
  row = next;
  // A graph that failed to draw is tried again by the next click that reaches here.
  ensureGraph();
  render();
}

function onSstPoint(event: Event): void {
  if (!oceanBoxActive()) return;
  const point = (event as CustomEvent<SstPoint | undefined>).detail;
  if (!point || !Number.isFinite(point.lng) || !Number.isFinite(point.lat)) return;
  if (point.tileZoom !== null && !Number.isInteger(point.tileZoom)) return;
  retireRead();
  const mine = readGeneration;
  const controller = new AbortController();
  readController = controller;
  // A successful SST read identifies this spot as water, independently of the next frame.
  const knownWater = point.knownWater === true || (
    lastWaterPoint?.lat === point.lat && (lastWaterPoint.lng - point.lng) % 360 === 0
  );
  // A result counts only while it is the latest read and the box is still in ENSO on the desktop panel.
  const counts = (): boolean => mine === readGeneration && oceanBoxActive();
  void import('./sst-point-read')
    .then((reader) => reader.readSstClassAt(point, controller.signal))
    .then(
      (read) => {
        if (!counts()) return;
        if (read.status === 'ready') {
          lastWaterPoint = { lng: point.lng, lat: point.lat };
          publish({ color: read.color, words: read.words });
        } else if (knownWater) {
          publish(null);
        }
      },
      (err: unknown) => {
        if (!counts() || controller.signal.aborted) return;
        console.warn('[ocean-box] the clicked spot could not be read.', err);
        if (knownWater) publish(null);
      }
    )
    .finally(() => {
      if (readController === controller) readController = null;
    });
}

function onSstSnapshot(event: Event): void {
  const detail = (event as CustomEvent<{ status?: string; date?: string | null } | undefined>).detail;
  if (detail?.status === 'inactive') {
    // The surface left: everything it filled goes with it.
    retireRead();
    graphController?.abort();
    graphController = null;
    graphDrawn = false;
    if (graphEl) graphEl.hidden = true;
    if (chartEl) chartEl.replaceChildren();
    shown = false;
    row = null;
    lastWaterPoint = null;
    frameDate = undefined;
    render();
    return;
  }
  const date = detail?.date ?? null;
  if (frameDate !== undefined && date !== frameDate) {
    // The frame on the map changed: a click still being read was read under the
    // last one, and so was a row, whether or not one is showing.
    retireRead();
    if (row !== null) {
      row = null;
      render();
    }
  }
  frameDate = date;
}

function onChain(event: Event): void {
  chainMounted = (event as CustomEvent<{ mounted?: boolean } | undefined>).detail?.mounted === true;
  render();
}

function toggleDetail(): void {
  if (!detailBtn || !detailEl) return;
  if (!detailEl.hidden) {
    closeEnsoDetail();
    return;
  }
  const button = detailBtn;
  const surface = detailEl;
  surface.hidden = false;
  const flyout = openFlyout({
    surface,
    anchor: button,
    fit: 'top',
    trigger: button,
    release: true,
    onClose: () => {
      detailFlyout = null;
      surface.hidden = true;
      button.setAttribute('aria-expanded', 'false');
    }
  });
  detailFlyout = flyout;
  if (flyout === null) {
    // The first placement can close the flyout synchronously before returning null.
    surface.hidden = false;
  }
  button.setAttribute('aria-expanded', 'true');
  surface.scrollTop = 0;
  surface.focus({ preventScroll: flyout !== null });
}

/**
 * Build the ocean's rows inside their host in the box. Map-free: the host
 * and DETAIL's body exist from the shell's first build, so the chain has its
 * seat whenever it mounts. Built once: a second call does nothing.
 */
export function mountOceanBox(oceanHost: HTMLElement): void {
  if (host !== null) return;
  host = oceanHost;

  rowEl = document.createElement('p');
  rowEl.className = 'brief-row brief-row--ocean';
  rowEl.setAttribute('role', 'status');
  rowEl.hidden = true;
  rowSwatch = document.createElement('span');
  rowSwatch.className = 'brief-swatch';
  rowSwatch.setAttribute('aria-hidden', 'true');
  rowText = document.createElement('span');
  rowText.className = 'brief-row-text';
  rowEl.append(rowSwatch, rowText);

  graphEl = document.createElement('figure');
  graphEl.className = 'brief-ocean-graph';
  graphEl.hidden = true;
  const caption = document.createElement('figcaption');
  const title = document.createElement('span');
  title.className = 'brief-ocean-title';
  title.textContent = INDEX_NAME;
  const plain = document.createElement('span');
  plain.className = 'brief-ocean-plain';
  plain.textContent = INDEX_PLAIN;
  caption.append(title, plain);
  chartEl = document.createElement('div');
  chartEl.className = 'brief-ocean-chart';
  noteEl = document.createElement('p');
  noteEl.className = 'brief-ocean-note';
  noteEl.hidden = true;
  graphEl.append(caption, chartEl, noteEl);

  detailBtn = document.createElement('button');
  detailBtn.type = 'button';
  detailBtn.id = ENSO_DETAIL_BUTTON_ID;
  detailBtn.className = 'brief-detail-btn';
  detailBtn.textContent = 'DETAIL';
  detailBtn.setAttribute('aria-label', 'Detail: Pacific and local readings, with sources');
  detailBtn.setAttribute('aria-haspopup', 'dialog');
  detailBtn.setAttribute('aria-controls', ENSO_DETAIL_ID);
  detailBtn.setAttribute('aria-expanded', 'false');
  detailBtn.hidden = true;
  detailBtn.addEventListener('click', toggleDetail);

  detailEl = document.createElement('div');
  detailEl.id = ENSO_DETAIL_ID;
  detailEl.className = 'enso-detail';
  detailEl.setAttribute('role', 'dialog');
  detailEl.setAttribute('aria-label', 'ENSO detail');
  detailEl.tabIndex = -1;
  detailEl.hidden = true;

  host.replaceChildren(rowEl, graphEl, detailBtn, detailEl);
  host.addEventListener('keydown', onInlineDetailKeyDown);

  window.addEventListener(SST_POINT_EVENT, onSstPoint);
  window.addEventListener(SST_SNAPSHOT_EVENT, onSstSnapshot);
  window.addEventListener(ENSO_CHAIN_EVENT, onChain);
  onDesktopPanelChange(render);
  onViewModeChange(closeEnsoDetail);
  // The mode: leaving ENSO hides the box, entering it shows what a click has filled.
  onCommittedSnapshotChange(render);
  render();
}
