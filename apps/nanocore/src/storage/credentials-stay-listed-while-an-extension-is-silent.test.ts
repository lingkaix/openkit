// openkit-test-platform: posix
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createCredentialOperationImplementations } from '../auth/credential-operations.js';
import type { OperationInvocationContext } from '../operation-contract.js';
import { createOperationEngine } from '../operation-invocation.js';
import { compileServerPolicy } from '../policy/admitted-document.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const MEMBER = 'usr_00000000-0000-7000-8000-000000000002';
const SESSION = 'auth_00000000-0000-7000-8000-000000000003';
const as: OperationInvocationContext = {
  kind: 'public',
  actor: { kind: 'session', userId: MEMBER },
};

let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([MEMBER]);
  fixture.core
    .prepare('INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)')
    .run(MEMBER, 'Person', 'member@example.test');
  const now = Date.now();
  fixture.core
    .prepare(
      `INSERT INTO session (id, user_id, token, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(SESSION, MEMBER, 'session-token', now + 3_600_000, now, now);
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
    items: [{ kind: 'auth-session', id: SESSION, status: 'active' }],
    extensionKeysUnavailable: true,
  });
}, 20_000);
