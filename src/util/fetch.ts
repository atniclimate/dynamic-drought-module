/**
 * Cancellable fetch helpers.
 *
 * These are the primitives behind the project's cancellation
 * invariant: every non-trivial network operation must respect a master
 * cancellation signal AND a per-call timeout, and late-arriving responses
 * to superseded operations are dropped rather than rendered.
 *
 * Browser support note. Modern browsers expose `AbortSignal.any()` for
 * composing multiple signals, but WebKit before Safari 17.4 does not.
 * README declares Safari 15.5 as the floor, so the master signal is
 * composed manually with `addEventListener('abort', ...)` and a hand-
 * rolled timer rather than via `AbortSignal.any()`.
 */

/**
 * A request that ran out its own time budget. It is an `AbortError` by name so
 * every caller that already treats a helper abort as transient keeps working,
 * and it is told apart from the caller's cancel by `isFetchTimeout`: a cancel
 * logs nothing, a timeout says the source did not answer in time (B7).
 */
export class FetchTimeoutError extends DOMException {
  constructor(timeoutMs: number) {
    super(`Request exceeded its ${timeoutMs} ms budget.`, 'AbortError');
  }
}

/** True for a budget timeout raised by these helpers, never for a cancel. */
export function isFetchTimeout(err: unknown): boolean {
  return err instanceof FetchTimeoutError;
}

/**
 * One budget timer: aborts `ctrl` when `timeoutMs` passes, and turns the
 * resulting abort into a `FetchTimeoutError` unless the master signal also
 * aborted (that is a cancel and stays an ordinary `AbortError`).
 */
function armBudget(
  ctrl: AbortController,
  masterSignal: AbortSignal | null,
  timeoutMs: number
): { stop: () => void; classify: (err: unknown) => unknown } {
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  return {
    stop: () => clearTimeout(timer),
    classify: (err) =>
      timedOut && !masterSignal?.aborted && err instanceof DOMException && err.name === 'AbortError'
        ? new FetchTimeoutError(timeoutMs)
        : err
  };
}

/**
 * Read the body through an explicit reader so an abort can cancel a stalled
 * stream before consumption finishes.
 */
async function readBodyBytes(
  response: Response,
  signal: AbortSignal,
  maxDecodedBytes?: number
): Promise<ArrayBuffer | null> {
  if (response.body === null) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  const cancelBody = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancelBody);

  try {
    if (signal.aborted) {
      void reader.cancel().catch(() => undefined);
      throw new DOMException('Aborted', 'AbortError');
    }

    while (true) {
      const chunk = await reader.read();
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (chunk.done) break;
      if (maxDecodedBytes !== undefined && byteLength + chunk.value.byteLength > maxDecodedBytes) {
        void reader.cancel().catch(() => undefined);
        throw new RangeError('Response body exceeded decoded byte limit.');
      }
      chunks.push(chunk.value);
      byteLength += chunk.value.byteLength;
    }

    const bytes = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes.buffer;
  } finally {
    signal.removeEventListener('abort', cancelBody);
    reader.releaseLock();
  }
}

export async function fetchJsonWithBudget(
  url: string,
  opts: RequestInit | null,
  masterSignal: AbortSignal | null,
  timeoutMs: number,
  maxDecodedBytes = 8 * 1024 * 1024
): Promise<unknown> {
  const ctrl = new AbortController();
  if (masterSignal && masterSignal.aborted) {
    ctrl.abort();
    throw new DOMException('Aborted', 'AbortError');
  }

  const onMasterAbort = (): void => ctrl.abort();
  if (masterSignal) masterSignal.addEventListener('abort', onMasterAbort);
  const budget = armBudget(ctrl, masterSignal, timeoutMs);

  try {
    const response = await fetch(url, { ...(opts ?? {}), signal: ctrl.signal });
    if (!response.ok) {
      ctrl.abort();
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    const bytes = await readBodyBytes(response, ctrl.signal, maxDecodedBytes);
    return JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array())) as unknown;
  } catch (err) {
    throw budget.classify(err);
  } finally {
    budget.stop();
    if (masterSignal) masterSignal.removeEventListener('abort', onMasterAbort);
  }
}

/**
 * Fetch a response and retain cancellation ownership until its exact body bytes
 * have arrived. Use this when callers need status and headers before parsing.
 *
 * The returned Response carries the original status, statusText and headers
 * over an in-memory body, so `.ok` checks, `.json()`, `.text()` and
 * `.arrayBuffer()` read exactly as they would on the network Response and a
 * caller's error taxonomy (a 404 meaning "no data", a non-OK meaning
 * "error", an AbortError meaning "superseded") is unchanged; only `.url`,
 * `.type` and `.redirected` are not carried, and no caller reads them. An
 * abort of the master signal, or the budget expiring, during the body read
 * cancels the stream and rejects with an AbortError, as a header-time abort
 * always did. A null-body status (101, 204, 205, 304) is reconstructed with a
 * null body because the Response constructor refuses a body there.
 */
