import type { OniPoint } from '../ui/charts';
import { checkPopupHref } from './escape';
import { isObject } from './guards';
import { ENSO_INDICES_SHARED_KEY, fetchSharedJsonWithBudget } from './fetch';

export type EnsoPhase = 'el-nino' | 'la-nina' | 'neutral';
export type EnsoDirection = 'strengthening' | 'weakening' | 'steady';

export interface SeasonalIndexPoint extends OniPoint {
  readonly preliminary: boolean;
  /** Present on latest from snapshot builds after 2026-09-02. */
  readonly exceedsThreshold?: boolean;
  readonly thresholdSide?: 'above' | 'below' | 'within';
}

/**
 * CPC's onset rule supplies current conditions. Its five-season episode rule
 * classifies historical episodes. Emerging conditions have crossed the onset
 * threshold while the episode criterion has yet to be met.
 */
export interface IndexState {
  readonly conditions: EnsoPhase;
  readonly episode: EnsoPhase;
  readonly direction: EnsoDirection;
  readonly emerging: boolean;
  readonly threshold: number;
  readonly conditionsRule: string;
  readonly episodeRule: string;
}

export interface IndexSeries {
  readonly sourceUrl: string;
  readonly published?: string;
  /** Legacy alias of state.episode, retained so older snapshots still load. */
  readonly phase: EnsoPhase;
  readonly state?: IndexState;
  readonly latest: SeasonalIndexPoint;
  readonly values: SeasonalIndexPoint[];
}

export function hasValidPublished(value: Record<string, unknown>): boolean {
  return value.published === undefined || isIsoDay(value.published);
}

export function isIsoDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isPhase(value: unknown): value is EnsoPhase {
  return value === 'el-nino' || value === 'la-nina' || value === 'neutral';
}

function isDirection(value: unknown): value is EnsoDirection {
  return value === 'strengthening' || value === 'weakening' || value === 'steady';
}

function isIndexState(value: unknown): value is IndexState {
  return (
    isObject(value) &&
    isPhase(value.conditions) &&
    isPhase(value.episode) &&
    isDirection(value.direction) &&
    typeof value.emerging === 'boolean' &&
    typeof value.threshold === 'number' &&
    Number.isFinite(value.threshold) &&
    value.threshold > 0 &&
    typeof value.conditionsRule === 'string' &&
    typeof value.episodeRule === 'string'
  );
}

function isSeasonalIndexPoint(value: unknown): value is SeasonalIndexPoint {
  return (
    isObject(value) &&
    typeof value.seas === 'string' &&
    Number.isInteger(value.year) &&
    typeof value.anom === 'number' &&
    Number.isFinite(value.anom) &&
    typeof value.preliminary === 'boolean'
  );
}

function isIndexSeries(value: unknown): value is IndexSeries {
  return (
    isObject(value) &&
    typeof value.sourceUrl === 'string' &&
    hasValidPublished(value) &&
    isPhase(value.phase) &&
    (value.state === undefined || isIndexState(value.state)) &&
    isSeasonalIndexPoint(value.latest) &&
    Array.isArray(value.values) &&
    value.values.length >= 5 &&
    value.values.every(isSeasonalIndexPoint)
  );
}

interface EnsoIndices extends Record<string, unknown> {
  readonly retrieved: string;
  readonly oni: IndexSeries;
  readonly roni: IndexSeries;
}

export class EnsoIndicesError extends Error {}

function parseEnsoIndices(value: unknown): EnsoIndices {
  if (
    !isObject(value) ||
    !isIsoDay(value.retrieved) ||
    !isIndexSeries(value.oni) ||
    !isIndexSeries(value.roni) ||
    checkPopupHref(value.roni.sourceUrl) === null
  ) {
    throw new EnsoIndicesError('malformed ENSO snapshot');
  }
  return { ...value, retrieved: value.retrieved, oni: value.oni, roni: value.roni };
}

/** Admit the required seasonal series before sharing the artifact. */
export function fetchEnsoIndices(url: string, signal: AbortSignal): Promise<EnsoIndices> {
  return fetchSharedJsonWithBudget(
    ENSO_INDICES_SHARED_KEY,
    url,
    { headers: { Accept: 'application/json' } },
    signal,
    6000,
    parseEnsoIndices,
  );
}
