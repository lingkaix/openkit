import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InjectionVisibility } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { provisionVaultWorkspace } from '../storage/test-support/vault-retained-fixtures.js';
import { createVaultInjectionPlan, getVaultInjectionPlan } from '../vault-injection-plans.js';
import {
  type CreateVaultInjectionReceiptInput,
  createVaultInjectionReceipt,
  getVaultInjectionReceipt,
  type VaultInjectionReceiptRecord,
} from '../vault-injection-receipts.js';
import { createVaultGrant, revokeVaultGrant } from './vault-grants.js';
import { createVaultReference, revokeVaultReference } from './vault-references.js';

/**
 * Drops the retained historical exposure clock. Receipt create does not accept that read field (M7).
 *
 * @param record Stored receipt, including its read projection.
 * @returns Create input with every other stored fact.
 */
function receiptCreateInput(record: VaultInjectionReceiptRecord): CreateVaultInjectionReceiptInput {
  return {
    receiptId: record.receiptId,
    planId: record.planId,
    grantId: record.grantId,
    agentSessionId: record.agentSessionId,
    capabilityCallId: record.capabilityCallId,
    backendSummary: record.backendSummary,
    injectedAt: record.injectedAt,
    expiresAt: record.expiresAt,
    attemptId: record.attemptId,
    exposureClass: record.exposureClass,
    revocationStatus: record.revocationStatus,
    auditEventId: record.auditEventId,
  };
}

const visibilities: readonly InjectionVisibility[] = [
  'gateway-only',
  'backend-provider',
  'runtime-env',
  'runtime-file',
  'runtime-token',
  'external-handle',
];

describe('Vault receipt revocation projection', () => {
  for (const source of ['grant', 'reference'] as const) {
    it(`projects ${source} revocation from receipt visibility without changing completion`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'openkit-revocation-projection-'));
      const db = openCoreDb(root);
      try {
        applyMigrations(db);
        const workspaceId = allocateEntityId('ws');
        provisionVaultWorkspace(db, workspaceId);
        const referenceId = allocateEntityId('vault');
        const grantId = allocateEntityId('grant');
        await createVaultReference(db, {
          referenceId,
          ownerScope: 'server',
          displayName: 'Synthetic credential',
          secretKind: 'repository-token',
          backendKind: 'encrypted-file',
        });
        await createVaultGrant(db, {
          grantId,
          vaultReferenceId: referenceId,
          ownerScope: 'workspace',
          workspaceId,
          allowedInjectionPaths: visibilities,
          lifetime: 'workspace',
        });
        const receipts = [];
        for (const injectionVisibility of visibilities) {
          const planId = randomUUID();
          await createVaultInjectionPlan(db, {
            planId,
            grantId,
            injectionVisibility,
            targetPath: injectionVisibility === 'runtime-file' ? '/run/synthetic' : null,
            targetEnvVarName: injectionVisibility === 'runtime-env' ? 'SYNTHETIC_CREDENTIAL' : null,
            expirationBehavior: 'grant-lifetime',
            revocationBehavior: 'deny-new-use',
            redactionRule: 'no-secret-material',
            backendCapabilityRequirement: 'encrypted-file:resolve',
          });
          const receipt = await createVaultInjectionReceipt(db, {
            receiptId: randomUUID(),
            planId,
            grantId,
            agentSessionId: allocateEntityId('as'),
            backendSummary: 'Synthetic completion',
            injectedAt: '2026-10-16T00:00:00.000Z',
            revocationStatus: 'active',
          });
          expect(receipt.exposureEndedAt).toBeNull();
          receipts.push({ visibility: injectionVisibility, receipt });
        }
        const original = receipts[0]!.receipt;
        const missingPlanId = randomUUID();
        await createVaultInjectionPlan(db, {
          ...getVaultInjectionPlan(db, original.planId)!,
          planId: missingPlanId,
        });
        const unknown = await createVaultInjectionReceipt(db, {
          ...receiptCreateInput(original),
          receiptId: randomUUID(),
          planId: missingPlanId,
        });
        db.sqlite.prepare('DELETE FROM vault_injection_plans WHERE plan_id = ?').run(missingPlanId);
        const settled = await createVaultInjectionReceipt(db, {
          ...receiptCreateInput(original),
          receiptId: randomUUID(),
          revocationStatus: 'revoked',
        });
        const revoke = async () =>
          source === 'grant'
            ? await revokeVaultGrant(db, { grantId })
            : await revokeVaultReference(db, { referenceId });
        await revoke();
        for (const { visibility, receipt } of receipts) {
          expect(getVaultInjectionReceipt(db, receipt.receiptId)).toEqual({
            ...receipt,
            revocationStatus: visibility === 'gateway-only' ? 'revoked' : 'stale-session',
          });
          expect(getVaultInjectionPlan(db, receipt.planId)?.status).toBe('revoked');
        }
        expect(getVaultInjectionReceipt(db, unknown.receiptId)).toEqual({
          ...unknown,
          revocationStatus: 'stale-session',
        });
        expect(getVaultInjectionReceipt(db, settled.receiptId)).toEqual(settled);
        await revoke();
        expect(getVaultInjectionReceipt(db, receipts[0]!.receipt.receiptId)?.revocationStatus).toBe(
          'revoked'
        );
      } finally {
        await shutdownControlStoreWorkerClient();
        db.sqlite.close();
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
