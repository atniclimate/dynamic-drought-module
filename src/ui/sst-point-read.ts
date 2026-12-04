/**
 * The ocean temperature class at a clicked spot (owner, 2026-12-03).
 *
 * The map draws the sea surface temperature anomaly raster at part opacity
 * over imagery, so the colour on screen is a blend and never a class colour.
 * This reads the SOURCE tile the frame on screen is drawn from (NASA GIBS,
 * the same provider, product and frame as the layer; open to any origin, no
 * key), takes the one pixel under the click with no canvas
 * (`src/util/png-pixel.ts`), and matches its colour exactly against the
 * scale the key draws (`SST_ANOMALY_SCALE`). The answer is the scale's own
 * colour and the scale's own words for it.
 *
 * Land, sea ice and anything outside the product are transparent in the
 * tile: that is `no-data`, which does not identify the surface. A tile that
 * does not arrive, or a colour outside the scale, is `unreadable`.
 */

import { URLS } from '../config/urls';
import { readPngTile } from '../map/tile-protocol';
import { readPngPixel } from '../util/png-pixel';
import { sstClassForRgb, sstClassWords } from './sst-anomaly-legend';

type SstPointRead =
  | { readonly status: 'ready'; readonly color: string; readonly words: string }
  | { readonly status: 'no-data' }
  | { readonly status: 'unreadable' };

export interface SstPoint {
  readonly lng: number;
  readonly lat: number;
  /** The rendered source tile's canonical level, or null when it cannot be established. */
  readonly tileZoom: number | null;
  /** The dated frame on screen (YYYY-MM-DD), or null while its date is unknown. */
  readonly frame: string | null;
  /** The named Niño 3.4 center is known open water. */
  readonly knownWater?: true;
}

/** Web Mercator's own latitude limit. */
const MAX_LATITUDE = 85.0511;
/** The deadline the layer's own tile proof uses. */
const READ_LIMITS = { timeoutMs: 8_000, maxDecodedBytes: 2_000_000, maxPixels: 512 * 512 } as const;

/**
 * The tile that holds a point at a zoom level, and where in the tile the
 * point falls, as fractions of its width and height. Pure Web Mercator.
 */
function sstTileFor(
  lng: number,
  lat: number,
  z: number
): { readonly z: number; readonly x: number; readonly y: number; readonly fx: number; readonly fy: number } {
  const n = 2 ** z;
  // Wrap the longitude into [-180, 180): a map panned past the antimeridian reports beyond it.
  const wrapped = ((((lng + 180) % 360) + 360) % 360) - 180;
  const clamped = Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, lat));
  const radians = (clamped * Math.PI) / 180;
  const xf = ((wrapped + 180) / 360) * n;
  const yf = ((1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2) * n;
  const x = Math.min(n - 1, Math.max(0, Math.floor(xf)));
  const y = Math.min(n - 1, Math.max(0, Math.floor(yf)));
  return { z, x, y, fx: Math.min(Math.max(xf - x, 0), 1), fy: Math.min(Math.max(yf - y, 0), 1) };
}

/** Read the class of the frame on screen at one point. Never rejects except on abort. */
export async function readSstClassAt(point: SstPoint, signal: AbortSignal): Promise<SstPointRead> {
  if (point.tileZoom === null || point.frame === null) return { status: 'unreadable' };
  const tile = sstTileFor(point.lng, point.lat, point.tileZoom);
  const template = URLS.gibsSstAnomalyWmtsTime.replace('{TIME}', point.frame);
  const url = template
    .replace('{z}', String(tile.z))
    .replace('{y}', String(tile.y))
    .replace('{x}', String(tile.x));
  try {
    const png = await readPngTile(url, signal, READ_LIMITS);
    const px = Math.min(png.width - 1, Math.floor(tile.fx * png.width));
    const py = Math.min(png.height - 1, Math.floor(tile.fy * png.height));
    const pixel = await readPngPixel(png, px, py, signal);
    if (pixel.a === 0) return { status: 'no-data' };
    const cls = sstClassForRgb(pixel.r, pixel.g, pixel.b);
    return cls === null
      ? { status: 'unreadable' }
      : { status: 'ready', color: cls.color, words: sstClassWords(cls) };
  } catch (error) {
    if (signal.aborted) throw error;
    console.warn('[sst-point] the ocean tile could not be read.', error);
    return { status: 'unreadable' };
  }
}
