// openkit-test-platform: posix
// Contract: A-VLT-11, A-PRT-106 — bundled CLI Workspace Vault creation sends header x-openkit-request-id, replays idempotently, refuses conflicting content, and never prints secrets.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

const bundledCli = fileURLToPath(
  new URL('../../../../skills/openkit-ops/scripts/openkit', import.meta.url)
);

interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly envelope: Record<string, unknown>;
}

function runBundledCli(
  baseUrl: string,
  token: string,
  operation: string,
  input: Readonly<Record<string, unknown>>
): Promise<CliRunResult> {
  const env = {
    ...process.env,
    OPENKIT_NANOCORE_URL: baseUrl,
    OPENKIT_NANOCORE_TOKEN: token,
  };
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [bundledCli, 'ops', 'call', operation, '--input', '-'],
      { env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const exitCode = error ? error.code : 0;
        if (typeof exitCode !== 'number') {
          reject(new Error(`Bundled CLI did not complete for ${operation}: ${stderr}`));
          return;
        }
        try {
          resolve({ exitCode, stdout, stderr, envelope: JSON.parse(stdout) });
        } catch {
          reject(new Error(`Bundled CLI returned invalid JSON for ${operation}: ${stdout}`));
        }
      }
    );
    child.stdin?.end(JSON.stringify(input));
  });
}

afterAll(async () => {
  await disposeCores();
});

