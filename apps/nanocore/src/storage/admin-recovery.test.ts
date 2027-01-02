// openkit-test-platform: posix
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { verifyOpenKitAccessTokenRecord } from '../auth/access-token-verification.js';
import { runOpenKitOperatorCli } from '../auth/admin-recovery.js';
import { applyControlBetterAuthInTx } from '../auth/better-auth-native.js';
import { type AuthVariables, createAuthMiddleware } from '../auth/middleware.js';
import { disableCanonicalUserInTx } from '../auth/user-lifecycle.js';
import { acquireDataRootLock, DataRootLockError, dataRootLockPath } from '../bootstrap/lock.js';
import { controlStoreFor } from './control-store.js';
import { openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';

const NOW = new Date('2026-09-02T00:00:00.000Z');
const EXPIRES_AT = '2026-09-02T12:00:00.000Z';

/** Creates an isolated current Core database with one active and one disabled User. */
function createRecoveryDataRoot(): string {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-admin-recovery-'));
  const coreDb = openCoreDb(dataRoot);

  try {
    applyMigrations(coreDb);
    const createdAt = new Date(1);
    controlStoreFor(coreDb.sqlite).write((tx) => {
      for (const [id, displayName, email] of [
        ['usr_00000000-0000-7a88-a815-8b9385f27463', 'Active User', '  ACTIVE@Example.COM  '],
        ['usr_00000000-0000-7e63-b85a-c188de8ee1c3', 'Disabled User', 'disabled@example.com'],
      ] as const) {
        applyControlBetterAuthInTx(
          tx,
          {
            kind: 'human-create',
            requireBootstrap: false,
            record: {
              id,
              displayName,
              email,
              emailVerified: true,
              image: null,
              createdAt,
              updatedAt: createdAt,
              kind: 'human',
              lastSeenAt: null,
              status: 'active',
              disabledAt: null,
            },
          },
          createdAt
        );
      }
      disableCanonicalUserInTx(tx, 'usr_00000000-0000-7e63-b85a-c188de8ee1c3', createdAt);
    });
  } finally {
    coreDb.sqlite.close();
  }

  return dataRoot;
}

/** Builds one exact recover-access invocation for a temporary data root. */
function recoveryArgs(
  dataRoot: string,
  outputPath: string,
  expiresAt = EXPIRES_AT,
  ownerUserId = 'usr_00000000-0000-7a88-a815-8b9385f27463'
): string[] {
  return [
    'admin',
    'recover-access',
    '--data-root',
    dataRoot,
    '--owner-user-id',
    ownerUserId,
    '--expires-at',
    expiresAt,
    '--output',
    outputPath,
    '--confirm',
    `issue-server-admin-token:${ownerUserId}:${expiresAt}`,
  ];
}

/** Disables the recovery owner through the canonical lifecycle transaction helper. */
function disableRecoveryOwner(dataRoot: string): void {
  const coreDb = openCoreDb(dataRoot);
  try {
    controlStoreFor(coreDb.sqlite).write((tx) =>
      disableCanonicalUserInTx(tx, 'usr_00000000-0000-7a88-a815-8b9385f27463', NOW)
    );
  } finally {
    coreDb.sqlite.close();
  }
}

/** Requires one Token and one issue in the Audit of the whole deployment, and a summary that names both. */
function expectRecordedOnce(
  dataRoot: string,
  envelope: { requestId: string; tokenId: string },
  result: unknown
): void {
  const coreDb = openCoreDb(dataRoot);
  try {
    const tokens = coreDb.sqlite
      .prepare('SELECT token_id AS tokenId FROM openkit_access_tokens')
      .all();
    const audits = coreDb.sqlite
      .prepare(
        `SELECT audit_event_id AS auditEventId, request_id AS requestId FROM audit_events
         WHERE action = 'auth.admin-recovery.issue'`
      )
      .all() as { auditEventId: string; requestId: string }[];
    expect(tokens).toEqual([{ tokenId: envelope.tokenId }]);
    expect(audits).toMatchObject([{ requestId: envelope.requestId }]);
    expect(result).toMatchObject({
      status: 'completed',
      tokenId: envelope.tokenId,
      auditEventId: audits[0]?.auditEventId,
    });
  } finally {
    coreDb.sqlite.close();
  }
}

/** Creates one completed recovery fixture for contradiction tests. */
async function completeRecoveryFixture(name: string): Promise<{
  dataRoot: string;
  outputPath: string;
  envelope: { requestId: string; tokenId: string; token: string };
}> {
  const dataRoot = createRecoveryDataRoot();
  const outputPath = join(dataRoot, name);
  await runOpenKitOperatorCli(recoveryArgs(dataRoot, outputPath), { now: () => NOW, write() {} });
  return {
    dataRoot,
    outputPath,
    envelope: JSON.parse(readFileSync(outputPath, 'utf8')),
  };
}

describe('stopped-server administrator recovery', () => {
  it('retries against annotated historical Audit actors without reissuing credentials', async () => {
    const fixture = await completeRecoveryFixture('annotated-history.json');
    const db = openCoreDb(fixture.dataRoot);
    const row = db.sqlite
      .prepare('SELECT actor_json, subject_json FROM audit_events WHERE request_id = ?')
      .get(fixture.envelope.requestId) as { actor_json: string; subject_json: string };
    db.sqlite
      .prepare('UPDATE audit_events SET actor_json = ?, subject_json = ? WHERE request_id = ?')
      .run(
        JSON.stringify({ ...JSON.parse(row.actor_json), futureNote: 'retained' }),
        JSON.stringify({ ...JSON.parse(row.subject_json), futureNote: 'retained' }),
        fixture.envelope.requestId
      );
    db.sqlite.close();
    const bytes = readFileSync(fixture.outputPath, 'utf8');
    expect(
      await runOpenKitOperatorCli(recoveryArgs(fixture.dataRoot, fixture.outputPath), {
        now: () => NOW,
        write() {},
      })
    ).toMatchObject({ status: 'completed', tokenId: fixture.envelope.tokenId });
    expect(readFileSync(fixture.outputPath, 'utf8')).toBe(bytes);
    const reopened = openCoreDb(fixture.dataRoot);
    expect(
      reopened.sqlite
        .prepare('SELECT COUNT(*) AS count FROM audit_events WHERE request_id = ?')
        .get(fixture.envelope.requestId)
    ).toEqual({ count: 1 });
    expect(
      reopened.sqlite
        .prepare('SELECT COUNT(*) AS count FROM openkit_access_tokens WHERE token_id = ?')
        .get(fixture.envelope.tokenId)
    ).toEqual({ count: 1 });
    reopened.sqlite.close();
  });
  it('refuses a noncanonical retained User before discovery output', async () => {
    const dataRoot = createRecoveryDataRoot();
    const db = openCoreDb(dataRoot);
    try {
      db.sqlite
        .prepare('UPDATE users SET id = ? WHERE id = ?')
        .run('user_legacy', 'usr_00000000-0000-7a88-a815-8b9385f27463');
    } finally {
      db.sqlite.close();
    }
    const output: string[] = [];
    await expect(
      runOpenKitOperatorCli(['admin', 'recovery-users', '--data-root', dataRoot], {
        write: (line) => output.push(line),
      })
    ).rejects.toThrow(expect.objectContaining({ code: 'recovery_required' }));
    expect(output).toEqual([]);
    expect(existsSync(dataRootLockPath(dataRoot))).toBe(false);
  });
  it('lists only redacted active canonical Users and releases the data-root lock', async () => {
    const dataRoot = createRecoveryDataRoot();
    const output: string[] = [];

    const result = await runOpenKitOperatorCli(
      ['admin', 'recovery-users', '--data-root', dataRoot],
      {
        write: (line) => output.push(line),
      }
    );

    expect(result).toEqual([
      {
        displayName: 'Active User',
        email: 'active@example.com',
        userId: 'usr_00000000-0000-7a88-a815-8b9385f27463',
      },
    ]);
    expect(output).toEqual([`${JSON.stringify(result)}\n`]);
    expect(() => JSON.parse(output[0] ?? '')).not.toThrow();
    expect(output.join('')).not.toContain('usr_00000000-0000-7e63-b85a-c188de8ee1c3');
    expect(output.join('')).not.toContain('disabled@example.com');
    expect(existsSync(dataRootLockPath(dataRoot))).toBe(false);
  });

  it('publishes one recovery envelope, commits its records, and authenticates one request', async () => {
    const dataRoot = createRecoveryDataRoot();
    const outputPath = join(dataRoot, 'admin-recovery.json');
    const output: string[] = [];

    const result = await runOpenKitOperatorCli(recoveryArgs(dataRoot, outputPath), {
      now: () => NOW,
      write: (line) => output.push(line),
    });
    const envelope = JSON.parse(readFileSync(outputPath, 'utf8')) as {
      kind: string;
      requestId: string;
      tokenId: string;
      ownerUserId: string;
      expiresAt: string;
      token: string;
    };
    const coreDb = openCoreDb(dataRoot);

    try {
      const tokenRow = coreDb.sqlite
        .prepare('SELECT token_hash FROM openkit_access_tokens WHERE token_id = ?')
        .get(envelope.tokenId) as { token_hash: string };
      const auditRow = coreDb.sqlite
        .prepare('SELECT * FROM audit_events WHERE request_id = ?')
        .get(envelope.requestId) as Record<string, unknown>;

      expect(envelope).toMatchObject({
        expiresAt: EXPIRES_AT,
        kind: 'openkit-admin-recovery',
        ownerUserId: 'usr_00000000-0000-7a88-a815-8b9385f27463',
      });
      expect(envelope.requestId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(envelope.tokenId).toMatch(
        /^tok_[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
      );
      expect(envelope.token).toMatch(/^okt_[A-Za-z0-9_-]+$/u);
      expect(statSync(outputPath).mode & 0o777).toBe(0o600);
      expect(tokenRow.token_hash).toMatch(/^sha256:/u);
      expect(JSON.stringify(tokenRow)).not.toContain(envelope.token);
      expect(
        await verifyOpenKitAccessTokenRecord(coreDb, envelope.token, { now: NOW })
      ).toMatchObject({
        ownerUserId: 'usr_00000000-0000-7a88-a815-8b9385f27463',
        scope: 'server-admin',
      });
      expect(auditRow).toMatchObject({
        action: 'auth.admin-recovery.issue',
        outcome: 'succeeded',
        request_id: envelope.requestId,
        resource: `auth-token:${envelope.tokenId}`,
      });
      expect(result).toEqual({
        auditEventId: auditRow.audit_event_id,
        expiresAt: EXPIRES_AT,
        ownerUserId: 'usr_00000000-0000-7a88-a815-8b9385f27463',
        status: 'completed',
        tokenId: envelope.tokenId,
      });
      expect(output).toEqual([`${JSON.stringify(result)}\n`]);
      expect(output.join('')).not.toContain(envelope.token);
      expect(output.join('')).not.toContain(outputPath);
      expect(output.join('')).not.toContain(tokenRow.token_hash);

      const app = new Hono<{ Variables: AuthVariables }>();
      app.use(
        '/api/*',
        createAuthMiddleware('server', undefined, {
          accessTokenVerifier: async (secret) => {
            const record = await verifyOpenKitAccessTokenRecord(coreDb, secret, { now: NOW });
            return record
              ? {
                  actor: { kind: 'token' as const, userId: record.ownerUserId },
                  tokenId: record.tokenId,
                }
              : null;
          },
        })
      );
      app.get('/api/private', (context) => context.json(context.get('actor')));
      const authenticated = await app.request(
        new Request('http://127.0.0.1/api/private', {
          headers: { authorization: `Bearer ${envelope.token}` },
        })
      );
      expect(authenticated.status).toBe(200);
      expect(await authenticated.json()).toMatchObject({
        kind: 'token',
        tokenId: envelope.tokenId,
        userId: 'usr_00000000-0000-7a88-a815-8b9385f27463',
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('requires exact confirmation and accepts only future expiry through 24 hours', async () => {
    const rejectedExpiries = [
      '2026-09-01T23:59:59.999Z',
      NOW.toISOString(),
      '2026-09-03T00:00:00.001Z',
    ];
    for (const expiresAt of rejectedExpiries) {
      const dataRoot = createRecoveryDataRoot();
      const outputPath = join(dataRoot, 'rejected-expiry.json');
      await expect(
        runOpenKitOperatorCli(recoveryArgs(dataRoot, outputPath, expiresAt), {
          now: () => NOW,
          write() {},
        })
      ).rejects.toThrow(expect.objectContaining({ code: 'invalid_request' }));
      expect(existsSync(outputPath)).toBe(false);
    }

    const confirmationRoot = createRecoveryDataRoot();
    const confirmationPath = join(confirmationRoot, 'confirmation.json');
    const mismatched = recoveryArgs(confirmationRoot, confirmationPath);
    mismatched[mismatched.length - 1] =
      'issue-server-admin-token:usr_00000000-0000-73d4-904a-d4c4b905df7c:wrong-expiry';
    await expect(runOpenKitOperatorCli(mismatched, { now: () => NOW, write() {} })).rejects.toThrow(
      expect.objectContaining({ code: 'invalid_request' })
    );
    expect(existsSync(confirmationPath)).toBe(false);

    const boundaryRoot = createRecoveryDataRoot();
    const boundaryPath = join(boundaryRoot, 'exact-24-hours.json');
    expect(
      await runOpenKitOperatorCli(
        recoveryArgs(boundaryRoot, boundaryPath, '2026-09-03T00:00:00.000Z'),
        {
          now: () => NOW,
          write() {},
        }
      )
    ).toMatchObject({ status: 'completed' });
  });

  it('distinguishes a disabled-owner new request from existing recovery attempts', async () => {
    const freshRoot = createRecoveryDataRoot();
    const freshPath = join(freshRoot, 'disabled-owner-new.json');
    await expect(
      runOpenKitOperatorCli(
        recoveryArgs(freshRoot, freshPath, EXPIRES_AT, 'usr_00000000-0000-7e63-b85a-c188de8ee1c3'),
        {
          now: () => NOW,
          write() {},
        }
      )
    ).rejects.toThrow(expect.objectContaining({ code: 'invalid_request' }));
    expect(existsSync(freshPath)).toBe(false);

    const inactiveRoot = createRecoveryDataRoot();
    const inactivePath = join(inactiveRoot, 'disabled-owner-inactive.json');
    const inactiveArgs = recoveryArgs(inactiveRoot, inactivePath);
    await expect(
      runOpenKitOperatorCli(inactiveArgs, {
        now: () => NOW,
        onPhase(phase) {
          if (phase === 'file-published') throw new Error('injected file-first crash');
        },
        write() {},
      })
    ).rejects.toThrow('injected file-first crash');
    const inactiveFile = readFileSync(inactivePath, 'utf8');
    disableRecoveryOwner(inactiveRoot);
    await expect(
      runOpenKitOperatorCli(inactiveArgs, { now: () => NOW, write() {} })
    ).rejects.toThrow(expect.objectContaining({ code: 'recovery_required' }));
    expect(readFileSync(inactivePath, 'utf8')).toBe(inactiveFile);

    const completed = await completeRecoveryFixture('disabled-owner-completed.json');
    const completedFile = readFileSync(completed.outputPath, 'utf8');
    disableRecoveryOwner(completed.dataRoot);
    await expect(
      runOpenKitOperatorCli(recoveryArgs(completed.dataRoot, completed.outputPath), {
        now: () => NOW,
        write() {},
      })
    ).rejects.toThrow(expect.objectContaining({ code: 'recovery_required' }));
    expect(readFileSync(completed.outputPath, 'utf8')).toBe(completedFile);
  });

  it('fails closed without mutation for linked and nonregular output paths', async () => {
    for (const kind of ['symlink', 'directory'] as const) {
      const dataRoot = createRecoveryDataRoot();
      const outputRoot = mkdtempSync(join(tmpdir(), 'openkit-admin-recovery-output-'));
      const outputPath = join(outputRoot, `${kind}-output`);
      const targetPath = join(outputRoot, 'symlink-target.json');
      if (kind === 'symlink') {
        writeFileSync(targetPath, 'occupied\n', 'utf8');
        symlinkSync(targetPath, outputPath);
      } else {
        mkdirSync(outputPath);
      }

      await expect(
        runOpenKitOperatorCli(recoveryArgs(dataRoot, outputPath), {
          now: () => NOW,
          write() {},
        }),
        kind
      ).rejects.toThrow(expect.objectContaining({ code: 'recovery_required' }));
      if (kind === 'symlink') {
        expect(readFileSync(targetPath, 'utf8'), kind).toBe('occupied\n');
      } else {
        expect(statSync(outputPath).isDirectory(), kind).toBe(true);
      }

      const coreDb = openCoreDb(dataRoot);
      try {
        expect(
          coreDb.sqlite.prepare('SELECT count(*) AS count FROM openkit_access_tokens').get(),
          kind
        ).toEqual({ count: 0 });
        expect(
          coreDb.sqlite
            .prepare(
              "SELECT count(*) AS count FROM audit_events WHERE action = 'auth.admin-recovery.issue'"
            )
            .get(),
          kind
        ).toEqual({ count: 0 });
      } finally {
        coreDb.sqlite.close();
      }
    }
  });

  it('retains the lock against a concurrent NanoCore acquisition without service startup', async () => {
    const dataRoot = createRecoveryDataRoot();
    let checked = false;

    await runOpenKitOperatorCli(['admin', 'recovery-users', '--data-root', dataRoot], {
      onPhase(phase) {
        if (phase !== 'locked') return;
        checked = true;
        expect(() =>
          acquireDataRootLock(dataRoot, { bootId: 'concurrent-process-local-probe' })
        ).toThrow(DataRootLockError);
      },
      write() {},
    });

    expect(checked).toBe(true);
    expect(existsSync(dataRootLockPath(dataRoot))).toBe(false);
  });

  it('reports a held lock without preparing or changing the existing layout', async () => {
    const dataRoot = createRecoveryDataRoot();
    const bootPath = join(dataRoot, 'config', 'boot.jsonc');
    const lock = acquireDataRootLock(dataRoot, { bootId: 'existing-holder' });
    const bootBefore = existsSync(bootPath) ? readFileSync(bootPath) : null;

    try {
      await expect(
        runOpenKitOperatorCli(['admin', 'recovery-users', '--data-root', dataRoot], {
          write() {},
        })
      ).rejects.toThrow(expect.objectContaining({ code: 'data_root_locked' }));
      expect(existsSync(bootPath)).toBe(bootBefore !== null);
      if (bootBefore) expect(readFileSync(bootPath).equals(bootBefore)).toBe(true);
    } finally {
      lock.release();
    }
  });

  it('resumes the exact file-first attempt after a pre-transaction crash', async () => {
    const dataRoot = createRecoveryDataRoot();
    const outputPath = join(dataRoot, 'file-first-crash.json');
    const args = recoveryArgs(dataRoot, outputPath);

    await expect(
      runOpenKitOperatorCli(args, {
        now: () => NOW,
        onPhase(phase) {
          if (phase === 'file-published') throw new Error('injected file-first crash');
        },
        write() {},
      })
    ).rejects.toThrow('injected file-first crash');
    const envelopeBefore = JSON.parse(readFileSync(outputPath, 'utf8')) as {
      requestId: string;
      tokenId: string;
      token: string;
    };
    const before = openCoreDb(dataRoot);
    try {
      expect(
        before.sqlite
          .prepare('SELECT count(*) AS count FROM openkit_access_tokens WHERE token_id = ?')
          .get(envelopeBefore.tokenId)
      ).toEqual({ count: 0 });
      expect(
        before.sqlite
          .prepare('SELECT count(*) AS count FROM audit_events WHERE request_id = ?')
          .get(envelopeBefore.requestId)
      ).toEqual({ count: 0 });
    } finally {
      before.sqlite.close();
    }

    const result = await runOpenKitOperatorCli(args, { now: () => NOW, write() {} });
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toEqual(envelopeBefore);
    expectRecordedOnce(dataRoot, envelopeBefore, result);
  });

  it('re-establishes file and parent durability before retrying a written envelope', async () => {
    const dataRoot = createRecoveryDataRoot();
    const outputPath = join(dataRoot, 'pre-sync-crash.json');
    const args = recoveryArgs(dataRoot, outputPath);

    await expect(
      runOpenKitOperatorCli(args, {
        now: () => NOW,
        onPhase(phase) {
          if (phase === 'file-written') throw new Error('injected pre-sync crash');
        },
        write() {},
      })
    ).rejects.toThrow('injected pre-sync crash');

    const phases: string[] = [];
    await runOpenKitOperatorCli(args, {
      now: () => NOW,
      onPhase: (phase) => phases.push(phase),
      write() {},
    });
    expect(phases).toEqual(['locked', 'file-durable', 'transaction-committed']);
  });

  it('requires operator inspection when an inactive published envelope expires', async () => {
    const dataRoot = createRecoveryDataRoot();
    const outputPath = join(dataRoot, 'expired-inactive.json');
    const args = recoveryArgs(dataRoot, outputPath);

    await expect(
      runOpenKitOperatorCli(args, {
        now: () => NOW,
        onPhase(phase) {
          if (phase === 'file-published') throw new Error('injected file-first crash');
        },
        write() {},
      })
    ).rejects.toThrow('injected file-first crash');
    const published = readFileSync(outputPath, 'utf8');

    await expect(
      runOpenKitOperatorCli(args, {
        now: () => new Date(EXPIRES_AT),
        write() {},
      })
    ).rejects.toThrow(expect.objectContaining({ code: 'recovery_required' }));
    expect(readFileSync(outputPath, 'utf8')).toBe(published);
  });

  it('rejects a malformed inactive envelope without creating durable records', async () => {
    const dataRoot = createRecoveryDataRoot();
    const outputPath = join(dataRoot, 'malformed-inactive.json');
    const args = recoveryArgs(dataRoot, outputPath);

    await expect(
      runOpenKitOperatorCli(args, {
        now: () => NOW,
        onPhase(phase) {
          if (phase === 'file-published') throw new Error('injected file-first crash');
        },
        write() {},
      })
    ).rejects.toThrow('injected file-first crash');
    const original = JSON.parse(readFileSync(outputPath, 'utf8')) as {
      requestId: string;
      tokenId: string;
    };
    writeFileSync(outputPath, `${JSON.stringify({ ...original, extra: true })}\n`, 'utf8');
    const malformed = readFileSync(outputPath, 'utf8');

    await expect(runOpenKitOperatorCli(args, { now: () => NOW, write() {} })).rejects.toThrow(
      expect.objectContaining({ code: 'recovery_required' })
    );
    expect(readFileSync(outputPath, 'utf8')).toBe(malformed);
    const coreDb = openCoreDb(dataRoot);
    try {
      expect(
        coreDb.sqlite
          .prepare('SELECT count(*) AS count FROM openkit_access_tokens WHERE token_id = ?')
          .get(original.tokenId)
      ).toEqual({ count: 0 });
      expect(
        coreDb.sqlite
          .prepare('SELECT count(*) AS count FROM audit_events WHERE request_id = ?')
          .get(original.requestId)
      ).toEqual({ count: 0 });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('reports the redacted cause of an unreadable inactive envelope', async () => {
    const dataRoot = createRecoveryDataRoot();
    const outputPath = join(dataRoot, 'unreadable-inactive.json');
    const args = recoveryArgs(dataRoot, outputPath);

    await expect(
      runOpenKitOperatorCli(args, {
        now: () => NOW,
        onPhase(phase) {
          if (phase === 'file-published') throw new Error('injected file-first crash');
        },
        write() {},
      })
    ).rejects.toThrow('injected file-first crash');
    const original = JSON.parse(readFileSync(outputPath, 'utf8')) as { token: string };
    writeFileSync(outputPath, `{"token":"${original.token}",`, 'utf8');
    const damaged = readFileSync(outputPath, 'utf8');
    const operatorEvents: unknown[][] = [];
    const consoleError = vi.spyOn(console, 'error').mockImplementation((...args) => {
      operatorEvents.push(args);
    });

    let failure: unknown;
    try {
      failure = await runOpenKitOperatorCli(args, { now: () => NOW, write() {} }).catch(
        (error) => error
      );
    } finally {
      consoleError.mockRestore();
    }

    expect(failure).toMatchObject({ code: 'recovery_required' });
    expect((failure as Error).cause).toBeInstanceOf(SyntaxError);
    expect(readFileSync(outputPath, 'utf8')).toBe(damaged);
    expect(operatorEvents).toHaveLength(1);
    expect(operatorEvents[0]?.[0]).toBe('admin_recovery_replaced_error');
    expect(operatorEvents[0]?.[1]).toMatchObject({
      causes: [{ class: 'SyntaxError', code: null, message: '[redacted]' }],
      stage: 'parse-envelope',
    });
    expect(JSON.stringify(operatorEvents)).not.toContain(original.token);
    expect(JSON.stringify(operatorEvents)).not.toContain(outputPath);
  });

  it('fails closed for contradictory Token, Audit, file, and retry-input states', async () => {
    const cases = [
      {
        name: 'different-canonical-token',
        mutate(
          _coreDb: ReturnType<typeof openCoreDb>,
          fixture: Awaited<ReturnType<typeof completeRecoveryFixture>>
        ) {
          writeFileSync(
            fixture.outputPath,
            `${JSON.stringify({
              ...fixture.envelope,
              tokenId: 'tok_00000000-0000-5000-8000-000000000001',
            })}\n`,
            'utf8'
          );
        },
        tokenCount: 1,
        auditCount: 1,
      },
      {
        name: 'token-hash-mismatch',
        mutate(
          coreDb: ReturnType<typeof openCoreDb>,
          fixture: Awaited<ReturnType<typeof completeRecoveryFixture>>
        ) {
          coreDb.sqlite
            .prepare('UPDATE openkit_access_tokens SET token_hash = ? WHERE token_id = ?')
            .run(`sha256:${'0'.repeat(64)}`, fixture.envelope.tokenId);
        },
        tokenCount: 1,
        auditCount: 1,
      },
      {
        name: 'token-without-audit',
        mutate(
          coreDb: ReturnType<typeof openCoreDb>,
          fixture: Awaited<ReturnType<typeof completeRecoveryFixture>>
        ) {
          coreDb.sqlite
            .prepare('DELETE FROM audit_events WHERE request_id = ?')
            .run(fixture.envelope.requestId);
        },
        tokenCount: 1,
        auditCount: 0,
      },
      {
        name: 'audit-without-token',
        mutate(
          coreDb: ReturnType<typeof openCoreDb>,
          fixture: Awaited<ReturnType<typeof completeRecoveryFixture>>
        ) {
          coreDb.sqlite
            .prepare('DELETE FROM openkit_access_tokens WHERE token_id = ?')
            .run(fixture.envelope.tokenId);
        },
        tokenCount: 0,
        auditCount: 1,
      },
      {
        name: 'workspace-owned-audit',
        mutate(
          coreDb: ReturnType<typeof openCoreDb>,
          fixture: Awaited<ReturnType<typeof completeRecoveryFixture>>
        ) {
          coreDb.sqlite
            .prepare('UPDATE audit_events SET workspace_id = ? WHERE request_id = ?')
            .run('ws_00000000-0000-7216-98b5-830a474e9ed0', fixture.envelope.requestId);
        },
        tokenCount: 1,
        auditCount: 1,
      },
      {
        name: 'retained-token-with-lost-file-and-audit',
        mutate(
          coreDb: ReturnType<typeof openCoreDb>,
          fixture: Awaited<ReturnType<typeof completeRecoveryFixture>>
        ) {
          coreDb.sqlite
            .prepare('DELETE FROM audit_events WHERE request_id = ?')
            .run(fixture.envelope.requestId);
          unlinkSync(fixture.outputPath);
        },
        tokenCount: 1,
        auditCount: 0,
      },
      {
        name: 'changed-retry-expiry',
        mutate() {},
        expiresAt: '2026-09-02T13:00:00.000Z',
        tokenCount: 1,
        auditCount: 1,
      },
    ];

    for (const testCase of cases) {
      const fixture = await completeRecoveryFixture(`${testCase.name}.json`);
      const coreDb = openCoreDb(fixture.dataRoot);
      try {
        testCase.mutate(coreDb, fixture);
      } finally {
        coreDb.sqlite.close();
      }
      const retainedFile = existsSync(fixture.outputPath)
        ? readFileSync(fixture.outputPath, 'utf8')
        : null;

      await expect(
        runOpenKitOperatorCli(
          recoveryArgs(fixture.dataRoot, fixture.outputPath, testCase.expiresAt ?? EXPIRES_AT),
          { now: () => NOW, write() {} }
        ),
        testCase.name
      ).rejects.toThrow(expect.objectContaining({ code: 'recovery_required' }));
      if (testCase.name === 'retained-token-with-lost-file-and-audit') {
        expect(existsSync(fixture.outputPath), testCase.name).toBe(false);
      } else {
        expect(readFileSync(fixture.outputPath, 'utf8'), testCase.name).toBe(retainedFile);
      }

      const after = openCoreDb(fixture.dataRoot);
      try {
        expect(
          after.sqlite
            .prepare('SELECT count(*) AS count FROM openkit_access_tokens WHERE token_id = ?')
            .get(fixture.envelope.tokenId),
          testCase.name
        ).toEqual({ count: testCase.tokenCount });
        expect(
          after.sqlite
            .prepare('SELECT count(*) AS count FROM audit_events WHERE request_id = ?')
            .get(fixture.envelope.requestId),
          testCase.name
        ).toEqual({ count: testCase.auditCount });
      } finally {
        after.sqlite.close();
      }
    }
  });

  it('returns the same completed summary after a post-commit crash without duplicates', async () => {
    const dataRoot = createRecoveryDataRoot();
    const outputPath = join(dataRoot, 'post-commit-crash.json');
    const args = recoveryArgs(dataRoot, outputPath);

    await expect(
      runOpenKitOperatorCli(args, {
        now: () => NOW,
        onPhase(phase) {
          if (phase === 'transaction-committed') throw new Error('injected post-commit crash');
        },
        write() {},
      })
    ).rejects.toThrow('injected post-commit crash');
    const envelope = JSON.parse(readFileSync(outputPath, 'utf8')) as {
      requestId: string;
      tokenId: string;
    };
    const result = await runOpenKitOperatorCli(args, { now: () => NOW, write() {} });
    expectRecordedOnce(dataRoot, envelope, result);
  });
});
