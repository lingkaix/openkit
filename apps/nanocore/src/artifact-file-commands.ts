import type { Readable } from 'node:stream';
import {
  type CommitArtifactFileVersionRequest,
  type CommitArtifactVersionRequest,
  type CommitArtifactVersionResponse,
  type ImportWorkspaceArtifactRequest,
  ImportWorkspaceArtifactResponseSchema,
} from '@openkit/app-api-schemas';
import { deriveEntityId, responsibleUserIdForActor, writeRetainedV1 } from '@openkit/protocol';
import { ArtifactAuthorityError } from './artifact-authority.js';
import { type CommandRequestRecord, commandRequestKey, type FsStore } from './lib/store.js';
import type { AdmittedOperationContext } from './operation-contract.js';
import { isSqliteError, OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';
import {
  type InflightIdempotentCommand,
  runIdempotentCommand,
} from './runtime/idempotent-command.js';
import type {
  FileStorageAdmission,
  FileStorageReservation,
} from './storage/artifacts/file-admission.js';
import {
  ArtifactPayloadCleanupError,
  stageArtifactPayload,
} from './storage/artifacts/file-payload.js';
import { withCanonicalFileWriteAdmission } from './storage/canonical-write-capacity.js';
import { commandInputHash } from './storage/control-store-input.js';
import { ControlStoreWorkerError } from './storage/control-store-worker-error.js';
import type { WorkspaceDb } from './storage/db.js';
import { resolveDataRootPath } from './storage/fs-layout.js';

/** Imports one streamed original through the existing Artifact and command receipt owners. */
export async function importArtifactFile(input: {
  readonly store: FsStore;
  readonly workspaceDb: WorkspaceDb;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly admission: FileStorageAdmission;
  readonly metadata: ImportWorkspaceArtifactRequest & { readonly workspaceId: string };
  readonly context: AdmittedOperationContext;
  readonly source: Readable;
  /** Rechecks live authority after capture, without trusting the original admission forever. */
  readonly assertAuthorized: () => void;
}) {
  const { store, workspaceDb, metadata, context } = input;
  const actorId = responsibleUserIdForActor(context.actorRef);
  if (!actorId || workspaceDb.workspaceId !== metadata.workspaceId) {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }
  input.assertAuthorized();
  store.getWorkspace(metadata.workspaceId);
  const artifactId = deriveEntityId('ar', [
    context.actorRef,
    metadata.workspaceId,
    'artifact.import',
    metadata.requestId,
  ]);
  let reservation: FileStorageReservation | undefined;
  let staged: Awaited<ReturnType<typeof stageArtifactPayload>> | undefined;
  let cleanupUnproved = false;
  let artifactCreated = false;
  const failures: unknown[] = [];
  let response: ReturnType<typeof ImportWorkspaceArtifactResponseSchema.parse> | undefined;
  try {
    response = await runIdempotentCommand({
      store,
      workspaceDb,
      inflightCommands: input.inflightCommands,
      command: 'artifact.import',
      requestId: metadata.requestId,
      scope: { actorId, workspaceId: metadata.workspaceId },
      input: {
        title: metadata.title,
        mediaType: metadata.mediaType,
        contentDigest: metadata.contentDigest,
        byteLength: metadata.byteLength,
      },
      responseKind: 'artifact',
      execute: async (receipt) => {
        if (
          store.listArtifacts(metadata.workspaceId).some((artifact) => artifact.id === artifactId)
        ) {
          throw new ArtifactAuthorityError(
            'recovery_required',
            'The request-owned Artifact already exists without an accepted receipt.'
          );
        }
        const workspaceRoot = resolveDataRootPath(
          workspaceDb.dataRoot,
          'workspaces',
          metadata.workspaceId
        );
        const stagingParent = resolveDataRootPath(workspaceDb.dataRoot, 'workspaces', '.staging');
        const publicationRoot = resolveDataRootPath(workspaceRoot, 'artifacts');
        const metadataJsonBytes = Buffer.byteLength(JSON.stringify(metadata));
        const requestIdJsonBytes = Buffer.byteLength(JSON.stringify(metadata.requestId));
        // artifact.json and version-record.json each retain requestId in lastMutationRequestId, origin.sourceId, and origin.requestId (6 copies total).
        const publicationBytes = BigInt(metadataJsonBytes * 2 + requestIdJsonBytes * 6 + 65_536);
        input.assertAuthorized();
        context.signal?.throwIfAborted();
        reservation = await input.admission.reserveTargetsAsync(
          [
            {
              path: stagingParent,
              writes: {
                stagingBytes: BigInt(metadata.byteLength),
                extractionBytes: 0n,
                derivativeBytes: 0n,
                publicationBytes: 0n,
              },
            },
            {
              path: publicationRoot,
              writes: {
                stagingBytes: 0n,
                extractionBytes: 0n,
                derivativeBytes: 0n,
                publicationBytes,
              },
            },
          ],
          { sameDevice: true, ...(context.signal ? { signal: context.signal } : {}) }
        );
        input.assertAuthorized();
        context.signal?.throwIfAborted();
        staged = await stageArtifactPayload({
          workspaceRoot,
          stagingParent,
          source: input.source,
          expectedByteLength: metadata.byteLength,
          expectedDigest: metadata.contentDigest,
          reservation,
          ...(context.signal ? { signal: context.signal } : {}),
        });
        input.assertAuthorized();
        context.signal?.throwIfAborted();
        await reservation.assertAvailableAsync();
        await reservation.assertReceivingDevice?.(publicationRoot);
        input.assertAuthorized();
        context.signal?.throwIfAborted();
        const acceptedAt = new Date().toISOString();
        const payload = staged;
        const artifact = withCanonicalFileWriteAdmission(reservation, () =>
          store.createArtifact(
            {
              id: artifactId,
              workspaceId: metadata.workspaceId,
              threadId: null,
              turnId: null,
              kind: 'file',
              title: metadata.title,
              status: 'ready',
              summary: null,
              version: 1,
              content: {
                format: 'file',
                mediaType: metadata.mediaType,
                byteLength: payload.byteLength,
              },
              contentDigest: payload.contentDigest,
              lastMutationRequestId: metadata.requestId,
              origin: {
                kind: 'imported',
                sourceKind: 'direct-import',
                sourceId: metadata.requestId,
                sourceDigest: payload.contentDigest,
                actor: { kind: 'user', id: actorId },
                requestId: metadata.requestId,
                recordedAt: acceptedAt,
              },
              createdAt: acceptedAt,
              updatedAt: acceptedAt,
            },
            payload
          )
        );
        artifactCreated = true;
        if (store.getDataRoot() !== null) {
          const { responseKind, ...originalReceipt } = receipt;
          await store.publishCommandReceipt(
            {
              ...originalReceipt,
              command: 'artifact.import',
              scope: { actorId, workspaceId: metadata.workspaceId },
              response: { kind: 'artifact', id: artifact.id },
            },
            {
              artifactId: artifact.id,
              version: 1,
              previousVersion: 0,
              contentDigest: artifact.contentDigest,
              commandKey: receipt.key,
              inputHash: receipt.inputHash,
              threadId: null,
              turnId: null,
              referenceId: null,
            }
          );
        }
        return ImportWorkspaceArtifactResponseSchema.parse({
          artifactId: artifact.id,
          artifactVersion: artifact.version,
        });
      },
      replay: (record) => replayImportedFile(store, artifactId, actorId, metadata, record),
      responseId: (result) => result.artifactId,
    });
  } catch (error) {
    cleanupUnproved = error instanceof ArtifactPayloadCleanupError;
    failures.push(error);
    if (artifactCreated) {
      try {
        const receipt = store.getCommandRequest(
          'artifact.import',
          metadata.requestId,
          { actorId, workspaceId: metadata.workspaceId },
          workspaceDb
        );
        // A later maintenance failure can follow a committed receipt. Unknown results retain authority.
        if (
          !receipt &&
          ((isSqliteError(error) && error.code.startsWith('SQLITE_CONSTRAINT')) ||
            (error instanceof ControlStoreWorkerError &&
              error.code === 'constraint' &&
              error.commit === 'not-committed'))
        ) {
          withCanonicalFileWriteAdmission(reservation ?? input.admission, () =>
            store.rollbackArtifactCreation(artifactId)
          );
        }
      } catch (rollbackError) {
        cleanupUnproved = true;
        failures.push(rollbackError);
      }
    }
  }
  input.source.destroy();
  try {
    await staged?.remove();
  } catch (error) {
    cleanupUnproved = true;
    failures.push(error);
  }
  if (!cleanupUnproved) reservation?.release();
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new ArtifactPayloadCleanupError(failures);
  if (!response)
    throw new OperationError('recovery_required', 'Artifact acknowledgement is unavailable.', 503);
  input.assertAuthorized();
  return response;
}

/** Proves an accepted receipt against the same immutable original without consuming retry bytes. */
function replayImportedFile(
  store: FsStore,
  artifactId: string,
  actorId: string,
  metadata: ImportWorkspaceArtifactRequest & { readonly workspaceId: string },
  record: CommandRequestRecord
) {
  const artifact = store.getArtifactVersion(metadata.workspaceId, artifactId, 1).artifact;
  const origin = artifact.origin;
  if (
    record.response.kind !== 'artifact' ||
    record.response.id !== artifactId ||
    artifact.version !== 1 ||
    artifact.content.format !== 'file' ||
    artifact.content.byteLength !== metadata.byteLength ||
    artifact.content.mediaType !== metadata.mediaType ||
    artifact.contentDigest !== metadata.contentDigest ||
    artifact.title !== metadata.title ||
    origin.kind !== 'imported' ||
    origin.sourceKind !== 'direct-import' ||
    origin.sourceId !== metadata.requestId ||
    origin.requestId !== metadata.requestId ||
    origin.sourceDigest !== metadata.contentDigest ||
    origin.actor.kind !== 'user' ||
    origin.actor.id !== actorId ||
    artifact.lastMutationRequestId !== metadata.requestId
  ) {
    throw new ArtifactAuthorityError(
      'recovery_required',
      'The Artifact import proof is inconsistent.'
    );
  }
  store.assertArtifactContent(artifact);
  return ImportWorkspaceArtifactResponseSchema.parse({ artifactId, artifactVersion: 1 });
}

type Selectors = {
  readonly workspaceId: string;
  readonly artifactId: string;
  readonly threadId: string;
};

/** Shared exact-version command owner for inline and streamed originals; receipts never contain response snapshots. */
export async function commitArtifactVersionCommand(
  input: {
    readonly store: FsStore;
    readonly workspaceDb: WorkspaceDb;
    readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
    readonly context: AdmittedOperationContext;
    readonly assertAuthorized: () => void;
  } & (
    | {
        readonly command: 'artifact.version-commit';
        readonly metadata: CommitArtifactVersionRequest & Selectors;
        readonly file?: never;
        readonly admission?: FileStorageAdmission;
      }
    | {
        readonly command: 'artifact.version-file-commit';
        readonly metadata: CommitArtifactFileVersionRequest & Selectors;
        readonly file: { readonly source: Readable; readonly admission: FileStorageAdmission };
        readonly admission?: never;
      }
  )
): Promise<CommitArtifactVersionResponse> {
  const { store, metadata, context, workspaceDb } = input;
  const actorId = responsibleUserIdForActor(context.actorRef);
  if (!actorId || metadata.workspaceId !== workspaceDb.workspaceId)
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  const expectedVersion = metadata.expectedArtifactVersion + 1;
  const scope = {
    actorId,
    workspaceId: metadata.workspaceId,
    threadId: metadata.threadId,
    artifactId: metadata.artifactId,
  };
  const commandInput = {
    ...metadata,
    requestId: undefined,
    workspaceId: undefined,
    threadId: undefined,
    artifactId: undefined,
  };
  const receiptIdentity = {
    key: commandRequestKey(input.command, metadata.requestId, scope),
    inputHash: commandInputHash(commandInput),
    artifactId: metadata.artifactId,
    version: expectedVersion,
    threadId: metadata.threadId,
    turnId: deriveEntityId('tu', [
      context.actorRef,
      metadata.workspaceId,
      metadata.threadId,
      input.command,
      metadata.requestId,
    ]),
  };
  const replay = async () => {
    input.assertAuthorized();
    const result = await store.commitArtifactVersion({
      replay: { db: workspaceDb, ...receiptIdentity },
    });
    if (!result) throw recovery('The Artifact acceptance record is unavailable.');
    return result;
  };
  let reservation: FileStorageReservation | undefined;
  let publicationReservation: FileStorageReservation | undefined;
  let publicationReservationAdopted = false;
  let staged: Awaited<ReturnType<typeof stageArtifactPayload>> | undefined;
  let cleanupUnproved = false;
  const failures: unknown[] = [];
  let response: CommitArtifactVersionResponse | undefined;
  try {
    input.assertAuthorized();
    response =
      (await store.commitArtifactVersion({ replay: { db: workspaceDb, ...receiptIdentity } })) ??
      (await runIdempotentCommand<CommitArtifactVersionResponse>({
        store,
        workspaceDb,
        inflightCommands: input.inflightCommands,
        command: input.command,
        requestId: metadata.requestId,
        scope,
        input: commandInput,
        responseKind: 'artifact',
        responseId: (result) => result.artifact.id,
        execute: async (receipt) => {
          const prior = await store.commitArtifactVersion({
            replay: { db: workspaceDb, ...receiptIdentity },
          });
          if (prior) return prior;
          store.assertArtifactVersionCommit(metadata);
          let versionReceivingDirs: readonly string[] | undefined;
          if (input.command === 'artifact.version-file-commit') {
            const workspaceRoot = resolveDataRootPath(
              workspaceDb.dataRoot,
              'workspaces',
              metadata.workspaceId
            );
            const stagingParent = resolveDataRootPath(
              workspaceDb.dataRoot,
              'workspaces',
              '.staging'
            );
            const requestStageParent = resolveDataRootPath(
              workspaceRoot,
              'runtime',
              'artifact-requests'
            );
            const artifactDir = resolveDataRootPath(
              workspaceRoot,
              'artifacts',
              metadata.artifactId
            );
            const versionsDir = resolveDataRootPath(artifactDir, 'versions');
            versionReceivingDirs = [artifactDir, versionsDir];
            const current = store.getArtifact(metadata.workspaceId, metadata.artifactId);
            const projectedArtifact = {
              ...current,
              version: expectedVersion,
              title: input.metadata.title,
              summary: input.metadata.summary,
              content: {
                format: 'file' as const,
                mediaType: input.metadata.mediaType,
                byteLength: input.metadata.byteLength,
              },
              contentDigest: input.metadata.contentDigest,
              lastMutationRequestId: input.metadata.requestId,
              updatedAt: receipt.createdAt,
            };
            const projectedReferenceId = `it_${'0'.repeat(36)}`;
            const projectedDescriptorBytes = Buffer.byteLength(
              JSON.stringify(
                writeRetainedV1({
                  artifact: projectedArtifact,
                  version: {
                    actor: context.actorRef,
                    threadId: input.metadata.threadId,
                    turnId: receiptIdentity.turnId,
                  },
                  reference: {
                    artifactId: input.metadata.artifactId,
                    version: expectedVersion,
                    id: projectedReferenceId,
                    turnId: receiptIdentity.turnId,
                  },
                })
              ),
              'utf8'
            );
            const projectedHeadBytes = Buffer.byteLength(
              JSON.stringify(writeRetainedV1(projectedArtifact)),
              'utf8'
            );
            const projectedMarkerBytes = Buffer.byteLength(
              JSON.stringify({
                artifactId: input.metadata.artifactId,
                version: expectedVersion,
                previousVersion: input.metadata.expectedArtifactVersion,
                contentDigest: input.metadata.contentDigest,
                commandKey: receiptIdentity.key,
                inputHash: receiptIdentity.inputHash,
                threadId: input.metadata.threadId,
                turnId: receiptIdentity.turnId,
                referenceId: projectedReferenceId,
              }),
              'utf8'
            );
            const publicationOverhead = BigInt(
              projectedDescriptorBytes + projectedHeadBytes + projectedMarkerBytes + 65_536
            );
            input.assertAuthorized();
            context.signal?.throwIfAborted();
            const [stagedRes, pubRes] = await input.file.admission.reserveBatchAsync(
              [
                {
                  targets: [
                    {
                      path: stagingParent,
                      writes: {
                        stagingBytes: BigInt(input.metadata.byteLength),
                        extractionBytes: 0n,
                        derivativeBytes: 0n,
                        publicationBytes: 0n,
                      },
                    },
                  ],
                },
                {
                  sameDevice: true,
                  targets: [
                    {
                      path: requestStageParent,
                      writes: {
                        stagingBytes: BigInt(input.metadata.byteLength),
                        extractionBytes: 0n,
                        derivativeBytes: 0n,
                        publicationBytes: publicationOverhead,
                      },
                    },
                    {
                      path: artifactDir,
                      writes: {
                        stagingBytes: 0n,
                        extractionBytes: 0n,
                        derivativeBytes: 0n,
                        publicationBytes: 0n,
                      },
                    },
                    {
                      path: versionsDir,
                      writes: {
                        stagingBytes: 0n,
                        extractionBytes: 0n,
                        derivativeBytes: 0n,
                        publicationBytes: 0n,
                      },
                    },
                  ],
                },
              ],
              context.signal ? { signal: context.signal } : {}
            );
            reservation = stagedRes!;
            publicationReservation = pubRes!;
            input.assertAuthorized();
            context.signal?.throwIfAborted();
            staged = await stageArtifactPayload({
              workspaceRoot,
              stagingParent,
              source: input.file.source,
              expectedByteLength: input.metadata.byteLength,
              expectedDigest: input.metadata.contentDigest,
              reservation,
              ...(context.signal ? { signal: context.signal } : {}),
            });
          }
          input.assertAuthorized();
          context.signal?.throwIfAborted();
          await reservation?.assertAvailableAsync();
          await publicationReservation?.assertAvailableAsync();
          if (publicationReservation && versionReceivingDirs) {
            for (const dir of versionReceivingDirs) {
              await publicationReservation.assertReceivingDevice?.(dir);
            }
          }
          input.assertAuthorized();
          context.signal?.throwIfAborted();
          const admission =
            input.command === 'artifact.version-file-commit'
              ? input.file.admission
              : input.admission;
          const result = await store.commitArtifactVersion(
            {
              ...metadata,
              actor: context.actorRef,
              recordedAt: receipt.createdAt,
              command: input.command,
              content:
                input.command === 'artifact.version-commit'
                  ? input.metadata.content
                  : {
                      format: 'file',
                      mediaType: input.metadata.mediaType,
                      byteLength: input.metadata.byteLength,
                    },
              ...(input.command === 'artifact.version-file-commit'
                ? { contentDigest: input.metadata.contentDigest }
                : {}),
            },
            staged,
            admission,
            receipt,
            () => {
              input.assertAuthorized();
              context.signal?.throwIfAborted();
            },
            publicationReservation
              ? {
                  reservation: publicationReservation,
                  onAdopt: () => {
                    publicationReservationAdopted = true;
                  },
                }
              : undefined
          );
          return result;
        },
        replay,
      }));
  } catch (error) {
    cleanupUnproved = error instanceof ArtifactPayloadCleanupError;
    failures.push(error);
  }
  input.file?.source.destroy();
  try {
    await staged?.remove();
  } catch (error) {
    cleanupUnproved = true;
    failures.push(error);
  }
  if (!cleanupUnproved) reservation?.release();
  if (!publicationReservationAdopted) publicationReservation?.release();
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new ArtifactPayloadCleanupError(failures);
  if (!response) throw recovery('The Artifact version acknowledgement is unavailable.');
  input.assertAuthorized();
  return response;
}

/** Creates the existing fail-closed Artifact-family unknown-result refusal. */
function recovery(message: string): ArtifactAuthorityError {
  return new ArtifactAuthorityError('recovery_required', message);
}
