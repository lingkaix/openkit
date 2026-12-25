import { randomUUID } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import { type IsolatedWebStack, ownerCookie } from './servers.js';

/** Calls operations of Core as the signed-in owner of the stack, next to what the page shows. */
export function ownerOperations(stack: IsolatedWebStack) {
  const session = ownerCookie(stack);
  return async (name: string, input: Record<string, unknown>) => {
    const response = await fetch(`${stack.coreUrl}/api/app/operations/${name}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openkit-request-id': randomUUID(),
        ...session,
      },
      body: JSON.stringify(input),
    });
    const text = await response.text();
    expect(response.ok, `${name} HTTP ${response.status}: ${text}`).toBe(true);
    return JSON.parse(text) as Record<string, unknown>;
  };
}

/** A person does not have to scroll sideways to read the page. */
export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 2);
}
