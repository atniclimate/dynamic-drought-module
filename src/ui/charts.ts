/**
 * Dependency-light charts: hand-authored inline SVG, no charting library.
 *
 * Every chart is a pure function returning an SVG string. The charts are themed
 * with the app's CSS custom properties (inline SVG injected into the page
 * inherits `:root` tokens, so `fill="var(--accent)"` just works), carry a
 * `role="img"` and a `<title>` text alternative, scale via a `viewBox` (no
 * fixed pixel width that would overflow a narrow embed), and use no animation
 * (so `prefers-reduced-motion` is inherently respected). Meaning is never
 * carried by hue alone: every series and segment is directly labeled.
 *
 * Honesty rules (ddm-data-visualization; the data-honesty invariant):
 * observations are plotted solid; a probabilistic outlook is rendered as a
 * probability (tercile split), never collapsed to a single deterministic line.
 * A small attribution names the source and, where relevant, the issuance date,
 * so the chart is self-documenting when embedded or screenshotted.
 *
 * Used by the impact panel (DSCI trend, CPC outlook bars, ENSO bars) and the
 * telemetry popup (streamflow sparkline).
 */

import { escapeHtml } from '../util/escape';
import { ENSO_INDEX_GUIDE_COLORS, CPC_OUTLOOK_TERCILE_COLORS, OBSERVATION_SERIES_COLOR, INDEX_SERIES_COLORS } from '../config/palette';

/**
 * Wrap chart inner markup in an accessible, responsive SVG. `title` is the text
 * alternative announced by assistive tech. The SVG fills its container width
 * and scales by its `viewBox` aspect ratio.
 */
function svgWrap(w: number, h: number, title: string, inner: string): string {
  return (
    `<svg class="ddm-chart" viewBox="0 0 ${w} ${h}" width="100%" preserveAspectRatio="xMidYMid meet" ` +
    `role="img" aria-label="${escapeHtml(title)}" xmlns="http://www.w3.org/2000/svg">` +
    `<title>${escapeHtml(title)}</title>${inner}</svg>`
  );
}

/** A small attribution line at the bottom of a chart. */
function attribution(x: number, y: number, text: string): string {
  return `<text x="${x}" y="${y}" class="ddm-chart-attrib" fill="var(--fg-3)" font-size="8">${escapeHtml(text)}</text>`;
}

// ---------------------------------------------------------------------------
// Sparkline (telemetry popup)
// ---------------------------------------------------------------------------

export interface SparklineOptions {
  /** Text alternative / title. */
  readonly title: string;
  /** Unit label appended to the current-value readout, for example "ft3/s". */
  readonly unit?: string;
  /** Reference values drawn as thin dashed lines (for example the +/-0.5 ENSO thresholds). */
  readonly guides?: readonly number[];
}

/**
 * Render a single numeric series as a sparkline: a thin line with a
 * current-value dot and min and max labels. Legible at a few hundred pixels
 * wide in a narrow popup; tick labels are dropped before the data is. Returns
 * an empty string for fewer than two points (nothing meaningful to draw).
 * Guides widen the vertical range so each one stays on the plot.
 */
