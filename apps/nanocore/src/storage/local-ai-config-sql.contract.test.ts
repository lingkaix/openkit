import { LOCAL_AI_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import type { ActorRef } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { ConfigPolicyAuthorizer, ConfigSqlHandle } from '../config/config-spine-contract.js';
import { ensureConfigSpineSchema } from '../config/config-spine-sql.js';
import {
  readLocalAiBackendConfigInTx,
  updateLocalAiBackendConfigInTx,
} from '../local-ai/local-ai-config-sql.js';

function makeDb(): ConfigSqlHandle {
  const db = new Database(':memory:');
  const tx: ConfigSqlHandle = {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => ({
      changes: db.prepare(sql).run(...params).changes,
    }),
  };
  ensureConfigSpineSchema(tx, 'server');
  return tx;
}

const ADMIN: ActorRef = { kind: 'user', id: 'usr_admin' };
const ALLOW_ALL: ConfigPolicyAuthorizer = () => ({ allowed: true });

describe('S2 Local AI SQL configuration and license consent guard', () => {
  const targetGeneration = 'sha256:' + '1'.repeat(64);
  it('refuses silently asserting license acceptance from text alone and permits thread/enable edits under existing consent', () => {
    const enableInputSchema = LOCAL_AI_OPERATION_DEFINITIONS['local-ai.enable'].inputSchema;
    expect(
      enableInputSchema.safeParse({ backendId: 'llama-cpp', acceptLicense: false }).success
    ).toBe(false);
    expect(enableInputSchema.safeParse({ backendId: 'llama-cpp' }).success).toBe(false);
    expect(
      enableInputSchema.safeParse({ backendId: 'llama-cpp', acceptLicense: true }).success
    ).toBe(true);

    const tx = makeDb();
    const candidate = {
      schemaVersion: 1 as const,
      backendId: 'llama-cpp' as const,
      enabled: true,
      selectedModelId: 'qwen-7b',
      threads: 4,
      licenseAcceptance: {
        acceptedAt: '2026-12-28T00:00:00.000Z',
        modelId: 'qwen-7b',
      },
    };

    expect(() =>
      updateLocalAiBackendConfigInTx(tx, {
        backendId: 'llama-cpp',
        expectedReadSet: { expectedRevision: null, targetGeneration, dependencies: [] },
        candidate,
        explicitConsentConfirmed: false,
        proposer: ADMIN,
        reason: 'Template apply without consent',
        decisionId: 'dec_1',
        auditEventId: 'aud_1',
        publishedAt: '2026-12-28T00:00:00.000Z',
        targetGeneration,
        requestKey: 'req_1',
        authorizer: ALLOW_ALL,
      })
    ).toThrow(/explicit license consent/i);

    const rev1 = updateLocalAiBackendConfigInTx(tx, {
      backendId: 'llama-cpp',
      expectedReadSet: { expectedRevision: null, targetGeneration, dependencies: [] },
      candidate,
      explicitConsentConfirmed: true,
      proposer: ADMIN,
      reason: 'Enable with explicit consent',
      decisionId: 'dec_2',
      auditEventId: 'aud_2',
      publishedAt: '2026-12-28T00:01:00.000Z',
      targetGeneration,
      requestKey: 'req_2',
      authorizer: ALLOW_ALL,
    });
    expect(readLocalAiBackendConfigInTx(tx, 'llama-cpp')?.document?.threads).toBe(4);

    // Changing threads only (same model & terms) requires no re-consent.
    const rev2 = updateLocalAiBackendConfigInTx(tx, {
      backendId: 'llama-cpp',
      expectedReadSet: {
        expectedRevision: rev1.revision.revisionId,
        targetGeneration,
        dependencies: [],
      },
      candidate: { ...candidate, threads: 6 },
      explicitConsentConfirmed: false,
      proposer: ADMIN,
      reason: 'Tune threads',
      decisionId: 'dec_3',
      auditEventId: 'aud_3',
      publishedAt: '2026-12-28T00:02:00.000Z',
      targetGeneration,
      requestKey: 'req_3',
      authorizer: ALLOW_ALL,
    });
    expect(rev2.revision.document?.threads).toBe(6);
  });
});
