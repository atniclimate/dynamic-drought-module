/**
 * Hover inspector (UX-4): a what-is-under-my-cursor readout so a user can
 * compare places without clicking. As the pointer moves over the map, a small
 * fixed readout names what sits beneath it, drawn from whichever layers are
 * active: the Tribal land first, then the state, the ecoregion, the drought
 * category, and the river under the cursor (the last folds in the river-name
 * tooltip the Leaflet port dropped).
 *
 * Like the conditions strip, the inspector only reflects what is rendered: it
 * queries a layer only when that layer's fill or line is present, so it never
 * claims a reading a hidden layer would give. A Nation's name comes from the
 * public roster shared with the drawn Tribal layers.
 *
 * Pointer-only by design: touch has no hover, so on a phone the readout simply
 * never shows and the click-to-open popup remains the tap affordance. The
 * readout has `pointer-events: none` so it never intercepts a map drag or click.
 *
 * `mousemove` fires rapidly, so updates are coalesced to one per animation
 * frame; each update is a few small box and point queries and is cheap.
 */

import type * as maplibregl from 'maplibre-gl';
import type { GeoJsonProperties } from 'geojson';

import { CDM_CATEGORIES, NADM_CATEGORIES, USDM_CATEGORIES, readUsdmDm } from '../config/palette';
import { escapeHtml } from '../util/escape';

const READOUT_ID = 'hover-inspector';

// Fill and line layer ids to interrogate, mirroring the layer modules. Query a
// small pixel box (not a bare point) so a thin river line is catchable under a
// slightly-off cursor.
const STATE_FILL = 'us-states-fill';
// The municipal labels layer (U4e). Reading it here puts the OFFICIAL place
// name (okina and macron forms included, D-0.7.0-030 condition 5) on a
// semantic DOM surface instead of only the canvas label.
const PLACE_LABELS = 'us-places-labels';
const ECOREGION_FILLS = ['ecoregions-l4-fill', 'ecoregions-l3-fill'] as const;
// Both frame-slot fills of the 0.5.0b week scrubber; the hidden slot is
// visibility 'none' and never matches, so the read is the on-screen week.
const USDM_FILLS = ['usdm-frame-a-fill', 'usdm-frame-b-fill'] as const;
// The default-on North American Drought Monitor fill (the click popup reads it too).
const NADM_FILL = 'nadm-drought-fill';
const CDM_FILL = 'cdm-drought-fill';
const HYDRO_LINE = 'hydrography';
// The Tribal land fills, in the order a click already ranks them: BIA
// Reservation Boundaries, Census Tribal Lands, then the deployer's own slot.
// Over Tribal land the readout leads with the Nation; the State follows it and
// never takes its place (owner 2026-12-03). Public boundaries, public names.
// These fills are read at the pointer's own point, not the box below, so a
// Nation is named only while the pointer is inside it.
const TRIBAL_FILLS = [
  ['bia-reservations-fill', 'bia-reservation'],
  ['aiannh-fill', 'aiannh'],
  ['tribal-lands-fill', 'tribal']
] as const;
type TribalFillKind = (typeof TRIBAL_FILLS)[number][1];
/** The land-area name each source carries, used only until the title resolver has loaded. */
const TRIBAL_AREA_FIELDS: Readonly<Record<TribalFillKind, readonly string[]>> = {
  'bia-reservation': ['LARNAME', 'LARName', 'NAME', 'name'],
  aiannh: ['NAME', 'BASENAME', 'name'],
  tribal: ['LARName', 'LARNAME', 'NAME', 'name', 'TRIBE', 'RESERV_NAM']
};

/** Half-size of the query box in pixels. */
const BOX = 3;
const TRIBAL_NAMING_RETRY_MS = 5_000;

interface InspectItem {
  readonly label: string;
  readonly value: string;
  /** Extra class on the item's element, for an item whose text can run long. */
  readonly className?: string;
}

function firstString(props: GeoJsonProperties, keys: readonly string[]): string | null {
  if (!props) return null;
  for (const k of keys) {
    const v = props[k];
    if (typeof v === 'string' && v.trim() !== '') return v;
  }
  return null;
}

function boxAround(point: maplibregl.Point): [maplibregl.PointLike, maplibregl.PointLike] {
  return [
    [point.x - BOX, point.y - BOX],
    [point.x + BOX, point.y + BOX]
  ];
}

