/**
 * Framing a place a person has just selected by a click on the map, on the
 * desktop panel: the click selects, the camera frames the place, and the
 * IMPACT BRIEF button in the panel opens the briefing.
 *
 * Kept apart from the row camera (brief-camera.ts) so the map's click route
 * pulls in only what framing a boundary needs.
 */

import type * as maplibregl from 'maplibre-gl';

import type { BoundarySelectionContext } from '../impact/types';
import { briefingCameraPadding } from '../state/deep-link';
import { getPlaceSelection } from '../state/place-selection';
import { geometryBboxAcrossAntimeridian } from '../util/antimeridian';
import { bboxToContinuousBounds } from '../util/bbox';
import { prefersReducedMotion } from '../util/motion';
import { desktopPanelShowing } from './desktop-shell';
import { isImpactPanelShellOpen } from './impact-panel';

/**
 * Frame a place a person has just selected by a click on the map: its whole
 * outline when its public source answers with one. For other boundaries,
 * the piece the click found can serve when the full outline is unavailable.
 * The outline arrives after the click, so the camera moves only if the
 * click still owns it by then: this place is still the selection, the person
 * has not moved the map themselves, no briefing has opened, and the desktop
 * panel is still showing.
 */
export function frameSelectedPlace(map: maplibregl.Map, context: BoundarySelectionContext): void {
  // A camera move the person made (a drag, the wheel, a touch, a key) carries
  // its DOM event; a move the app made does not.
  let takenOver = false;
  const onMoveStart = (event: { originalEvent?: unknown }): void => {
    if (event.originalEvent) takenOver = true;
  };
  map.on('movestart', onMoveStart);

  const fit = (bbox: readonly [number, number, number, number] | null | undefined): void => {
    map.off('movestart', onMoveStart);
    if (!bbox || takenOver) return;
    if (getPlaceSelection()?.context !== context) return;
    if (isImpactPanelShellOpen() || !desktopPanelShowing()) return;
    map.fitBounds(bboxToContinuousBounds(bbox), {
      padding: briefingCameraPadding(false),
      animate: !prefersReducedMotion()
    });
    // The region menu hears that the view left the region, as it does for a city.
    window.dispatchEvent(new Event('ddm:city-view'));
  };
  const fallback = context.kind === 'ecoregion' ? null : (context.serviceBbox ?? context.bbox);
  void import('../state/place-readings').then(({ resolvePlaceOutline }) => resolvePlaceOutline(context)).then(
    (outline) => fit(outline ? geometryBboxAcrossAntimeridian(outline) : fallback),
    () => fit(fallback)
  );
}