export function sparklineSvg(values: readonly number[], opts: SparklineOptions): string {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length < 2) return '';

  const w = 240;
  const h = 56;
  const padX = 6;
  const padTop = 14;
  const padBottom = 16;
  const guides = (opts.guides ?? []).filter((v) => Number.isFinite(v));
  const min = Math.min(...clean);
  const max = Math.max(...clean);
  const lo = Math.min(min, ...guides);
  const span = Math.max(max, ...guides) - lo || 1;
  const plotW = w - padX * 2;
  const plotH = h - padTop - padBottom;

  const x = (i: number): number => padX + (i / (clean.length - 1)) * plotW;
  const y = (v: number): number => padTop + (1 - (v - lo) / span) * plotH;

  const guideLines = guides
    .map((g) => `<line x1="${padX}" y1="${y(g).toFixed(1)}" x2="${w - padX}" y2="${y(g).toFixed(1)}" stroke="var(--line-strong)" stroke-width="0.6" stroke-dasharray="3 3"/>`)
    .join('');
  const points = clean.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const lastIdx = clean.length - 1;
  const lastVal = clean[lastIdx] as number;
  const unit = opts.unit ? ` ${opts.unit}` : '';

  const inner =
    guideLines +
    `<polyline points="${points}" fill="none" stroke="${OBSERVATION_SERIES_COLOR}" stroke-width="1.5" ` +
    `stroke-linejoin="round" stroke-linecap="round"/>` +
    `<circle cx="${x(lastIdx).toFixed(1)}" cy="${y(lastVal).toFixed(1)}" r="2.6" fill="${OBSERVATION_SERIES_COLOR}"/>` +
    `<text x="${padX}" y="${h - 4}" fill="var(--fg-3)" font-size="8">min ${min.toLocaleString()}</text>` +
    `<text x="${w - padX}" y="${h - 4}" fill="var(--fg-3)" font-size="8" text-anchor="end">max ${max.toLocaleString()}</text>` +
    `<text x="${x(lastIdx).toFixed(1)}" y="${(y(lastVal) - 5).toFixed(1)}" fill="var(--fg-0)" font-size="9" text-anchor="end" font-weight="600">${lastVal.toLocaleString()}${escapeHtml(unit)}</text>`;

  return `<figure class="ddm-chart-fig">${svgWrap(w, h, opts.title, inner)}</figure>`;
}

// ---------------------------------------------------------------------------
// Trend line (DSCI 0..500)
// ---------------------------------------------------------------------------

export interface TrendPoint {
  /** Epoch milliseconds (x). */
  readonly t: number;
  /** Value (y). */
  readonly v: number;
}

export interface TrendOptions {
  readonly title: string;
  /** Y-axis maximum (DSCI is 0..500). */
  readonly yMax: number;
  /** Y-axis label, for example "DSCI". */
  readonly yLabel: string;
  readonly source?: string;
}

/**
 * Render an observed time series as a solid trend line on a zero baseline (the
 * Drought Severity and Coverage Index, DSCI, runs 0 to 500). The full series is
 * observation, so it is drawn solid throughout; the current value is dotted and
 * labeled. Returns an empty string for fewer than two points.
 */
