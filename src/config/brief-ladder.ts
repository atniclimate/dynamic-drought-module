/**
 * The IMPACT BRIEF ladder (owner, 2026-12-03): one pure function from the four
 * readings of a selected place to the button's fill and the rows of the box
 * under it. No DOM, no network: the readings arrive from
 * `src/state/place-readings.ts` and the result is drawn by
 * `src/ui/brief-indicators.ts`.
 *
 * The fill is the highest row that applies:
 *
 *   pulses, red to dark red   D4; any fire; Extreme Heat Warning; Red Flag Warning
 *   Command Center red        D3; Extreme Heat Watch; outlook Above or Below 80%, 90%
 *   Command Center orange     D2; Heat Advisory; outlook Above or Below 50%, 60%, 70%
 *   Command Center yellow     D0, D1; Fire Weather Watch; outlook Above or Below 40%
 *   white                     nothing found by any of the four
 *
 * The owner named the outlook's "Above" classes; a "Below" class of the same
 * percent is the same step of the same outlook on the dry side and counts the
 * same. 70% is not named and sits with orange; a 33% lean stays white.
 *
 * The rows, top to bottom: every fire; the highest heat or fire weather
 * product; the drought category; the precipitation outlook.
 *
 * Nothing here answers "all clear" unless every reading came back whole: a
 * reading that was read only in part keeps what it found (its rows are drawn)
 * and is marked not complete, and white needs all four whole.
 */

import type { LngLatBbox } from '../util/antimeridian';
import { CPC_SEASONAL_COLORS, NWS_ALERT_COLORS, NWS_ALERT_DEFAULT_COLOR, USDM_CATEGORIES } from './palette';

export type BriefStep = 0 | 1 | 2 | 3 | 4;

/**
 * The button's face. `plain` is today's face, worn until the readings have
 * arrived: white is a finding (the readings came back and found nothing),
 * never a placeholder.
 */
export type BriefFill = 'plain' | 'white' | 'yellow' | 'orange' | 'red' | 'pulse';

/**
 * One reading: still on its way, not readable at all, or read. A read has
 * `complete` false when its source answered only in part: `value` then holds
 * what is known, and the reading can never stand for "nothing was found".
 */
export type Reading<T> =
  | { readonly state: 'pending' }
  | { readonly state: 'unread' }
  | { readonly state: 'read'; readonly value: T; readonly complete: boolean };

/** `[west, south, east, north]`; west greater than east across the antimeridian. */
export type ReadingBounds = LngLatBbox;

export interface FireReading {
  /** Stable for one fire across reads (the issuer's own identifier). */
  readonly key: string;
  /** The fire's name; its number when its source carries no name. */
  readonly name: string;
  /** The box that holds every shape of the fire that meets the place. */
  readonly bounds: ReadingBounds;
}

export interface AlertReading {
  /** The NWS product name, verbatim. */
  readonly event: string;
  /** Each shape of this product that meets the place, with its own expiry. */
  readonly polygons: readonly { readonly bounds: ReadingBounds; readonly expiresAt: number }[];
}

export interface OutlookReading {
  readonly cat: 'Above' | 'Below';
  /** The class's percent: 33, 40, 50, 60, 70, 80 or 90. */
  readonly prob: number;
}

export interface PlaceReadings {
  /** The worst U.S. Drought Monitor category on the place, 0 (D0) to 4 (D4); null for none. */
  readonly drought: Reading<0 | 1 | 2 | 3 | 4 | null>;
  /** Every wildfire perimeter that meets the place. */
  readonly fires: Reading<readonly FireReading[]>;
  /** The heat and fire weather products in effect on the place. */
  readonly alerts: Reading<readonly AlertReading[]>;
  /** The strongest lean of the seasonal precipitation outlook on the place; null for none (near normal, equal chances, off land). */
  readonly outlook: Reading<OutlookReading | null>;
}

export const PENDING_READINGS: PlaceReadings = {
  drought: { state: 'pending' },
  fires: { state: 'pending' },
  alerts: { state: 'pending' },
  outlook: { state: 'pending' }
};

export type IndicatorRow =
  | { readonly kind: 'fire'; readonly key: string; readonly text: string; readonly bounds: ReadingBounds }
  | {
      readonly kind: 'heat';
      readonly key: string;
      readonly text: string;
      readonly color: string;
      readonly bounds: readonly ReadingBounds[];
      readonly expiresAt: number;
    }
  | { readonly kind: 'drought'; readonly text: string; readonly color: string }
  | { readonly kind: 'outlook'; readonly text: string; readonly color: string };

export interface BriefLadder {
  readonly fill: BriefFill;
  readonly rows: readonly IndicatorRow[];
  /** The rows as one spoken line, for the button's accessible name. */
  readonly spoken: string;
}

/**
 * The heat and fire weather products, highest first: by the ladder's step,
 * then by the NWS's own order of precedence inside a step. The pre-2025
 * "Excessive Heat" names count as their "Extreme Heat" twins.
 */
const ALERT_ORDER: readonly { readonly event: string; readonly step: BriefStep }[] = [
  { event: 'Extreme Heat Warning', step: 4 }, // vocab-allow: verbatim NWS product names, quoted source data
  { event: 'Excessive Heat Warning', step: 4 }, // vocab-allow: verbatim NWS product names, quoted source data
  { event: 'Red Flag Warning', step: 4 }, // vocab-allow: verbatim NWS product names, quoted source data
  { event: 'Extreme Heat Watch', step: 3 },
  { event: 'Excessive Heat Watch', step: 3 },
  { event: 'Heat Advisory', step: 2 },
  { event: 'Fire Weather Watch', step: 1 }
];