describe('bundled CLI Workspace Vault creation request identity', () => {
  it('creates, replays without duplicating, and refuses conflicting content for vault.secret-create and vault.grant-create', async () => {
    const team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const { workspaceId, administrator } = team;

    const { token: adminToken, record: adminRecord } = ok(
      await core.call(
        'token.create',
        {
          scope: 'server-admin',
          workspaceIds: [],
          ownerUserId: administrator.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    );
    ok(
      await core.call(
        'token.set-delegation',
        { tokenId: adminRecord.tokenId, enabled: true },
        administrator.session
      )
    );

    const secretA = ['secret', 'ws', 'cli', randomUUID().slice(0, 8)].join('_');
    const secretB = ['secret', 'ws', 'alt', randomUUID().slice(0, 8)].join('_');
    const secretPayload = {
      workspaceId,
      secretKind: 'mcp-credential',
      material: secretA,
      destinations: ['https://tools.example.test'],
    };

    // 1. vault.secret-create once (without caller requestId) -> succeeds and exposes replay requestId.
    const createdSecret = await runBundledCli(
      core.baseUrl,
      adminToken,
      'vault.secret-create',
      secretPayload
    );
    expect(createdSecret.exitCode, createdSecret.stdout).toBe(0);
    expect(createdSecret.envelope.ok).toBe(true);
    const secretRequestId = createdSecret.envelope.requestId as string;
    expect(secretRequestId).toMatch(/^[0-9a-f-]{36}$/i);
    const createdSecretData = createdSecret.envelope.data as { referenceId: string };
    expect(createdSecretData.referenceId).toBeTruthy();
    expect(`${createdSecret.stdout}${createdSecret.stderr}`).not.toContain(secretA);

    // 2. Repeat vault.secret-create with the SAME requestId and content -> returns exact same record (1 total).
    const replayedSecret = await runBundledCli(core.baseUrl, adminToken, 'vault.secret-create', {
      ...secretPayload,
      requestId: secretRequestId,
    });
    expect(replayedSecret.exitCode, replayedSecret.stdout).toBe(0);
    expect(replayedSecret.envelope.requestId).toBe(secretRequestId);
    expect((replayedSecret.envelope.data as { referenceId: string }).referenceId).toBe(
      createdSecretData.referenceId
    );
    expect(`${replayedSecret.stdout}${replayedSecret.stderr}`).not.toContain(secretA);

    const refsAfterReplay = ok(
      await core.call('vault.reference-list', { workspaceId }, administrator.session)
    ) as { items: { referenceId: string }[] };
    expect(refsAfterReplay.items).toHaveLength(1);

    // 3. Repeat vault.secret-create with the SAME requestId and DIFFERENT content -> refused (still 1 record).
    const conflictingSecret = await runBundledCli(core.baseUrl, adminToken, 'vault.secret-create', {
      ...secretPayload,
      material: secretB,
      requestId: secretRequestId,
    });
    expect(conflictingSecret.exitCode, conflictingSecret.stdout).toBe(4);
    expect(conflictingSecret.envelope.ok).toBe(false);
    expect(conflictingSecret.envelope.requestId).toBe(secretRequestId);
    expect((conflictingSecret.envelope.error as { code?: string })?.code).toBe(
      'idempotency_key_conflict'
    );
    expect(`${conflictingSecret.stdout}${conflictingSecret.stderr}`).not.toContain(secretA);
    expect(`${conflictingSecret.stdout}${conflictingSecret.stderr}`).not.toContain(secretB);

    const refsAfterConflict = ok(
      await core.call('vault.reference-list', { workspaceId }, administrator.session)
    ) as { items: { referenceId: string }[] };
    expect(refsAfterConflict.items).toHaveLength(1);

    // 4. Repeat vault.secret-create WITHOUT requestId -> new request creates a second record.
    const secondSecret = await runBundledCli(
      core.baseUrl,
      adminToken,
      'vault.secret-create',
      secretPayload
    );
    expect(secondSecret.exitCode, secondSecret.stdout).toBe(0);
    expect(secondSecret.envelope.requestId).not.toBe(secretRequestId);
    expect((secondSecret.envelope.data as { referenceId: string }).referenceId).not.toBe(
      createdSecretData.referenceId
    );
    const refsAfterSecond = ok(
      await core.call('vault.reference-list', { workspaceId }, administrator.session)
    ) as { items: { referenceId: string }[] };
    expect(refsAfterSecond.items).toHaveLength(2);

    // 5. vault.grant-create once (without caller requestId) -> succeeds and exposes replay requestId.
    const grantPayload = {
      workspaceId,
      referenceId: createdSecretData.referenceId,
      injectionPath: 'gateway-only',
      destination: 'https://tools.example.test',
    };
    const createdGrant = await runBundledCli(
      core.baseUrl,
      adminToken,
      'vault.grant-create',
      grantPayload
    );
    expect(createdGrant.exitCode, createdGrant.stdout).toBe(0);
    expect(createdGrant.envelope.ok).toBe(true);
    const grantRequestId = createdGrant.envelope.requestId as string;
    expect(grantRequestId).toMatch(/^[0-9a-f-]{36}$/i);
    const createdGrantData = createdGrant.envelope.data as { grantId: string };
    expect(createdGrantData.grantId).toBeTruthy();

    // 6. Repeat vault.grant-create with the SAME requestId and content -> exact same grant (1 total).
    const replayedGrant = await runBundledCli(core.baseUrl, adminToken, 'vault.grant-create', {
      ...grantPayload,
      requestId: grantRequestId,
    });
    expect(replayedGrant.exitCode, replayedGrant.stdout).toBe(0);
    expect(replayedGrant.envelope.requestId).toBe(grantRequestId);
    expect((replayedGrant.envelope.data as { grantId: string }).grantId).toBe(
      createdGrantData.grantId
    );
    const grantsAfterReplay = ok(
      await core.call('vault.grant-list', { workspaceId }, administrator.session)
    ) as { items: { grantId: string }[] };
    expect(grantsAfterReplay.items).toHaveLength(1);

    // 7. Repeat vault.grant-create with the SAME requestId and DIFFERENT content -> refused (still 1 grant).
    const conflictingGrant = await runBundledCli(core.baseUrl, adminToken, 'vault.grant-create', {
      ...grantPayload,
      destination: 'https://other.example.test',
      requestId: grantRequestId,
    });
    expect(conflictingGrant.exitCode, conflictingGrant.stdout).toBe(4);
    expect(conflictingGrant.envelope.ok).toBe(false);
    expect(conflictingGrant.envelope.requestId).toBe(grantRequestId);
    expect((conflictingGrant.envelope.error as { code?: string })?.code).toBe(
      'idempotency_key_conflict'
    );
    const grantsAfterConflict = ok(
      await core.call('vault.grant-list', { workspaceId }, administrator.session)
    ) as { items: { grantId: string }[] };
    expect(grantsAfterConflict.items).toHaveLength(1);

    // 8. Repeat vault.grant-create WITHOUT requestId -> new request creates a second grant.
    const secondGrant = await runBundledCli(
      core.baseUrl,
      adminToken,
      'vault.grant-create',
      grantPayload
    );
    expect(secondGrant.exitCode, secondGrant.stdout).toBe(0);
    expect(secondGrant.envelope.requestId).not.toBe(grantRequestId);
    expect((secondGrant.envelope.data as { grantId: string }).grantId).not.toBe(
      createdGrantData.grantId
    );
    const grantsAfterSecond = ok(
      await core.call('vault.grant-list', { workspaceId }, administrator.session)
    ) as { items: { grantId: string }[] };
    expect(grantsAfterSecond.items).toHaveLength(2);
  }, 60_000);
});
