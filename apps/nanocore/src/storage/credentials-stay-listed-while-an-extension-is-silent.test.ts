// openkit-test-platform: posix
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createCredentialOperationImplementations } from '../auth/credential-operations.js';
import type { OperationInvocationContext } from '../operation-contract.js';
import { createOperationEngine } from '../operation-invocation.js';
import { compileServerPolicy } from '../policy/admitted-document.js';
import {
  createStorageFixture,
  type StorageFixture,
  seedFixtureSession,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';

const MEMBER = 'usr_00000000-0000-7000-8000-000000000002';
let as: OperationInvocationContext;
let sessionId: string;
let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([MEMBER]);
  seedFixtureUsers(fixture);
  const { actor } = seedFixtureSession(fixture.dataRoot, MEMBER, 'member');
  sessionId = actor.sessionId;
  as = { kind: 'public', actor };
});
afterEach(() => fixture.close());

// The public path can stop the extension, but it cannot make the extension silent.
it('lists every other credential and says that the program keys are missing (A-IDN-12)', async () => {
  const { dataRoot } = fixture;
  const compiledServerPolicy = compileServerPolicy(null);
  const invoke = createOperationEngine(
    createCredentialOperationImplementations({
      coreDb: { dataRoot },
      mode: 'server',
      extensionKeys: { read: () => new Promise(() => {}), end: async () => {} },
    }),
    {
      dataRoot,
      runtimeConfig: {
        current: () => ({ openKitConfig: {}, workspaceConfigs: [], compiledServerPolicy }) as never,
      },
      readers: {},
    }
  );
  expect(await invoke('credential.list', {}, as)).toMatchObject({
    items: [{ kind: 'auth-session', id: sessionId, status: 'active' }],
    extensionKeysUnavailable: true,
  });
}, 20_000);