export function trendLineSvg(points: readonly TrendPoint[], opts: TrendOptions): string {
  const clean = points.filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v)).slice().sort((a, b) => a.t - b.t);
  if (clean.length < 2) return '';

  const w = 280;
  const h = 96;
  const padL = 26;
  const padR = 8;
  const padTop = 10;
  const padBottom = 22;
  const plotW = w - padL - padR;
  const plotH = h - padTop - padBottom;

  const t0 = clean[0]!.t;
  const t1 = clean[clean.length - 1]!.t;
  const tSpan = t1 - t0 || 1;
  const yMax = opts.yMax;

  const x = (t: number): number => padL + ((t - t0) / tSpan) * plotW;
  const y = (v: number): number => padTop + (1 - Math.min(v, yMax) / yMax) * plotH;

  const linePts = clean.map((p) => `${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  const last = clean[clean.length - 1]!;

  // Baseline + a single mid gridline at half the axis, both low contrast.
  const baselineY = (padTop + plotH).toFixed(1);
  const midY = y(yMax / 2).toFixed(1);

  const inner =
    `<line x1="${padL}" y1="${baselineY}" x2="${w - padR}" y2="${baselineY}" stroke="var(--line)" stroke-width="1"/>` +
    `<line x1="${padL}" y1="${midY}" x2="${w - padR}" y2="${midY}" stroke="var(--line)" stroke-width="0.5" stroke-dasharray="2 3"/>` +
    `<text x="2" y="${(padTop + 4).toFixed(1)}" fill="var(--fg-3)" font-size="8">${opts.yMax}</text>` +
    `<text x="2" y="${baselineY}" fill="var(--fg-3)" font-size="8">0</text>` +
    `<text x="2" y="${(padTop + plotH / 2 + 3).toFixed(1)}" fill="var(--fg-3)" font-size="8">${Math.round(opts.yMax / 2)}</text>` +
    `<polyline points="${linePts}" fill="none" stroke="${OBSERVATION_SERIES_COLOR}" stroke-width="1.6" stroke-linejoin="round"/>` +
    `<circle cx="${x(last.t).toFixed(1)}" cy="${y(last.v).toFixed(1)}" r="2.8" fill="${OBSERVATION_SERIES_COLOR}"/>` +
    `<text x="${(x(last.t) - 3).toFixed(1)}" y="${(y(last.v) - 5).toFixed(1)}" fill="var(--fg-0)" font-size="9" text-anchor="end" font-weight="600">${escapeHtml(opts.yLabel)} ${Math.round(last.v)}</text>` +
    (opts.source ? attribution(padL, h - 4, opts.source) : '');

  return `<figure class="ddm-chart-fig">${svgWrap(w, h, opts.title, inner)}</figure>`;
}

// ---------------------------------------------------------------------------
// Stacked probability bar (CPC outlook terciles)
// ---------------------------------------------------------------------------

export interface ProbSegment {
  readonly label: string;
  /** Percent (0..100). */
  readonly pct: number;
  /** Token-based fill: a CSS color or `var(--token)`. */
  readonly fill: string;
  /** True to emphasize this segment (the favored one). */
  readonly emphasis?: boolean;
}

/**
 * Render a horizontal stacked-probability bar with each segment directly
 * labeled by name and percent, so meaning never rests on hue alone. Used for a
 * Climate Prediction Center below/near/above tercile split. Probabilities are rendered as
 * probabilities, never collapsed to a single value.
 */
export function stackedProbabilityBarsSvg(segments: readonly ProbSegment[], title: string, source?: string): string {
  const total = segments.reduce((s, seg) => s + Math.max(0, seg.pct), 0) || 100;
  const w = 280;
  const h = 54;
  const padX = 6;
  const barY = 8;
  const barH = 16;
  const plotW = w - padX * 2;

  let cursor = padX;
  const rects: string[] = [];
  const labels: string[] = [];
  for (const seg of segments) {
    const segW = (Math.max(0, seg.pct) / total) * plotW;
    rects.push(
      `<rect x="${cursor.toFixed(1)}" y="${barY}" width="${segW.toFixed(1)}" height="${barH}" fill="${seg.fill}" ` +
        `${seg.emphasis ? 'stroke="var(--fg-0)" stroke-width="1"' : 'stroke="var(--bg-1)" stroke-width="0.5"'}/>`
    );
    const cx = cursor + segW / 2;
    if (segW > 26) {
      labels.push(
        `<text x="${cx.toFixed(1)}" y="${barY + barH + 11}" fill="var(--fg-1)" font-size="8.5" text-anchor="middle">${escapeHtml(seg.label)} ${Math.round(seg.pct)}%</text>`
      );
    }
    cursor += segW;
  }

  const inner = rects.join('') + labels.join('') + (source ? attribution(padX, h - 2, source) : '');
  return `<figure class="ddm-chart-fig">${svgWrap(w, h, title, inner)}</figure>`;
}

// ---------------------------------------------------------------------------
// Observed ONI line (El Nino / Southern Oscillation index history)
// ---------------------------------------------------------------------------

export interface OniPoint {
  /** Season label, for example "DJF". */
  readonly seas: string;
  readonly year: number;
  /** ONI anomaly (signed, in degrees Celsius). */
  readonly anom: number;
  /** True when the plotted seasonal value may still be revised. */
  readonly preliminary?: boolean;
}

/** A comparison series (for example RONI) plotted dashed alongside the primary. */
export interface OniCompareSeries {
  readonly values: readonly OniPoint[];
  /** Short label, for example "RONI". */
  readonly label: string;
}

export interface OniLineOptions {
  readonly title: string;
  readonly source: string;
  /** Label for the primary series; defaults to "ONI". */
  readonly primaryLabel?: string;
  /** Issuer product for the two reference guides, independent of display wording. */
  readonly guideSource?: keyof typeof ENSO_INDEX_GUIDE_COLORS;
  /** Optional second series (RONI) plotted dashed, with a legend. */
  readonly compare?: OniCompareSeries;
}

/** Format a signed anomaly with a leading sign, for example "+0.11" or "-0.48". */
function signedAnom(v: number): string {
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}`;
}

