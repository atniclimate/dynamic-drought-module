/**
 * The camera moves the box of readings makes (owner, 2026-12-03).
 *
 * THE HEAT ROW. A press zooms to the area where the product in the row is in
 * effect and inverts the row; a second press zooms back to the position the
 * map was in before the first, and the row returns to its plain style.
 *
 * A FIRE ROW. A press goes into the 3D view at that fire and inverts the row;
 * a press on the inverted row goes back out to 2D with every fire in the
 * selected place in view. A press on another fire while one is inverted goes
 * straight to that fire. The 3D view belongs to the Wildfire mode, so a press
 * from another mode switches to Wildfire first, as the 3D control itself does.
 * A fire row is inverted only while the 3D view is really on (the scene's own
 * status), never on the preference alone: a window too short for the scene,
 * or a browser that cannot draw it, leaves the row plain with the camera at
 * the fire.
 *
 * One row is inverted at a time. These are ordinary camera moves, and the
 * person's hand on the map takes over from one still in progress: a press, the
 * wheel or a key on the map during the fly-in to a fire ends the wait for the
 * 3D view, so it is not switched on where they let go. A new selection, the
 * desktop panel leaving and another row's press end that wait too.
 *
 * The 3D view is this module's to turn off only when this module turned it on.
 * One the person switched on with the app's own 3D control is left alone, apart
 * from a press on the inverted row, which is the person asking to go back out.
 * None of this is part of the address bar's record of the view beyond what
 * the 3D view already writes there.
 */

import type * as maplibregl from 'maplibre-gl';

import type { ReadingBounds } from '../config/brief-ladder';
import { requestBasemapMode } from '../map/basemap-switcher';
import { CAMERA_FIT_PADDING_PX, readCameraState, restoreCameraState } from '../map/camera-fit';
import type { CameraState } from '../map/camera-fit';
import { loadFire3DController } from '../map/fire3d-chunk';
import { defaultBasemapFor } from '../state/basemap-store';
import { getCommittedSnapshot, getSelectedHazard, requestCluster } from '../state/cluster-service';
import { getFire3DPreference, onFire3DPreferenceChange, setFire3DPreference } from '../state/fire3d-store';
import { bboxToContinuousBounds, unionBboxes } from '../util/bbox';
import { prefersReducedMotion } from '../util/motion';

/** The row drawn inverted, or null. */
export type InvertedRow =
  | { readonly kind: 'heat'; readonly key: string }
  | { readonly kind: 'fire'; readonly key: string }
  | null;

/** A fire is framed with room round it, and never closer than a valley's width. */
const FIRE_FIT_PADDING_PX = 64;
const FIRE_FIT_MAX_ZOOM = 12;

/** The camera from before the heat row's zoom, and the product it was for. */
let heatReturn: { readonly key: string; readonly camera: CameraState; readonly expiresAt: number } | null = null;
/** The fire the 3D view was entered for; drawn inverted only while the scene is on. */
let fireKey: string | null = null;
/** Whether the 3D scene is really on, from the scene's own status. */
let sceneActive = false;
let sceneWatched = false;
/** Whether this module switched the 3D view on (the person's own 3D control is not its to turn off). */
let askedThreeD = false;
let preferenceWatched = false;
/** Ends the wait for a fly-in to land before the 3D view is asked for; null when none is waiting. */
let endWait: (() => void) | null = null;

/** What a person does on the map to take the camera. */
const PERSON_INPUT = ['pointerdown', 'wheel', 'keydown'] as const;

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (err) {
      console.error('[brief-camera] listener threw:', err);
    }
  }
}

export function onInvertedRowChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getInvertedRow(): InvertedRow {
  if (fireKey !== null && sceneActive) return { kind: 'fire', key: fireKey };
  if (heatReturn !== null) return { kind: 'heat', key: heatReturn.key };
  return null;
}

/** A row that leaves the readings loses its saved return position. */
export function reconcileHeatRow(key: string | undefined): void {
  if (heatReturn === null || (heatReturn.key === key && heatReturn.expiresAt > Date.now())) return;
  heatReturn = null;
  emit();
}

function target(bounds: ReadingBounds): [[number, number], [number, number]] {
  const [west, south, east, north] = bboxToContinuousBounds(bounds);
  return [
    [west, south],
    [east, north]
  ];
}

/** Follow the 3D scene's own status once the first fire row is pressed. */
function watchScene(): void {
  if (sceneWatched) return;
  sceneWatched = true;
  loadFire3DController().then(
    (scene) => {
      const read = (): void => {
        const active = scene.getFire3DStatus().state === 'active';
        if (active === sceneActive) return;
        sceneActive = active;
        // The scene ended some other way (its own control, a mode change): no fire row owns it now.
        if (!active) {
          endWait?.();
          fireKey = null;
        }
        emit();
      };
      scene.onFire3DStatusChange(read);
      read();
    },
    () => {
      // The scene's code did not load: rows stay plain, and a later press tries again.
      sceneWatched = false;
    }
  );
}

/** The preference going off, by anyone, ends this module's claim on the 3D view. */
function watchPreference(): void {
  if (preferenceWatched) return;
  preferenceWatched = true;
  onFire3DPreferenceChange(() => {
    if (getFire3DPreference()) return;
    endWait?.();
    askedThreeD = false;
    if (fireKey === null) return;
    fireKey = null;
    emit();
  });
}