export async function fetchBufferedWithBudget(
  url: string,
  opts: RequestInit | null,
  masterSignal: AbortSignal | null,
  timeoutMs: number,
  maxDecodedBytes?: number
): Promise<Response> {
  if (maxDecodedBytes !== undefined && (!Number.isSafeInteger(maxDecodedBytes) || maxDecodedBytes <= 0)) {
    throw new RangeError('Invalid decoded byte limit.');
  }
  const ctrl = new AbortController();
  if (masterSignal?.aborted) {
    ctrl.abort();
    throw new DOMException('Aborted', 'AbortError');
  }
  const onMasterAbort = (): void => ctrl.abort();
  masterSignal?.addEventListener('abort', onMasterAbort);
  const budget = armBudget(ctrl, masterSignal, timeoutMs);
  try {
    const response = await fetch(url, { ...(opts ?? {}), signal: ctrl.signal });
    const body = await readBodyBytes(response, ctrl.signal, maxDecodedBytes);
    if (ctrl.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const nullBodyStatus =
      response.status === 101 ||
      response.status === 204 ||
      response.status === 205 ||
      response.status === 304;
    return new Response(nullBodyStatus ? null : body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    });
  } catch (err) {
    throw budget.classify(err);
  } finally {
    budget.stop();
    masterSignal?.removeEventListener('abort', onMasterAbort);
  }
}

/**
 * Shared-transport key for the bundled US state boundaries (DDM-P14-T06).
 * Several readers across the codebase read `public/data/us-states.geojson`
 * independently (the states layer's own activation, the click-door fallback
 * in `location-identity.ts`, the `select=` deep link, the place catalog's
 * state list, the Place studio's selection and overlap-candidate readers,
 * and the emphasis-target resolver in `display-snapshot.ts`); this key
 * collapses them to one page-lifetime fetch regardless of how many of them
 * run in a session.
 */
export const US_STATES_SHARED_KEY = 'us-states-geojson';

/**
 * Shared-transport key for the bundled ENSO indices snapshot (DDM-P14-T06).
 * The ENSO briefing claims, minimap label and box popup read
 * `public/data/enso-indices.json` through one fetch.
 */
export const ENSO_INDICES_SHARED_KEY = 'enso-indices-json';

interface SharedJsonRequest {
  promise: Promise<unknown>;
  controller: AbortController | null;
  consumers: number;
}

const sharedJsonRequests = new Map<string, SharedJsonRequest>();

/**
 * Which shared transports are in flight right now, and how many entries per
 * key (DR-052 follow-up, the boot-idle seam; DDM-P1-T09 step 2). A fulfilled
 * entry stays in `sharedJsonRequests` for the page lifetime by design, so
 * "the map is empty" can never mean "nothing is pending" after the first
 * success; this set can. It is keyed on the in-flight ENTRY object, not the
 * key string, because `invalidateSharedJsonRequest` plus an immediate
 * re-request can leave two in-flight entries under one key: deleting by
 * string on the first settle would under-count the second. An entry is
 * added when its transport is created and removed exactly once, when its
 * promise settles either way (success, failure, timeout, or an abort from
 * `invalidateSharedJsonRequest`); the removal is a `Map.delete` on the
 * entry's own identity, so a caller that accidentally settled the same entry
 * twice is a no-op the second time rather than an undercount hidden by a
 * clamp.
 */
const pendingSharedTransportEntries = new Map<SharedJsonRequest, string>();
const sharedTransportListeners = new Set<() => void>();

function settleSharedTransport(entry: SharedJsonRequest): void {
  if (!pendingSharedTransportEntries.delete(entry)) return;
  for (const listener of sharedTransportListeners) listener();
}

/** The number of shared JSON transports still in flight. */
export function pendingSharedTransportCount(): number {
  return pendingSharedTransportEntries.size;
}

/**
 * The pending shared transport keys right now, each with the count of
 * in-flight entries under it (normally 1; 2 only in the invalidate-then-
 * re-request window). Read-only: a caller cannot reach the tracker's state
 * through the returned object.
 */
