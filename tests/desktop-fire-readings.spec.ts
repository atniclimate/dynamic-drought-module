import { test, expect } from './offline-test';
import { gotoApp } from './helpers';

test('the same desktop selection refreshes fire readings on the clock and on return', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.clock.install();
  let queries = 0;
  let releaseVisibleRead!: () => void;
  const visibleRead = new Promise<void>((resolve) => { releaseVisibleRead = resolve; });
  await page.route('**/WFIGS_Interagency_Perimeters_Current/**', async (route) => {
    const request = route.request();
    const params = new URLSearchParams(request.postData() ?? '');
    if (request.method() !== 'POST' || params.get('resultRecordCount') !== '200') return route.fallback();
    const read = ++queries;
    if (read === 3) await visibleRead;
    await route.fulfill({
      json: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: {
            attr_UniqueFireIdentifier: `perimeter-${read}`,
            attr_IncidentName: ['First Perimeter', 'Second Perimeter', 'Current Perimeter'][read - 1],
            attr_IncidentTypeCategory: 'WF'
          },
          geometry: {
            type: 'Polygon',
            coordinates: [[[-121.5, 44], [-121.4, 44], [-121.4, 44.1], [-121.5, 44.1], [-121.5, 44]]]
          }
        }]
      }
    });
  });

  await gotoApp(page, '?region=central_oregon&view=brief');
  const fires = page.locator('#region-indicators .brief-row--fire');
  await expect(fires).toHaveText('First Perimeter');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(queries).toBe(1);

  await page.clock.fastForward(5 * 60_000);
  await expect(fires).toHaveText('Second Perimeter');
  expect(queries).toBe(2);

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.fastForward(8 * 60 * 60_000);
  expect(queries).toBe(2);

  try {
    await page.evaluate(() => {
      Reflect.deleteProperty(document, 'hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect.poll(() => queries).toBe(3);
    await expect(fires).toHaveCount(0);
  } finally {
    releaseVisibleRead();
  }
  await expect(fires).toHaveText('Current Perimeter');
  expect(queries).toBe(3);
});