/**
 * Render the observed Oceanic Nino Index (ONI) history as a centered signed
 * line with the El Nino (+0.5) and La Nina (-0.5) threshold guides and a zero
 * line. This is observation (a measured index), so it is drawn solid; the
 * current value is dotted. An optional comparison series (the Relative ONI,
 * RONI) is plotted dashed so the warming-adjusted reading can be seen against
 * the raw index; a small legend carries each series and its current value, so
 * meaning never rests on line style alone. Threshold guides are dashed and
 * directly labeled. Returns an empty string for fewer than two points.
 */
export function oniLineSvg(values: readonly OniPoint[], opts: OniLineOptions): string {
  const pts = values.filter((p) => Number.isFinite(p.anom));
  if (pts.length < 2) return '';
  const cmp = opts.compare ? opts.compare.values.filter((p) => Number.isFinite(p.anom)) : [];
  const primaryLabel = opts.primaryLabel ?? 'ONI';
  const guideColors = ENSO_INDEX_GUIDE_COLORS[opts.guideSource ?? 'ONI'];

  const w = 280;
  const h = 120;
  const padL = 22;
  const padR = 8;
  const primaryHasPreliminary = pts.some((point) => point.preliminary === true);
  const compareHasPreliminary = cmp.some((point) => point.preliminary === true);
  const hasPreliminary = primaryHasPreliminary || compareHasPreliminary;
  const padTop = hasPreliminary ? 32 : 22; // second legend row explains preliminary values
  const padBottom = 24;
  const plotW = w - padL - padR;
  const plotH = h - padTop - padBottom;

  // Symmetric y range covering both series and the thresholds, clamped to a
  // sensible minimum so a quiet neutral stretch is not over-magnified.
  const maxAbs = Math.max(1.5, ...pts.map((p) => Math.abs(p.anom)), ...cmp.map((p) => Math.abs(p.anom)));
  const xOf = (i: number, n: number): number => padL + (n <= 1 ? 0 : (i / (n - 1)) * plotW);
  const y = (v: number): number => padTop + (1 - (v + maxAbs) / (2 * maxAbs)) * plotH;

  const zeroY = y(0).toFixed(1);
  const elY = y(0.5).toFixed(1);
  const laY = y(-0.5).toFixed(1);

  const primaryPts = pts.map((p, i) => `${xOf(i, pts.length).toFixed(1)},${y(p.anom).toFixed(1)}`).join(' ');
  const last = pts[pts.length - 1] as OniPoint;
  const cmpLast = cmp.length >= 2 ? (cmp[cmp.length - 1] as OniPoint) : null;

  const guides =
    `<line x1="${padL}" y1="${zeroY}" x2="${w - padR}" y2="${zeroY}" stroke="var(--line-strong)" stroke-width="0.7"/>` +
    `<line data-index-guide-casing="warm" x1="${padL}" y1="${elY}" x2="${w - padR}" y2="${elY}" stroke="var(--fg-1)" stroke-width="1.6" stroke-dasharray="3 3"/>` +
    `<line data-index-guide="warm" x1="${padL}" y1="${elY}" x2="${w - padR}" y2="${elY}" stroke="${guideColors.warm}" stroke-width="0.6" stroke-dasharray="3 3"/>` +
    `<line data-index-guide-casing="cold" x1="${padL}" y1="${laY}" x2="${w - padR}" y2="${laY}" stroke="var(--fg-1)" stroke-width="1.6" stroke-dasharray="3 3"/>` +
    `<line data-index-guide="cold" x1="${padL}" y1="${laY}" x2="${w - padR}" y2="${laY}" stroke="${guideColors.cold}" stroke-width="0.6" stroke-dasharray="3 3"/>` +
    `<text x="${w - padR}" y="${(Number(elY) - 2).toFixed(1)}" fill="var(--fg-1)" font-size="7.5" text-anchor="end">El Niño +0.5</text>` +
    `<text x="${w - padR}" y="${(Number(laY) + 8).toFixed(1)}" fill="var(--fg-1)" font-size="7.5" text-anchor="end">La Niña -0.5</text>`;

  // Legend (top-left): a solid swatch for the primary, a dashed swatch for the
  // comparison, each with its current value.
  let legend =
    `<line data-index-series="primary" x1="${padL}" y1="6" x2="${padL + 12}" y2="6" stroke="${INDEX_SERIES_COLORS.primary}" stroke-width="1.6"/>` +
    `<text x="${padL + 16}" y="9" fill="var(--fg-1)" font-size="8">${escapeHtml(primaryLabel)}${primaryHasPreliminary ? '*' : ''} ${signedAnom(last.anom)}</text>`;
  let comparePoly = '';
  let compareDot = '';
  if (cmpLast) {
    const cmpPts = cmp.map((p, i) => `${xOf(i, cmp.length).toFixed(1)},${y(p.anom).toFixed(1)}`).join(' ');
    comparePoly = `<polyline data-index-series="comparison" points="${cmpPts}" fill="none" stroke="${INDEX_SERIES_COLORS.comparison}" stroke-width="1.2" stroke-dasharray="4 2" stroke-linejoin="round"/>`;
    compareDot = `<circle data-index-series="comparison" cx="${xOf(cmp.length - 1, cmp.length).toFixed(1)}" cy="${y(cmpLast.anom).toFixed(1)}" r="2.4" fill="${INDEX_SERIES_COLORS.comparison}"/>`;
    legend +=
      `<line data-index-series="comparison" x1="${padL + 110}" y1="6" x2="${padL + 122}" y2="6" stroke="${INDEX_SERIES_COLORS.comparison}" stroke-width="1.4" stroke-dasharray="4 2"/>` +
      `<text x="${padL + 126}" y="9" fill="var(--fg-1)" font-size="8">${escapeHtml(opts.compare!.label)}${compareHasPreliminary ? '*' : ''} ${signedAnom(cmpLast.anom)}</text>`;
  }
  const preliminaryNote = hasPreliminary
    ? `<text x="${padL}" y="19" fill="var(--fg-2)" font-size="7.5">* Preliminary: plotted value may change.</text>`
    : '';

  const firstLabel = `${pts[0]!.seas} ${pts[0]!.year}`;
  const lastLabel = `${last.seas} ${last.year}`;

  const inner =
    guides +
    legend +
    preliminaryNote +
    comparePoly +
    `<polyline data-index-series="primary" points="${primaryPts}" fill="none" stroke="${INDEX_SERIES_COLORS.primary}" stroke-width="1.4" stroke-linejoin="round"/>` +
    compareDot +
    `<circle data-index-series="primary" cx="${xOf(pts.length - 1, pts.length).toFixed(1)}" cy="${y(last.anom).toFixed(1)}" r="2.8" fill="${INDEX_SERIES_COLORS.primary}"/>` +
    `<text x="${padL}" y="${h - 12}" fill="var(--fg-3)" font-size="7.5">${escapeHtml(firstLabel)}</text>` +
    `<text x="${w - padR}" y="${h - 12}" fill="var(--fg-3)" font-size="7.5" text-anchor="end">${escapeHtml(lastLabel)}</text>` +
    attribution(padL, h - 2, opts.source);

  const accessibleTitle = hasPreliminary
    ? `${opts.title}. Preliminary plotted values may change.`
    : opts.title;
  return `<figure class="ddm-chart-fig">${svgWrap(w, h, accessibleTitle, inner)}</figure>`;
}

