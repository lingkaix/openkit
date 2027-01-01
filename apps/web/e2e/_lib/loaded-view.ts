import { expect, type Locator, type Page, type Request } from '@playwright/test';

/** A read of the view. The stream of run outcomes stays open for as long as the app is shown. */
const isRead = (request: Request) =>
  request.resourceType() === 'fetch' && request.headers().accept !== 'text/event-stream';

/**
 * Opens a route and waits until its view is complete: each read has its answer, two frames later the
 * view asked for nothing more, and the view shows its ready state. The network never goes idle,
 * because the app keeps one stream open.
 */
export async function openLoadedView(page: Page, url: string, ready?: Locator): Promise<void> {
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
      if (ready) await expect(ready).toBeVisible({ timeout: 100 });
      else
        await expect(page.getByRole('status', { name: 'Loading' })).toHaveCount(0, {
          timeout: 100,
        });
    }).toPass({ timeout: 20_000, intervals: [100] });
  } finally {
    page.off('request', onRequest).off('requestfinished', onEnd).off('requestfailed', onEnd);
  }
}

/** The gallery intentionally shows a Loading skeleton in its System states specimen. */
export async function openGallery(page: Page, webUrl: string) {
  await openLoadedView(
    page,
    `${webUrl}/settings/appearance/components`,
    page.getByRole('heading', { level: 3, name: 'Generative UI' })
  );
}