/**
 * The name a click gives a Tribal land area: the Nation's gated full name
 * (`resolveBoundaryTitle`, src/impact/context.ts), so the hover and the click
 * name a Nation the same way. That module belongs to the briefing cluster and
 * stays out of the eager entry, and the name map it reads is the public roster:
 * both arrive asynchronously. `loadTribalNaming` imports the module on the first
 * Tribal hit and waits for the roster loads the drawn BIA and Census layers
 * started at activation. Until then, a hit shows the land-area name its source
 * carries. If loading fails, a later Tribal hover can retry after a cooldown.
 */
let tribalTitleOf: ((kind: TribalFillKind, props: GeoJsonProperties) => string) | null = null;
let tribalNamingLoad: Promise<void> | null = null;
let tribalNamingRetryAt = 0;

function loadTribalNaming(onNamed: () => void): void {
  if (tribalNamingLoad || Date.now() < tribalNamingRetryAt) return;
  tribalNamingLoad = import('../impact/context')
    .then(async (context) => {
      await Promise.all([context.loadBiaNationNames(), context.loadCensusNationNames()]);
      tribalTitleOf = context.resolveBoundaryTitle;
    })
    .then(() => {
      tribalNamingLoad = null;
      onNamed();
    }, () => {
      tribalNamingLoad = null;
      tribalNamingRetryAt = Date.now() + TRIBAL_NAMING_RETRY_MS;
    });
}

/**
 * The item for the Nation under the pointer: the first fill, in `TRIBAL_FILLS`
 * order, with a feature at the point that yields a meaningful name. A feature
 * that gives only the resolver's stand-in for an unnamed area does not hide a
 * lower-ranked one that has a Nation's name. A hit named from its source's own
 * text, because the formal names have not loaded, calls `onNamed` once they have.
 */
function tribalItem(
  map: maplibregl.Map,
  point: maplibregl.Point,
  onNamed: () => void
): InspectItem | null {
  const resolve = tribalTitleOf;
  for (const [id, kind] of TRIBAL_FILLS) {
    if (!map.getLayer(id)) continue;
    for (const f of map.queryRenderedFeatures(point, { layers: [id] })) {
      const props = f.properties ?? null;
      let name: string | null;
      if (resolve) {
        // With no properties the resolver returns its stand-in for an unnamed area.
        const title = resolve(kind, props);
        name = title === resolve(kind, null) ? null : title;
      } else {
        name = firstString(props, TRIBAL_AREA_FIELDS[kind]);
      }
      if (!name) continue;
      if (!resolve) loadTribalNaming(onNamed);
      return { label: 'Tribal land', value: name, className: 'hover-item--tribal' };
    }
  }
  return null;
}

/**
 * Collect the readout items under the cursor from the active layers, in a
 * where-then-what reading order: Tribal land, state, place, ecoregion,
 * drought, river. `onNamed` is called if the Tribal item should be redrawn
 * because the Nation's formal name has since loaded.
 */