// ---------------------------------------------------------------------------
// The level against its baseline (the panel's ocean box, owner 2026-12-03)
// ---------------------------------------------------------------------------

export interface LevelGraphOptions {
  /** Text alternative. */
  readonly title: string;
  /**
   * The colour scale the history is drawn in: classes with their bounds, in
   * any order (the one list `sstScaleClasses` in src/ui/sst-anomaly-legend.ts
   * keeps). The dotted line takes the colour of the class each height falls
   * in, with no blending between classes.
   */
  readonly scale: readonly { readonly low: number; readonly high: number; readonly color: string }[];
  /** The words on the baseline, for example "baseline". */
  readonly baselineLabel: string;
  /** The words beside the newest point, for example "+1.97 °C". The caller words the series' last point. */
  readonly nowLabel: string;
  /** The words under the line's two ends, for example "Sep to Nov 2023" and "Aug to Oct 2026". */
  readonly fromLabel: string;
  readonly toLabel: string;
}

let levelGraphSequence = 0;

/**
 * Render a signed series as its level against a baseline: a thin white
 * horizontal line for the baseline (zero), the history as one dotted line
 * coloured by the scale, and the level now as a marked point joined to the
 * baseline, so how far above or below it stands can be seen at a glance. No
 * thresholds, no minimum and maximum, no source line: the fuller record is
 * one press away. Returns the bare `<svg>` with its accessible title (the
 * caller's own figure and caption go around it), or an empty string for fewer
 * than two points.
 */
