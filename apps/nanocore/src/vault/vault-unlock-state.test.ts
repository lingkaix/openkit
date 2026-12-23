// openkit-test-platform: posix
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { FIXTURE_LOCAL_USER_ID } from '../storage/test-support/local-user.js';
import {
  createStorageFixture,
  type StorageFixture,
} from '../storage/test-support/storage-fixture.js';
import { vaultCredentialWriterOf } from '../storage/vault-native-codecs.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { rotateSecret, storeSecret } from '../test-support/vault-files.js';
import { type VaultBackend, vaultSecretMaterialToString } from './vault-backend.js';
import { createEncryptedFileVaultBackend } from './vault-encrypted-file-backend.js';
import type { VaultReferenceRecord } from './vault-references.js';
import {
  advanceVaultReferenceOffMain,
  createVaultReferenceOffMain,
  getVaultReferenceOffMain,
  revokeVaultReferenceOffMain,
} from './vault-storage.js';
import { createVaultUnlockState, vaultStoreDir } from './vault-unlock-state.js';
import { createVaultUseAuditedBackend } from './vault-use-audited-backend.js';

const KEY = Buffer.alloc(32, 9);
const SECRET = 'ghp_FAKE_a572';
const referenceId = testEntityId('vault', 'unlocked');
const metadata = { ownerScope: 'server' } as const;

