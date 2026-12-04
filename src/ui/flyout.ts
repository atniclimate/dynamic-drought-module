/**
 * The shared flyout: a glass surface that opens to the right of the panel,
 * over the map, as wide as the Key drop-down. The location list, the search
 * results and the ocean box's DETAIL all open through this one module.
 *
 * The surface stays where it is in the page and is shown in the browser's top
 * layer (`popover="manual"`). The panel's scroll column carries a fade mask
 * and sits under the map in paint order, so a fixed box inside it would be cut
 * off and painted over; the top layer has neither problem, and every hook that
 * finds the surface through its control keeps working.
 *
 * THE BAND is the room a flyout may use: from just under the Key drop-down
 * (with a small spacer) to the bottom edge of the map, at the Key's own left
 * edge and width.
 *
 * Three ways to place the surface against its control:
 *   - 'shift': a line inside the surface (its middle by default) is held level
 *     with the control; if that would leave the band the surface shifts just
 *     enough to fit, and it scrolls only when it is taller than the band.
 *   - 'hold': the line stays level with the control always; whatever would
 *     leave the band is clipped and reached by scrolling inside the surface.
 *   - 'top': from the top of the band downward, scrolling inside the band.
 *
 * A press outside closes the flyout and is NOT consumed: the press still does
 * what it would have done. Escape closes it. A change of view or of the
 * window's width closes it, as does a collapsed panel, a narrow window, an
 * anchor that leaves the page and an app made inert (a studio opens). A change
 * of height only, a scroll of the panel and a change of the Key measure and
 * place it again. Closed means `display: none`.
 *
 * Off the desktop shell `openFlyout` returns null and the caller keeps its own
 * presentation (the phone's native picker, the inline result list).
 */

import { SIDEBAR_DESKTOP_QUERY } from '../state/url';
import { desktopPanelShowing } from './desktop-shell';

/** The gap between the Key drop-down's bottom edge and the band's top. */
const FLYOUT_SPACER_PX = 8;

const FLYOUT_CLASS = 'ddm-flyout';
/** The Key's seat when it cannot be measured yet (hazard-indicators.css). */
const KEY_FALLBACK = { inset: 12, width: 288, height: 40 } as const;
/**
 * A band shorter than this has no room for even one row (a row is about 28 px
 * and the glass adds 14 px of padding and border), so there is nothing to show
 * and the caller keeps its own presentation. Any taller band is used as it is,
 * however short.
 */
const ONE_ROW_BAND_PX = 44;

interface FlyoutBand {
  readonly left: number;
  readonly width: number;
  readonly top: number;
  readonly bottom: number;
}

/**
 * Why a flyout closed. 'dispose' is the surface's owner handing it back (the
 * search component's own cleanup); the rest are the reader's presses, the
 * shell changing, or another caller taking the screen.
 */
export type FlyoutCloseReason = 'escape' | 'outside' | 'shell' | 'caller' | 'dispose';
export type FlyoutFit = 'shift' | 'hold' | 'top';

export interface FlyoutOptions {
  /** Stays where it is in the DOM; shown in the top layer while open. */
  readonly surface: HTMLElement;
  /** The control the surface is placed against. */
  readonly anchor: HTMLElement;
  readonly fit: FlyoutFit;
  /**
   * The line inside the surface held level with the anchor's middle, in
   * pixels below the surface's top edge with the surface unscrolled. Omitted:
   * the surface's own middle.
   */
  readonly line?: (surface: HTMLElement) => number;
  /** Focus returns here, and a press on it is not "outside". Omitted: the anchor. */
  readonly trigger?: HTMLElement;
  /**
   * True for a surface that is drawn in place when no flyout is open (the
   * search list): closing hands it back without the popover attribute.
   */
  readonly release?: boolean;
  /** Called once, after the surface has closed. */
  readonly onClose?: (reason: FlyoutCloseReason) => void;
}

export interface FlyoutHandle {
  /** Re-measure and place again (the content or the page moved). */
  reposition(): void;
  close(reason?: FlyoutCloseReason): void;
  isOpen(): boolean;
}

interface FlyoutPlacement {
  readonly top: number;
  /** The surface's height limit: its own height when it fits. */
  readonly height: number;
  /** The scroll position that keeps the line level, or 0. */
  readonly scrollTop: number;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), Math.max(low, high));
}

/**
 * The room a flyout may use, or null off the desktop shell (a phone, an
 * embed, a collapsed panel, the phone sheet) or when it has no room for one
 * row.
 */