export function levelGraphSvg(values: readonly OniPoint[], opts: LevelGraphOptions): string {
  const pts = values.filter((p) => Number.isFinite(p.anom));
  if (pts.length < 2) return '';

  // The box is 280 units wide and is drawn about 250 CSS px wide, so type of
  // 12 units reads as about 11 px. `cap` is the height of a capital letter.
  const label = 12;
  const cap = label * 0.72;
  const w = 280;
  const h = 120;
  const padL = 8;
  const padR = 10;
  // The newest value's label sits above its marker, or below it, at either
  // extreme of the range: the top and bottom margins and the headroom on the
  // range below leave it room there without touching the marker.
  const padTop = 20;
  const padBottom = 32;
  const plotW = w - padL - padR;
  const plotH = h - padTop - padBottom;
  const textEdge = w - padR + 4;

  // A symmetric range, so the baseline sits in the middle and a quiet stretch is not magnified.
  const maxAbs = Math.max(1.5, ...pts.map((p) => Math.abs(p.anom))) * 1.15;
  const x = (i: number): number => padL + (i / (pts.length - 1)) * plotW;
  const y = (v: number): number => padTop + (1 - (v + maxAbs) / (2 * maxAbs)) * plotH;
  const colorAt = (v: number): string =>
    opts.scale.find((cls) => v + 1e-9 >= cls.low && v + 1e-9 < cls.high)?.color ?? 'var(--fg-1)';

  // One gradient down the plot, a hard step at each class bound: the line's
  // colour at a height is the scale's colour for the value drawn there.
  levelGraphSequence += 1;
  const gradientId = `ddm-level-graph-${levelGraphSequence}`;
  const offset = (v: number): string => ((maxAbs - v) / (2 * maxAbs)).toFixed(4);
  const stops = opts.scale
    .filter((cls) => cls.high > -maxAbs && cls.low < maxAbs)
    .sort((a, b) => b.low - a.low)
    .map((cls) => {
      const top = Math.min(cls.high, maxAbs);
      const bottom = Math.max(cls.low, -maxAbs);
      return (
        `<stop offset="${offset(top)}" stop-color="${escapeHtml(cls.color)}"/>` +
        `<stop offset="${offset(bottom)}" stop-color="${escapeHtml(cls.color)}"/>`
      );
    })
    .join('');
  const gradient =
    `<defs><linearGradient id="${gradientId}" gradientUnits="userSpaceOnUse" ` +
    `x1="0" y1="${y(maxAbs).toFixed(1)}" x2="0" y2="${y(-maxAbs).toFixed(1)}">${stops}</linearGradient></defs>`;

  const zeroY = y(0);
  const last = pts[pts.length - 1] as OniPoint;
  const lastX = x(pts.length - 1).toFixed(1);
  const lastY = y(last.anom);
  const nowColor = colorAt(last.anom);
  const line = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.anom).toFixed(1)}`).join(' ');

  // The newest value's label sits on the far side of its marker from the
  // baseline, a gap past the marker's radius and outline, clear of the stem.
  const clear = 3.4 + 0.45 + 3.5;
  const nowLabelY = last.anom >= 0 ? lastY - clear : lastY + clear + cap;

  // The baseline's label sits a gap off the line, where the history is not:
  // it slides along the line from the left, above it and then below it, to
  // the first spot with no point of the history in its way (a point just past
  // either end counts, for the segment that crosses). With no clear spot it
  // stays at the left, above. About 0.58 em a character.
  const labelW = opts.baselineLabel.length * label * 0.58;
  const step = plotW / (pts.length - 1);
  const inWay = (left: number, above: boolean): boolean =>
    pts.some((p, i) => {
      const py = y(p.anom);
      const inBand = above ? py >= zeroY - 6 - cap && py <= zeroY : py >= zeroY && py <= zeroY + 6 + cap;
      return inBand && x(i) >= left - step && x(i) <= left + labelW + step;
    });
  const spots: { readonly left: number; readonly above: boolean }[] = [];
  for (let left = padL; left + labelW <= x(pts.length - 1) - 8; left += 6) {
    spots.push({ left, above: true }, { left, above: false });
  }
  const spot = spots.find((s) => !inWay(s.left, s.above)) ?? { left: padL, above: true };
  const baselineLabelY = spot.above ? zeroY - 5 : zeroY + 5 + cap;

  // The two end labels share the row under the plot and must not meet: when
  // both are long they shrink together (about 0.58 em a character, with room between).
  const endsSize = Math.min(label, (textEdge - padL - 8) / (0.58 * (opts.fromLabel.length + opts.toLabel.length)));

  const inner =
    gradient +
    `<line data-level-graph="baseline" x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${w - padR}" y2="${zeroY.toFixed(1)}" stroke="var(--brief-white, #FFFFFF)" stroke-width="1"/>` +
    `<text x="${spot.left}" y="${baselineLabelY.toFixed(1)}" fill="var(--fg-1)" font-size="${label}">${escapeHtml(opts.baselineLabel)}</text>` +
    `<polyline data-level-graph="history" points="${line}" fill="none" stroke="url(#${gradientId})" stroke-width="2" ` +
    `stroke-dasharray="0.1 4" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<line data-level-graph="now" x1="${lastX}" y1="${zeroY.toFixed(1)}" x2="${lastX}" y2="${lastY.toFixed(1)}" stroke="${escapeHtml(nowColor)}" stroke-width="1.2"/>` +
    `<circle data-level-graph="now" cx="${lastX}" cy="${lastY.toFixed(1)}" r="3.4" fill="${escapeHtml(nowColor)}" stroke="var(--fg-0)" stroke-width="0.9"/>` +
    `<text x="${textEdge}" y="${nowLabelY.toFixed(1)}" fill="var(--fg-0)" font-size="${label}" font-weight="600" text-anchor="end">${escapeHtml(opts.nowLabel)}</text>` +
    `<text x="${padL}" y="${h - 4}" fill="var(--fg-1)" font-size="${endsSize.toFixed(1)}">${escapeHtml(opts.fromLabel)}</text>` +
    `<text x="${textEdge}" y="${h - 4}" fill="var(--fg-1)" font-size="${endsSize.toFixed(1)}" text-anchor="end">${escapeHtml(opts.toLabel)}</text>`;

  return svgWrap(w, h, opts.title, inner);
}