/** A product's step; a product outside the heat and fire weather set has none. */
function alertStep(event: string): BriefStep {
  return ALERT_ORDER.find((row) => row.event === event)?.step ?? 0;
}

/** The highest product among those in effect, or null for none of the set. */
function highestAlert(alerts: readonly AlertReading[]): AlertReading | null {
  const now = Date.now();
  for (const { event } of ALERT_ORDER) {
    const found = alerts.find((alert) => alert.event === event);
    if (!found) continue;
    const polygons = found.polygons.filter(({ expiresAt }) => expiresAt > now);
    if (polygons.length > 0) return { ...found, polygons };
  }
  return null;
}

/** D0 and D1 share the yellow step; D2, D3 and D4 each have their own. */
const DROUGHT_STEP: Readonly<Record<0 | 1 | 2 | 3 | 4, BriefStep>> = { 0: 1, 1: 1, 2: 2, 3: 3, 4: 4 };

function droughtStep(dm: 0 | 1 | 2 | 3 | 4 | null): BriefStep {
  return dm === null ? 0 : DROUGHT_STEP[dm];
}

function outlookStep(outlook: OutlookReading | null): BriefStep {
  if (outlook === null) return 0;
  if (outlook.prob >= 80) return 3;
  if (outlook.prob >= 50) return 2;
  if (outlook.prob >= 40) return 1;
  return 0;
}

const FILL_BY_STEP: Readonly<Record<BriefStep, BriefFill>> = {
  0: 'white',
  1: 'yellow',
  2: 'orange',
  3: 'red',
  4: 'pulse'
};

/** "Moderate drought" as "Moderate Drought": the app's drought names, each word capitalized. */
function capitalizeWords(text: string): string {
  return text.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

/** The drought row's words, for example "D1 Moderate Drought". */
function droughtRowText(dm: 0 | 1 | 2 | 3 | 4): string {
  const category = USDM_CATEGORIES[dm]!;
  return `${category.code} ${capitalizeWords(category.label)}`;
}

/** The outlook row's words: the key's own label without its comma, for example "Precipitation Outlook: Above 40%". */
function outlookRowText(outlook: OutlookReading): string {
  return `Precipitation Outlook: ${outlook.cat} ${outlook.prob}%`;
}

/** The outlook class's own colour from the issuer's key. */
function outlookColor(outlook: OutlookReading): string {
  const row = CPC_SEASONAL_COLORS.precipitation.find(
    (entry) => entry.cat === outlook.cat && entry.prob === outlook.prob
  );
  if (!row) return NWS_ALERT_DEFAULT_COLOR;
  const [r, g, b] = row.color;
  return `rgb(${r}, ${g}, ${b})`;
}

function value<T>(reading: Reading<T>): T | undefined {
  return reading.state === 'read' ? reading.value : undefined;
}

/**
 * The button's fill and the box's rows for one set of readings.
 *
 * A row is drawn as soon as its own reading is known, whole or in part. The
 * fill is:
 *   pulse    as soon as a top-step reading is known (nothing can outrank it);
 *   plain    while any reading is still pending, so the button never steps
 *            from yellow to red as readings land;
 *   plain    when nothing was found and not every reading is read and whole:
 *            white says all four came back whole and found nothing;
 *   otherwise the colour of the highest step found.
 */
export function briefLadder(readings: PlaceReadings): BriefLadder {
  const rows: IndicatorRow[] = [];
  const steps: BriefStep[] = [];

  const fires = value(readings.fires);
  if (fires) {
    for (const fire of fires) {
      rows.push({ kind: 'fire', key: fire.key, text: fire.name, bounds: fire.bounds });
    }
    if (fires.length > 0) steps.push(4);
  }

  const alerts = value(readings.alerts);
  const alert = alerts ? highestAlert(alerts) : null;
  if (alert) {
    rows.push({
      kind: 'heat',
      key: alert.event,
      text: alert.event,
      color: NWS_ALERT_COLORS[alert.event] ?? NWS_ALERT_DEFAULT_COLOR,
      bounds: alert.polygons.map(({ bounds }) => bounds),
      expiresAt: alert.polygons.reduce((latest, polygon) => Math.max(latest, polygon.expiresAt), -Infinity)
    });
    steps.push(alertStep(alert.event));
  }

  const dm = value(readings.drought);
  if (dm !== undefined && dm !== null) {
    rows.push({ kind: 'drought', text: droughtRowText(dm), color: USDM_CATEGORIES[dm]!.color });
    steps.push(droughtStep(dm));
  }

  const outlook = value(readings.outlook);
  if (outlook) {
    rows.push({ kind: 'outlook', text: outlookRowText(outlook), color: outlookColor(outlook) });
    steps.push(outlookStep(outlook));
  }

  const step = steps.reduce<BriefStep>((top, next) => (next > top ? next : top), 0);
  const all = [readings.drought, readings.fires, readings.alerts, readings.outlook];
  const pending = all.some((reading) => reading.state === 'pending');
  const whole = all.every((reading) => reading.state === 'read' && reading.complete);
  const fill: BriefFill =
    step === 4 ? 'pulse' : pending || (step === 0 && !whole) ? 'plain' : FILL_BY_STEP[step];

  const fireCount = fires?.length ?? 0;
  const spoken = [
    fireCount > 0 ? `${fireCount} ${fireCount === 1 ? 'fire' : 'fires'}` : '',
    ...rows.filter((row) => row.kind !== 'fire').map((row) => row.text)
  ]
    .filter((part) => part !== '')
    .join('. ');

  return { fill, rows, spoken };
}