function measureFlyoutBand(): FlyoutBand | null {
  const mapEl = document.getElementById('map-container');
  if (!mapEl || !desktopPanelShowing()) return null;

  const mapRect = mapEl.getBoundingClientRect();
  const keyRect = document.getElementById('map-key')?.getBoundingClientRect();
  const keyed = keyRect !== undefined && keyRect.width > 0 && keyRect.height > 0;
  const left = keyed ? keyRect.left : mapRect.left + KEY_FALLBACK.inset;
  const width = keyed
    ? keyRect.width
    : Math.min(KEY_FALLBACK.width, mapRect.width - 2 * KEY_FALLBACK.inset);
  const keyBottom = keyed
    ? keyRect.bottom
    : mapRect.top + KEY_FALLBACK.inset + KEY_FALLBACK.height;
  const top = keyBottom + FLYOUT_SPACER_PX;
  const bottom = mapRect.bottom;
  if (width <= 0 || bottom - top < ONE_ROW_BAND_PX) return null;
  return { left, width, top, bottom };
}

/**
 * Where a surface of `natural` height goes in the band. Pure: the three
 * placements are arithmetic on the band, the anchor's middle and the line. In
 * every mode the surface lies inside the band: its height is limited by the
 * room under its top, however little there is.
 */
function placeFlyout(
  band: FlyoutBand,
  natural: number,
  anchorY: number,
  lineY: number,
  fit: FlyoutFit
): FlyoutPlacement {
  const room = band.bottom - band.top;
  if (fit === 'top') {
    return { top: band.top, height: Math.min(natural, room), scrollTop: 0 };
  }
  const level = clamp(anchorY, band.top, band.bottom);
  if (fit === 'shift') {
    if (natural <= room) {
      return {
        top: clamp(level - lineY, band.top, band.bottom - natural),
        height: natural,
        scrollTop: 0
      };
    }
    return {
      top: band.top,
      height: room,
      scrollTop: clamp(lineY - (level - band.top), 0, natural - room)
    };
  }
  // 'hold': the line never leaves the anchor's level. The surface runs from
  // where its top would be to where its bottom would be, cut at the band, and
  // what is cut is reached by scrolling inside it. Where the anchor sits near
  // the band's edge the surface is short, and it stays short.
  const idealTop = level - lineY;
  const top = Math.max(idealTop, band.top);
  const bottom = Math.min(idealTop + natural, band.bottom);
  return {
    top,
    height: Math.max(bottom - top, 0),
    scrollTop: Math.max(0, top - idealTop)
  };
}

/**
 * Whether a flyout would open right now: the desktop shell is showing and the
 * browser can put a surface in the top layer. A control asks this before it
 * takes a press away from its native behaviour.
 */
export function canOpenFlyout(): boolean {
  return (
    typeof HTMLElement !== 'undefined' &&
    typeof HTMLElement.prototype.showPopover === 'function' &&
    measureFlyoutBand() !== null
  );
}

/** The view the shell is in: a change of it closes an open flyout. */
function shellView(app: HTMLElement): string {
  return app.classList.contains('view-brief') ? 'brief' : 'console';
}

let current: FlyoutHandle | null = null;

/** Close whichever flyout is open (a briefing or a studio is taking the screen). */
export function closeOpenFlyout(): void {
  current?.close('caller');
}

/**
 * Whether the surface or its anchor can be used at all: both are in the
 * document and neither sits under an inert ancestor (a studio veils the whole
 * app with `inert`, which no class change announces).
 */
function hostUsable(surface: HTMLElement, anchor: HTMLElement): boolean {
  return surface.isConnected && anchor.isConnected && anchor.closest('[inert]') === null;
}

/**
 * Open `surface` as a flyout. Returns null when the desktop shell is not
 * showing, the browser has no popover support, the surface or its anchor is
 * not usable, or the browser refuses to show the surface; the surface is left
 * as it was then.
 */
