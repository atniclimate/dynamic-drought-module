/**
 * Read one pixel of a PNG without a canvas.
 *
 * A canvas is the usual way, and it cannot be trusted for an exact colour:
 * some browser profiles alter canvas readback on purpose (fingerprinting
 * resistance), a channel value at a time, so a class colour read through one
 * no longer matches its table. This reads the file itself: the header, the
 * palette, the transparency table and the image data, inflated with the
 * browser's own `DecompressionStream` (as `src/util/cog.ts` inflates raster
 * tiles) and unfiltered row by row down to the row asked for.
 *
 * Scope: 8-bit truecolour (with or without alpha) and palette images of any
 * depth, not interlaced. That covers the tiles this app reads; anything else
 * is refused, never guessed at.
 *
 * The file's size is not taken from the file: the caller passes the width and
 * height its tile reader already checked against its pixel budget
 * (`readPngTile`, src/map/tile-protocol.ts), the header must say the same, and
 * everything allocated here is sized from those numbers.
 */

class PngPixelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PngPixelError';
  }
}

interface PngPixel {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  /** 0 is fully transparent, 255 fully opaque. */
  readonly a: number;
}

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
/** Channels per pixel by PNG colour type: truecolour, palette, truecolour with alpha. */
const CHANNELS: Readonly<Record<number, number>> = { 2: 3, 3: 1, 6: 4 };

function chunkType(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
}

/** Inflate a zlib stream, stopping as soon as `needed` bytes are out. */
async function inflatePrefix(
  parts: readonly Uint8Array<ArrayBuffer>[],
  needed: number,
  signal: AbortSignal
): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') throw new PngPixelError('This browser cannot inflate a PNG.');
  // The parts are views into the file's own buffer; the Blob copies what each view covers.
  const stream = new Blob([...parts]).stream().pipeThrough(new DecompressionStream('deflate'));
  const reader = stream.getReader();
  const out = new Uint8Array(needed);
  let filled = 0;
  try {
    while (filled < needed) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const chunk = await reader.read();
      if (chunk.done) break;
      const take = Math.min(chunk.value.byteLength, needed - filled);
      out.set(chunk.value.subarray(0, take), filled);
      filled += take;
    }
  } catch (error) {
    // A damaged stream surfaces as a TypeError from the browser; say what it means.
    if (error instanceof TypeError) throw new PngPixelError('The PNG image data could not be inflated.');
    throw error;
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  if (filled < needed) throw new PngPixelError('The PNG image data ends before the row asked for.');
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * The colour of the pixel at column `x`, row `y` (both from zero, from the
 * top left) of `png`, whose `width` and `height` the caller has already
 * checked. Rejects with a `PngPixelError` for a file this reader does not take
 * (its header must be the first chunk, once, and agree with that size), and
 * with an `AbortError` when the signal aborts.
 */
export async function readPngPixel(
  png: { readonly data: ArrayBuffer; readonly width: number; readonly height: number },
  x: number,
  y: number,
  signal: AbortSignal
): Promise<PngPixel> {
  const { width, height } = png;
  const bytes = new Uint8Array(png.data);
  if (bytes.length < 33 || !SIGNATURE.every((value, index) => bytes[index] === value)) {
    throw new PngPixelError('Not a PNG.');
  }
  const view = new DataView(png.data);
  let depth = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let alphas: Uint8Array | null = null;
  const data: Uint8Array<ArrayBuffer>[] = [];

  for (let at = 8, first = true; at + 12 <= bytes.length; first = false) {
    const length = view.getUint32(at);
    const type = chunkType(bytes, at + 4);
    const start = at + 8;
    if (start + length + 4 > bytes.length) throw new PngPixelError('A PNG chunk runs past the end of the file.');
    // The header is the first chunk and the only one: a second would restate the size.
    if (first !== (type === 'IHDR')) throw new PngPixelError('The PNG header is missing, late or repeated.');
    if (type === 'IHDR') {
      if (length !== 13) throw new PngPixelError('The PNG header is the wrong length.');
      if (view.getUint32(start) !== width || view.getUint32(start + 4) !== height) {
        throw new PngPixelError('The PNG header disagrees with the size already checked.');
      }
      depth = bytes[start + 8]!;
      colourType = bytes[start + 9]!;
      if (bytes[start + 12] !== 0) throw new PngPixelError('Interlaced PNGs are not read.');
    } else if (type === 'PLTE') {
      palette = bytes.subarray(start, start + length);
    } else if (type === 'tRNS') {
      alphas = bytes.subarray(start, start + length);
    } else if (type === 'IDAT') {
      data.push(bytes.subarray(start, start + length));
    } else if (type === 'IEND') {
      break;
    }
    at = start + length + 4;
  }

  const channels = CHANNELS[colourType];
  const depthOk = colourType === 3 ? [1, 2, 4, 8].includes(depth) : depth === 8;
  if (channels === undefined || !depthOk) throw new PngPixelError('This kind of PNG is not read.');
  if (data.length === 0) throw new PngPixelError('The PNG holds no image.');
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
    throw new PngPixelError('The pixel asked for is outside the image.');
  }
  if (colourType === 3 && palette === null) throw new PngPixelError('A palette PNG without its palette.');

  const rowBytes = Math.ceil((width * channels * depth) / 8);
  // The distance a filter reaches back for "the pixel to the left": whole bytes, at least one.
  const reach = Math.max(1, (channels * depth) >> 3);
  const stride = rowBytes + 1;
  // At most the rows down to `y` of a width and height the caller has budgeted: nothing in the file sizes this.
  const raw = await inflatePrefix(data, stride * (y + 1), signal);

  // Undo each row's filter in place, top to the row asked for: a row leans on the one above it.
  let previous: Uint8Array = new Uint8Array(rowBytes);
  let row: Uint8Array = previous;
  for (let line = 0; line <= y; line += 1) {
    const filter = raw[line * stride]!;
    row = raw.subarray(line * stride + 1, (line + 1) * stride);
    for (let i = 0; i < rowBytes; i += 1) {
      const left = i >= reach ? row[i - reach]! : 0;
      const up = previous[i]!;
      const upLeft = i >= reach ? previous[i - reach]! : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) add = paeth(left, up, upLeft);
      else if (filter !== 0) throw new PngPixelError('The PNG uses a row filter this reader does not know.');
      row[i] = (row[i]! + add) & 0xff;
    }
    previous = row;
  }

  if (colourType === 3) {
    const bit = x * depth;
    const index = depth === 8 ? row[x]! : (row[bit >> 3]! >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
    const entry = index * 3;
    if (!palette || entry + 2 >= palette.length) throw new PngPixelError('The pixel names a colour outside the palette.');
    return {
      r: palette[entry]!,
      g: palette[entry + 1]!,
      b: palette[entry + 2]!,
      a: alphas && index < alphas.length ? alphas[index]! : 255
    };
  }
  const offset = x * channels;
  const r = row[offset]!;
  const g = row[offset + 1]!;
  const b = row[offset + 2]!;
  if (colourType === 6) return { r, g, b, a: row[offset + 3]! };
  // Truecolour can name one colour as transparent (two bytes a channel; the low byte holds an 8-bit value).
  const keyed = alphas !== null && alphas.length >= 6 && alphas[1] === r && alphas[3] === g && alphas[5] === b;
  return { r, g, b, a: keyed ? 0 : 255 };
}
