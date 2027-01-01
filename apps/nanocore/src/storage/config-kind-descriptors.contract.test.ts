// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { agentKindDescriptor } from '../config/config-kind-descriptors.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import {
  disposeCores,
  fixtureRoot,
  ok,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import { controlStoreFor } from './control-store.js';
import { coreDbPath } from './fs-layout.js';

afterEach(disposeCores);

it('refuses an unknown Gateway authority extension without changing the active revision', async () => {
  const core = await startCore({ dataRoot: await fixtureRoot(), mode: 'local' });
  const key = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  } as const;
  const before = await readStandingConfig(core, {}, key);
  const candidate = {
    key,
    expectedRevisionId: before.currentRevisionId,
    text: JSON.stringify({
      ...before.document,
      extensions: { schemaVersion: 1, smuggledFlag: true },
    }),
    remove: false,
  };
  expect(ok(await core.call('config.validate', candidate))).toMatchObject({ valid: false });
  const requestId = randomUUID();
  const reply = await core.call(
    'config.apply',
    {
      key,
      text: candidate.text,
      remove: candidate.remove,
      requestId,
      expectedReadSet: before.readSet,
      reason: 'Attempt to introduce a new Gateway authority field.',
    },
    {},
    requestId
  );
  expect(reply.status).toBe(400);
  expect((await readStandingConfig(core, {}, key)).currentRevisionId).toBe(
    before.currentRevisionId
  );
}, 60_000);

it('requires recovery for stored Agent connector items without their feature marker', async () => {
  const dataRoot = await fixtureRoot();
  const core = await startCore({ dataRoot, mode: 'local' });
  const key = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'agent',
    instanceId: 'agent_codex_host',
  } as const;
  const before = await readStandingConfig(core, {}, key);
  expect(before.document.connectors).toBeUndefined();
  await core.stop();
  const db = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  try {
    controlStoreFor(db).write((tx) => {
      tx.run(
        `INSERT INTO config_agent_items (
          scope_kind, owner_id, kind, instance_id, revision_id, item_kind, ordinal, item_id, detail_json
        ) VALUES ('server', 'server', 'agent', ?, ?, 'connector', 0, 'orders', NULL)`,
        key.instanceId,
        before.currentRevisionId
      ); // write-time-exception: damage a stopped Core by inserting a connector without its feature marker
      expect(() => readConfigHeadInTx(tx, agentKindDescriptor, key)).toThrow(
        expect.objectContaining({
          code: 'recovery_required',
          message: expect.stringMatching(/without required feature openkit\.agent-connectors\.v1/i),
        })
      );
    });
  } finally {
    db.close();
  }
}, 60_000);

it('emits first-key guidance in config.validate warnings for keyless API-key providers only', async () => {
  const core = await startCore({ dataRoot: await fixtureRoot(), mode: 'local' });
  const apiKeyProviderKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'custom_without_key',
  } as const;
  const apiKeyValidated = ok(
    await core.call('config.validate', {
      key: apiKeyProviderKey,
      expectedRevisionId: null,
      text: JSON.stringify({
        schemaVersion: 2,
        id: 'custom_without_key',
        kind: 'custom',
        displayName: 'Custom Without Key',
        models: ['custom/model'],
        credentialSource: { kind: 'none' },
      }),
      remove: false,
    })
  );
  expect(apiKeyValidated).toMatchObject({
    valid: true,
    warnings: expect.arrayContaining([
      expect.objectContaining({
        path: 'credentialSource',
        key: 'credentialSource',
        message: expect.stringMatching(/Models and providers.*config\.apply|config\.apply/i),
      }),
    ]),
  });

  const localProviderKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'local_without_key',
  } as const;
  const localValidated = ok(
    await core.call('config.validate', {
      key: localProviderKey,
      expectedRevisionId: null,
      text: JSON.stringify({
        schemaVersion: 2,
        id: 'local_without_key',
        kind: 'local',
        displayName: 'Local Without Key',
        models: ['local-chat'],
        credentialSource: { kind: 'none' },
      }),
      remove: false,
    })
  );
  expect(localValidated).toMatchObject({ valid: true, warnings: [] });
}, 60_000);
