import { test, expect } from './offline-test';
import { gotoApp, selectRegion, waitForLayerSettled } from './helpers';

for (const width of [1440, 820]) {
  test('D3 opaque sidebar selection and briefing focus use adopted neutral tokens at ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    // A quiet place with an unavailable fire read keeps the neutral face.
    // Allow the default fixture through once we switch to Washington State.
    let fireReadAvailable = false;
    await page.route('**/WFIGS_Interagency_Perimeters_Current/**', (route) => {
      const params = new URLSearchParams(route.request().postData() ?? '');
      return fireReadAvailable || params.get('resultRecordCount') !== '200'
        ? route.fallback()
        : route.fulfill({ status: 503 });
    });
    await gotoApp(page, '?region=south_puget_sound&view=console&layers=none&flow=off');
    const sidebar = page.locator('#sidebar');
    // The Quick views chips are retired (v0.7.7); the Drought mode button is
    // the sidebar's pressed selection control that shares their tokens. With
    // no layers on, no mode is pressed; Space commits Drought at Current.
    // A pressed control wears the inverted ink face (selected inverts), not a plate.
    const chip = sidebar.locator('.shell-cluster-btn[data-cluster="drought"]');
    await expect(chip).toHaveAttribute('aria-pressed', 'false');
    await chip.focus();
    await page.keyboard.press('Space');
    await waitForLayerSettled(page, 'usdm');
    await expect(sidebar.locator('[data-layer-status="usdm"]')).toHaveClass(/\bready\b/);
    await expect(chip).toHaveAttribute('aria-pressed', 'true');
    await expect(chip).toBeFocused();
    await expect(chip).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(chip).toHaveCSS('color', 'rgb(1, 11, 19)');
    await expect(chip).toHaveCSS('border-top-color', 'rgb(255, 255, 255)');
    await expect(chip).toHaveCSS('font-weight', '700');
    await expect(chip).toHaveCSS('outline-color', 'rgb(255, 255, 255)');
    await expect(chip).toHaveCSS('outline-width', '2px');
    await expect(chip).toHaveCSS('outline-offset', '0px');
    const shadow = await chip.evaluate(node => getComputedStyle(node).boxShadow);
    expect(shadow).toContain('rgb(1, 11, 19) 0px 0px 0px 2px inset');
    expect(shadow).not.toContain('2px 0px 0px 0px inset');
    expect(shadow).toContain('rgb(1, 11, 19) 0px 0px 0px 4px');
    await expect(sidebar.locator('input[type="checkbox"][data-layer-key="usdm"]')).toBeChecked();
    await chip.hover();
    await expect(chip).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(chip).toHaveCSS('color', 'rgb(1, 11, 19)');
    const briefing = sidebar.locator('#region-briefing-btn');
    await expect(briefing).toBeVisible();
    await expect(briefing).toHaveAttribute('data-brief-fill', 'plain');
    await expect(briefing).toHaveCSS('background-color', 'rgba(255, 255, 255, 0.08)');
    await expect(briefing).toHaveCSS('border-top-color', 'rgb(255, 255, 255)');
    await briefing.hover();
    await expect(briefing).toHaveCSS('background-color', 'rgb(42, 49, 56)');
    await expect(briefing).toHaveCSS('color', 'rgb(232, 236, 240)');
    await briefing.focus();
    await expect(briefing).toHaveCSS('outline-color', 'rgb(255, 255, 255)');
    await expect(briefing).toHaveCSS('box-shadow', 'rgb(1, 11, 19) 0px 0px 0px 4px');

    // The Washington fixture has a fire, so the brief uses the ladder's pulse face.
    fireReadAvailable = true;
    await selectRegion(page, 'washington_state');
    await expect(briefing).toHaveAttribute('data-brief-fill', 'pulse');
    await expect(briefing).toHaveCSS('background-color', 'rgb(212, 74, 94)');
    await expect(briefing).toHaveCSS('border-top-color', 'rgb(212, 74, 94)');
    await expect(briefing).toHaveCSS('animation-name', 'none');
    await briefing.hover();
    await expect(briefing).toHaveCSS('background-color', 'rgb(212, 74, 94)');
    await expect(briefing).toHaveCSS('filter', 'brightness(1.08)');
    await briefing.focus();
    await page.keyboard.press('Tab');
    await briefing.focus();
    await expect(briefing).toHaveCSS('outline-color', 'rgb(255, 255, 255)');
    await expect(briefing).toHaveCSS('box-shadow', 'rgb(1, 11, 19) 0px 0px 0px 4px');
    await page.keyboard.press('Enter');
    const panel = page.locator('#impact-panel');
    await expect(panel).toBeVisible();
    await panel.locator('.impact-panel-close').click();
    await expect(panel).toBeHidden();
    await expect(briefing).toBeFocused();
  });
}

