import {
  nanoHostIncarnationIdFromBackendSessionId,
  SandboxParticipantIncarnationSchema,
  SandboxPhysicalStopResultSchema,
} from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { CreateReceiptReportSchema } from '../runtime/nanohost-create-receipt.js';
import { createNanoHostEffectRequest } from '../runtime/nanohost-effect-identity.js';
import {
  getWorkerBackendSession,
  matchesNanoHostSandboxBindingIncarnation,
} from '../runtime/worker-backend-session-records.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';

import { RetirementInspectionReceiptSchema } from './core-journal-codecs.js';

const uuid = '019af584-1234-7abc-8123-456789abcdef';
const incarnationId = `sbxi_${uuid}`;
const epoch = `hepoch_${uuid}`;
const locator = 'nh-keplbp5c6sa3ohuf';
const backendSessionId = `${incarnationId}-4ee8b09a747f9257`;
const requestId = 'a'.repeat(64);
const hostBinding = { mappingVersion: 1, locator, backendSessionId };

describe('Frozen Core Sandbox identity boundary', () => {
  it('refuses a Host package binding as a Core session even before Create', () => {
    expect(() => nanoHostIncarnationIdFromBackendSessionId(backendSessionId)).toThrow(/NanoHost/);
    expect(() =>
      createNanoHostEffectRequest(
        { backendSessionId, packageSnapshotId: 'snapshot_producer_pin' },
        'attempt',
        'image.acquire',
        { imageReference: 'image' }
      )
    ).toThrow(/NanoHost/);
  });
  it('rejects pre-final Native rows and never treats a prefix as the same physical binding', () => {
    const owner = openNanoHostTestOwner();
    owner.setup((sqlite) => {
      sqlite
        .prepare(`INSERT INTO worker_backend_sessions
        (attempt_id,workspace_id,thread_id,turn_id,launch_id,package_snapshot_id,backend_kind,
        deployment_id,backend_session_id,staging_directory_ref,workspace_handoff_state,state,created_at,
        updated_at,runtime_target_id,origin_physical_epoch,backend_lineage_json,sandbox_binding_ref)
        VALUES ('attempt','workspace','thread','turn','launch','package','openshell','deployment',
        ?, 'stage', 'pending','materialized','now','now','host',?,'{"imageRef":"image"}','binding')`)
        .run(incarnationId, epoch);
    });
    expect(getWorkerBackendSession(owner, 'attempt')?.backendSessionId).toBe(incarnationId);
    expect(matchesNanoHostSandboxBindingIncarnation(owner, 'binding', incarnationId)).toBe(true);
    for (const invalid of [backendSessionId, locator]) {
      owner.setup((sqlite) => {
        sqlite
          .prepare('UPDATE worker_backend_sessions SET backend_session_id=? WHERE attempt_id=?')
          .run(invalid, 'attempt');
      });
      expect(() => getWorkerBackendSession(owner, 'attempt')).toThrow(/NanoHost Sandbox/);
      expect(matchesNanoHostSandboxBindingIncarnation(owner, 'binding', incarnationId)).toBe(false);
    }
  });
  it('requires a Core incarnation in participant and Stop records', () => {
    const participant = (sandboxId: string) =>
      SandboxParticipantIncarnationSchema.parse({
        workspaceId: `ws_${uuid}`,
        dbGeneration: 1,
        incarnationId,
        sandboxId,
      });
    const stop = (sandboxId: string) =>
      SandboxPhysicalStopResultSchema.parse({
        requestId,
        state: 'deleted',
        proofKind: 'exact',
        incarnationId,
        sandboxId,
        originPhysicalEpoch: epoch,
        observingPhysicalEpoch: epoch,
      });
    const proof = stop(incarnationId);
    // P3/S12 & Contract Evolution: Stop authority is closed and requires canonical sbxi_ identity.
    // Process groups and top-level attachmentGeneration are not physical Stop credentials.
    expect(
      SandboxPhysicalStopResultSchema.safeParse({
        ...proof,
        attachmentGeneration: 'pg-u2-a101',
      }).success
    ).toBe(false);
    expect(
      SandboxPhysicalStopResultSchema.safeParse({
        ...proof,
        attachmentGeneration: 1,
      }).success
    ).toBe(false);
    expect(
      SandboxPhysicalStopResultSchema.safeParse({
        ...proof,
        processGroup: 'pg-u2-a101',
      }).success
    ).toBe(false);
    expect(
      SandboxPhysicalStopResultSchema.safeParse({
        ...proof,
        incarnationId: 'pg-u2-a101',
      }).success
    ).toBe(false);
    expect(
      SandboxPhysicalStopResultSchema.safeParse({
        ...proof,
        sandboxId: 'pg-u2-a101',
      }).success
    ).toBe(false);
    for (const read of [participant, stop]) {
      expect(read(incarnationId)).toHaveProperty('sandboxId', incarnationId);
      expect(() => read(locator)).toThrow(/Sandbox/);
      expect(() => read(backendSessionId)).toThrow(/Sandbox/);
    }
  });
  it('rejects a locator retained in a journal retirement inspection', () => {
    const inspect = (sandboxId: string) =>
      RetirementInspectionReceiptSchema.parse({
        observer: {
          targetId: 'target',
          identityId: 'host',
          deploymentId: 'deployment',
          connectionGeneration: 1,
          physicalEpoch: epoch,
          receiptStoreId: 'store',
        },
        requestId,
        result: {
          storageRef: 'volume',
          state: 'attached',
          layoutDigest: null,
          scopeDigest: null,
          attachment: { generation: 1, sandboxId },
          capacity: { availableBytes: 2, totalBytes: 4 },
          targets: [],
        },
      });
    expect(inspect(incarnationId).result).toHaveProperty('attachment.sandboxId', incarnationId);
    expect(() => inspect(locator)).toThrow(/Sandbox/);
    expect(() => inspect(backendSessionId)).toThrow(/Sandbox/);
  });
  it('keeps the Host projections only in receipt evidence', () => {
    const report = (sandboxId: string) =>
      CreateReceiptReportSchema.parse({
        schemaVersion: 1,
        storeInstanceId: 'b'.repeat(64),
        currentPhysicalEpoch: epoch,
        lastReadinessGeneration: 1,
        reports: [
          {
            requestId,
            status: 'admitted',
            record: {
              schemaVersion: 1,
              requestId,
              operation: 'sandbox.create',
              attemptId: 'attempt',
              identityId: 'host',
              deploymentId: 'deployment',
              originPhysicalEpoch: epoch,
              sandboxId,
              storageRef: 'volume',
              attachmentGeneration: 1,
              outcome: null,
              extensions: { hostBinding },
            },
          },
        ],
      });
    expect(report(incarnationId).reports[0]?.record?.extensions.hostBinding).toEqual(hostBinding);
    expect(() => report(locator)).toThrow(/Sandbox/);
    expect(() => report(backendSessionId)).toThrow(/Sandbox/);
  });
});
