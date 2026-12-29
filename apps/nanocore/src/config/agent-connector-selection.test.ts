// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  applyStandingConfig,
  disposeCores,
  ok,
  readStandingConfig,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';

const fileId = `agents/${WORKER_AGENT}.agent.jsonc`;
const marker = 'openkit.agent-connectors.v1';
const AGENT_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'agent',
  instanceId: WORKER_AGENT,
};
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
    const { core } = await openWorkers(seed);
    const session = seed.team.administrator.session;
    const current = await readStandingConfig(core, session, AGENT_KEY);
    if (!current.currentRevisionId || !current.document) {
      throw new Error(`Expected selected Server Agent configuration for ${WORKER_AGENT}.`);
    }
    if (marked) {
      await applyStandingConfig(
        core,
        session,
        AGENT_KEY,
        {
          ...current.document,
          connectors: ['orders'],
          requiredFeatures: [...(current.document.requiredFeatures ?? []), marker],
        },
        current,
        'Keep the original Server connector choice on the Agent.'
      );
    }
    const read = async () => {
      const shown = await readStandingConfig(core, session, AGENT_KEY);
      expect(shown.document.connectors).toEqual(marked ? ['orders'] : undefined);
      expect((shown.document.requiredFeatures ?? []).includes(marker)).toBe(marked);
    };
    await read();
    const shown = ok(await core.call('runtime.agent-environment-read', { fileId }, session));
    ok(
      await core.call(
        'runtime.agent-environment-update',
        {
          fileId,
          expectedRevision: shown.persistedRevision,
          ...(shown.readSet !== undefined ? { readSet: shown.readSet } : {}),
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
