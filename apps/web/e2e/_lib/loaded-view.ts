import { expect, type Page, type Request } from '@playwright/test';

/** A read of the view. The stream of run outcomes stays open for as long as the app is shown. */
const isRead = (request: Request) =>
  request.resourceType() === 'fetch' && request.headers().accept !== 'text/event-stream';

/**
 * Opens a route and waits until its view is complete: each read has its answer, two frames later the
 * view asked for nothing more, and no loading placeholder is left. The network never goes idle,
 * because the app keeps one stream open.
 */
export async function openLoadedView(page: Page, url: string): Promise<void> {
  const open = new Set<Request>();
  let asked = 0;
  const onRequest = (request: Request) => {
    if (!isRead(request)) return;
    asked += 1;
    open.add(request);
  };
  const onEnd = (request: Request) => open.delete(request);
  page.on('request', onRequest).on('requestfinished', onEnd).on('requestfailed', onEnd);
  try {
    await page.goto(url);
    await expect(page.locator('main').first()).toBeVisible();
    await expect(async () => {
      expect(asked).toBeGreaterThan(0);
      const before = asked;
      expect([...open].map((request) => request.url())).toEqual([]);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          )
      );
      expect(asked).toBe(before);
      await expect(page.getByRole('status', { name: 'Loading' })).toHaveCount(0, { timeout: 100 });
    }).toPass({ timeout: 20_000, intervals: [100] });
  } finally {
    page.off('request', onRequest).off('requestfinished', onEnd).off('requestfailed', onEnd);
  }
}

/** Measure gallery controls only after the specimen and its route have loaded. */
export async function openGallery(page: Page, webUrl: string) {
  await openLoadedView(page, `${webUrl}/settings/appearance/components`);
  await expect(page.getByRole('heading', { level: 3, name: 'Generative UI' })).toBeVisible();
}
