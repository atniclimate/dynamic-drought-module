/**
 * One question, asked by everything the desktop panel owns (the flyouts, the
 * IMPACT BRIEF button and its readings, the select-first click): is the
 * desktop panel on screen right now, with its controls in place?
 *
 * True at 721 px and wider with the panel open, in Brief and in Console, once
 * the shell island has seated the location block (readings and IMPACT BRIEF
 * button) in its seat. False on a phone (the sheet is the surface there), in
 * an embed, with the panel collapsed, and before the island has mounted or if
 * it never does: those keep the behaviour they had, so a click never selects
 * a place whose button cannot be reached.
 */

import { SIDEBAR_DESKTOP_QUERY } from '../state/url';

/**
 * Sent on `window` by the shell island after it seats or unseats its
 * controls, so the answer below can be asked again.
 */
export const DESKTOP_SEATS_EVENT = 'ddm:desktop-seats-change';

/**
 * The page conditions for the desktop shell, before asking whether its
 * controls have moved in: 721 px and wider, not an embed, no phone sheet.
 * The shell island seats its controls on exactly this test.
 */
export function desktopShellEligible(): boolean {
  const app = document.getElementById('app');
  if (!app) return false;
  if (!window.matchMedia(SIDEBAR_DESKTOP_QUERY).matches) return false;
  return !app.classList.contains('embed') && !app.hasAttribute('data-sheet-detent');
}

export function desktopPanelShowing(): boolean {
  if (!desktopShellEligible()) return false;
  if (document.getElementById('app')?.classList.contains('sidebar-collapsed')) return false;
  // The seat the shell island moves the location block into (shell.tsx).
  const host = document.getElementById('shell-region-host');
  const region = document.getElementById('panel-region');
  return host !== null && region !== null && host.contains(region);
}

/**
 * Hear when the answer above may have changed (the width crossed the desktop
 * line, the panel collapsed or opened, an embed was left, the shell island
 * seated or unseated its controls). The listener fires only when the answer
 * changes. Returns the function that stops listening.
 */
export function onDesktopPanelChange(listener: () => void): () => void {
  const app = document.getElementById('app');
  const widthQuery = window.matchMedia(SIDEBAR_DESKTOP_QUERY);
  let last = desktopPanelShowing();
  const check = (): void => {
    const next = desktopPanelShowing();
    if (next === last) return;
    last = next;
    listener();
  };
  const observer = app ? new MutationObserver(check) : null;
  if (app) {
    observer?.observe(app, { attributes: true, attributeFilter: ['class', 'data-sheet-detent'] });
  }
  widthQuery.addEventListener('change', check);
  window.addEventListener(DESKTOP_SEATS_EVENT, check);
  return () => {
    observer?.disconnect();
    widthQuery.removeEventListener('change', check);
    window.removeEventListener(DESKTOP_SEATS_EVENT, check);
  };
}
