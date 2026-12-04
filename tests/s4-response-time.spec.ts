import { test, expect, continueLocalRoute, type Page } from './offline-test';
import { gotoApp, waitForLayerSettled } from './helpers';
import { isNwsWwaRequestUrl } from './nws-wwa-fixtures';

/**
 * S4c: the desktop Brief place click and the compact temporal adapter (the
 * TimeBarSpec facade).
 *
 * The response case drives the live reservation layer against the synthetic
 * route fixture (gotoApp's boundary stubs): a center click is a real
 * place-bearing hit. Desktop Brief selects the place, and the person opens
 * its briefing through IMPACT BRIEF.
 */

async function clickCenterForReservation(page: Page): Promise<void> {
  const box = await page.locator('#map').boundingBox();
  if (!box) throw new Error('map container has no box');
  const brief = page.locator('#region-briefing-btn');
  await expect(async () => {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(brief).toHaveAccessibleName(/^Impact brief: Synthetic Reservation Fixture\b/, { timeout: 1500 });
  }).toPass({ timeout: 30_000 });
}

async function stubUsdmTimeSurface(page: Page): Promise<void> {
  const body = JSON.stringify({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { DM: 2, MapDate: Date.UTC(2026, 7, 11) },
        geometry: {
          type: 'Polygon',
          coordinates: [[[-125, 42], [-116, 42], [-116, 49], [-125, 49], [-125, 42]]]
        }
      }
    ]
  });
  const fulfill = (route: Parameters<Parameters<Page['route']>[1]>[0]) =>
    route.fulfill({ status: 200, contentType: 'application/geo+json', body });
  await page.route('**/USDM_current/**', fulfill);
  await page.route('**/USDM_archive/**', fulfill);
}

test.describe('S4c desktop Brief place click', () => {
  test('a map place picked during a delayed State search keeps the selection', async ({ page }) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let requested = false;
    await page.route('**/data/us-states.geojson', async (route) => {
      requested = true;
      await held;
      await continueLocalRoute(route);
    });
    // The independent reservation layer can answer while the State bundle is held.
    try {
      await gotoApp(page, '?view=brief&region=washington_state&layers=bia-reservations', { bootIdle: false });
      await waitForLayerSettled(page, 'bia-reservations');
      await page.locator('#brief-search [data-ddm-search]').fill('california');
      await page.locator('#brief-search [data-search-kind="place"][data-search-id="CA"]').click();
      await expect.poll(() => requested).toBe(true);
      await clickCenterForReservation(page);
      const response = page.waitForResponse('**/data/us-states.geojson');
      release();
      await (await response).finished();
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const door = page.locator('#region-briefing-btn');
      await expect(door).toHaveAccessibleName(/^Impact brief: Synthetic Reservation Fixture\b/);
      await expect(page.locator('#impact-panel')).toBeHidden();
      await door.click();
      await expect(page.locator('#impact-panel-title')).toHaveText('Synthetic Reservation Fixture');
    } finally {
      release();
    }
  });

  test('a reissued warning starts unpressed after expiring on the same selected land', async ({ page }) => {
    type MapCamera = { getContainer(): HTMLElement; getCenter(): { lng: number } };
    type WarningMapWindow = Window & { warningMaps?: MapCamera[] };
    await page.addInitScript(() => {
      const maps: MapCamera[] = [];
      (window as WarningMapWindow).warningMaps = maps;
      Object.defineProperty(Object.prototype, '_onWindowOnline', {
        configurable: true,
        set(this: MapCamera, value: unknown) {
          Object.defineProperty(this, '_onWindowOnline', { configurable: true, enumerable: true, writable: true, value });
          maps.push(this);
        }
      });
    });
    const longitude = () => page.evaluate(() => (window as WarningMapWindow).warningMaps
      ?.find((map) => map.getContainer().id === 'map')?.getCenter().lng ?? NaN);
    const now = Date.parse('2026-07-29T12:30:00Z');
    const expires = now + 90_000;
    const reissueExpires = now + 60 * 60_000;
    let reissued = false;
    await page.clock.install({ time: now });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route(isNwsWwaRequestUrl, (route) => route.fulfill({ json: {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: {
          prod_type: 'Extreme Heat Warning', onset: reissued ? expires : now - 60_000,
          ends: reissued ? reissueExpires : expires, expiration: reissued ? reissueExpires : expires, wfo: 'KOTX'
        },
        geometry: {
          type: 'Polygon',
          coordinates: reissued
            ? [[[-126, 45], [-116, 45], [-116, 50], [-126, 50], [-126, 45]]]
            : [[[-125, 45], [-116, 45], [-116, 50], [-125, 50], [-125, 45]]]
        }
      }]
    } }));
    await gotoApp(page, '?region=washington_state&view=brief&layers=bia-reservations');
    await waitForLayerSettled(page, 'bia-reservations');
    await clickCenterForReservation(page);
    const warning = page.locator('#region-indicators .brief-row--heat');
    await expect(warning).toHaveText('Extreme Heat Warning');
    await warning.click();
    await expect(warning).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(longitude).toBeCloseTo(-120.5, 1);
    await page.clock.fastForward(90_001);
    await expect(warning).toHaveCount(0);
    await expect(page.locator('#app')).toHaveAttribute('data-place-selected', '');
    await expect(page.locator('#region-briefing-btn')).toHaveAccessibleName(/^Impact brief: Synthetic Reservation Fixture\b/);

    reissued = true;
    await page.clock.fastForward(5 * 60_000 + 1);
    await expect(warning).toHaveAttribute('aria-pressed', 'false');
    await warning.click();
    await expect(warning).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(longitude).toBeCloseTo(-121, 1);
  });

  test('a new warning appears while a quiet selection stays in view with the map alerts off', async ({ page }) => {
    const now = Date.parse('2026-07-29T12:30:00Z');
    const expires = now + 60 * 60_000;
    let issued = false;
    await page.clock.install({ time: now });
    await page.route(isNwsWwaRequestUrl, (route) => route.fulfill({ json: {
      type: 'FeatureCollection',
      features: issued ? [{
        type: 'Feature',
        properties: { prod_type: 'Extreme Heat Warning', onset: now, ends: expires, expiration: expires, wfo: 'KOTX' },
        geometry: { type: 'Polygon', coordinates: [[[-125, 45], [-116, 45], [-116, 50], [-125, 50], [-125, 45]]] }
      }] : []
    } }));
    const quietResponse = page.waitForResponse((response) => isNwsWwaRequestUrl(new URL(response.url())));
    await gotoApp(page, '?region=washington_state&view=brief&layers=bia-reservations');
    await waitForLayerSettled(page, 'bia-reservations');
    await clickCenterForReservation(page);
    await (await quietResponse).finished();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const warning = page.locator('#region-indicators .brief-row--heat');
    await expect(warning).toHaveCount(0);

    issued = true;
    await page.clock.fastForward(5 * 60_000 + 1);
    await expect(warning).toHaveText('Extreme Heat Warning');
    await expect(page.locator('#region-briefing-btn')).toHaveAccessibleName(/^Impact brief: Synthetic Reservation Fixture\b/);
  });

  test('a place-bearing click in desktop Brief selects the place for its Impact Brief', async ({
    page
  }) => {
    // The reservation layer alone, so the one place under the centre is the
    // synthetic reservation and the briefing's title is known.
    await gotoApp(page, '?region=washington_state&view=brief&layers=bia-reservations');
    await waitForLayerSettled(page, 'bia-reservations');
    await clickCenterForReservation(page);
    await expect(page.locator('#impact-panel')).toBeHidden();
    await expect(page.locator('.maplibregl-popup')).toHaveCount(0);
    await expect(page.locator('#panel-response .coordinated-response')).toHaveCount(0);
    await expect(page.locator('[data-ddm-impact-trigger]')).toHaveCount(0);
    await page.locator('#region-briefing-btn').click();
    await expect(page.locator('#impact-panel-title')).toHaveText('Synthetic Reservation Fixture');
  });
});

