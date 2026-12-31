import { expect, type Locator, type Page } from '@playwright/test';

/**
 * The pointer target of a control: its drawn box, or the larger coarse-pointer hit area
 * a button or link draws with `::after` (theme.css, DESIGN.md §6).
 */
export async function hitArea(locator: Locator): Promise<{ width: number; height: number }> {
  return locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const after = getComputedStyle(element, '::after');
    const extended = after.content !== 'none' && after.position === 'absolute';
    return {
      width: Math.max(rect.width, extended ? Number.parseFloat(after.width) : 0),
      height: Math.max(rect.height, extended ? Number.parseFloat(after.height) : 0),
    };
  });
}

/**
 * Audits touch targets as a phone sees them: touch emulation turns on the coarse
 * pointer, so the Spectrum touch scale and the 44px button hit area apply (DESIGN.md §6).
 */
export async function withCoarsePointer<T>(page: Page, run: () => Promise<T>): Promise<T> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  try {
    await expect
      .poll(() => page.evaluate(() => matchMedia('(pointer: coarse)').matches))
      .toBe(true);
    return await run();
  } finally {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await cdp.detach();
  }
}