// ---------------------------------------------------------------------------
// CPC outlook diverging bars (below / near / above terciles)
// ---------------------------------------------------------------------------

export interface CpcOutlookInput {
  /** "temperature" or "precipitation". */
  readonly variable: string;
  /** "Above", "Below", "Normal", or the source's "EC" (no favored category). */
  readonly cat: string;
  /** Probability of the favored category (percent). */
  readonly prob: number;
  /** Window label, for example "6-10 day". */
  readonly window: string;
}

/**
 * Build a below/near/above tercile bar from a CPC favored category and its
 * probability. CPC's reading guide supplies the inferred other probabilities:
 * Near stays at 33.33% below the 63.33% breakpoint; above it the opposite
 * stays at 3.33% and Near takes the remainder. Normal splits the remainder
 * evenly. EC retains its existing textual claim without a favored chart.
 * The favored segment uses the exact CPC variable/category/probability color
 * when the source renderer has that row; other segments stay neutral.
 */
export function cpcOutlookBarsSvg(input: CpcOutlookInput): string {
  // The caller already states EC honestly. It has no favored-category chart.
  if (input.cat === 'EC') return '';
  // This guard limits reconstruction, not the issuer's possible probability.
  // Above 96.67, its 3.33 opposite floor would make Near negative; omit only
  // the chart and retain the caller's source claim. The parser has no cap.
  if (!['Above', 'Below', 'Normal'].includes(input.cat) ||
      !Number.isFinite(input.prob) || input.prob < 33 ||
      input.prob > (input.cat === 'Normal' ? 100 : 96.67)) return '';
  // Keep the source probability, including its rounded 33-percent class.
  // CPC erf_info.php (6-10 and 8-14 day), verified 2026-10-07:
  // use the published decimal breakpoint/floor; residual goes to Near.
  const p = input.prob;
  const favored = p;
  const opposite = p >= 63.33 ? 3.33 : 100 - p - 33.33;
  const near = 100 - p - opposite;

  // Service uniqueValue matches cat and prob exactly; no default symbol is supplied.
  // Do not interpolate, round to 33 or borrow a neighboring source class.
  const variable = input.variable.toLowerCase();
  const colors: Readonly<Record<string, string>> | undefined =
    variable === 'temperature' ? CPC_OUTLOOK_TERCILE_COLORS.temperature :
    variable === 'precipitation' ? CPC_OUTLOOK_TERCILE_COLORS.precipitation : undefined;
  const sourceWindow = input.window === '6-10 day' || input.window === '8-14 day';
  const favoredTone = (sourceWindow ? colors?.[`${input.cat},${p}`] : undefined) ?? 'var(--bg-3)';

  let below: number;
  let above: number;
  if (input.cat === 'Above') {
    above = favored;
    below = opposite;
  } else if (input.cat === 'Below') {
    below = favored;
    above = opposite;
  } else {
    // Normal favored: the Near segment carries `favored`, so Below and Above
    // split the remainder evenly and the three terciles sum to 100.
    below = Math.max(0, (100 - favored) / 2);
    above = below;
  }

  const segments: ProbSegment[] = [
    {
      label: 'Below',
      pct: below,
      fill: input.cat === 'Below' ? favoredTone : 'var(--bg-3)',
      ...(input.cat === 'Below' ? { emphasis: true } : {})
    },
    {
      label: 'Near',
      pct: input.cat === 'Normal' ? favored : near,
      fill: input.cat === 'Normal' ? favoredTone : 'var(--bg-3)',
      ...(input.cat === 'Normal' ? { emphasis: true } : {})
    },
    {
      label: 'Above',
      pct: above,
      fill: input.cat === 'Above' ? favoredTone : 'var(--bg-3)',
      ...(input.cat === 'Above' ? { emphasis: true } : {})
    }
  ];

  const favoredPhrase = input.cat === 'Normal' ? 'near-normal favored' : `${input.cat} normal favored`;
  const title = `CPC ${input.window} ${input.variable} outlook: ${favoredPhrase} at ${Math.round(p)} percent`;
  return stackedProbabilityBarsSvg(segments, title, 'NOAA CPC');
}
