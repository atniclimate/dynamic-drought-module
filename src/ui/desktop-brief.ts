import type { Map as MapLibreMap } from 'maplibre-gl';
import { briefLadder } from '../config/brief-ladder';
import {
  currentBriefSubject,
  getPlaceReadings,
  onPlaceReadingsChange,
  sameGround
} from '../state/place-readings';
import type { BriefSubject } from '../state/place-readings';
import { escapeHtml } from '../util/escape';
import { initBriefIndicators, mountBriefIndicators } from './brief-indicators';
import { desktopPanelShowing } from './desktop-shell';
import { closeImpactPanel, openAreaImpactPanelFallback } from './impact-panel';
import { wireRegionFlyout } from './region-flyout';

export { buildAreaContext, currentBriefSubject, isAreaContext } from '../state/place-readings';
export { refreshBrief } from './brief-indicators';

export function mountDesktopBrief(map: MapLibreMap, button: HTMLButtonElement, select: HTMLSelectElement): void {
  mountBriefIndicators(button);
  initBriefIndicators(map);
  wireRegionFlyout(select);
}

let areaWindowSubject: BriefSubject | null = null;

export function closeAreaWindow(): void {
  if (areaWindowSubject !== null) closeImpactPanel();
}

export function closeAreaWindowIfMoved(): void {
  if (
    areaWindowSubject !== null &&
    (!desktopPanelShowing() || currentBriefSubject()?.key !== areaWindowSubject.key)
  ) {
    closeImpactPanel();
  }
}

/** Follow the same area readings as the sidebar while its fallback is open. */
export function openAreaWindow(subject: BriefSubject, opener: HTMLElement): void {
  openAreaImpactPanelFallback(subject.label, opener, (body) => {
    areaWindowSubject = subject;
    const paint = (held: ReturnType<typeof getPlaceReadings>): void => {
      const rows = sameGround(held.subject, subject) ? briefLadder(held.readings).rows : [];
      body.innerHTML = [
        "There is no full Impact Briefing for this area. Select a State or a Tribe's land for one.",
        ...rows.map((row) => row.text)
      ]
        .map((line) => `<p class="impact-horizon-note">${escapeHtml(line)}</p>`)
        .join('');
    };
    paint(getPlaceReadings());
    const unsubscribe = onPlaceReadingsChange(paint);
    return () => {
      unsubscribe();
      areaWindowSubject = null;
    };
  });
}