test.describe('S4c time-bar desktop seat (DG-080 review finding 4)', () => {
  test('a real temporal owner install keeps the bar seated after the shell panel in Brief and Console', async ({
    page
  }) => {
    await stubUsdmTimeSurface(page);
    await gotoApp(page, '?view=brief&layers=usdm');
    // The USDM surface installs its TimeBarSpec on activation; every
    // install re-runs syncTimeBarHost, which used to reseat the bar
    // directly after #brief-head, above the shell, undoing the static
    // VIEW / MAP CONTEXT / WHEN band order. The date line is Console-only
    // (owner 2026-11-13), so in Brief it is only attached.
    await expect(page.locator('#shell-time[data-has-spec="true"]')).toBeAttached({
      timeout: 45_000
    });
    await expect(page.locator('#shell-panel + #time-bar')).toHaveCount(1);

    // Console: the shell panel and the full bar are BOTH visible there,
    // so the reseat would be a visible order regression, not a masked
    // one. The order must hold after the owner's install too.
    await page.locator('.view-switch [data-view="console"]').click();
    await expect(page.locator('#time-bar')).toBeVisible();
    await expect(page.locator('#shell-time')).toBeVisible();
    await expect(page.locator('#shell-panel + #time-bar')).toHaveCount(1);
  });
});

test.describe('S4c compact/detail temporal adapters', () => {
  test('the compact WHEN row mirrors the installed spec and carries no time door', async ({
    page
  }) => {
    await stubUsdmTimeSurface(page);
    await gotoApp(page, '?view=brief&layers=usdm');
    // The USDM surface installs its TimeBarSpec on activation; the
    // compact row mirrors it through the facade. It sits at the column
    // foot and reads in Console only (owner 2026-11-13): attached in Brief.
    const timeRow = page.locator('#shell-time[data-has-spec="true"]');
    await expect(timeRow).toBeAttached({ timeout: 45_000 });
    await expect(timeRow).toBeHidden();
    await expect(page.locator('.shell-time-headline')).not.toHaveText('');
    await expect(page.locator('.shell-time-headline')).toHaveCSS('font-family', /^"?DDM Heros"?,/);
    await expect(page.locator('.shell-time-headline')).toHaveCSS('font-variant-numeric', /^(?:lining-nums tabular-nums|tabular-nums lining-nums)$/);

    // The full sidebar rail stands down in desktop Brief; the embed date
    // chip contract is untouched.
    await expect(page.locator('#time-bar')).toBeHidden();

    // Console draws the line as the scroll column's very last element.
    await page.locator('.view-switch [data-view="console"]').click();
    await expect(timeRow).toBeVisible();
    await expect(page.locator('.shell-when #shell-time')).toHaveCount(0);
    expect(
      await page.locator('.sidebar-scroll').evaluate((el) => el.lastElementChild?.id)
    ).toBe('shell-time-island');

    // The WHEN row is a read-only date statement: no time door, no popover.
    await expect(page.locator('#shell-time-more')).toHaveCount(0);
    await expect(page.locator('#shell-time-popover')).toHaveCount(0);
  });
});
