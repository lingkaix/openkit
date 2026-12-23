// openkit-test-platform: posix
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import {
  FileWorkerError,
  fileWorkerVault,
  shutdownFileWorker,
} from '../storage/file-worker-client.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { type VaultBackend, vaultSecretMaterialToString } from './vault-backend.js';
import { createVaultUnlockState, vaultStoreDir } from './vault-unlock-state.js';

vi.mock('../storage/file-worker-client.js', { spy: true });

const KEY = Buffer.alloc(32, 9);
const SECRET = 'ghp_FAKE_a572';
const referenceId = testEntityId('vault', 'unlocked');
const metadata = { ownerScope: 'server' } as const;

/* The Vault of a running Core: its key is in Core, its files belong to another thread. */
describe('an unlocked Vault', () => {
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
  /** What a cut store left: all of the secret, nothing, or a secret that stays closed. */
  const expectWholeOrClosed = async (vault: VaultBackend) => {
    if ((await vault.listReferences()).length > 0) expect(await read(vault)).toBe(SECRET);
    else
      await expect(read(vault)).rejects.toMatchObject({
        code: existsSync(secretDir()) ? 'backend-unavailable' : 'reference-not-found',
      });
  };

  beforeEach(() => {
    dataRoot = mkdtempSync(join(tmpdir(), 'openkit-vault-unlock-'));
    now = '2026-07-05T01:00:00.000Z';
    state = newState();
  });
  afterEach(async () => {
    state.lock();
    await shutdownAllCoreStorageClients();
    rmSync(dataRoot, { recursive: true, force: true });
    vi.mocked(fileWorkerVault).mockReset();
  });

  it('gives and takes secrets until it is locked, also to a caller that kept it', async () => {
    expect(state.backend().health()).toMatchObject({ state: 'locked' });
    const vault = await state.unlock({ masterKey: KEY });
    expect(vault.health()).toMatchObject({ state: 'available' });
    await vault.store({ referenceId, material: SECRET, metadata });
    expect(await read(state.backend())).toBe(SECRET);
    await vault.assertResolutionCurrent({ referenceId, version: 1 });

    // An answer that arrives after the lock is not given.
    const late = vault.resolve({ referenceId });
    state.lock();
    await expect(late).rejects.toMatchObject({ code: 'vault-locked' });
    for (const locked of [vault, state.backend()]) {
      expect(locked.health()).toMatchObject({ state: 'locked' });
      const refusals = [
        locked.resolve({ referenceId }),
        locked.store({ referenceId: testEntityId('vault', 'late'), material: SECRET, metadata }),
        locked.assertResolutionCurrent({ referenceId }),
        locked.assertResolutionCurrent({ referenceId, version: 1 }),
      ];
      for (const refusal of refusals)
        await expect(refusal).rejects.toMatchObject({ code: 'vault-locked' });
      expect(() => locked.knownReferences()).toThrow('vault-locked');
    }
    expect(readdirSync(join(vaultStoreDir(dataRoot), 'entries'))).toEqual([referenceId]);
  });

  it('stays as it is when another unlock fails, and says nothing of the key', async () => {
    const vault = await state.unlock({ masterKey: KEY });
    await vault.store({ referenceId, material: SECRET, metadata });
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
    await vault.store({ referenceId, material: SECRET, metadata });
    await vault.rotate({ referenceId, material: 'second' });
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

  it('makes one of two changes that expect the same version', async () => {
    const vault = await state.unlock({ masterKey: KEY });
    await vault.store({ referenceId, material: SECRET, metadata });
    const changes = await Promise.allSettled(
      ['one', 'two'].map((material) => vault.rotate({ referenceId, material, expectedVersion: 1 }))
    );
    expect(changes.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const [lost] = changes.filter(({ status }) => status === 'rejected') as PromiseRejectedResult[];
    expect(lost?.reason).toMatchObject({ code: 'version-expired' });
    expect(vault.knownReferences()).toMatchObject([{ referenceId, currentVersion: 2 }]);
    expect(await read(vault)).toBe(changes[0]!.status === 'fulfilled' ? 'one' : 'two');
  });

  it('says that nobody knows the end of a change that was cut, and then reads what is there', async () => {
    const vault = await state.unlock({ masterKey: KEY });
    const change = vault.store({ referenceId, material: SECRET, metadata });
    // The thread with the files ends as it does when a stop does not wait any longer.
    await Promise.all([
      expect(change).rejects.toMatchObject({ code: 'recovery_required', status: 409 }),
      shutdownFileWorker(),
    ]);
    const stored = await vault.listReferences();
    expect(vault.knownReferences()).toEqual(stored);
    await expectWholeOrClosed(vault);
    state.lock();
    const next = await newState().unlock({ masterKey: KEY });
    expect(await next.listReferences()).toEqual(stored);
    await expectWholeOrClosed(next);
  });

  it.each([
    ['absent', [], 'reference-not-found'],
    // Its state can be what was lost, so nobody uses it and nobody writes over it.
    ['unfinished', ['1.enc'], 'backend-unavailable'],
    ['stored', ['1.enc', 'state.json'], null],
  ] as const)(
    'shows a secret whose store was cut and that is %s as what it is, also after a start',
    async (_name, left, refusal) => {
      const vault = await state.unlock({ masterKey: KEY });
      const { fileWorkerVault: ask } = await vi.importActual<
        typeof import('../storage/file-worker-client.js')
      >('../storage/file-worker-client.js');
      vi.mocked(fileWorkerVault).mockImplementationOnce(async (step, secrets) => {
        await ask(step, secrets);
        if (left.length === 0) rmSync(secretDir(), { recursive: true });
        else
          for (const file of filesOfSecret())
            if (!(left as readonly string[]).includes(file)) rmSync(join(secretDir(), file));
        throw new FileWorkerError('recovery_required', 'The answer is lost.');
      });
      await expect(vault.store({ referenceId, material: SECRET, metadata })).rejects.toMatchObject({
        code: 'recovery_required',
      });

      state.lock();
      for (const running of [
        await state.unlock({ masterKey: KEY }),
        await newState().unlock({ masterKey: KEY }),
      ]) {
        expect(await running.listReferences()).toHaveLength(refusal ? 0 : 1);
        if (refusal) await expect(read(running)).rejects.toMatchObject({ code: refusal });
        else expect(await read(running)).toBe(SECRET);
        expect(existsSync(secretDir()) ? filesOfSecret().sort() : []).toEqual(left);
      }
    }
  );

  it('finishes a change that runs when Core stops', async () => {
    const vault = await state.unlock({ masterKey: KEY });
    const change = vault.store({ referenceId, material: SECRET, metadata });
    await shutdownFileWorker(5_000);
    await expect(change).resolves.toMatchObject({ currentVersion: 1 });
    expect(existsSync(join(vaultStoreDir(dataRoot), 'entries', referenceId, 'state.json'))).toBe(
      true
    );
  });
});