/**
 * Run `then` once the camera has landed. The person's hand on the map takes
 * the camera for good: the move they interrupt ends with a `moveend` of its
 * own, which would otherwise read as the landing, so their input (heard before
 * the map hears it) ends the wait instead. `endWait` ends it too.
 */
function afterLanding(map: maplibregl.Map, then: () => void): void {
  endWait?.();
  if (!map.isMoving()) {
    then();
    return;
  }
  const surface = map.getContainer();
  const canvasContainer = map.getCanvasContainer();
  function stop(): void {
    map.off('moveend', landed);
    for (const type of PERSON_INPUT) surface.removeEventListener(type, takeOver, true);
    if (endWait === stop) endWait = null;
  }
  function landed(): void {
    stop();
    then();
  }
  function takeOver(event: Event): void {
    // Keys count only where the map hears them, not in a control or a text box elsewhere.
    if (event.type === 'keydown' && !(event.target instanceof Node && canvasContainer.contains(event.target))) return;
    stop();
  }
  endWait = stop;
  map.on('moveend', landed);
  for (const type of PERSON_INPUT) surface.addEventListener(type, takeOver, { capture: true, passive: true });
}

/**
 * Leave the 3D fire view on a press: the row is plain and the 3D view is
 * switched off, whoever switched it on, because the person is asking to go
 * back out.
 */
function leaveFireView(): void {
  endWait?.();
  fireKey = null;
  askedThreeD = false;
  setFire3DPreference(false);
}

/**
 * A press on the heat row: zoom to where the product is in effect, or back to
 * where the map was.
 */
export function pressHeatRow(
  map: maplibregl.Map,
  row: { readonly key: string; readonly bounds: readonly ReadingBounds[]; readonly expiresAt: number }
): void {
  if (heatReturn !== null && heatReturn.expiresAt <= Date.now()) heatReturn = null;
  if (heatReturn !== null && heatReturn.key === row.key) {
    const { camera } = heatReturn;
    heatReturn = null;
    restoreCameraState(map, camera);
    emit();
    return;
  }
  const union = unionBboxes(row.bounds);
  if (union === null) return;
  // The position to come back to is the one from before the first zoom. It is
  // read before a 3D fire view steps down: that can flatten the map at once.
  const camera = heatReturn?.camera ?? readCameraState(map);
  // One row is inverted at a time: a 3D fire view steps down first.
  if (fireKey !== null) leaveFireView();
  else endWait?.();
  heatReturn = { key: row.key, camera, expiresAt: row.expiresAt };
  map.fitBounds(target(union), {
    padding: CAMERA_FIT_PADDING_PX,
    animate: !prefersReducedMotion(),
    pitch: 0
  });
  emit();
}

/**
 * A press on a fire row: into the 3D view at that fire, or, on the inverted
 * row, back out to 2D with all of the place's fires in view.
 */
export function pressFireRow(
  map: maplibregl.Map,
  row: { readonly key: string; readonly bounds: ReadingBounds },
  allFires: readonly ReadingBounds[]
): void {
  endWait?.();
  watchScene();
  watchPreference();
  const animate = !prefersReducedMotion();

  if (fireKey === row.key && sceneActive) {
    // Back out: the scene ends, and a flat fit takes in every fire in the place.
    leaveFireView();
    const union = unionBboxes(allFires);
    if (union !== null) {
      map.fitBounds(target(union), {
        padding: FIRE_FIT_PADDING_PX,
        maxZoom: FIRE_FIT_MAX_ZOOM,
        animate,
        pitch: 0
      });
    }
    emit();
    return;
  }

  heatReturn = null;
  fireKey = null;
  // The 3D view belongs to Wildfire: from another mode the press switches to
  // it and applies its basemap, as the 3D control does.
  if (getCommittedSnapshot().cluster !== 'wildfire') {
    requestCluster('wildfire');
    requestBasemapMode(map, defaultBasemapFor('wildfire'));
  }
  // The fit keeps the scene's tilt when the scene is already on, so a press on
  // another fire goes straight to it.
  map.fitBounds(target(row.bounds), {
    padding: FIRE_FIT_PADDING_PX,
    maxZoom: FIRE_FIT_MAX_ZOOM,
    animate
  });
  // The scene tilts the camera where it stands, so it is asked for once the
  // fit has landed and cannot be cut short by the tilt. Not asked for if the
  // person took the camera meanwhile, the scene ended, or the mode changed.
  afterLanding(map, () => {
    if (getSelectedHazard() !== 'wildfire') return;
    fireKey = row.key;
    if (!getFire3DPreference()) {
      askedThreeD = true;
      setFire3DPreference(true);
    }
    emit();
  });
  emit();
}

/**
 * The desktop panel left (a narrow width, a collapse): a fly-in still waiting
 * to switch the 3D view on stands down, so the view is not switched on with no
 * row in sight. A 3D view already on stays with its row: collapsing the panel
 * to see more of the fire does not end it, and the row is there on return.
 */
export function standDownBriefCamera(): void {
  endWait?.();
}

/**
 * A new selection: nothing stays inverted, no earlier position is owed, and
 * the 3D view this module switched on is given back even if the scene has not
 * reported itself on yet.
 */
export function resetBriefCamera(): void {
  const had = getInvertedRow() !== null;
  endWait?.();
  heatReturn = null;
  fireKey = null;
  if (askedThreeD) {
    askedThreeD = false;
    setFire3DPreference(false);
  }
  if (had) emit();
}
