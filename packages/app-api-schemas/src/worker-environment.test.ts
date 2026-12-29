import { HOST_OBJECT_BLOB_MAX_BYTES } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { StartTaskModeRequestSchema } from './task-mode.js';
import {
  ActivateWorkerEnvironmentRequestSchema,
  ActivateWorkerEnvironmentResponseSchema,
  GetWorkerEnvironmentStatusResponseSchema,
  isLegacyWorkerEnvironmentConfiguration,
  ListWorkerEnvironmentsResponseSchema,
  PrepareWorkerEnvironmentRequestSchema,
  PrepareWorkerEnvironmentResponseSchema,
  PurgeWorkerEnvironmentRequestSchema,
  RetainedActivateWorkerEnvironmentResponseSchema,
  RetainedWorkerEnvironmentAuthoredCandidateArtifactSchema,
  RetainedWorkerEnvironmentResolvedCandidateArtifactSchema,
  SelectWorkerEnvironmentRequestSchema,
  WorkerEnvironmentAuthoredCandidateArtifactSchema,
  WorkerEnvironmentImageDeclarationSchema,
  WorkerEnvironmentImageInspectionSchema,
  WorkerEnvironmentPrepareInputSchema,
  WorkerEnvironmentResolvedCandidateArtifactSchema,
  WorkerEnvironmentStorageChoiceSchema,
  WorkerEnvironmentSummarySchema,
  workerEnvironmentActivationConfirmation,
  workerEnvironmentPurgeConfirmation,
} from './worker-environment.js';
import { WORKER_ENVIRONMENT_OPERATION_DEFINITIONS } from './worker-environment-operations.js';

const STORAGE_REF = 'wst_01890f3e-0000-7000-8000-000000000001';
const DIGEST = `sha256:${'b'.repeat(64)}`;
const CONFIG_REVISION = `sha256:${'c'.repeat(64)}`;
const TARGET_GENERATION = `sha256:${'d'.repeat(64)}`;
const OTHER_TARGET_GENERATION = `sha256:${'e'.repeat(64)}`;
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const TIMESTAMP = '2026-09-10T00:00:00.000Z';
const layout = {
  family: 'openkit-worker',
  gid: 1000,
  platform: { architecture: 'arm64', os: 'linux' },
  targets: [{ target: '/sandbox' }, { target: '/workspace' }],
  uid: 1000,
  version: '1',
  workingDirectory: '/tmp/openkit-bootstrap',
};
const environment = {
  attachmentGeneration: 2,
  contributors: [
    {
      attachmentGeneration: 2,
      createdAt: TIMESTAMP,
      goalId: null,
      purpose: 'work' as const,
      responsibleUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
      taskId: 'task_related',
      threadId: 'th_00000000-0000-7486-848c-72860b991473',
    },
  ],
  createdAt: TIMESTAMP,
  layout,
  layoutDigest: DIGEST,
  revision: 4,
  state: 'idle' as const,
  storageRef: STORAGE_REF,
  updatedAt: TIMESTAMP,
  workspaceId: 'ws_00000000-0000-7833-8092-d4e24322c840',
};