test('D3 opaque checkbox controls keep neutral accessible edges', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await gotoApp(page, '?region=central_oregon&view=console&layers=none&flow=off');
  const checkbox = page.locator('.layer-toggle:visible input[type="checkbox"]:not(:checked)').first();
  await expect(checkbox).toHaveCSS('border-top-color', 'rgb(138, 148, 166)');
  await expect(checkbox).toHaveCSS('background-color', 'rgb(1, 11, 19)');
  // The real footer sits on S1; T4 is permitted here, unlike S3 hover descendants.
  await expect(page.locator('.sidebar-footer .muted').first()).toHaveCSS('color', 'rgb(138, 148, 166)');
});

test('D3 adopted opaque aliases reach the real sidebar and collapse control', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await gotoApp(page, '?region=central_oregon&view=console&layers=none&flow=off');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(1, 11, 19)');
  await expect(page.locator('body')).toHaveCSS('color', 'rgb(232, 236, 240)');
  await expect(page.locator('#sidebar')).toHaveCSS('background-color', 'rgb(20, 20, 20)');
  const collapse = page.getByRole('button', { name: 'Collapse sidebar', exact: true });
  await expect(collapse).toHaveCSS('color', 'rgb(152, 161, 180)');
  await collapse.hover();
  await expect(collapse).toHaveCSS('background-color', 'rgb(30, 36, 44)');
  await expect(collapse).toHaveCSS('color', 'rgb(232, 236, 240)');
  await collapse.click();
  const expand = page.getByRole('button', { name: 'Expand sidebar', exact: true });
  await expect(expand).toBeVisible();
  await expect(expand).toHaveCSS('background-color', 'rgb(20, 20, 20)');
  await expand.click();
  await expect(collapse).toBeVisible();
  await expect(page.locator('#sidebar')).toHaveCSS('background-color', 'rgb(20, 20, 20)');
});

test('D3 telemetry hover pairs adopted S3 with accessible status ink and control boundary', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await gotoApp(page, '?region=central_oregon&view=console&layers=none&flow=off');
  // Specimen uses the actual sidebar button/classes, exercising the shipped
  // stylesheet. It does not assert a fictional station response.
  await page.evaluate(() => {
    const fixture = document.createElement('section');
    fixture.id = 'telemetry-token-specimen';
    fixture.style.cssText = 'position:fixed;top:100px;right:20px;z-index:99999';
    fixture.innerHTML = '<button class="telemetry-item" type="button">' +
      '<span class="telemetry-meta"><span class="telemetry-name">Fixture</span>' +
      '<span class="telemetry-agency">Fixture</span>' +
      '<span class="telemetry-values loading">loading...</span>' +
      '<span class="telemetry-values unavailable">unavailable</span>' +
      '</span></button>';
    document.body.append(fixture);
  });
  const row = page.locator('#telemetry-token-specimen .telemetry-item');
  await expect(row).toHaveCSS('border-top-color', 'rgb(138, 148, 166)');
  await row.hover();
  await expect(row).toHaveCSS('background-color', 'rgb(42, 49, 56)');
  await expect(row).toHaveCSS('border-top-color', 'rgb(138, 148, 166)');
  for (const state of ['loading', 'unavailable']) {
    await expect(row.locator('.telemetry-values.' + state)).toHaveCSS('color', 'rgb(152, 161, 180)');
    await expect(row.locator('.telemetry-values.' + state)).toHaveCSS('font-style', 'italic');
  }
  const colors = await row.evaluate(node => {
    const style = getComputedStyle(node);
    return {
      background: style.backgroundColor, border: style.borderTopColor,
      inks: [...node.querySelectorAll('.telemetry-name,.telemetry-agency,.telemetry-values')]
        .map(child => getComputedStyle(child).color)
    };
  });
  const luminance = (color: string): number => {
    const channels = color.match(/[0-9.]+/g)!.slice(0, 3).map(Number).map(value => value / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return channels.reduce((sum, channel, i) => sum + channel * [0.2126, 0.7152, 0.0722][i]!, 0);
  };
  const contrast = (a: string, b: string): number => {
    const values = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (values[1]! + 0.05) / (values[0]! + 0.05);
  };
  for (const ink of colors.inks) expect(contrast(ink, colors.background)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(colors.border, colors.background)).toBeGreaterThanOrEqual(3);
});