export function pendingSharedTransportKeys(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of pendingSharedTransportEntries.values()) {
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/**
 * Subscribe to shared-transport settlements. Fires once per settlement (a
 * success, a failure, or an abort); read `pendingSharedTransportCount()`
 * inside the listener. Returns an unsubscribe function.
 */
export function onSharedTransportSettled(listener: () => void): () => void {
  sharedTransportListeners.add(listener);
  return () => {
    sharedTransportListeners.delete(listener);
  };
}

/**
 * Explicitly clear a shared entry, including a pending transport. Payload
 * validation failures evict their own entry in the transport.
 */
export function invalidateSharedJsonRequest(key: string): void {
  const request = sharedJsonRequests.get(key);
  if (request === undefined) return;
  sharedJsonRequests.delete(key);
  request.controller?.abort();
}

/**
 * Share one page-lifetime JSON artifact across concurrent consumers. Each
 * caller can cancel its own wait; the transport is cancelled when its final
 * consumer leaves before completion. Failed requests are evicted for retry.
 */
export function fetchSharedJsonWithBudget<T>(
  key: string,
  url: string,
  opts: RequestInit | null,
  signal: AbortSignal,
  timeoutMs: number,
  parse: (value: unknown) => T,
): Promise<T>;
export function fetchSharedJsonWithBudget(
  key: string,
  url: string,
  opts: RequestInit | null,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<unknown>;
export function fetchSharedJsonWithBudget(
  key: string,
  url: string,
  opts: RequestInit | null,
  signal: AbortSignal,
  timeoutMs: number,
  parse?: (value: unknown) => unknown,
): Promise<unknown> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }

  let request = sharedJsonRequests.get(key);
  if (request === undefined) {
    const controller = new AbortController();
    const next: SharedJsonRequest = {
      promise: Promise.resolve(undefined),
      controller,
      consumers: 0,
    };
    pendingSharedTransportEntries.set(next, key);
    // A key has one parser, shared by every consumer. Validate before publishing
    // a success so rejection can only evict the entry that owns this transport.
    next.promise = fetchJsonWithBudget(
      url,
      opts,
      controller.signal,
      timeoutMs,
    ).then(parse).then(
      (value) => {
        next.controller = null;
        settleSharedTransport(next);
        return value;
      },
      (error: unknown) => {
        if (sharedJsonRequests.get(key) === next) {
          sharedJsonRequests.delete(key);
        }
        next.controller = null;
        settleSharedTransport(next);
        throw error;
      },
    );
    sharedJsonRequests.set(key, next);
    request = next;
  }
  request.consumers++;

  return new Promise<unknown>((resolve, reject) => {
    let finished = false;
    const finish = (error: unknown, value?: unknown): void => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', onAbort);
      request.consumers = Math.max(0, request.consumers - 1);
      if (request.consumers === 0 && request.controller !== null) {
        if (sharedJsonRequests.get(key) === request) {
          sharedJsonRequests.delete(key);
        }
        request.controller.abort();
      }
      if (error === null) resolve(value);
      else reject(error);
    };
    const onAbort = (): void =>
      finish(new DOMException('Aborted', 'AbortError'));

    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    else void request.promise.then((value) => finish(null, value), finish);
  });
}

/**
 * Make `child` abort whenever `parent` aborts (DDM-P1-T02, 2026-09-08).
 *
 * The layer controller owns one signal per activation attempt and hands it
 * to the module; the module keeps its own per-fetch controller (the one it
 * also aborts when a new viewport supersedes the request) and links it here,
 * so the controller's abort reaches every fetch the module has in flight
 * without the module exposing a second seam. Composed by hand because
 * `AbortSignal.any()` is missing from the Safari floor.
 *
 * Returns an unlink function; call it when the child's work is over so a
 * long-lived parent does not accumulate listeners across viewport refreshes.
 * A parent that is already aborted aborts the child at once. A `null` parent
 * (a module activated without the seam, as a spec may do) links nothing.
 */
export function linkAbort(child: AbortController, parent: AbortSignal | null): () => void {
  if (!parent) return () => undefined;
  if (parent.aborted) {
    child.abort();
    return () => undefined;
  }
  const onAbort = (): void => child.abort();
  parent.addEventListener('abort', onAbort, { once: true });
  return () => parent.removeEventListener('abort', onAbort);
}

/**
 * Sleep for `ms` milliseconds, but resolve early if the signal aborts.
 * Resolves rather than rejects on abort so callers can re-check
 * `signal.aborted` and bail cleanly without a try/catch wrapper.
 *
 * @param ms     Sleep duration in milliseconds.
 * @param signal Abort signal that short-circuits the sleep, or `null`
 *               to run an uninterruptable timer.
 */
export function sleepUnlessAborted(
  ms: number,
  signal: AbortSignal | null
): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}