describe('Worker environment App API schemas', () => {
  it('acknowledges only the original preparation handle and keeps explicit recovery synchronous', () => {
    const command = WORKER_ENVIRONMENT_OPERATION_DEFINITIONS['worker-environment.prepare'];
    const recovery = WORKER_ENVIRONMENT_OPERATION_DEFINITIONS['worker-environment.recover'];
    const accepted = {
      workspaceId: 'ws_00000000-0000-7833-8092-d4e24322c840',
      turnId: 'tu_00000000-0000-7833-8092-d4e24322c841',
    };
    expect(command.successStatus).toBe(202);
    expect(command.outputSchema.parse(accepted)).toEqual(accepted);
    expect(
      command.outputSchema.safeParse({ ...accepted, activationConfirmation: 'not prepared' })
        .success
    ).toBe(false);
    expect(recovery.successStatus ?? 200).toBe(200);
    expect(recovery.outputSchema.safeParse(accepted).success).toBe(false);
  });
  it('accepts only exact explicit fresh or selected ordinary-work storage choices', () => {
    expect(WorkerEnvironmentStorageChoiceSchema.parse({ kind: 'fresh' })).toEqual({
      kind: 'fresh',
    });
    expect(
      WorkerEnvironmentStorageChoiceSchema.parse({
        adjudicatedThreadIds: ['th_00000000-0000-749b-97dc-91fff989a1b9'],
        expectedRevision: 4,
        kind: 'selected',
        purpose: 'independent-review',
        storageRef: STORAGE_REF,
      })
    ).toMatchObject({ storageRef: STORAGE_REF, expectedRevision: 4 });
    expect(
      WorkerEnvironmentStorageChoiceSchema.safeParse({
        adjudicatedThreadIds: [
          'th_00000000-0000-749b-97dc-91fff989a1b9',
          'th_00000000-0000-749b-97dc-91fff989a1b9',
        ],
        expectedRevision: 4,
        kind: 'selected',
        purpose: 'independent-review',
        storageRef: STORAGE_REF,
      }).success
    ).toBe(false);
    expect(
      WorkerEnvironmentStorageChoiceSchema.safeParse({
        expectedRevision: 4,
        goalId: 'goal_forged',
        kind: 'selected',
        purpose: 'work',
        storageRef: STORAGE_REF,
      }).success
    ).toBe(false);
    expect(
      StartTaskModeRequestSchema.parse({
        input: 'Continue the implementation.',
        requestId: REQUEST_ID,
        workerStorageChoice: { kind: 'fresh' },
      }).workerStorageChoice
    ).toEqual({ kind: 'fresh' });
  });

  it('projects bounded environment lineage without host paths or runtime handles', () => {
    const parsed = WorkerEnvironmentSummarySchema.parse(environment);

    expect(parsed).toEqual(environment);
    expect(JSON.stringify(parsed)).not.toMatch(/hostPath|launchId|sandboxBindingRef|credential/i);
    expect(
      ListWorkerEnvironmentsResponseSchema.parse({ items: [parsed], nextCursor: null }).items
    ).toHaveLength(1);
    expect(
      WorkerEnvironmentSummarySchema.safeParse({ ...environment, hostPath: '/var/lib/private' })
        .success
    ).toBe(false);
  });

  it('requires exact selection revision, layout, and work lineage', () => {
    const selection = SelectWorkerEnvironmentRequestSchema.parse({
      expectedRevision: environment.revision,
      layoutDigest: DIGEST,
      purpose: 'work',
      storageRef: STORAGE_REF,
      threadId: 'th_00000000-0000-798a-a148-036f431aea12',
    });

    expect(selection).toMatchObject({
      adjudicatedThreadIds: [],
      goalId: null,
      taskId: null,
    });
    expect(
      SelectWorkerEnvironmentRequestSchema.safeParse({
        ...selection,
        layoutDigest: 'latest',
      }).success
    ).toBe(false);
  });

  it('accepts the exact image and storage inspection shapes', () => {
    const image = WorkerEnvironmentImageInspectionSchema.parse({
      digest: DIGEST,
      platform: layout.platform,
      storageLayout: {
        family: layout.family,
        gid: layout.gid,
        targets: layout.targets,
        uid: layout.uid,
        version: layout.version,
        workingDirectory: layout.workingDirectory,
      },
    });
    const status = GetWorkerEnvironmentStatusResponseSchema.parse({
      environment,
      storage: {
        attachment: { generation: 3 },
        capacity: { availableBytes: 512, totalBytes: 1024 },
        layoutDigest: DIGEST,
        scopeDigest: DIGEST,
        state: 'available',
        storageRef: STORAGE_REF,
        targets: [
          { initialized: true, target: '/sandbox', volumeRef: 'wsv_sandbox' },
          { initialized: true, target: '/workspace', volumeRef: 'wsv_workspace' },
        ],
      },
    });

    expect(image.storageLayout.targets).toHaveLength(2);
    expect(status.storage.attachment).toEqual({ generation: 3 });
    expect(status.storage.capacity.availableBytes).toBe(512);
    expect(
      GetWorkerEnvironmentStatusResponseSchema.safeParse({
        ...status,
        storage: {
          ...status.storage,
          attachment: { generation: 3, sandboxId: 'raw-native-sandbox' },
        },
      }).success
    ).toBe(false);
    expect(
      GetWorkerEnvironmentStatusResponseSchema.safeParse({
        ...status,
        storage: { ...status.storage, capacity: { availableBytes: 2048, totalBytes: 1024 } },
      }).success
    ).toBe(false);
  });

  it('uses an immutable Artifact version as the preparation owner', () => {
    const prepared = PrepareWorkerEnvironmentRequestSchema.parse({
      administrationThreadId: 'th_00000000-0000-79b7-9009-e76cfeceddee',
      configuration: {
        expectedRevision: CONFIG_REVISION,
        targetGeneration: TARGET_GENERATION,
      },
      declaration: { kind: 'reference', pullPolicy: 'never', ref: DIGEST },
      mode: 'prepare',
      requestId: REQUEST_ID,
      target: { agentId: 'codex', kind: 'agent' },
    });

    expect(prepared.mode).toBe('prepare');
    if (prepared.mode !== 'prepare') {
      throw new Error(`Expected prepare request, got ${prepared.mode}`);
    }
    expect(prepared.declaration).toMatchObject({ kind: 'reference', ref: DIGEST });
    expect(prepared.replaceNow).toBeNull();
    // Reject missing targetGeneration, retired fileId, and extra fields on new writes.
    expect(
      PrepareWorkerEnvironmentRequestSchema.safeParse({
        ...prepared,
        configuration: { expectedRevision: CONFIG_REVISION },
      }).success
    ).toBe(false);
    expect(
      PrepareWorkerEnvironmentRequestSchema.safeParse({
        ...prepared,
        configuration: {
          expectedRevision: CONFIG_REVISION,
          targetGeneration: TARGET_GENERATION,
          fileId: 'agents/codex.agent.jsonc',
        },
      }).success
    ).toBe(false);
    expect(
      WorkerEnvironmentPrepareInputSchema.safeParse({
        administrationThreadId: prepared.administrationThreadId,
        configuration: {
          expectedRevision: CONFIG_REVISION,
          targetGeneration: TARGET_GENERATION,
          fileId: 'agents/codex.agent.jsonc',
        },
        declaration: prepared.declaration,
        requestId: REQUEST_ID,
        target: prepared.target,
      }).success
    ).toBe(false);
    expect(
      PrepareWorkerEnvironmentRequestSchema.safeParse({
        ...prepared,
        configuration: {
          expectedRevision: CONFIG_REVISION,
          targetGeneration: TARGET_GENERATION,
          extra: true,
        },
      }).success
    ).toBe(false);
    expect(
      PrepareWorkerEnvironmentRequestSchema.parse({
        administrationThreadId: 'th_00000000-0000-7517-9a5a-1c5686fe112c',
        mode: 'recover',
        recoverFrom: {
          artifactId: 'ar_00000000-0000-765f-9e4b-f410cda62de6',
          artifactVersion: 1,
          contentDigest: DIGEST,
        },
        requestId: '22222222-2222-4222-8222-222222222222',
      })
    ).toMatchObject({
      mode: 'recover',
      recoverFrom: { artifactId: 'ar_00000000-0000-765f-9e4b-f410cda62de6' },
    });
    expect(
      PrepareWorkerEnvironmentRequestSchema.safeParse({
        administrationThreadId: 'th_00000000-0000-7517-9a5a-1c5686fe112c',
        declaration: prepared.declaration,
        mode: 'recover',
        recoverFrom: {
          artifactId: 'ar_00000000-0000-765f-9e4b-f410cda62de6',
          artifactVersion: 1,
          contentDigest: DIGEST,
        },
        requestId: '22222222-2222-4222-8222-222222222222',
      }).success
    ).toBe(false);
    expect(
      PrepareWorkerEnvironmentRequestSchema.safeParse({
        administrationThreadId: 'th_00000000-0000-7517-9a5a-1c5686fe112c',
        mode: 'recover',
        recoverFrom: {
          artifactId: 'ar_00000000-0000-765f-9e4b-f410cda62de6',
          artifactVersion: 2,
          contentDigest: DIGEST,
        },
        requestId: '22222222-2222-4222-8222-222222222222',
      }).success
    ).toBe(false);
  });

  it('validates authored build declarations without Node-only browser primitives', () => {
    const build = {
      arguments: { NODE_VERSION: '24' },
      contextDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      contextRef: 'build-context://empty/v1',
      egress: [{ host: 'registry.npmjs.org', port: 443 }],
      input: { content: 'FROM node:24\n', digest: DIGEST, kind: 'dockerfile' as const },
      kind: 'build' as const,
      layerLimit: 16,
      outputLimitBytes: 1_073_741_824,
      timeLimitSeconds: 600,
    };

    expect(WorkerEnvironmentImageDeclarationSchema.parse(build)).toEqual(build);
    expect(
      WorkerEnvironmentImageDeclarationSchema.safeParse({
        ...build,
        input: { ...build.input, content: '\ud800' },
      }).success
    ).toBe(false);
    expect(
      WorkerEnvironmentImageDeclarationSchema.safeParse({
        ...build,
        arguments: { API_TOKEN: 'private' },
      }).success
    ).toBe(false);
  });

  it('binds activation to the resolved candidate, target, and every affected revision', () => {
    const exact = {
      affectedStorage: [{ expectedRevision: 4, storageRef: STORAGE_REF }],
      configuration: {
        expectedRevision: CONFIG_REVISION,
        targetGeneration: TARGET_GENERATION,
      },
      replaceNow: {
        prompt: 'Continue the implementation with the prepared image.',
        threadId: 'th_00000000-0000-7f61-b900-3f424d23686a',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      },
      resolvedCandidate: {
        artifactId: 'ar_00000000-0000-7fd1-9bc1-cf5509dbe80c',
        artifactVersion: 1 as const,
        contentDigest: DIGEST,
      },
      target: { agentId: 'codex', kind: 'agent' as const },
    };
    const request = {
      ...exact,
      confirmation: workerEnvironmentActivationConfirmation({
        ...exact,
        image: {
          digest: DIGEST,
          environmentDefaults: {
            defaultsDigest:
              'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
          },
        },
      }),
      requestId: REQUEST_ID,
    };

    expect(ActivateWorkerEnvironmentRequestSchema.parse(request)).toEqual(request);
    // Reject missing targetGeneration, mismatched targetGeneration, and fileId on live activation requests and confirmations.
    expect(
      ActivateWorkerEnvironmentRequestSchema.safeParse({
        ...request,
        configuration: { expectedRevision: CONFIG_REVISION },
      }).success
    ).toBe(false);
    expect(
      ActivateWorkerEnvironmentRequestSchema.safeParse({
        ...request,
        configuration: {
          expectedRevision: CONFIG_REVISION,
          targetGeneration: OTHER_TARGET_GENERATION,
        },
      }).success
    ).toBe(false);
    expect(
      ActivateWorkerEnvironmentRequestSchema.safeParse({
        ...request,
        configuration: {
          expectedRevision: CONFIG_REVISION,
          targetGeneration: TARGET_GENERATION,
          fileId: 'agents/codex.agent.jsonc',
        },
      }).success
    ).toBe(false);
    const payload = JSON.parse(request.confirmation.slice('activate-worker-environment:'.length));
    expect(payload.configuration).toEqual({
      expectedRevision: CONFIG_REVISION,
      targetGeneration: TARGET_GENERATION,
    });
    expect(
      ActivateWorkerEnvironmentRequestSchema.safeParse({
        ...request,
        confirmation: `activate-worker-environment:${JSON.stringify({
          ...payload,
          configuration: { expectedRevision: CONFIG_REVISION },
        })}`,
      }).success
    ).toBe(false);
    expect(
      ActivateWorkerEnvironmentRequestSchema.safeParse({
        ...request,
        confirmation: `activate-worker-environment:${JSON.stringify({
          ...payload,
          configuration: {
            expectedRevision: CONFIG_REVISION,
            targetGeneration: OTHER_TARGET_GENERATION,
          },
        })}`,
      }).success
    ).toBe(false);
    expect(
      ActivateWorkerEnvironmentRequestSchema.safeParse({
        ...request,
        confirmation: `activate-worker-environment:${JSON.stringify({
          ...payload,
          configuration: {
            expectedRevision: CONFIG_REVISION,
            targetGeneration: TARGET_GENERATION,
            fileId: 'agents/codex.agent.jsonc',
          },
        })}`,
      }).success
    ).toBe(false);
    for (const field of ['imageDigest', 'defaultsDigest']) {
      const unbound = { ...payload };
      delete unbound[field];
      expect(
        ActivateWorkerEnvironmentRequestSchema.safeParse({
          ...request,
          confirmation: `activate-worker-environment:${JSON.stringify(unbound)}`,
        }).success
      ).toBe(false);
    }
    expect(
      ActivateWorkerEnvironmentRequestSchema.safeParse({
        ...request,
        confirmation: `activate-worker-environment:${JSON.stringify({ ...payload, defaultsDigest: null })}`,
      }).success
    ).toBe(false);

    expect(
      workerEnvironmentActivationConfirmation({
        image: {
          digest: DIGEST,
          environmentDefaults: {
            defaultsDigest:
              'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
          },
        },
        affectedStorage: [{ storageRef: STORAGE_REF, expectedRevision: 4 }],
        configuration: {
          targetGeneration: exact.configuration.targetGeneration,
          expectedRevision: exact.configuration.expectedRevision,
        },
        replaceNow: {
          workspaceId: exact.replaceNow.workspaceId,
          threadId: exact.replaceNow.threadId,
          prompt: exact.replaceNow.prompt,
        },
        resolvedCandidate: {
          contentDigest: exact.resolvedCandidate.contentDigest,
          artifactVersion: exact.resolvedCandidate.artifactVersion,
          artifactId: exact.resolvedCandidate.artifactId,
        },
        target: { kind: 'agent', agentId: exact.target.agentId },
      })
    ).toBe(request.confirmation);
    expect(
      ActivateWorkerEnvironmentRequestSchema.safeParse({
        ...request,
        affectedStorage: [{ expectedRevision: 5, storageRef: STORAGE_REF }],
      }).success
    ).toBe(false);
    const resolvedArtifact = {
      affectedStorage: exact.affectedStorage,
      authoredCandidate: exact.resolvedCandidate,
      configuration: exact.configuration,
      image: {
        digest: DIGEST,
        platform: layout.platform,
        storageLayout: {
          family: layout.family,
          gid: layout.gid,
          targets: layout.targets,
          uid: layout.uid,
          version: layout.version,
          workingDirectory: layout.workingDirectory,
        },
      },
      kind: 'worker-environment-resolved-candidate' as const,
      replaceNow: exact.replaceNow,
      schemaVersion: 1 as const,
      target: exact.target,
    };
    expect(
      WorkerEnvironmentResolvedCandidateArtifactSchema.parse(resolvedArtifact).authoredCandidate
        .artifactId
    ).toBe('ar_00000000-0000-7fd1-9bc1-cf5509dbe80c');
    // Historic file-based resolved Artifacts stay readable ONLY through the retained evidence reader.
    const historicResolvedArtifact = {
      ...resolvedArtifact,
      configuration: { expectedRevision: CONFIG_REVISION, fileId: 'agents/codex.agent.jsonc' },
    };
    expect(
      WorkerEnvironmentResolvedCandidateArtifactSchema.safeParse(historicResolvedArtifact).success
    ).toBe(false);
    const retainedResolved =
      RetainedWorkerEnvironmentResolvedCandidateArtifactSchema.parse(historicResolvedArtifact);
    expect(isLegacyWorkerEnvironmentConfiguration(retainedResolved.configuration)).toBe(true);

    expect(
      ActivateWorkerEnvironmentResponseSchema.parse({
        affected: [{ expectedRevision: 4, storageRef: STORAGE_REF, disposition: 'unknown' }],
        configuration: null,
        replaceNow: exact.replaceNow,
        requestId: REQUEST_ID,
        resolvedCandidate: exact.resolvedCandidate,
        target: exact.target,
      }).configuration
    ).toBeNull();
    expect(
      ActivateWorkerEnvironmentResponseSchema.parse({
        affected: [{ expectedRevision: 4, storageRef: STORAGE_REF, disposition: 'fenced' }],
        configuration: { revision: CONFIG_REVISION },
        replaceNow: exact.replaceNow,
        requestId: REQUEST_ID,
        resolvedCandidate: exact.resolvedCandidate,
        target: exact.target,
      }).configuration
    ).toEqual({ revision: CONFIG_REVISION });
    const historicActivationResult = {
      affected: [{ expectedRevision: 4, storageRef: STORAGE_REF, disposition: 'fenced' as const }],
      configuration: { fileId: 'agents/codex.agent.jsonc', revision: CONFIG_REVISION },
      replaceNow: exact.replaceNow,
      requestId: REQUEST_ID,
      resolvedCandidate: exact.resolvedCandidate,
      target: exact.target,
    };
    expect(
      ActivateWorkerEnvironmentResponseSchema.safeParse(historicActivationResult).success
    ).toBe(false);
    expect(
      RetainedActivateWorkerEnvironmentResponseSchema.parse(historicActivationResult).configuration
    ).toEqual({ fileId: 'agents/codex.agent.jsonc', revision: CONFIG_REVISION });

    const response = {
      ...exact,
      activationConfirmation: workerEnvironmentActivationConfirmation({
        ...exact,
        image: { digest: DIGEST },
      }),
      authoredCandidate: {
        artifactId: 'ar_00000000-0000-765f-9e4b-f410cda62de6',
        artifactVersion: 1,
        contentDigest: DIGEST,
      },
      image: {
        digest: DIGEST,
        platform: layout.platform,
        storageLayout: {
          family: layout.family,
          gid: layout.gid,
          targets: layout.targets,
          uid: layout.uid,
          version: layout.version,
          workingDirectory: layout.workingDirectory,
        },
      },
      preparedAt: '2026-09-11T00:00:00.000Z',
      requestId: REQUEST_ID,
    };
    expect(PrepareWorkerEnvironmentResponseSchema.parse(response).activationConfirmation).toBe(
      response.activationConfirmation
    );
    expect(
      PrepareWorkerEnvironmentResponseSchema.safeParse({
        ...response,
        activationConfirmation: `${response.activationConfirmation}-changed`,
      }).success
    ).toBe(false);
  });

  it('keeps config-only activation separate from immediate resident replacement', () => {
    const resolvedCandidate = {
      artifactId: 'ar_00000000-0000-72df-9cf7-492d39c4097e',
      artifactVersion: 1 as const,
      contentDigest: DIGEST,
    };
    const exact = {
      affectedStorage: [],
      configuration: {
        expectedRevision: CONFIG_REVISION,
        targetGeneration: TARGET_GENERATION,
      },
      replaceNow: null,
      resolvedCandidate,
      target: { agentId: 'codex', kind: 'agent' as const },
    };

    expect(
      ActivateWorkerEnvironmentRequestSchema.parse({
        ...exact,
        confirmation: workerEnvironmentActivationConfirmation({
          ...exact,
          image: {
            digest: DIGEST,
            environmentDefaults: {
              defaultsDigest:
                'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
            },
          },
        }),
        requestId: REQUEST_ID,
      }).affectedStorage
    ).toEqual([]);
    expect(
      ActivateWorkerEnvironmentRequestSchema.safeParse({
        ...exact,
        affectedStorage: [{ expectedRevision: 4, storageRef: STORAGE_REF }],
        confirmation: workerEnvironmentActivationConfirmation({
          image: {
            digest: DIGEST,
            environmentDefaults: {
              defaultsDigest:
                'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
            },
          },
          ...exact,
          affectedStorage: [{ expectedRevision: 4, storageRef: STORAGE_REF }],
        }),
        requestId: REQUEST_ID,
      }).success
    ).toBe(false);
  });

  it('binds destructive purge confirmation to the exact ref and revision', () => {
    const request = {
      confirmation: workerEnvironmentPurgeConfirmation({
        expectedRevision: 4,
        storageRef: STORAGE_REF,
      }),
      expectedRevision: 4,
      requestId: REQUEST_ID,
      storageRef: STORAGE_REF,
    };

    expect(PurgeWorkerEnvironmentRequestSchema.parse(request)).toEqual(request);
    expect(
      PurgeWorkerEnvironmentRequestSchema.safeParse({
        ...request,
        confirmation: `purge-worker-environment:${STORAGE_REF}:3`,
      }).success
    ).toBe(false);
    expect(
      PurgeWorkerEnvironmentRequestSchema.safeParse({ ...request, hostPath: '/var/lib/private' })
        .success
    ).toBe(false);
  });

  it('caps worker-environment.prepare Dockerfiles at 262,144 UTF-8 bytes while keeping stored candidates readable (dockerfile-limit-1225)', () => {
    const baseDeclaration = (content: string) => ({
      arguments: {},
      contextDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      contextRef: 'build-context://empty/v1',
      egress: [{ host: 'registry.npmjs.org', port: 443 }],
      input: { content, digest: DIGEST, kind: 'dockerfile' as const },
      kind: 'build' as const,
      layerLimit: 16,
      outputLimitBytes: 1_073_741_824,
      timeLimitSeconds: 600,
    });
    const basePrepare = (content: string) => ({
      administrationThreadId: 'th_00000000-0000-79b7-9009-e76cfeceddee',
      configuration: {
        expectedRevision: CONFIG_REVISION,
        targetGeneration: TARGET_GENERATION,
      },
      declaration: baseDeclaration(content),
      requestId: REQUEST_ID,
      target: { agentId: 'codex', kind: 'agent' as const },
    });

    expect(
      WorkerEnvironmentPrepareInputSchema.safeParse(
        basePrepare('a'.repeat(HOST_OBJECT_BLOB_MAX_BYTES))
      ).success
    ).toBe(true);

    const asciiOver = WorkerEnvironmentPrepareInputSchema.safeParse(
      basePrepare('a'.repeat(HOST_OBJECT_BLOB_MAX_BYTES + 1))
    );
    expect(asciiOver.success).toBe(false);
    if (!asciiOver.success) {
      expect(asciiOver.error.issues).toHaveLength(1);
      expect(asciiOver.error.issues[0]?.code).toBe('too_big');
      expect(asciiOver.error.issues[0]?.message).toContain(String(HOST_OBJECT_BLOB_MAX_BYTES + 1));
      expect(asciiOver.error.issues[0]?.message).toContain(String(HOST_OBJECT_BLOB_MAX_BYTES));
    }

    const multiByteOver = WorkerEnvironmentPrepareInputSchema.safeParse(
      basePrepare('é'.repeat(150_000))
    );
    expect(multiByteOver.success).toBe(false);
    if (!multiByteOver.success) {
      expect(multiByteOver.error.issues).toHaveLength(1);
      expect(multiByteOver.error.issues[0]?.code).toBe('too_big');
      expect(multiByteOver.error.issues[0]?.message).toContain('300000');
      expect(multiByteOver.error.issues[0]?.message).toContain(String(HOST_OBJECT_BLOB_MAX_BYTES));
    }

    // DA-1 / DA-2: Already-stored authored candidates larger than 262,144 bytes remain readable
    // (both current shape and pre-9007 historic file-based shape via retained evidence reader).
    expect(
      WorkerEnvironmentAuthoredCandidateArtifactSchema.safeParse({
        affectedStorage: [],
        configuration: {
          expectedRevision: CONFIG_REVISION,
          targetGeneration: TARGET_GENERATION,
        },
        declaration: baseDeclaration('a'.repeat(300_000)),
        kind: 'worker-environment-authored-candidate',
        replaceNow: null,
        schemaVersion: 1,
        target: { agentId: 'codex', kind: 'agent' as const },
      }).success
    ).toBe(true);
    const historicOversized = {
      affectedStorage: [],
      configuration: {
        expectedRevision: CONFIG_REVISION,
        fileId: 'agents/codex.agent.jsonc',
      },
      declaration: baseDeclaration('a'.repeat(300_000)),
      kind: 'worker-environment-authored-candidate' as const,
      replaceNow: null,
      schemaVersion: 1 as const,
      target: { agentId: 'codex', kind: 'agent' as const },
    };
    expect(
      WorkerEnvironmentAuthoredCandidateArtifactSchema.safeParse(historicOversized).success
    ).toBe(false);
    const retainedOversized =
      RetainedWorkerEnvironmentAuthoredCandidateArtifactSchema.parse(historicOversized);
    expect(isLegacyWorkerEnvironmentConfiguration(retainedOversized.configuration)).toBe(true);
  });
});