function collectItems(
  map: maplibregl.Map,
  point: maplibregl.Point,
  onNamed: () => void
): InspectItem[] {
  const box = boxAround(point);
  const items: InspectItem[] = [];

  const tribal = tribalItem(map, point, onNamed);
  if (tribal) items.push(tribal);

  if (map.getLayer(STATE_FILL)) {
    const f = map.queryRenderedFeatures(box, { layers: [STATE_FILL] })[0];
    const name = firstString(f?.properties ?? null, ['NAME', 'name']);
    if (name) items.push({ label: 'State', value: name });
  }

  if (map.getLayer(PLACE_LABELS)) {
    const f = map.queryRenderedFeatures(box, { layers: [PLACE_LABELS] })[0];
    const name = firstString(f?.properties ?? null, ['name']);
    if (name) items.push({ label: 'Place', value: name });
  }

  for (const id of ECOREGION_FILLS) {
    if (!map.getLayer(id)) continue;
    const f = map.queryRenderedFeatures(box, { layers: [id] })[0];
    const name = firstString(f?.properties ?? null, ['US_L4NAME', 'US_L3NAME', 'NA_L3NAME', 'name']);
    if (name) {
      items.push({ label: 'Ecoregion', value: name });
      break; // only one ecoregion level is visible at a time
    }
  }

  // NADM is preferred when both answer, matching the click popup's droughtRow.
  let nadmIndex = -1;
  if (map.getLayer(NADM_FILL)) {
    for (const f of map.queryRenderedFeatures(box, { layers: [NADM_FILL] })) {
      const raw = String(f.properties?.['DROUGHTCAT'] ?? '').toUpperCase();
      nadmIndex = Math.max(nadmIndex, NADM_CATEGORIES.findIndex((c) => c.code === raw));
    }
  }
  const nadm = NADM_CATEGORIES[nadmIndex];
  if (nadm) items.push({ label: 'Drought', value: `${nadm.code} ${nadm.label}` });

  // The Canadian Drought Monitor surface: the class code alone, as its popup prints it.
  let cdmIndex = -1;
  if (!nadm && map.getLayer(CDM_FILL)) {
    for (const f of map.queryRenderedFeatures(box, { layers: [CDM_FILL] })) {
      const dm = Number(f.properties?.['dm']);
      if (Number.isInteger(dm) && dm < CDM_CATEGORIES.length) cdmIndex = Math.max(cdmIndex, dm);
    }
  }
  const cdm = CDM_CATEGORIES[cdmIndex];
  if (cdm) items.push({ label: 'Drought', value: cdm.code });

  const usdmFills = nadm || cdm ? [] : USDM_FILLS.filter((id) => map.getLayer(id));
  if (usdmFills.length > 0) {
    const f = map.queryRenderedFeatures(box, { layers: [...usdmFills] })[0];
    const dm = readUsdmDm(f?.properties ?? null);
    if (dm !== null) {
      const cat = USDM_CATEGORIES[dm]!;
      items.push({ label: 'Drought', value: `${cat.code} ${cat.label}` });
    }
  }

  if (map.getLayer(HYDRO_LINE)) {
    const f = map
      .queryRenderedFeatures(box, { layers: [HYDRO_LINE] })
      .find((ff) => typeof ff.properties?.['name'] === 'string' && ff.properties['name'].trim() !== '');
    const name = f ? (f.properties?.['name'] as string) : null;
    if (name) items.push({ label: 'River', value: name });
  }

  return items;
}

/**
 * Whether the loading pill currently occupies the top-centre band
 * (S30D D1 M10, found-018: the pill yields to nothing, and the hover
 * inspector, which sits at the same top-centre spot, yields to it).
 */
function pillShowing(): boolean {
  const indicator = document.getElementById('loading-indicator');
  return indicator !== null && !indicator.hidden;
}

function render(el: HTMLElement, items: InspectItem[]): void {
  if (items.length === 0) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.innerHTML = items
    .map(
      (it) =>
        `<span class="hover-item${it.className ? ` ${it.className}` : ''}"><span class="hover-label">${escapeHtml(it.label)}</span>${escapeHtml(it.value)}</span>`
    )
    .join('');
  el.hidden = false;
}

/**
 * Wire the hover inspector. Called once from boot after the map has loaded.
 * The listeners live for the app lifetime.
 */
export function initHoverInspector(map: maplibregl.Map): void {
  const el = document.getElementById(READOUT_ID);
  if (!el) return;

  let pending: maplibregl.Point | null = null;
  let scheduled = false;

  // A roster response redraws the current pointer position if it still shows.
  const refresh = (): void => {
    if (pending && !pillShowing()) render(el, collectItems(map, pending, refresh));
  };

  const flush = (): void => {
    scheduled = false;
    refresh();
  };

  map.on('mousemove', (e) => {
    pending = e.point;
    if (pillShowing()) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    if (scheduled) return;
    scheduled = true;
    window.requestAnimationFrame(flush);
  });

  // The pointer can sit still while the pill appears (a mode switch, a
  // fresh boot): watch the pill's own hidden attribute so the inspector
  // yields the instant it shows, not only on the next mousemove.
  const pill = document.getElementById('loading-indicator');
  if (pill) {
    const pillObserver = new MutationObserver(() => {
      if (pillShowing()) {
        el.hidden = true;
        el.innerHTML = '';
      } else {
        refresh();
      }
    });
    pillObserver.observe(pill, { attributes: true, attributeFilter: ['hidden'] });
  }

  // Leaving the map canvas clears the readout so it never lingers with a stale
  // reading once the pointer is gone.
  map.getCanvas().addEventListener('mouseout', () => {
    pending = null;
    el.hidden = true;
    el.innerHTML = '';
  });
}
