// openkit-test-platform: posix
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { expect, it } from 'vitest';
import { loadRequestServingApis, REQUEST_SERVING_API_MODULES } from './load-request-apis.js';
import { createDefaultPiAiGatewayModels } from './stock-providers.js';

/** Lazy API modules that one registered provider loads on its first model request. */
function lazyApisOf(providerId: string): string[] {
  const path = fileURLToPath(import.meta.resolve(`@earendil-works/pi-ai/providers/${providerId}`));
  return [...readFileSync(path, 'utf8').matchAll(/\/api\/([a-z0-9-]+)\.lazy\.js/g)].map(
    (match) => match[1]!
  );
}

it('loads every request-serving pi-ai API before Core is healthy', async () => {
  await expect(loadRequestServingApis()).resolves.toBeUndefined();
  const registered = [
    ...createDefaultPiAiGatewayModels()
      .getProviders()
      .map((provider) => provider.id),
    openaiCodexProvider().id,
  ];
  const needed = new Set(registered.flatMap(lazyApisOf));
  // A configured Provider that is not a stock family still serves through these two APIs.
  needed.add('openai-completions');
  needed.add('openai-responses');
  expect([...needed].sort()).toEqual(Object.keys(REQUEST_SERVING_API_MODULES).sort());
});
