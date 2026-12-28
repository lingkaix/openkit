// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { openWorkers, seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';
import { parseAgentManifestsFromEntries } from './agents-loader.js';

const fileId = 'agents/codex.agent.jsonc';
const marker = 'openkit.agent-connectors.v1';
let provider: ModelProvider;
let seed: WorkerSeed;
beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 120_000);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it.each([false, true])(
  'A-EVO-17: a native environment edit preserves the original connector choice (marked=%s)',
  async (marked) => {
    const { core } = await openWorkers(seed, async (root) => {
      const path = join(root, 'config', fileId);
      const source = JSON.parse(await readFile(path, 'utf8'));
      if (marked) source.requiredFeatures = [...(source.requiredFeatures ?? []), marker];
      const json = JSON.stringify(source, null, 2).replace(
        /^\{/,
        `{\n  // The author keeps this choice.\n  "connectors": ["orders"],`
      );
      await writeFile(path, json);
    });
    const session = seed.team.administrator.session;
    const read = async () => {
      const content = await readFile(join(core.dataRoot, 'config', fileId), 'utf8');
      expect(content).toContain('// The author keeps this choice.');
      expect(content).toContain('"connectors": ["orders"]');
      expect(content.includes(marker)).toBe(marked);
      const loaded = parseAgentManifestsFromEntries([{ path: fileId, content }]);
      expect(loaded.manifests).toHaveLength(1);
      expect(loaded.manifests[0]?.connectors).toEqual(marked ? ['orders'] : undefined);
      const warnings = loaded.diagnostics.filter((d) => d.message.includes('$.connectors'));
      expect(warnings).toHaveLength(marked ? 0 : 1);
      if (!marked) expect(warnings[0]).toMatchObject({ severity: 'warning', path: fileId });
    };
    await read();
    const shown = ok(await core.call('runtime.agent-environment-read', { fileId }, session));
    ok(
      await core.call(
        'runtime.agent-environment-update',
        {
          fileId,
          expectedRevision: shown.persistedRevision,
          imageDigest: shown.desired.imageDigest,
          defaultsDigest: shown.desired.defaultsDigest,
          environment: { TEAM_STAGE: 'review' },
        },
        session
      )
    );
    await read();
  },
  120_000
);