/* The Vault of a running Core: its key is in Core, its files belong to another thread. */
describe('an unlocked Vault', () => {
  let fixture: StorageFixture;
  let dataRoot: string;
  let now: string;
  let state: ReturnType<typeof createVaultUnlockState>;

  const newState = () =>
    createVaultUnlockState({
      backendKind: 'encrypted-file',
      dataRoot,
      now: () => now,
      rotationGraceMs: 1_000,
    });
  const read = async (vault: VaultBackend, version?: number) =>
    vaultSecretMaterialToString(
      await vault.resolve({ referenceId, ...(version === undefined ? {} : { version }) })
    );
  const secretDir = () => join(vaultStoreDir(dataRoot), 'entries', referenceId);
  const filesOfSecret = () => readdirSync(secretDir());
  /** The change of the metadata that stores a new secret, or its next version. */
  const commitNew = async (id = referenceId): Promise<VaultReferenceRecord> => {
    const { reference } = await createVaultReferenceOffMain(dataRoot, {
      referenceId: id,
      ownerScope: 'server',
      displayName: 'Secret',
      secretKind: 'api-key',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://server/vault/${id}`,
    });
    return reference;
  };
  const commitNext = (reference: VaultReferenceRecord, currentVersion: number) =>
    advanceVaultReferenceOffMain(dataRoot, {
      referenceId,
      currentVersion,
      expectedWriterGeneration: vaultCredentialWriterOf(reference).generation,
    });
  const store = (vault: VaultBackend, id = referenceId) =>
    vault.store({ referenceId: id, material: SECRET, metadata }, () => commitNew(id));
  const rotate = (vault: VaultBackend, reference: VaultReferenceRecord, material: string) =>
    vault.rotate({ reference, material }, (version) => commitNext(reference, version));
  /** What a use of the secret gets: its text, or why there is none. */
  const use = (vault: VaultBackend): Promise<string> =>
    createVaultUseAuditedBackend({
      backend: vault,
      db: { dataRoot },
      ownerScope: 'server',
      resolvingPath: 'provider',
    })
      .resolve({ referenceId })
      .then(vaultSecretMaterialToString, (error: { code: string }) => error.code);

  beforeEach(() => {
    fixture = createStorageFixture([FIXTURE_LOCAL_USER_ID]);
    dataRoot = fixture.dataRoot;
    now = '2026-07-05T01:00:00.000Z';
    state = newState();
  });
  afterEach(async () => {
    state.lock();
    await shutdownFileWorker();
    await fixture.close();
  });

  it('gives and takes secrets until it is locked, also to a caller that kept it', async () => {
    expect(state.backend().health()).toMatchObject({ state: 'locked' });
    const vault = await state.unlock({ masterKey: KEY });
    expect(vault.health()).toMatchObject({ state: 'available' });
    const reference = await store(vault);
    expect(await read(state.backend())).toBe(SECRET);

    // An answer that arrives after the lock is not given.
    const late = vault.resolve({ referenceId });
    state.lock();
    await expect(late).rejects.toMatchObject({ code: 'vault-locked' });
    for (const locked of [vault, state.backend()]) {
      expect(locked.health()).toMatchObject({ state: 'locked' });
      const refusals = [
        locked.resolve({ referenceId }),
        store(locked, testEntityId('vault', 'late')),
        rotate(locked, reference, 'late'),
      ];
      for (const refusal of refusals)
        await expect(refusal).rejects.toMatchObject({ code: 'vault-locked' });
      expect(() => locked.knownSecrets()).toThrow('vault-locked');
    }
    expect(readdirSync(join(vaultStoreDir(dataRoot), 'entries'))).toEqual([referenceId]);
    // Nothing is stored for a change that a locked Vault refuses.
    const known = (id: string) => getVaultReferenceOffMain(dataRoot, metadata, id);
    expect(await known(testEntityId('vault', 'late'))).toBeNull();
    expect(await known(referenceId)).toEqual(reference);
  });

  it('stays as it is when another unlock fails, and says nothing of the key', async () => {
    const vault = await state.unlock({ masterKey: KEY });
    await store(vault);
    const wrong = Buffer.alloc(32, 8);
    const failure = await state.unlock({ masterKey: wrong }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'VaultBackendError' });
    for (const secret of [dataRoot, wrong.toString('base64'), wrong.toString('hex')])
      expect(String(failure)).not.toContain(secret);
    await expect(state.unlock({ masterKey: KEY.subarray(16) })).rejects.toThrow(
      'Vault unlock key must contain exactly 32 bytes.'
    );
    expect(state.backend()).toBe(vault);
    expect(await read(vault)).toBe(SECRET);
  });

  it('stays locked when its first key has a wrong length', async () => {
    await expect(state.unlock({ masterKey: KEY.subarray(16) })).rejects.toThrow(
      'Vault unlock key must contain exactly 32 bytes.'
    );
    expect(state.backend().health()).toMatchObject({ state: 'locked' });
    await expect(read(state.backend())).rejects.toMatchObject({ code: 'vault-locked' });
  });

  it('stays locked when a lock arrives while it is unlocked', async () => {
    const unlocked = state.unlock({ masterKey: KEY });
    state.lock();
    await expect(unlocked).rejects.toMatchObject({ code: 'vault-locked' });
    expect(state.backend().health()).toMatchObject({ state: 'locked' });
  });

  it('refuses an expired version by the time alone, also while its file cannot be destroyed', async () => {
    const vault = await state.unlock({ masterKey: KEY });
    await rotate(vault, await store(vault), 'second');
    expect(await read(vault, 1)).toBe(SECRET);

    now = '2026-07-05T01:10:00.000Z';
    const expectRefusal = () =>
      expect(read(vault, 1)).rejects.toMatchObject({ code: 'version-expired' });
    // A copy of the deployment lets nobody change a file, so the version keeps its file meanwhile.
    await getCoreStorageClient(dataRoot).withoutFileWriters(async () => {
      for (let reading = 0; reading < 3; reading += 1) {
        await expectRefusal();
        expect(await read(vault)).toBe('second');
      }
      expect(filesOfSecret()).toContain('1.enc');
    });
    await vi.waitFor(() => expect(filesOfSecret()).not.toContain('1.enc'));
    await expectRefusal();
    expect(await read(vault)).toBe('second');
  });

  it('gives the new version to a use that comes between the commit and its files', async () => {
    const vault = await state.unlock({ masterKey: KEY });
    const reference = await store(vault);
    let early: Promise<string> | undefined;
    await vault.rotate({ reference, material: 'second' }, async (currentVersion) => {
      const stored = await commitNext(reference, currentVersion);
      early = read(vault, currentVersion);
      return stored;
    });
    expect(await early).toBe('second');
  });

  it('makes one of two changes that expect the same version', async () => {
    const vault = await state.unlock({ masterKey: KEY });
    const reference = await store(vault);
    const changes = await Promise.allSettled(
      ['one', 'two'].map((material) => rotate(vault, reference, material))
    );
    expect(changes.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const [lost] = changes.filter(({ status }) => status === 'rejected') as PromiseRejectedResult[];
    expect(lost?.reason).toMatchObject({ code: 'version-expired' });
    expect([...vault.knownSecrets().values()]).toEqual([{ referenceId, refusal: null }]);
    expect(await read(vault)).toBe(changes[0]!.status === 'fulfilled' ? 'one' : 'two');
  });

  it('knows of each secret by itself whether a use gets it', async () => {
    const vault = await state.unlock({ masterKey: KEY });
    await store(vault);
    const withdrawn = testEntityId('vault', 'withdrawn');
    const damaged = testEntityId('vault', 'damaged');
    await store(vault, withdrawn);
    await store(vault, damaged);
    await revokeVaultReferenceOffMain(dataRoot, { referenceId: withdrawn });
    await vault.erase({ referenceId: withdrawn });
    writeFileSync(join(vaultStoreDir(dataRoot), 'entries', damaged, 'state.json'), '{}');
    await vault.refreshKnownSecrets();
    const refusal = await vault.resolve({ referenceId: damaged }).then(
      () => null,
      (error: { code: string }) => error.code
    );
    expect(refusal).not.toBeNull();
    const known = [...vault.knownSecrets().values()];
    expect(known).toHaveLength(2);
    expect(known).toContainEqual({ referenceId, refusal: null });
    expect(known).toContainEqual({ referenceId: damaged, refusal });
  });

  it.each([0, 5_000])(
    'has a secret whole or not at all when Core stops during its store and waits %i ms',
    async (waitMs) => {
      const vault = await state.unlock({ masterKey: KEY });
      const [stored] = await Promise.allSettled([store(vault), shutdownFileWorker(waitMs)]);
      state.lock();
      const next = await newState().unlock({ masterKey: KEY });
      const isStored =
        stored.status === 'fulfilled' || stored.reason.code === 'vault_unlock_required';
      expect(await use(next)).toBe(isStored ? SECRET : 'reference-not-found');
      expect(existsSync(secretDir())).toBe(isStored);
    }
  );

  type Files = ReturnType<typeof createEncryptedFileVaultBackend>;
  const publishFirst = (files: Files) => {
    storeSecret(files, { referenceId, material: SECRET, metadata });
  };
  const prepareNext = (files: Files, committedVersion: number) => {
    files.prepare({
      referenceId,
      material: committedVersion ? 'second' : SECRET,
      metadata,
      committedVersion,
    });
  };
  it.each<
    [
      name: string,
      files: (files: Files) => void,
      metadata: () => Promise<unknown>,
      used: string,
      left: string[],
    ]
  >([
    [
      'discards a new secret that Core did not store',
      (files) => prepareNext(files, 0),
      async () => {},
      'reference-not-found',
      [],
    ],
    [
      'publishes a new secret that Core stored',
      (files) => prepareNext(files, 0),
      () => commitNew(),
      SECRET,
      ['1.enc', 'state.json'],
    ],
    [
      'discards a next version that Core did not store',
      (files) => {
        publishFirst(files);
        prepareNext(files, 1);
      },
      () => commitNew(),
      SECRET,
      ['1.enc', 'state.json'],
    ],
    [
      'publishes a next version that Core stored',
      (files) => {
        publishFirst(files);
        prepareNext(files, 1);
      },
      async () => commitNext(await commitNew(), 2),
      'second',
      ['2.enc', 'state.json'],
    ],
    [
      'erases a withdrawn secret',
      publishFirst,
      async () => {
        await commitNew();
        await revokeVaultReferenceOffMain(dataRoot, { referenceId });
      },
      'reference-revoked',
      ['state.json'],
    ],
    // Nothing tells how these came to be, so they stay for a person to look at, and nobody uses them.
    [
      'keeps a secret that Core has no reference for',
      publishFirst,
      async () => {},
      'reference-not-found',
      ['1.enc', 'state.json'],
    ],
    [
      'keeps a version that is ahead of Core',
      (files) => {
        publishFirst(files);
        rotateSecret(files, { referenceId, material: 'second' });
      },
      () => commitNew(),
      'version-expired',
      ['2.enc', 'state.json'],
    ],
  ])('%s, when it is unlocked after a crash', async (_name, write, commit, used, left) => {
    const storeDir = vaultStoreDir(dataRoot);
    const masterKey = new Uint8Array(KEY);
    write(createEncryptedFileVaultBackend({ masterKey, storeDir, now: () => now }));
    await commit();
    now = '2026-07-05T01:10:00.000Z';
    for (const running of [state, newState()]) {
      const vault = await running.unlock({ masterKey: KEY });
      expect(await use(vault)).toBe(used);
      await vault.listReferences();
      await vi.waitFor(() =>
        expect(existsSync(secretDir()) ? filesOfSecret().sort() : []).toEqual(left)
      );
      running.lock();
    }
  });
});
