// openkit-test-platform: posix
import { expect, it } from 'vitest';
import { loadRequestServingApis } from './load-request-apis.js';

it('loads every request-serving pi-ai API before Core is healthy', async () => {
  await expect(loadRequestServingApis()).resolves.toBeUndefined();
});
