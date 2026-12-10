/**
 * A report's popup is never under the status bar.
 *
 * The status bar overlays the top of the map, and how far down it reaches depends on things no
 * test controls: font metrics, how many chips wrap, how much height the home-screen tip takes.
 * Any popup near the top of a short map can open beneath it, and then a tap meant for Delete lands
 * on a chip instead — a hunter who cannot withdraw a wrong report leaves it on every map.
 *
 * So rather than hope a viewport happens to produce the overlap, this forces it: the chip rows are
 * pushed down across the Delete button, and the button must still be what a tap there reaches.
 */
import { expect, test } from '@playwright/test';
import {
  createHunt,
  grantPosition,
  joinAs,
  renderedFeatures,
  reportHeardNothing,
  tapReport,
} from './helpers.js';

test('a popup sits above the status chips, so Delete is what a tap on it reaches', async ({
  page,
  context,
}) => {
  await grantPosition(context);
  const code = await createHunt('popup');
  await joinAs(page, code, 'KI7POP');
  await reportHeardNothing(page);
  await expect.poll(async () => (await renderedFeatures(page)).length).toBe(1);
  await tapReport(page);

  const result = await page.getByTestId('retract').evaluate((button) => {
    const bar = document.querySelector<HTMLElement>('[data-testid="status-bar"]')!;
    const box = button.getBoundingClientRect();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    // Inline style through the CSSOM, which the CSP allows where a <style> tag would be refused.
    // The bar element survives refreshes (only its children are rebuilt), so this holds.
    bar.style.setProperty('padding-top', `${box.y - 4}px`, 'important');
    bar.style.setProperty('--md-sys-typescale-label-size', '28px');
    const overlapped = [...bar.querySelectorAll('.chip')].some((chip) => {
      const c = chip.getBoundingClientRect();
      return c.left <= x && x <= c.right && c.top <= y && y <= c.bottom;
    });
    const top = document.elementFromPoint(x, y);
    return { overlapped, reachesButton: top === button || button.contains(top) };
  });

  // Without the overlap this test proves nothing; fail loudly rather than pass vacuously.
  expect(result.overlapped).toBe(true);
  expect(result.reachesButton).toBe(true);
});
