import { LaunchIdSchema, ThreadIdSchema, TurnIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { WorkspaceReconciliationRecordSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  RawWorkspaceCaptureV1Schema,
  StoredCollectionResultSchema,
  WorkspaceCaptureObservationSchema,
  WorkspaceCollectionIdentitySchema,
} from '../runtime/workspace-snapshot-chain.js';

/** Original Core anchor facts consumed by the Workspace tuple, without unrelated session state. */
export const WorkspaceCaptureAnchorSchema = z.object({
  attemptId: z.string().min(1),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  launchId: LaunchIdSchema,
  packageSnapshotId: z.string().min(1),
  backendKind: z.string().min(1),
  backendSessionId: z.string().min(1),
  sandboxBindingRef: z.string().min(1),
  state: z.enum([
    'materializing',
    'materialized',
    'launching',
    'cleanup-pending',
    'cleanup-failed',
    'physical-cleaned',
    'cleaned',
  ]),
});
const identity = { identity: WorkspaceCollectionIdentitySchema };
const source = { source: RawWorkspaceCaptureV1Schema.nullable() };
const anchor = { anchor: WorkspaceCaptureAnchorSchema.strict() };
/** Exact original claim, acceptance/completion and recovery stages; raw bytes never enter JSON. */
export const ControlWorkspaceCaptureSchema = z
  .discriminatedUnion('action', [
    z
      .object({
        action: z.literal('claim'),
        ...identity,
        ...anchor,
        successorAttemptId: z.string().min(1).optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal('accept'),
        ...identity,
        ...source,
        result: WorkspaceCaptureObservationSchema,
        idleAnchor: WorkspaceCaptureAnchorSchema.strict().nullable(),
      })
      .strict(),
    z.object({ action: z.literal('recover'), ...identity, ...anchor, ...source }).strict(),
    z.object({ action: z.literal('complete'), ...identity, ...anchor, ...source }).strict(),
  ])
  .refine(
    (value) =>
      (!('anchor' in value) || value.anchor.workspaceId === value.identity.workspaceId) &&
      (!('idleAnchor' in value) ||
        !value.idleAnchor ||
        value.idleAnchor.workspaceId === value.identity.workspaceId)
  );
/** One closed internal Workspace publication, not a new retained or public shape. */
export type ControlWorkspaceCapture = z.infer<typeof ControlWorkspaceCaptureSchema>;

/** Original outcome or reconciliation result, sent only after the covering FULL commit. */
export const ControlWorkspaceCaptureResultSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('receipt'),
      receipt: z
        .object({
          identity: WorkspaceCollectionIdentitySchema,
          result: StoredCollectionResultSchema,
          candidate: z
            .object({
              byteLength: z.number().int().positive(),
              sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
            })
            .strict()
            .nullable(),
          isLink: z.boolean(),
          credentialCheck: z.literal('passed'),
        })
        .strict(),
    })
    .strict(),
  z.object({ kind: z.literal('recovery'), record: WorkspaceReconciliationRecordSchema }).strict(),
]);
/** Closed result of the original Workspace stage. */
export type ControlWorkspaceCaptureResult = z.infer<typeof ControlWorkspaceCaptureResultSchema>;
