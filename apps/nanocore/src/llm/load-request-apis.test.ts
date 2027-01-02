// openkit-test-platform: posix
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { afterAll, expect, it } from 'vitest';
import { disposeCores, fixtureRoot, startCore } from '../test-support/core-process.js';
import { createDefaultPiAiGatewayModels } from './stock-providers.js';

/** Lazy API modules that one registered provider loads on its first model request. */
function lazyApisOf(providerId: string): string[] {
  const path = fileURLToPath(import.meta.resolve(`@earendil-works/pi-ai/providers/${providerId}`));
  return [...readFileSync(path, 'utf8').matchAll(/\/api\/([a-z0-9-]+)\.lazy\.js/g)].map(
    (match) => match[1]!
  );
}

afterAll(() => disposeCores());

it('loads every request-serving pi-ai API before Core is healthy', async () => {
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

  const root = await fixtureRoot();
  const loadedLog = join(root, 'loaded-pi-ai-apis.log');
  const hookPath = join(root, 'record-loaded-apis.mjs');
  await writeFile(
    hookPath,
    [
      "import { appendFileSync } from 'node:fs';",
      "import { registerHooks } from 'node:module';",
      'const logPath = process.env.OPENKIT_LOADED_APIS_LOG;',
      'registerHooks({',
      '  load(url, context, nextLoad) {',
      '    const match = /\\/@earendil-works\\/pi-ai\\/dist\\/api\\/([a-z0-9-]+)\\.js$/.exec(url);',
      "    if (match && logPath) appendFileSync(logPath, match[1] + '\\n');",
      '    return nextLoad(url, context);',
      '  },',
      '});',
      '',
    ].join('\n'),
    'utf8'
  );
  await startCore({
    dataRoot: join(root, 'data'),
    env: {
      NODE_OPTIONS: `--import=${pathToFileURL(hookPath).href}`,
      OPENKIT_LOADED_APIS_LOG: loadedLog,
    },
  });
  const loaded = new Set(
    (await readFile(loadedLog, 'utf8').catch(() => ''))
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  );
  expect([...needed].filter((api) => !loaded.has(api)).sort()).toEqual([]);
});
