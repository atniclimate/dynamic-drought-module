import { SST_ANOMALY_LABELS, SST_ANOMALY_LEGEND_TITLE, SST_ANOMALY_SCALE } from '../config/palette';
import { escapeHtml } from '../util/escape';

/** Full source colors, reversed only to retain the existing warm-to-cool direction.
 * Equal slots express ordered colors, not the width of unbounded endpoint bins.
 * Transparent no-data is not part of the color ramp. Words remain qualitative.
 */
export function sstAnomalyScaleHtml(): string {
  const colors = SST_ANOMALY_SCALE.filter(entry => !entry.transparent).slice().reverse();
  return '<span class="sst-anomaly-scale">' +
    '<span class="sst-anomaly-ramp" aria-hidden="true">' +
    colors.map(entry => `<span data-sst-color="${entry.ref}" style="background:${escapeHtml(entry.color)}"></span>`).join('') +
    '</span><span class="sst-anomaly-orientation">' +
    SST_ANOMALY_LABELS.map(label => `<span>${escapeHtml(label)}</span>`).join('') +
    '</span></span>';
}

/** One class of the scale as numbers: its bounds in degrees C (the ends are unbounded) and its colour. */
interface SstScaleClass {
  readonly low: number;
  readonly high: number;
  readonly color: string;
}

function bound(text: string): number {
  if (text === '-INF') return -Infinity;
  if (text === '+INF') return Infinity;
  return Number(text);
}

/** The scale's opaque classes, coolest first, read from the same table the ramp is drawn from. */
const SST_CLASSES: readonly SstScaleClass[] = SST_ANOMALY_SCALE.flatMap((entry) => {
  const match = entry.transparent || entry.interval === null ? null : /^\[([^,]+),([^)]+)\)$/.exec(entry.interval);
  if (!match) return [];
  return [{ low: bound(match[1]!), high: bound(match[2]!), color: entry.color }];
});

/** The one list of the scale's classes: the ocean box's graph takes its colour steps from it. */
export function sstScaleClasses(): readonly SstScaleClass[] {
  return SST_CLASSES;
}

/** The class a pixel of the source tile shows: an exact match of its colour, or null. */
export function sstClassForRgb(r: number, g: number, b: number): SstScaleClass | null {
  const hex = `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
  return SST_CLASSES.find((cls) => cls.color.toLowerCase() === hex) ?? null;
}

/**
 * The scale's own three words for a class: "Warmer than usual" above zero,
 * "Cooler than usual" below, and "Near usual" for the two steps that touch
 * zero (the scale's own step, 0.1 degree either side). Just those words.
 */
export function sstClassWords(cls: SstScaleClass): string {
  const [warmer, near, cooler] = SST_ANOMALY_LABELS;
  if (cls.low >= 0.1 - 1e-9) return warmer;
  if (cls.high <= -0.1 + 1e-9) return cooler;
  return near;
}

export function renderSstAnomalyLegend(body: HTMLElement): void {
  body.innerHTML =
    `<h3 class="legend-section-title">${escapeHtml(SST_ANOMALY_LEGEND_TITLE)}</h3>` +
    sstAnomalyScaleHtml() +
    '<p class="legend-note">NASA GHRSST MUR daily anomaly · the dashed box is Niño 3.4, the region the ENSO index measures</p>';
}
