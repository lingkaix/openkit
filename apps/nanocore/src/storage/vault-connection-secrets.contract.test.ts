import { randomBytes, randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { disableCanonicalUserOffMain } from '../auth/identity-storage.js';
import {
  type ConnectionSecretEndingNotice,
  createVaultConnectionSecretsPort,
  listOpenConnectionProgramHoldersOffMain,
  type ManagedVaultConnectionSecretsPort,
} from '../vault/connection-secrets.js';
import { findCredentialHolders } from '../vault/credential-holders.js';
import type { ProgramHolderPlace } from '../vault/program-place.js';
import { claimVaultValue } from '../vault/vault-claim.js';
import { setVaultEndingWaitMs } from '../vault/vault-endings.js';
import {
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  getVaultUseRecordOffMain,
  listVaultGrantsOffMain,
  listVaultUseRecordsOffMain,
  revokeVaultReferenceOffMain,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient } from './core-write-entry.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
  seedFixtureSession,
} from './test-support/storage-fixture.js';

const ADMIN_ACTOR = {
  kind: 'user' as const,
  id: 'usr_00000000-0000-7000-8000-000000000001',
};

const SECOND_USER_ID = 'usr_00000000-0000-7000-8000-000000000002';

const PLACE_A: ProgramHolderPlace = {
  kind: 'program',
  bootId: 'boot-container-a',
  pidNamespace: 'pid:[4026531900]',
  initStartTime: '1000',
};

const PLACE_B: ProgramHolderPlace = {
  kind: 'program',
  bootId: 'boot-container-b',
  pidNamespace: 'pid:[4026532100]',
  initStartTime: '10',
};