export function openFlyout(options: FlyoutOptions): FlyoutHandle | null {
  const { surface, anchor, fit } = options;
  const trigger = options.trigger ?? anchor;
  const app = document.getElementById('app');
  const canShow = (): boolean => hostUsable(surface, anchor) && measureFlyoutBand() !== null;
  if (!app || typeof surface.showPopover !== 'function' || !canShow()) return null;

  current?.close('caller');
  // Closing the one before can move things: ask again, just before showing.
  if (!canShow()) return null;

  const openedIn = shellView(app);
  const openedWidth = window.innerWidth;
  let open = true;
  // The last placement's inputs: the surface's own scroll is left alone
  // until one of them changes, so a person can scroll a long list.
  let placedFor = '';

  surface.setAttribute('popover', 'manual');
  surface.classList.add(FLYOUT_CLASS);
  try {
    if (!surface.matches(':popover-open')) surface.showPopover();
  } catch {
    // The browser refused (a state a popover cannot take): leave the surface as it was.
    restoreSurface();
    return null;
  }

  const reposition = (): void => {
    if (!open) return;
    const band = measureFlyoutBand();
    if (band === null || !hostUsable(surface, anchor)) {
      close('shell');
      return;
    }
    const style = surface.style;
    style.left = `${Math.round(band.left)}px`;
    style.width = `${Math.round(band.width)}px`;

    // The natural height, measured with no limit on it.
    const heldScroll = surface.scrollTop;
    style.height = 'auto';
    style.maxHeight = 'none';
    const natural = surface.offsetHeight;

    const anchorRect = anchor.getBoundingClientRect();
    const anchorY = anchorRect.top + anchorRect.height / 2;
    const lineY = options.line ? options.line(surface) : natural / 2;
    const placed = placeFlyout(band, natural, anchorY, lineY, fit);

    // The limit is the room left under the surface's top, so the surface never
    // runs past the band's bottom, whatever its content does later.
    const top = Math.round(placed.top);
    const room = Math.max(Math.floor(band.bottom) - top, 0);
    style.top = `${top}px`;
    style.maxHeight = `${room}px`;
    style.height =
      placed.height < natural ? `${Math.min(Math.round(placed.height), room)}px` : 'auto';

    const signature = [
      Math.round(natural),
      Math.round(anchorY),
      Math.round(lineY),
      Math.round(band.top),
      Math.round(band.bottom)
    ].join(':');
    if (fit !== 'top' && signature !== placedFor) {
      surface.scrollTop = placed.scrollTop;
    } else {
      surface.scrollTop = heldScroll;
    }
    placedFor = signature;
  };

  const isInside = (target: Node | null): boolean =>
    target !== null && (surface.contains(target) || trigger.contains(target));

  const onPointerDown = (event: Event): void => {
    const target = event.target instanceof Node ? event.target : null;
    if (isInside(target)) return;
    // Not consumed: the press goes on to whatever it landed on.
    close('outside');
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    // The flyout is the topmost thing open, so Escape is its alone.
    event.preventDefault();
    event.stopPropagation();
    close('escape');
  };

  const onScroll = (event: Event): void => {
    // The surface's own scrolling is the reader's; anything else moved the
    // anchor (the panel's column) or the page.
    const target = event.target instanceof Node ? event.target : null;
    if (target !== null && surface.contains(target)) return;
    reposition();
  };

  const onShellChange = (): void => {
    if (!open) return;
    if (shellView(app) !== openedIn) {
      close('shell');
      return;
    }
    // A band that is gone, or a host that left or went inert, closes it there.
    reposition();
  };

  // A new width ends the flyout, as a new view does; a change of height alone
  // only moves the band.
  const onResize = (): void => {
    if (window.innerWidth !== openedWidth) close('shell');
    else reposition();
  };

  const shellObserver = new MutationObserver(onShellChange);
  shellObserver.observe(app, {
    attributes: true,
    attributeFilter: ['class', 'data-sheet-detent']
  });
  // Any ancestor can be made inert; only the attribute is watched.
  shellObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['inert'],
    subtree: true
  });
  const widthQuery = window.matchMedia(SIDEBAR_DESKTOP_QUERY);
  widthQuery.addEventListener('change', onShellChange);
  const sizeObserver =
    typeof ResizeObserver === 'function' ? new ResizeObserver(() => reposition()) : null;
  sizeObserver?.observe(anchor);
  const mapEl = document.getElementById('map-container');
  if (mapEl) sizeObserver?.observe(mapEl);
  const keyEl = document.getElementById('map-key');
  if (keyEl) sizeObserver?.observe(keyEl);

  window.addEventListener('resize', onResize);
  document.addEventListener('scroll', onScroll, true);
  window.addEventListener('ddm:map-key-details-change', reposition);
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);

  /** Take the flyout's inline geometry off the surface, and hand a released surface back. */
  function restoreSurface(): void {
    const style = surface.style;
    for (const property of ['top', 'left', 'width', 'height', 'max-height']) {
      style.removeProperty(property);
    }
    if (options.release) {
      surface.removeAttribute('popover');
      surface.classList.remove(FLYOUT_CLASS);
    }
  }

  function close(reason: FlyoutCloseReason = 'caller'): void {
    if (!open) return;
    open = false;
    if (current === handle) current = null;

    shellObserver.disconnect();
    sizeObserver?.disconnect();
    widthQuery.removeEventListener('change', onShellChange);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('ddm:map-key-details-change', reposition);
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);

    const hadFocus = surface.contains(document.activeElement);
    if (surface.isConnected && surface.matches(':popover-open')) surface.hidePopover();
    restoreSurface();
    // Focus goes back to the control when it was inside the surface, or when
    // Escape dismissed it; a press elsewhere keeps the focus it just made.
    if ((hadFocus || reason === 'escape') && trigger.isConnected) {
      trigger.focus({ preventScroll: true });
    }
    options.onClose?.(reason);
  }

  const handle: FlyoutHandle = {
    reposition,
    close,
    isOpen: () => open
  };
  current = handle;
  reposition();
  // The first placement can find no band or a host that just left: the
  // flyout has closed itself then, and the caller is told it never opened.
  return open ? handle : null;
}