describe('Vault core-connection secrets port and program-holder endings', () => {
  const fixtures: StorageFixture[] = [];
  const ports: ManagedVaultConnectionSecretsPort[] = [];

  afterEach(async () => {
    while (ports.length > 0) {
      ports.pop()!.dispose();
    }
    while (fixtures.length > 0) {
      await fixtures.pop()!.close();
    }
  });

  async function setup(place: ProgramHolderPlace = PLACE_A) {
    const fixture = createStorageFixture([ADMIN_ACTOR.id, SECOND_USER_ID]);
    fixtures.push(fixture);
    fixture.core
      .prepare(
        `INSERT OR IGNORE INTO users (id, display_name, email, status)
         VALUES (?, 'Ada', 'ada@example.com', 'active')`
      )
      .run(ADMIN_ACTOR.id);
    fixture.core
      .prepare(
        `INSERT OR IGNORE INTO users (id, display_name, email, status)
         VALUES (?, 'Grace', 'grace@example.com', 'active')`
      )
      .run(SECOND_USER_ID);
    const unlock = createVaultUnlockState({ dataRoot: fixture.dataRoot });
    await unlock.unlock({ masterKey: randomBytes(32) });
    let activePlace = place;
    const port = createVaultConnectionSecretsPort({
      dataRoot: fixture.dataRoot,
      vaultBackend: () => unlock.backend(),
      currentProgramPlace: () => activePlace,
    });
    ports.push(port);
    return {
      fixture,
      unlock,
      port,
      setPlace(next: ProgramHolderPlace) {
        activePlace = next;
      },
    };
  }

  it('isolates core-connection grants from Workers, tool servers, other connections, and other paths across server, workspace, and user owners', async () => {
    const { fixture, unlock, port } = await setup();

    const owners = [
      { ownerScope: 'server' as const },
      { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId },
      { ownerScope: 'user' as const, userId: ADMIN_ACTOR.id },
    ];

    for (const owner of owners) {
      const connectionId = `conn_${owner.ownerScope}_1`;
      const stored = await port.storeConnectionSecret({
        owner,
        connectionId,
        displayName: `Mail ${owner.ownerScope}`,
        actor: ADMIN_ACTOR,
        fields: [
          { id: 'botToken', type: 'concealed', value: `bot-val-${owner.ownerScope}` },
          { id: 'smtpPass', type: 'concealed', value: `smtp-val-${owner.ownerScope}` },
        ],
        destinationsByField: {
          botToken: 'https://discord.com:443',
          smtpPass: 'smtp.example.org:465',
        },
      });
      expect(stored.version).toBe(1);
      const tokenGrantId = stored.grantIdsByField.botToken!;

      // Refused to a Worker (runtime-file).
      await expect(
        claimVaultValue({
          dataRoot: fixture.dataRoot,
          backend: unlock.backend(),
          owner,
          referenceId: stored.referenceId,
          resolvingPath: 'grant',
          grantId: tokenGrantId,
          field: 'botToken',
          injectionPath: 'runtime-file',
          destination: 'https://discord.com',
        })
      ).rejects.toMatchObject({ refusalCode: 'grant-inactive' });

      // Refused to a tool server (gateway-only).
      await expect(
        claimVaultValue({
          dataRoot: fixture.dataRoot,
          backend: unlock.backend(),
          owner,
          referenceId: stored.referenceId,
          resolvingPath: 'grant',
          grantId: tokenGrantId,
          field: 'botToken',
          injectionPath: 'gateway-only',
          destination: 'https://discord.com',
        })
      ).rejects.toMatchObject({ refusalCode: 'grant-inactive' });

      // Refused to another connectionId.
      await expect(
        claimVaultValue({
          dataRoot: fixture.dataRoot,
          backend: unlock.backend(),
          owner,
          referenceId: stored.referenceId,
          resolvingPath: 'grant',
          grantId: tokenGrantId,
          field: 'botToken',
          injectionPath: 'core-connection',
          connectionId: 'conn_other',
          destination: 'https://discord.com',
        })
      ).rejects.toMatchObject({ refusalCode: 'connection-mismatch' });

      for (const holder of [{}, { holderKind: 'worker' }] as const) {
        await expect(
          claimVaultValue({
            dataRoot: fixture.dataRoot,
            backend: unlock.backend(),
            owner,
            referenceId: stored.referenceId,
            resolvingPath: 'grant',
            grantId: tokenGrantId,
            field: 'botToken',
            injectionPath: 'core-connection',
            connectionId,
            ...holder,
            destination: 'https://discord.com',
          })
        ).rejects.toMatchObject({ refusalCode: 'holder-mismatch' });
      }

      // Matching registered session succeeds for both fields (origin and host:port), and refuses wrong destination.
      const sessionId = `sess_${owner.ownerScope}_1`;
      port.registerSession({ sessionId, connectionId, owner });

      const badDest = await port.claimConnectionField({
        owner,
        sessionId,
        connectionId,
        field: 'botToken',
        destination: 'https://evil.example.com',
      });
      expect(badDest).toMatchObject({ ok: false, code: 'destination_mismatch' });

      const claimedBot = await port.claimConnectionField({
        owner,
        sessionId,
        connectionId,
        field: 'botToken',
        destination: 'HTTPS://DISCORD.COM',
      });
      expect(claimedBot).toMatchObject({
        ok: true,
        referenceId: stored.referenceId,
        grantId: tokenGrantId,
        value: `bot-val-${owner.ownerScope}`,
      });

      const claimedSmtp = await port.claimConnectionField({
        owner,
        sessionId,
        connectionId,
        field: 'smtpPass',
        destination: 'SMTP.EXAMPLE.ORG:465',
      });
      expect(claimedSmtp).toMatchObject({
        ok: true,
        value: `smtp-val-${owner.ownerScope}`,
      });

      await port.reportConnectionSessionExited({ owner, sessionId, connectionId });
    }

    // A grant for another path (gateway-only) is refused when claimed via core-connection.
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    const gwRefId = allocateEntityId('vault');
    await unlock.backend().storeFields!(
      {
        referenceId: gwRefId,
        declarations: [{ id: 'token', type: 'concealed' }],
        fields: [{ id: 'token', value: 'tool-val-1' }],
        metadata: wsOwner,
      },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: gwRefId,
            displayName: 'Tool API',
            secretKind: 'mcp-credential',
            fields: [{ id: 'token', type: 'concealed' }],
            workersMayHold: false,
            peopleMaySee: false,
            sealed,
          })
        ).reference
    );
    const gwGrantId = allocateEntityId('grant');
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId: gwGrantId,
      vaultReferenceId: gwRefId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
      field: 'token',
      destination: 'https://api.example.com',
    });
    await expect(
      claimVaultValue({
        dataRoot: fixture.dataRoot,
        backend: unlock.backend(),
        owner: wsOwner,
        referenceId: gwRefId,
        resolvingPath: 'grant',
        grantId: gwGrantId,
        field: 'token',
        injectionPath: 'core-connection',
        connectionId: 'conn_hijack',
        destination: 'https://api.example.com',
      })
    ).rejects.toMatchObject({ refusalCode: 'grant-inactive' });
  });

  it('wakes and stops running programs on replacement, withdrawal, vault lock, expiry, owner disable, and workspace closure', async () => {
    const { fixture, unlock, port } = await setup();
    const notices: ConnectionSecretEndingNotice[] = [];
    let endingGate: {
      entered: PromiseWithResolvers<void>;
      release: PromiseWithResolvers<void>;
    } | null = null;
    const events: string[] = [];

    port.onEnding(async (notice) => {
      events.push(`listener-start:${notice.reason}`);
      notices.push(notice);
      if (endingGate) {
        endingGate.entered.resolve();
        await endingGate.release.promise;
      }
      events.push(`listener-done:${notice.reason}`);
    });

    // 1. Replacement wakes and stops running session; new session claims version 2.
    const serverOwner = { ownerScope: 'server' as const };
    const first = await port.storeConnectionSecret({
      owner: serverOwner,
      connectionId: 'conn_chat_1',
      displayName: 'Server Chat Bot',
      actor: ADMIN_ACTOR,
      fields: [{ id: 'token', type: 'concealed', value: 'bot-v1' }],
      destinationsByField: { token: 'https://chat.example.com' },
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    port.registerSession({ sessionId: 'sess_v1', connectionId: 'conn_chat_1', owner: serverOwner });
    const c1 = await port.claimConnectionField({
      owner: serverOwner,
      sessionId: 'sess_v1',
      connectionId: 'conn_chat_1',
      field: 'token',
      destination: 'https://chat.example.com',
    });
    expect(c1).toMatchObject({ ok: true, value: 'bot-v1', expiresAt: '2099-01-01T00:00:00.000Z' });

    endingGate = {
      entered: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    };
    let storeReturned = false;
    const secondPromise = port
      .storeConnectionSecret({
        owner: serverOwner,
        connectionId: 'conn_chat_1',
        displayName: 'Server Chat Bot',
        actor: ADMIN_ACTOR,
        fields: [{ id: 'token', type: 'concealed', value: 'bot-v2' }],
        destinationsByField: { token: 'https://chat.example.com' },
        expiresAt: '2099-01-01T00:00:00.000Z',
      })
      .then((result) => {
        storeReturned = true;
        events.push('store-returned');
        return result;
      });
    await endingGate.entered.promise;
    // Drain storage-worker round-trips (including post-commit server secret refresh) while the ending listener is still blocked; replacement must not return before the listener finishes.
    for (let i = 0; i < 3; i++) {
      await listOpenConnectionProgramHoldersOffMain(fixture.dataRoot, { owner: serverOwner });
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(storeReturned).toBe(false);
    endingGate.release.resolve();
    const second = await secondPromise;
    endingGate = null;
    expect(second.referenceId).toBe(first.referenceId);
    expect(second.version).toBe(2);
    // Ending listener MUST finish BEFORE the replacement returns to the caller!
    const doneIndex = events.indexOf('listener-done:replaced');
    const returnedIndex = events.indexOf('store-returned');
    expect(doneIndex).toBeGreaterThanOrEqual(0);
    expect(returnedIndex).toBeGreaterThan(doneIndex);
    expect(port.isSessionStopped('sess_v1')).toBe(true);
    expect(notices.at(-1)).toMatchObject({
      reason: 'replaced',
      connectionIds: ['conn_chat_1'],
      sessionIds: ['sess_v1'],
      outcomeUnknown: false,
    });

    // Stopped session cannot claim again; once OS reports exit, it leaves live sessions and new session claims version 2.
    expect(
      await port.claimConnectionField({
        owner: serverOwner,
        sessionId: 'sess_v1',
        connectionId: 'conn_chat_1',
        field: 'token',
        destination: 'https://chat.example.com',
      })
    ).toMatchObject({ ok: false, code: 'session_stopped' });
    await port.reportConnectionSessionExited({
      owner: serverOwner,
      sessionId: 'sess_v1',
      connectionId: 'conn_chat_1',
    });

    port.registerSession({ sessionId: 'sess_v2', connectionId: 'conn_chat_1', owner: serverOwner });
    expect(
      await port.claimConnectionField({
        owner: serverOwner,
        sessionId: 'sess_v2',
        connectionId: 'conn_chat_1',
        field: 'token',
        destination: 'https://chat.example.com',
      })
    ).toMatchObject({ ok: true, value: 'bot-v2' });

    // 2. Removal stops sess_v2 and refuses new sessions.
    await port.removeConnectionSecrets({
      owner: serverOwner,
      connectionId: 'conn_chat_1',
      actor: ADMIN_ACTOR,
    });
    expect(port.isSessionStopped('sess_v2')).toBe(true);
    expect(notices.at(-1)).toMatchObject({
      reason: 'connection_removed',
      connectionIds: ['conn_chat_1'],
      sessionIds: ['sess_v2'],
      outcomeUnknown: false,
    });
    port.registerSession({ sessionId: 'sess_v3', connectionId: 'conn_chat_1', owner: serverOwner });
    expect(
      await port.claimConnectionField({
        owner: serverOwner,
        sessionId: 'sess_v3',
        connectionId: 'conn_chat_1',
        field: 'token',
        destination: 'https://chat.example.com',
      })
    ).toMatchObject({ ok: false, code: 'grant_ended' });

    // 3. Expiry: an expired item refuses new claims with secret_expired.
    await port.storeConnectionSecret({
      owner: serverOwner,
      connectionId: 'conn_exp_1',
      displayName: 'Expired Bot',
      actor: ADMIN_ACTOR,
      fields: [{ id: 'token', type: 'concealed', value: 'bot-exp' }],
      destinationsByField: { token: 'https://chat.example.com' },
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    port.registerSession({
      sessionId: 'sess_exp',
      connectionId: 'conn_exp_1',
      owner: serverOwner,
    });
    expect(
      await port.claimConnectionField({
        owner: serverOwner,
        sessionId: 'sess_exp',
        connectionId: 'conn_exp_1',
        field: 'token',
        destination: 'https://chat.example.com',
      })
    ).toMatchObject({ ok: false, code: 'secret_expired' });

    // 4. Disabled User owner stops user connection sessions immediately.
    const userOwner = { ownerScope: 'user' as const, userId: SECOND_USER_ID };
    await port.storeConnectionSecret({
      owner: userOwner,
      connectionId: 'conn_user_mail',
      displayName: 'Personal Mail',
      actor: { kind: 'user', id: SECOND_USER_ID },
      fields: [{ id: 'pass', type: 'concealed', value: 'mail-secret-1' }],
      destinationsByField: { pass: 'imap.example.org:993' },
    });
    port.registerSession({
      sessionId: 'sess_user_1',
      connectionId: 'conn_user_mail',
      owner: userOwner,
    });
    expect(
      await port.claimConnectionField({
        owner: userOwner,
        sessionId: 'sess_user_1',
        connectionId: 'conn_user_mail',
        field: 'pass',
        destination: 'imap.example.org:993',
      })
    ).toMatchObject({ ok: true, value: 'mail-secret-1' });
    await disableCanonicalUserOffMain(fixture.dataRoot, {
      actor: {
        kind: 'local',
        userId: ADMIN_ACTOR.id,
      },
      targetUserId: SECOND_USER_ID,
      requestId: randomUUID(),
      serverMode: false,
    });
    expect(port.isSessionStopped('sess_user_1')).toBe(true);
    expect(notices.at(-1)).toMatchObject({
      reason: 'owner_disabled',
      owner: userOwner,
      sessionIds: ['sess_user_1'],
    });
    port.registerSession({
      sessionId: 'sess_user_2',
      connectionId: 'conn_user_mail',
      owner: userOwner,
    });
    expect(
      await port.claimConnectionField({
        owner: userOwner,
        sessionId: 'sess_user_2',
        connectionId: 'conn_user_mail',
        field: 'pass',
        destination: 'imap.example.org:993',
      })
    ).toMatchObject({ ok: false, code: 'owner_disabled' });

    // 5. Workspace closure stops Workspace connection sessions, and Vault lock stops remaining sessions.
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    await port.storeConnectionSecret({
      owner: wsOwner,
      connectionId: 'conn_ws_1',
      displayName: 'Workspace Bot',
      actor: ADMIN_ACTOR,
      fields: [{ id: 'token', type: 'concealed', value: 'ws-bot-1' }],
      destinationsByField: { token: 'https://bot.example.com' },
    });
    port.registerSession({ sessionId: 'sess_ws_1', connectionId: 'conn_ws_1', owner: wsOwner });
    expect(
      await port.claimConnectionField({
        owner: wsOwner,
        sessionId: 'sess_ws_1',
        connectionId: 'conn_ws_1',
        field: 'token',
        destination: 'https://bot.example.com',
      })
    ).toMatchObject({ ok: true, value: 'ws-bot-1' });

    // Keep a Server session open across Workspace closure.
    await port.storeConnectionSecret({
      owner: serverOwner,
      connectionId: 'conn_lock_1',
      displayName: 'Lock Test Bot',
      actor: ADMIN_ACTOR,
      fields: [{ id: 'token', type: 'concealed', value: 'lock-bot-1' }],
      destinationsByField: { token: 'https://lock.example.com' },
    });
    port.registerSession({
      sessionId: 'sess_lock_1',
      connectionId: 'conn_lock_1',
      owner: serverOwner,
    });
    expect(
      await port.claimConnectionField({
        owner: serverOwner,
        sessionId: 'sess_lock_1',
        connectionId: 'conn_lock_1',
        field: 'token',
        destination: 'https://lock.example.com',
      })
    ).toMatchObject({ ok: true, value: 'lock-bot-1' });

    initializeFixturePolicy(fixture);
    const { dataRoot, workspaceId } = fixture;
    const { caller } = seedFixtureSession(dataRoot, ADMIN_ACTOR.id, 'administrator');
    // Release the fixture handles before the archive closes the Workspace database.
    fixture.workspace.close();
    fixture.core.close();
    const archive = await archiveWorkspaceOffMain(dataRoot, {
      workspaceId,
      caller,
      requestId: randomUUID(),
      modelRole: null,
    });
    expect(archive.state).toBe('archived');
    expect(port.isSessionStopped('sess_ws_1')).toBe(true);
    expect(notices.at(-1)).toMatchObject({
      reason: 'workspace_closed',
      owner: wsOwner,
      sessionIds: ['sess_ws_1'],
    });

    expect(port.isSessionStopped('sess_lock_1')).toBe(false);
    // Vault lock stops active server session synchronously.
    unlock.lock();
    expect(port.isSessionStopped('sess_lock_1')).toBe(true);
    expect(notices.at(-1)).toMatchObject({
      reason: 'vault_locked',
    });
    expect(notices.at(-1)?.sessionIds).toContain('sess_lock_1');
  });

  it('handles start-time ordering with delayed notification, unknown-outcome stop of running and starting sessions, and recovery when withdrawal was not stored', async () => {
    const { fixture, port } = await setup();
    const serverOwner = { ownerScope: 'server' as const };
    const notices: ConnectionSecretEndingNotice[] = [];
    port.onEnding((notice) => {
      notices.push(notice);
    });

    const stored = await port.storeConnectionSecret({
      owner: serverOwner,
      connectionId: 'conn_race_1',
      displayName: 'Race Bot',
      actor: ADMIN_ACTOR,
      fields: [{ id: 'token', type: 'concealed', value: 'race-val-1' }],
      destinationsByField: { token: 'https://race.example.com' },
    });

    // Case 1: value claimed before ending and handed over before stop -> allowed, then named & stopped.
    port.registerSession({
      sessionId: 'sess_running',
      connectionId: 'conn_race_1',
      owner: serverOwner,
    });
    const handed = await port.claimConnectionField({
      owner: serverOwner,
      sessionId: 'sess_running',
      connectionId: 'conn_race_1',
      field: 'token',
      destination: 'https://race.example.com',
    });
    expect(handed).toMatchObject({ ok: true, value: 'race-val-1' });

    // Also register a second session that is STILL STARTING (no claim completed yet).
    port.registerSession({
      sessionId: 'sess_starting',
      connectionId: 'conn_race_1',
      owner: serverOwner,
    });

    // Simulate withdrawal with lost answer AND failed confirmation read -> unknown outcome, NOT committed!
    const client = getCoreStorageClient(fixture.dataRoot);
    const originalWrite = client.write.bind(client);
    const originalRead = client.read.bind(client);
    let intercepted = false;
    client.write = (async (target, op, payload, options) => {
      if (op.op === 'vault.reference.revoke' && !intercepted) {
        intercepted = true;
        throw new ControlStoreWorkerError('commit-unknown', 'unknown');
      }
      return originalWrite(target, op, payload, options);
    }) as typeof client.write;
    client.read = (async (target, op, payload, options) => {
      if (op.op === 'vault.reference.get' && intercepted) {
        throw new ControlStoreWorkerError('unavailable', 'not-committed');
      }
      return originalRead(target, op, payload, options);
    }) as typeof client.read;

    try {
      await expect(
        revokeVaultReferenceOffMain(fixture.dataRoot, {
          owner: serverOwner,
          actor: ADMIN_ACTOR,
          referenceId: stored.referenceId,
        })
      ).rejects.toMatchObject({ code: 'commit-unknown', commit: 'unknown' });
    } finally {
      client.write = originalWrite;
      client.read = originalRead;
    }

    // Both the running session AND the starting session MUST be stopped with outcomeUnknown: true!
    expect(port.isSessionStopped('sess_running')).toBe(true);
    expect(port.isSessionStopped('sess_starting')).toBe(true);
    const unknownNotice = notices.at(-1);
    expect(unknownNotice).toMatchObject({
      reason: 'outcome_unknown',
      outcomeUnknown: true,
    });
    expect(unknownNotice?.sessionIds).toContain('sess_running');
    expect(unknownNotice?.sessionIds).toContain('sess_starting');

    // Neither stopped session gets a secret afterwards.
    expect(
      await port.claimConnectionField({
        owner: serverOwner,
        sessionId: 'sess_starting',
        connectionId: 'conn_race_1',
        field: 'token',
        destination: 'https://race.example.com',
      })
    ).toMatchObject({ ok: false, code: 'session_stopped' });

    // Running session's use record is STILL open (not prematurely reported ended before OS exit!).
    const openBeforeExit = await listOpenConnectionProgramHoldersOffMain(fixture.dataRoot, {
      owner: serverOwner,
      referenceId: stored.referenceId,
    });
    expect(openBeforeExit).toHaveLength(1);
    expect(openBeforeExit[0]).toMatchObject({
      connectionId: 'conn_race_1',
      sessionId: 'sess_running',
    });

    // Because the withdrawal turned out NOT to be stored, a NEW session registers and claims cleanly!
    port.registerSession({
      sessionId: 'sess_recovered',
      connectionId: 'conn_race_1',
      owner: serverOwner,
    });
    const recoveredClaim = await port.claimConnectionField({
      owner: serverOwner,
      sessionId: 'sess_recovered',
      connectionId: 'conn_race_1',
      field: 'token',
      destination: 'https://race.example.com',
    });
    expect(recoveredClaim).toMatchObject({ ok: true, value: 'race-val-1' });

    // Real withdrawal now commits and refuses subsequent claims while racing with a concurrent claim.
    port.registerSession({
      sessionId: 'sess_concurrent',
      connectionId: 'conn_race_1',
      owner: serverOwner,
    });
    // The withdrawal commits after the claim was recorded and before the claim returns its value.
    let revoked: string | undefined;
    client.write = (async (target, op, payload, options) => {
      const answer = await originalWrite(target, op, payload, options);
      if (op.op === 'vault.claim' && !revoked) {
        revoked = (
          await revokeVaultReferenceOffMain(fixture.dataRoot, {
            owner: serverOwner,
            actor: ADMIN_ACTOR,
            referenceId: stored.referenceId,
          })
        ).status;
      }
      return answer;
    }) as typeof client.write;
    try {
      const inFlight = await port.claimConnectionField({
        owner: serverOwner,
        sessionId: 'sess_concurrent',
        connectionId: 'conn_race_1',
        field: 'token',
        destination: 'https://race.example.com',
      });
      expect(revoked).toBe('revoked');
      expect(inFlight).toMatchObject({ ok: false, code: 'session_stopped' });
      expect(inFlight).not.toHaveProperty('value');
    } finally {
      client.write = originalWrite;
    }

    // Any claim strictly after the committed withdrawal is refused.
    port.registerSession({
      sessionId: 'sess_after',
      connectionId: 'conn_race_1',
      owner: serverOwner,
    });
    expect(
      await port.claimConnectionField({
        owner: serverOwner,
        sessionId: 'sess_after',
        connectionId: 'conn_race_1',
        field: 'token',
        destination: 'https://race.example.com',
      })
    ).toMatchObject({ ok: false, code: 'grant_ended' });
  });

  it('marks arrival only when markConnectionSecretDelivered is called for that session, requires OS exit proof, and closes unarrived records on container restart but not same-place or restored starts', async () => {
    const { fixture, port, setPlace } = await setup(PLACE_A);
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };

    const stored = await port.storeConnectionSecret({
      owner: wsOwner,
      connectionId: 'conn_imap_1',
      displayName: 'Workspace Mail',
      actor: ADMIN_ACTOR,
      fields: [
        { id: 'username', type: 'text', value: 'bot-mailbox' },
        { id: 'password', type: 'concealed', value: 'imap-pass-1' },
      ],
      destinationsByField: {
        username: 'imap.example.org:993',
        password: 'imap.example.org:993',
      },
    });

    // Session 1 claims both fields during initialize -> delivered_at stays null, including after a repeated claim on the same session.
    port.registerSession({ sessionId: 'sess_init_1', connectionId: 'conn_imap_1', owner: wsOwner });
    const f1 = await port.claimConnectionField({
      owner: wsOwner,
      sessionId: 'sess_init_1',
      connectionId: 'conn_imap_1',
      field: 'username',
      destination: 'imap.example.org:993',
    });
    const f2 = await port.claimConnectionField({
      owner: wsOwner,
      sessionId: 'sess_init_1',
      connectionId: 'conn_imap_1',
      field: 'password',
      destination: 'imap.example.org:993',
    });
    const f1Repeat = await port.claimConnectionField({
      owner: wsOwner,
      sessionId: 'sess_init_1',
      connectionId: 'conn_imap_1',
      field: 'username',
      destination: 'imap.example.org:993',
    });
    expect(f1.ok && f2.ok && f1Repeat.ok).toBe(true);
    if (!f1.ok || !f2.ok || !f1Repeat.ok) throw new Error('expected claims to succeed');

    // A second initialize on another session proves NO arrival for session 1.
    port.registerSession({ sessionId: 'sess_init_2', connectionId: 'conn_imap_1', owner: wsOwner });
    const f3 = await port.claimConnectionField({
      owner: wsOwner,
      sessionId: 'sess_init_2',
      connectionId: 'conn_imap_1',
      field: 'username',
      destination: 'imap.example.org:993',
    });
    expect(f3.ok).toBe(true);

    const u1Before = await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, f1.useId);
    const u2Before = await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, f2.useId);
    const u1RepeatBefore = await getVaultUseRecordOffMain(
      fixture.dataRoot,
      wsOwner,
      f1Repeat.useId
    );
    expect(u1Before?.deliveredAt).toBeNull();
    expect(u2Before?.deliveredAt).toBeNull();
    expect(u1RepeatBefore?.deliveredAt).toBeNull();

    // Explicit markConnectionSecretDelivered on sess_init_1 stamps delivered_at on all use records of sess_init_1 (not sess_init_2).
    await port.markConnectionSecretDelivered({
      owner: wsOwner,
      sessionId: 'sess_init_1',
      connectionId: 'conn_imap_1',
    });
    expect(
      (await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, f1.useId))?.deliveredAt
    ).not.toBeNull();
    expect(
      (await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, f2.useId))?.deliveredAt
    ).not.toBeNull();
    expect(
      (await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, f1Repeat.useId))?.deliveredAt
    ).not.toBeNull();
    if (f3.ok) {
      expect(
        (await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, f3.useId))?.deliveredAt
      ).toBeNull();
    }

    // Open holders still name sess_init_1 until OS exit is reported.
    expect(
      (
        await listOpenConnectionProgramHoldersOffMain(fixture.dataRoot, {
          owner: wsOwner,
          connectionId: 'conn_imap_1',
        })
      ).map((h) => h.sessionId)
    ).toContain('sess_init_1');

    await port.reportConnectionSessionExited({
      owner: wsOwner,
      sessionId: 'sess_init_1',
      connectionId: 'conn_imap_1',
    });
    const u1Exited = await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, f1.useId);
    expect(u1Exited?.holderEndedAt).not.toBeNull();
    expect(u1Exited?.holderEndProof).toBe('exit');

    // Verify two-field unarrived withdrawal and restart behavior.
    port.registerSession({
      sessionId: 'sess_unarrived',
      connectionId: 'conn_imap_1',
      owner: wsOwner,
    });
    const un1 = await port.claimConnectionField({
      owner: wsOwner,
      sessionId: 'sess_unarrived',
      connectionId: 'conn_imap_1',
      field: 'username',
      destination: 'imap.example.org:993',
    });
    const un2 = await port.claimConnectionField({
      owner: wsOwner,
      sessionId: 'sess_unarrived',
      connectionId: 'conn_imap_1',
      field: 'password',
      destination: 'imap.example.org:993',
    });
    expect(un1.ok && un2.ok).toBe(true);

    // Withdrawal stored before program ends (no arrival on either field).
    await port.removeConnectionSecrets({
      owner: wsOwner,
      connectionId: 'conn_imap_1',
      actor: ADMIN_ACTOR,
    });

    // Core starts at the SAME place -> records stay open and preview names the connection!
    const samePlaceClose = await port.closeOpenProgramHoldersOnStartup();
    expect(samePlaceClose.endedCount).toBe(0);
    const openSamePlace = await listOpenConnectionProgramHoldersOffMain(fixture.dataRoot, {
      owner: wsOwner,
      referenceId: stored.referenceId,
    });
    expect(openSamePlace.map((h) => h.sessionId)).toContain('sess_unarrived');
    expect(openSamePlace.find((h) => h.sessionId === 'sess_unarrived')?.useIds).toHaveLength(2);
    expect(openSamePlace.find((h) => h.sessionId === 'sess_unarrived')?.arrived).toBe(false);

    // Also verify a restored program record (with restoreId) is NEVER closed by container restart.
    const restoredUseId = allocateEntityId('vu');
    fixture.workspace
      .prepare(
        `INSERT INTO vault_use_records (
          use_id, owner_scope, workspace_id, vault_reference_id, material_version,
          resolving_path, grant_id, outcome, used_at, connection_id,
          holder_kind, holder_id, holder_place_json
        ) VALUES (?, 'workspace', ?, ?, 1, 'grant', ?, 'succeeded', '2026-12-26T00:00:00.000Z', 'conn_imap_1', 'program', 'sess_restored', ?)`
      )
      .run(
        restoredUseId,
        fixture.workspaceId,
        stored.referenceId,
        stored.grantIdsByField.username!,
        JSON.stringify({ ...PLACE_A, restoreId: 'rst_whole_99' })
      );

    // Container restarts at PLACE_B -> both unarrived records (and sess_init_2) close by 'place',
    // while the restored record stays open until administrator declares it!
    setPlace(PLACE_B);
    const restartClose = await port.closeOpenProgramHoldersOnStartup();
    expect(restartClose.endedCount).toBe(3); // un1 + un2 + f3 (sess_init_2)

    const usesAfterRestart = await listVaultUseRecordsOffMain(fixture.dataRoot, wsOwner, {
      connectionId: 'conn_imap_1',
      holderKind: 'program',
    });
    const unarrivedRows = usesAfterRestart.filter((u) => u.holderId === 'sess_unarrived');
    expect(unarrivedRows).toHaveLength(2);
    for (const row of unarrivedRows) {
      expect(row.holderEndedAt).not.toBeNull();
      expect(row.holderEndProof).toBe('place');
      expect(row.stopRequestedAt).not.toBeNull();
    }
    const restoredRow = await getVaultUseRecordOffMain(fixture.dataRoot, wsOwner, restoredUseId);
    expect(restoredRow?.holderEndedAt).toBeNull();

    // New session after container restart must claim, which is refused because secrets were withdrawn.
    port.registerSession({
      sessionId: 'sess_post_restart',
      connectionId: 'conn_imap_1',
      owner: wsOwner,
    });
    expect(
      await port.claimConnectionField({
        owner: wsOwner,
        sessionId: 'sess_post_restart',
        connectionId: 'conn_imap_1',
        field: 'password',
        destination: 'imap.example.org:993',
      })
    ).toMatchObject({ ok: false, code: 'grant_ended' });
  });

  it('reports open core-connection program holders in findCredentialHolders until exit or later container place', async () => {
    const { fixture, port, setPlace } = await setup();
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    const stored = await port.storeConnectionSecret({
      owner: wsOwner,
      connectionId: 'conn_preview_1',
      displayName: 'Preview Mail Bot',
      actor: ADMIN_ACTOR,
      fields: [{ id: 'token', type: 'concealed', value: 'preview-bot-secret' }],
      destinationsByField: { token: 'https://chat.example.org' },
    });

    port.registerSession({
      sessionId: 'sess_preview_a',
      connectionId: 'conn_preview_1',
      owner: wsOwner,
    });
    const claimed = await port.claimConnectionField({
      owner: wsOwner,
      sessionId: 'sess_preview_a',
      connectionId: 'conn_preview_1',
      field: 'token',
      destination: 'https://chat.example.org',
    });
    expect(claimed.ok).toBe(true);

    // Withdrawal preview sees the active program holder before exit.
    const beforeExit = await findCredentialHolders(fixture.dataRoot, {
      owner: wsOwner,
      referenceId: stored.referenceId,
    });
    expect(beforeExit.withValue.complete).toBe(true);
    expect(beforeExit.withValue.programs).toEqual([
      { connectionId: 'conn_preview_1', sessionId: 'sess_preview_a' },
    ]);

    // After OS exit proof, the program is no longer listed as holding the secret.
    await port.reportConnectionSessionExited({
      owner: wsOwner,
      sessionId: 'sess_preview_a',
      connectionId: 'conn_preview_1',
    });
    const afterExit = await findCredentialHolders(fixture.dataRoot, {
      owner: wsOwner,
      referenceId: stored.referenceId,
    });
    expect(afterExit.withValue.complete).toBe(true);
    expect(afterExit.withValue.programs ?? []).toEqual([]);

    // Another session opens and the container restarts to PLACE_B -> holder closes by place.
    port.registerSession({
      sessionId: 'sess_preview_b',
      connectionId: 'conn_preview_1',
      owner: wsOwner,
    });
    expect(
      (
        await port.claimConnectionField({
          owner: wsOwner,
          sessionId: 'sess_preview_b',
          connectionId: 'conn_preview_1',
          field: 'token',
          destination: 'https://chat.example.org',
        })
      ).ok
    ).toBe(true);
    expect(
      (
        await findCredentialHolders(fixture.dataRoot, {
          owner: wsOwner,
          referenceId: stored.referenceId,
        })
      ).withValue.programs
    ).toEqual([{ connectionId: 'conn_preview_1', sessionId: 'sess_preview_b' }]);

    setPlace(PLACE_B);
    await port.closeOpenProgramHoldersOnStartup();
    const afterRestart = await findCredentialHolders(fixture.dataRoot, {
      owner: wsOwner,
      referenceId: stored.referenceId,
    });
    expect(afterRestart.withValue.complete).toBe(true);
    expect(afterRestart.withValue.programs ?? []).toEqual([]);
  });

  // A-VLT-32
  it('binds expected item/version on rotation vs destination/shape change, and preserves createdBy', async () => {
    const { fixture, port } = await setup();
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };
    const secondActor = { kind: 'user' as const, id: SECOND_USER_ID };

    const first = await port.storeConnectionSecret({
      owner: wsOwner,
      connectionId: 'conn_bound_1',
      displayName: 'Bound Bot',
      actor: ADMIN_ACTOR,
      fields: [
        { id: 'botToken', type: 'concealed', value: 'tok-v1' },
        { id: 'signingKey', type: 'concealed', value: 'sig-v1' },
      ],
      destinationsByField: {
        botToken: 'https://bot.example.org',
        signingKey: 'https://bot.example.org',
      },
    });
    expect(first.createdBy).toEqual(ADMIN_ACTOR);
    expect(
      await port.readConnectionSecretCreator({ owner: wsOwner, connectionId: 'conn_bound_1' })
    ).toEqual({ referenceId: first.referenceId, version: 1, createdBy: ADMIN_ACTOR });

    // Rotation with matching expected (referenceId, version) keeps ID, grants, and original createdBy.
    const rotated = await port.storeConnectionSecret({
      owner: wsOwner,
      connectionId: 'conn_bound_1',
      displayName: 'Bound Bot',
      actor: secondActor,
      expected: { referenceId: first.referenceId, version: 1 },
      fields: [
        { id: 'botToken', type: 'concealed', value: 'tok-v2' },
        { id: 'signingKey', type: 'concealed', value: 'sig-v2' },
      ],
      destinationsByField: {
        botToken: 'https://bot.example.org',
        signingKey: 'https://bot.example.org',
      },
    });
    expect(rotated.referenceId).toBe(first.referenceId);
    expect(rotated.version).toBe(2);
    expect(rotated.grantIdsByField).toEqual(first.grantIdsByField);
    expect(rotated.createdBy).toEqual(ADMIN_ACTOR);

    // Stale delayed write with old version=1 is refused so newer edit wins.
    await expect(
      port.storeConnectionSecret({
        owner: wsOwner,
        connectionId: 'conn_bound_1',
        displayName: 'Stale Save',
        actor: ADMIN_ACTOR,
        expected: { referenceId: first.referenceId, version: 1 },
        fields: [
          { id: 'botToken', type: 'concealed', value: 'tok-stale' },
          { id: 'signingKey', type: 'concealed', value: 'sig-stale' },
        ],
        destinationsByField: {
          botToken: 'https://bot.example.org',
          signingKey: 'https://bot.example.org',
        },
      })
    ).rejects.toThrow();

    // Changed destination with matching expected (version=2) issues new grants on a new item.
    const movedDest = await port.storeConnectionSecret({
      owner: wsOwner,
      connectionId: 'conn_bound_1',
      displayName: 'Moved Bot',
      actor: secondActor,
      expected: { referenceId: first.referenceId, version: 2 },
      fields: [
        { id: 'botToken', type: 'concealed', value: 'tok-v3' },
        { id: 'signingKey', type: 'concealed', value: 'sig-v3' },
      ],
      destinationsByField: {
        botToken: 'https://bot2.example.org',
        signingKey: 'https://bot2.example.org',
      },
    });
    expect(movedDest.referenceId).not.toBe(first.referenceId);
    expect(movedDest.grantIdsByField.botToken).not.toBe(first.grantIdsByField.botToken);
    expect(movedDest.createdBy).toEqual(secondActor);

    // Removal wins over a stale delayed save bound to the removed reference.
    await port.removeConnectionSecrets({
      owner: wsOwner,
      connectionId: 'conn_bound_1',
      actor: ADMIN_ACTOR,
    });
    await expect(
      port.storeConnectionSecret({
        owner: wsOwner,
        connectionId: 'conn_bound_1',
        displayName: 'Post-Removal Stale Save',
        actor: secondActor,
        expected: { referenceId: movedDest.referenceId, version: 1 },
        fields: [
          { id: 'botToken', type: 'concealed', value: 'tok-ghost' },
          { id: 'signingKey', type: 'concealed', value: 'sig-ghost' },
        ],
        destinationsByField: {
          botToken: 'https://bot2.example.org',
          signingKey: 'https://bot2.example.org',
        },
      })
    ).rejects.toThrow();
  });

  it('claims multiple connection fields atomically against one version, returns earliest expiry, and hands off nothing on partial failure or stop (A-VLT-9, A-VLT-33)', async () => {
    const { fixture, port, unlock } = await setup();
    const wsOwner = { ownerScope: 'workspace' as const, workspaceId: fixture.workspaceId };

    const stored = await port.storeConnectionSecret({
      owner: wsOwner,
      connectionId: 'conn_multi_1',
      displayName: 'Multi-field Bot',
      actor: ADMIN_ACTOR,
      fields: [
        { id: 'appToken', type: 'concealed', value: 'app-tok-1' },
        { id: 'signingSecret', type: 'concealed', value: 'sign-sec-1' },
      ],
      destinationsByField: {
        appToken: 'https://multi.example.org',
        signingSecret: 'https://multi.example.org',
      },
      expiresAt: '2099-06-01T00:00:00.000Z',
    });

    // 1. Atomic multi-field claim succeeds with one version and earliest expiry.
    port.registerSession({ sessionId: 'sess_m1', connectionId: 'conn_multi_1', owner: wsOwner });
    const okClaim = await port.claimConnectionFields({
      owner: wsOwner,
      sessionId: 'sess_m1',
      connectionId: 'conn_multi_1',
      destinationsByField: {
        appToken: 'https://multi.example.org',
        signingSecret: 'https://multi.example.org',
      },
    });
    expect(okClaim).toMatchObject({
      ok: true,
      referenceId: stored.referenceId,
      version: 1,
      valuesByField: { appToken: 'app-tok-1', signingSecret: 'sign-sec-1' },
      expiresAt: '2099-06-01T00:00:00.000Z',
    });

    // 2. Failure on the second field returns NO partial values.
    port.registerSession({ sessionId: 'sess_m2', connectionId: 'conn_multi_1', owner: wsOwner });
    const badSecond = await port.claimConnectionFields({
      owner: wsOwner,
      sessionId: 'sess_m2',
      connectionId: 'conn_multi_1',
      destinationsByField: {
        appToken: 'https://multi.example.org',
        signingSecret: 'https://wrong.example.org',
      },
    });
    expect(badSecond).toMatchObject({ ok: false, code: 'destination_mismatch' });
    expect('valuesByField' in badSecond).toBe(false);

    // A stop that arrives while the last field is claimed hands off neither value.
    const other = await port.storeConnectionSecret({
      owner: wsOwner,
      connectionId: 'conn_multi_stop',
      displayName: 'Stopped Bot',
      actor: ADMIN_ACTOR,
      fields: [
        { id: 'appToken', type: 'concealed', value: 'app-tok-2' },
        { id: 'signingSecret', type: 'concealed', value: 'sign-sec-2' },
      ],
      destinationsByField: {
        appToken: 'https://multi.example.org',
        signingSecret: 'https://multi.example.org',
      },
    });
    port.registerSession({
      sessionId: 'sess_stop',
      connectionId: 'conn_multi_stop',
      owner: wsOwner,
    });
    const storage = getCoreStorageClient(fixture.dataRoot);
    const realWrite = storage.write.bind(storage);
    let claims = 0;
    storage.write = (async (target, op, payload, options) => {
      const answer = await realWrite(target, op, payload, options);
      if (op.op === 'vault.claim' && ++claims === 2) {
        await revokeVaultReferenceOffMain(fixture.dataRoot, {
          owner: wsOwner,
          actor: ADMIN_ACTOR,
          referenceId: other.referenceId,
        });
      }
      return answer;
    }) as typeof storage.write;
    try {
      const stopped = await port.claimConnectionFields({
        owner: wsOwner,
        sessionId: 'sess_stop',
        connectionId: 'conn_multi_stop',
        destinationsByField: {
          appToken: 'https://multi.example.org',
          signingSecret: 'https://multi.example.org',
        },
      });
      expect(claims).toBe(2);
      expect(stopped).toMatchObject({ ok: false, code: 'session_stopped' });
      expect(stopped).not.toHaveProperty('valuesByField');
    } finally {
      storage.write = realWrite;
    }

    // 3. Ordinary ending leaves Worker holders untouched (stop_requested_at = null) while stopping
    // Core programs stop immediately even on an unknown commit outcome.
    const workerRefId = allocateEntityId('vault');
    const workerGrantId = allocateEntityId('grant');
    await unlock.backend().store(
      { referenceId: workerRefId, material: 'ordinary-worker-val', metadata: wsOwner },
      async (_v, sealed) =>
        (
          await createVaultReferenceOffMain(fixture.dataRoot, {
            ...wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: workerRefId,
            displayName: 'Ordinary Dual Holder Secret',
            secretKind: 'api-key',
            workersMayHold: true,
            sealed,
          })
        ).reference
    );
    await createVaultGrantOffMain(fixture.dataRoot, {
      ...wsOwner,
      grantId: workerGrantId,
      vaultReferenceId: workerRefId,
      allowedInjectionPaths: ['runtime-file'],
      lifetime: 'workspace',
    });
    const ordinaryLaunchId = allocateEntityId('launch');
    const workerClaim = await claimVaultValue({
      dataRoot: fixture.dataRoot,
      backend: unlock.backend(),
      owner: wsOwner,
      referenceId: workerRefId,
      resolvingPath: 'grant',
      grantId: workerGrantId,
      injectionPath: 'runtime-file',
      target: '/run/secrets/ord',
      launchId: ordinaryLaunchId,
      holderKind: 'worker',
      holderId: ordinaryLaunchId,
      holderPlace: {
        kind: 'worker',
        hostId: 'host_1',
        receiptStoreId: 'rstore_1',
        physicalEpoch: 'hepoch_1',
        sandboxIncarnationId: 'sbxi_1',
      },
    });
    workerClaim.value.fill(0);

    // Ordinary revocation leaves Worker stop_requested_at null.
    await revokeVaultReferenceOffMain(fixture.dataRoot, {
      owner: wsOwner,
      actor: ADMIN_ACTOR,
      referenceId: workerRefId,
    });
    const workerUseAfterOrdinary = await getVaultUseRecordOffMain(
      fixture.dataRoot,
      wsOwner,
      workerClaim.use.useId
    );
    expect(workerUseAfterOrdinary?.stopRequestedAt).toBeNull();
    expect(workerUseAfterOrdinary?.holderEndedAt).toBeNull();

    // Unknown outcome on an ending (lost write answer + failed follow-up read) stops running Core
    // programs immediately without needing DB commit proof.
    const unknownNotices: ConnectionSecretEndingNotice[] = [];
    const unsub = port.onEnding((notice) => {
      unknownNotices.push(notice);
    });
    try {
      const client = getCoreStorageClient(fixture.dataRoot);
      const origWrite = client.write.bind(client);
      const origRead = client.read.bind(client);
      let intercepted = false;
      client.write = (async (target, op, payload, options) => {
        if (op.op === 'vault.reference.revoke' && !intercepted) {
          intercepted = true;
          throw new ControlStoreWorkerError('commit-unknown', 'unknown');
        }
        return origWrite(target, op, payload, options);
      }) as typeof client.write;
      client.read = (async (target, op, payload, options) => {
        if (intercepted) {
          throw new ControlStoreWorkerError('unavailable', 'not-committed');
        }
        return origRead(target, op, payload, options);
      }) as typeof client.read;
      try {
        await expect(
          revokeVaultReferenceOffMain(fixture.dataRoot, {
            owner: wsOwner,
            actor: ADMIN_ACTOR,
            referenceId: stored.referenceId,
          })
        ).rejects.toThrow();
      } finally {
        client.write = origWrite;
        client.read = origRead;
      }
      expect(port.isSessionStopped('sess_m1')).toBe(true);
      expect(unknownNotices.some((n) => n.outcomeUnknown && n.sessionIds.includes('sess_m1'))).toBe(
        true
      );
      // Since the revocation never committed, a fresh session can still claim the active secret.
      port.registerSession({ sessionId: 'sess_m3', connectionId: 'conn_multi_1', owner: wsOwner });
      const freshClaim = await port.claimConnectionFields({
        owner: wsOwner,
        sessionId: 'sess_m3',
        connectionId: 'conn_multi_1',
        destinationsByField: {
          appToken: 'https://multi.example.org',
          signingSecret: 'https://multi.example.org',
        },
      });
      expect(freshClaim).toMatchObject({ ok: true, referenceId: stored.referenceId, version: 1 });
    } finally {
      unsub();
    }
  });

  it('cancels an unstarted never-claimed session in memory without writing an exit record and refuses cancellation once a claim starts (A-VLT-9, A-VLT-10)', async () => {
    const { fixture, port } = await setup();
    const serverOwner = { ownerScope: 'server' as const };

    await port.storeConnectionSecret({
      owner: serverOwner,
      connectionId: 'conn_cancel_1',
      displayName: 'Cancel Bot',
      actor: ADMIN_ACTOR,
      fields: [{ id: 'token', type: 'concealed', value: 'cancel-tok-1' }],
      destinationsByField: { token: 'https://cancel.example.org' },
    });

    // Unstarted registration cancelled after spawn returned not-started: removed from memory only,
    // zero storage records written, and idempotent on repeat calls.
    port.registerSession({
      sessionId: 'sess_unstarted',
      connectionId: 'conn_cancel_1',
      owner: serverOwner,
    });
    port.cancelUnstartedSession('sess_unstarted');
    port.cancelUnstartedSession('sess_unstarted');
    expect(
      await port.claimConnectionField({
        owner: serverOwner,
        sessionId: 'sess_unstarted',
        connectionId: 'conn_cancel_1',
        field: 'token',
        destination: 'https://cancel.example.org',
      })
    ).toMatchObject({ ok: false, code: 'session_stopped' });
    expect(
      await listVaultUseRecordsOffMain(fixture.dataRoot, serverOwner, {
        connectionId: 'conn_cancel_1',
      })
    ).toEqual([]);

    // Once a claim has started/succeeded, cancellation is refused so OS exit proof cannot be bypassed.
    port.registerSession({
      sessionId: 'sess_claimed',
      connectionId: 'conn_cancel_1',
      owner: serverOwner,
    });
    const client = getCoreStorageClient(fixture.dataRoot);
    const write = client.write.bind(client);
    let duringClaim: unknown;
    client.write = (async (target, op, payload, options) => {
      // The claim has started, and it has no use record yet.
      if (op.op === 'vault.claim') {
        try {
          port.cancelUnstartedSession('sess_claimed');
        } catch (error) {
          duringClaim = error;
        }
      }
      return write(target, op, payload, options);
    }) as typeof client.write;
    let claimed: Awaited<ReturnType<typeof port.claimConnectionField>>;
    try {
      claimed = await port.claimConnectionField({
        owner: serverOwner,
        sessionId: 'sess_claimed',
        connectionId: 'conn_cancel_1',
        field: 'token',
        destination: 'https://cancel.example.org',
      });
    } finally {
      client.write = write;
    }
    expect(String(duringClaim)).toMatch(/cannot be cancelled as unstarted/);
    expect(claimed.ok).toBe(true);
    expect(() => port.cancelUnstartedSession('sess_claimed')).toThrow(
      /cannot be cancelled as unstarted/
    );
    expect(port.isSessionStopped('sess_claimed')).toBe(false);
    const uses = await listVaultUseRecordsOffMain(fixture.dataRoot, serverOwner, {
      connectionId: 'conn_cancel_1',
    });
    expect(uses).toHaveLength(1);
    expect(uses[0]?.holderEndedAt).toBeNull();
  });

  it('retries markConnectionSecretDelivered after a failed first write instead of silently no-oping (A-VLT-9)', async () => {
    const { fixture, port } = await setup();
    const serverOwner = { ownerScope: 'server' as const };

    await port.storeConnectionSecret({
      owner: serverOwner,
      connectionId: 'conn_retry_deliver_1',
      displayName: 'Retry Deliver Bot',
      actor: ADMIN_ACTOR,
      fields: [{ id: 'token', type: 'concealed', value: 'retry-tok-1' }],
      destinationsByField: { token: 'https://retry.example.org' },
    });

    port.registerSession({
      sessionId: 'sess_retry_1',
      connectionId: 'conn_retry_deliver_1',
      owner: serverOwner,
    });
    const claimed = await port.claimConnectionField({
      owner: serverOwner,
      sessionId: 'sess_retry_1',
      connectionId: 'conn_retry_deliver_1',
      field: 'token',
      destination: 'https://retry.example.org',
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    const client = getCoreStorageClient(fixture.dataRoot);
    const origWrite = client.write.bind(client);
    let failedOnce = false;
    client.write = (async (target, op, payload, options) => {
      if (op.op === 'vault.use.mark-delivered' && !failedOnce) {
        failedOnce = true;
        throw new ControlStoreWorkerError('unavailable', 'not-committed');
      }
      return origWrite(target, op, payload, options);
    }) as typeof client.write;
    try {
      await expect(
        port.markConnectionSecretDelivered({
          owner: serverOwner,
          sessionId: 'sess_retry_1',
          connectionId: 'conn_retry_deliver_1',
        })
      ).rejects.toThrow();
    } finally {
      client.write = origWrite;
    }

    const afterFailure = await getVaultUseRecordOffMain(
      fixture.dataRoot,
      serverOwner,
      claimed.useId
    );
    expect(afterFailure?.deliveredAt).toBeNull();

    // Retry must actually write delivered_at now that the first attempt failed.
    await port.markConnectionSecretDelivered({
      owner: serverOwner,
      sessionId: 'sess_retry_1',
      connectionId: 'conn_retry_deliver_1',
    });
    const afterRetry = await getVaultUseRecordOffMain(fixture.dataRoot, serverOwner, claimed.useId);
    expect(afterRetry?.deliveredAt).toEqual(expect.any(String));
  });

  it('stops running sessions for a connection when an unchecked shape/destination replacement hits an unknown commit outcome (A-VLT-10)', async () => {
    const { fixture, port } = await setup();
    const serverOwner = { ownerScope: 'server' as const };

    const first = await port.storeConnectionSecret({
      owner: serverOwner,
      connectionId: 'conn_unknown_replace_1',
      displayName: 'Unknown Replace Bot',
      actor: ADMIN_ACTOR,
      fields: [{ id: 'token', type: 'concealed', value: 'old-tok-1' }],
      destinationsByField: { token: 'https://one.example.org' },
    });

    port.registerSession({
      sessionId: 'sess_live_prior',
      connectionId: 'conn_unknown_replace_1',
      owner: serverOwner,
    });
    const claimed = await port.claimConnectionField({
      owner: serverOwner,
      sessionId: 'sess_live_prior',
      connectionId: 'conn_unknown_replace_1',
      field: 'token',
      destination: 'https://one.example.org',
    });
    expect(claimed).toMatchObject({ ok: true, referenceId: first.referenceId });

    const notices: ConnectionSecretEndingNotice[] = [];
    const unsub = port.onEnding((notice) => {
      notices.push(notice);
    });
    const client = getCoreStorageClient(fixture.dataRoot);
    const origWrite = client.write.bind(client);
    let intercepted = false;
    client.write = (async (target, op, payload, options) => {
      if (op.op === 'vault.connection.store' && !intercepted) {
        intercepted = true;
        throw new ControlStoreWorkerError('commit-unknown', 'unknown');
      }
      return origWrite(target, op, payload, options);
    }) as typeof client.write;
    try {
      // Destination change without `expected` takes mode='create' with a new referenceId.
      await expect(
        port.storeConnectionSecret({
          owner: serverOwner,
          connectionId: 'conn_unknown_replace_1',
          displayName: 'Unknown Replace Bot',
          actor: ADMIN_ACTOR,
          fields: [{ id: 'token', type: 'concealed', value: 'new-tok-2' }],
          destinationsByField: { token: 'https://two.example.org' },
        })
      ).rejects.toThrow();
    } finally {
      client.write = origWrite;
      unsub();
    }

    expect(port.isSessionStopped('sess_live_prior')).toBe(true);
    expect(
      notices.some(
        (n) =>
          n.outcomeUnknown &&
          n.connectionIds.includes('conn_unknown_replace_1') &&
          n.sessionIds.includes('sess_live_prior')
      )
    ).toBe(true);
  });

  it('reports unconfirmed ending wake-up separately from storage success on store replacement and connection removal (A-VLT-10)', async () => {
    const { fixture, port } = await setup();
    const serverOwner = { ownerScope: 'server' as const };
    setVaultEndingWaitMs(fixture.dataRoot, 40);

    try {
      const first = await port.storeConnectionSecret({
        owner: serverOwner,
        connectionId: 'conn_unproved_1',
        displayName: 'Unproved Wake Bot',
        actor: ADMIN_ACTOR,
        fields: [{ id: 'token', type: 'concealed', value: 'wake-tok-1' }],
        destinationsByField: { token: 'https://wake.example.org' },
      });
      expect(first.endingDispatchUnproved).toBe(false);

      port.registerSession({
        sessionId: 'sess_slow_1',
        connectionId: 'conn_unproved_1',
        owner: serverOwner,
      });
      expect(
        await port.claimConnectionField({
          owner: serverOwner,
          sessionId: 'sess_slow_1',
          connectionId: 'conn_unproved_1',
          field: 'token',
          destination: 'https://wake.example.org',
        })
      ).toMatchObject({ ok: true, value: 'wake-tok-1' });

      // 1. Rejecting listener on replacement: storage still succeeds (v2 stored), session marked stopped,
      // and endingDispatchUnproved is reported true separately from storage success.
      const unsubReject = port.onEnding(async () => {
        throw new Error('channel worker busy');
      });
      const replaced = await port.storeConnectionSecret({
        owner: serverOwner,
        connectionId: 'conn_unproved_1',
        displayName: 'Unproved Wake Bot',
        actor: ADMIN_ACTOR,
        fields: [{ id: 'token', type: 'concealed', value: 'wake-tok-2' }],
        destinationsByField: { token: 'https://wake.example.org' },
      });
      unsubReject();

      expect(replaced).toMatchObject({
        referenceId: first.referenceId,
        version: 2,
        endingDispatchUnproved: true,
      });
      expect(port.isSessionStopped('sess_slow_1')).toBe(true);

      // 2. Hanging listener on removal: bounded wait times out, storage removal still succeeds,
      // and endingDispatchUnproved is reported true separately from storage success.
      const unsubHang = port.onEnding(() => new Promise<void>(() => {}));
      const removed = await port.removeConnectionSecrets({
        owner: serverOwner,
        connectionId: 'conn_unproved_1',
        actor: ADMIN_ACTOR,
      });
      unsubHang();

      expect(removed).toMatchObject({
        revokedGrantCount: 1,
        revokedReferenceIds: [first.referenceId],
        endingDispatchUnproved: true,
      });
    } finally {
      setVaultEndingWaitMs(fixture.dataRoot, null);
    }
  });

  it('keeps program holders open on missing or unknown end proofs in both listOpenConnectionProgramHoldersOffMain and findCredentialHolders (A-VLT-20)', async () => {
    const { fixture, port } = await setup();
    const serverOwner = { ownerScope: 'server' as const };

    const stored = await port.storeConnectionSecret({
      owner: serverOwner,
      connectionId: 'conn_proof_agree_1',
      displayName: 'Proof Agreement Bot',
      actor: ADMIN_ACTOR,
      fields: [{ id: 'token', type: 'concealed', value: 'proof-tok-1' }],
      destinationsByField: { token: 'https://proof.example.org' },
    });

    const sessions = [
      { id: 'sess_ongoing', endedAt: null, proof: null },
      { id: 'sess_missing_proof', endedAt: '2026-12-26T00:05:00.000Z', proof: null },
      {
        id: 'sess_unknown_proof',
        endedAt: '2026-12-26T00:05:00.000Z',
        proof: 'future-unknown-proof',
      },
      { id: 'sess_accepted_exit', endedAt: '2026-12-26T00:05:00.000Z', proof: 'exit' },
    ] as const;

    for (const s of sessions) {
      port.registerSession({
        sessionId: s.id,
        connectionId: 'conn_proof_agree_1',
        owner: serverOwner,
      });
      const claim = await port.claimConnectionField({
        owner: serverOwner,
        sessionId: s.id,
        connectionId: 'conn_proof_agree_1',
        field: 'token',
        destination: 'https://proof.example.org',
      });
      expect(claim.ok).toBe(true);
      if (!claim.ok) return;
      if (s.endedAt !== null) {
        fixture.core
          .prepare(
            `UPDATE vault_use_records
             SET holder_ended_at = ?, holder_end_proof = ?
             WHERE use_id = ?`
          )
          .run(s.endedAt, s.proof, claim.useId);
      }
    }

    const expectedOpenSessions = ['sess_missing_proof', 'sess_ongoing', 'sess_unknown_proof'];
    const connectionHolders = await listOpenConnectionProgramHoldersOffMain(fixture.dataRoot, {
      owner: serverOwner,
      referenceId: stored.referenceId,
    });
    const generalHolders = await findCredentialHolders(fixture.dataRoot, {
      owner: serverOwner,
      referenceId: stored.referenceId,
    });

    expect(connectionHolders.map((h) => h.sessionId).sort()).toEqual(expectedOpenSessions);
    expect((generalHolders.withValue.programs ?? []).map((p) => p.sessionId).sort()).toEqual(
      expectedOpenSessions
    );
  });

  it('evaluates live connection claimConnectionField and claimConnectionFields expiry at serialized storage decision time (A-VLT-14)', async () => {
    const { fixture, port } = await setup();
    const serverOwner = { ownerScope: 'server' as const };
    let expiry = 0;
    const reachedStorageLive: boolean[] = [];
    const storeExpiringConnection = async (connectionId: string) => {
      expiry = Date.now() + 1_000;
      return port.storeConnectionSecret({
        owner: serverOwner,
        connectionId,
        displayName: `Delayed Expiry Bot ${connectionId}`,
        actor: ADMIN_ACTOR,
        expiresAt: new Date(expiry).toISOString(),
        fields: [
          { id: 'token', type: 'concealed', value: 'exp-tok-1' },
          { id: 'signing_secret', type: 'concealed', value: 'exp-sig-2' },
        ],
        destinationsByField: {
          token: 'https://delay.example.org',
          signing_secret: 'https://delay.example.org',
        },
      });
    };

    const client = getCoreStorageClient(fixture.dataRoot);
    const origWrite = client.write.bind(client);
    client.write = (async (target, op, payload, options) => {
      if (op.op === 'vault.claim') {
        // Hold the claim, which comes while the secret is live, until the secret has expired.
        reachedStorageLive.push(Date.now() < expiry);
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiry + 1 - Date.now())));
      }
      return origWrite(target, op, payload, options);
    }) as typeof client.write;
    try {
      await storeExpiringConnection('conn_delayed_exp_single');
      port.registerSession({
        sessionId: 'sess_delay_single',
        connectionId: 'conn_delayed_exp_single',
        owner: serverOwner,
      });
      const single = await port.claimConnectionField({
        owner: serverOwner,
        sessionId: 'sess_delay_single',
        connectionId: 'conn_delayed_exp_single',
        field: 'token',
        destination: 'https://delay.example.org',
      });
      expect(single.ok).toBe(false);
      if (!single.ok) expect(single.code).toBe('secret_expired');

      await storeExpiringConnection('conn_delayed_exp_multi');
      port.registerSession({
        sessionId: 'sess_delay_multi',
        connectionId: 'conn_delayed_exp_multi',
        owner: serverOwner,
      });
      const multi = await port.claimConnectionFields({
        owner: serverOwner,
        sessionId: 'sess_delay_multi',
        connectionId: 'conn_delayed_exp_multi',
        destinationsByField: {
          token: 'https://delay.example.org',
          signing_secret: 'https://delay.example.org',
        },
      });
      expect(multi.ok).toBe(false);
      if (!multi.ok) expect(multi.code).toBe('secret_expired');
      expect(reachedStorageLive).toEqual([true, true]);
    } finally {
      client.write = origWrite;
    }
  });

  // A-VLT-32
  it('ends the grants of a secret that expires while its replacement is on the way to storage', async () => {
    const { fixture, port } = await setup();
    const owner = { ownerScope: 'server' as const };
    const expiry = Date.now() + 1_000;
    const store = (value: string, expiresAt?: string) =>
      port.storeConnectionSecret({
        owner,
        connectionId: 'conn_expires_in_replacement',
        displayName: 'Mail',
        actor: ADMIN_ACTOR,
        ...(expiresAt ? { expiresAt } : {}),
        fields: [{ id: 'token', type: 'concealed', value }],
        destinationsByField: { token: 'https://mail.example.org' },
      });
    const first = await store('first-value', new Date(expiry).toISOString());

    const client = getCoreStorageClient(fixture.dataRoot);
    const write = client.write.bind(client);
    client.write = (async (target, op, payload, options) => {
      if (op.op === 'vault.connection.store')
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiry + 50 - Date.now())));
      return write(target, op, payload, options);
    }) as typeof client.write;
    let replaced: Awaited<ReturnType<typeof store>>;
    try {
      // The replacement starts while the old secret is still valid.
      expect(Date.now()).toBeLessThan(expiry - 200);
      replaced = await store('second-value');
    } finally {
      client.write = write;
    }

    const active = await listVaultGrantsOffMain(fixture.dataRoot, owner, { status: 'active' });
    expect(active.map((grant) => grant.grantId)).not.toContain(first.grantIdsByField.token);
    expect(active.map((grant) => grant.grantId)).toEqual([replaced.grantIdsByField.token]);
  });

  // A-VLT-32
  it.each([
    { caller: 'names the version that it saw', named: true },
    { caller: 'names no version', named: false },
  ])(
    'keeps a newer replacement that commits while an earlier one starts again after the end of the old secret, when the earlier caller $caller',
    async ({ named }) => {
      const { fixture, port, unlock } = await setup();
      const owner = { ownerScope: 'server' as const };
      const connectionId = 'conn_two_replacements';
      const expiry = Date.now() + 1_000;
      const store = (
        value: string,
        more: Partial<Parameters<typeof port.storeConnectionSecret>[0]> = {}
      ) =>
        port.storeConnectionSecret({
          owner,
          connectionId,
          displayName: 'Mail',
          actor: ADMIN_ACTOR,
          fields: [{ id: 'token', type: 'concealed', value }],
          destinationsByField: { token: 'https://mail.example.org' },
          ...more,
        });
      const first = await store('first-value', { expiresAt: new Date(expiry).toISOString() });

      // The old secret ends on the way of the first write to storage. When the earlier caller then asks
      // for a new secret, the replacement of another caller has just gone through.
      const backend = unlock.backend();
      if (!backend.storeFields) throw new Error('The Vault fixture must support storeFields.');
      const storeNew = backend.storeFields.bind(backend);
      const client = getCoreStorageClient(fixture.dataRoot);
      const write = client.write.bind(client);
      client.write = (async (target, op, payload, options) => {
        if (op.op === 'vault.connection.store')
          await new Promise((resolve) => setTimeout(resolve, expiry + 50 - Date.now()));
        return write(target, op, payload, options);
      }) as typeof client.write;
      let newer: Awaited<ReturnType<typeof store>> | undefined;
      backend.storeFields = async (...args) => {
        backend.storeFields = storeNew;
        newer = await store('newer-value');
        return storeNew(...args);
      };
      let refused: unknown;
      try {
        await store(
          'earlier-value',
          named ? { expected: { referenceId: first.referenceId, version: first.version } } : {}
        ).catch((error: unknown) => {
          refused = error;
        });
      } finally {
        client.write = write;
        backend.storeFields = storeNew;
      }

      expect(refused).toBeInstanceOf(Error);
      const active = await listVaultGrantsOffMain(fixture.dataRoot, owner, { status: 'active' });
      expect(active.map((grant) => grant.grantId)).toEqual([newer?.grantIdsByField.token]);
      port.registerSession({ sessionId: 'sess_after_both', connectionId, owner });
      expect(
        await port.claimConnectionField({
          owner,
          connectionId,
          sessionId: 'sess_after_both',
          field: 'token',
          destination: 'https://mail.example.org',
        })
      ).toMatchObject({ ok: true, value: 'newer-value' });
    }
  );
});
