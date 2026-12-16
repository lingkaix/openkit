import type {
  AgentEnvironmentCredentialDeclaration,
  AgentEnvironmentPackage,
  GatewayConfig,
  WorkerSandboxAccess,
} from '@openkit/config-schema';
import { AgentEnvironmentPackageSchema } from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import type { ResolvedAgentSetup } from '../agents/setup-resolver.js';
import { createInMemoryRuntimeConfigSnapshot } from '../config/runtime-config.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { testEntityId } from './entity-ids.js';

/**
 * Creates one complete setup fixture for tests whose subject is not manifest resolution.
 *
 * @param options Explicit setup differences required by the owning test.
 * @returns Fresh manifest and resolved logical model inputs.
 */
export function createTestAgentSetup(
  options: {
    readonly adapter?: string;
    readonly agentId?: string;
    readonly credentialDeclarations?: AgentEnvironmentCredentialDeclaration[];
    readonly displayName?: string;
    readonly filesystem?: WorkerSandboxAccess['filesystem'];
    readonly imageRef?: string;
    readonly logicalModelId?: string;
    readonly mcpIds?: string[];
    readonly network?: WorkerSandboxAccess['network'];
    readonly privateRoute?: { readonly providerProfileId: string; readonly providerModel: string };
    readonly requiredCapabilities?: AgentEnvironmentPackage['backend']['requiredCapabilities'];
    readonly skillIds?: string[];
  } = {}
): ResolvedAgentSetup {
  const adapter = options.adapter ?? 'codex';
  const logicalModelId = options.logicalModelId ?? 'openai/gpt-5.2';
  const privateRoute = options.privateRoute ?? {
    providerProfileId: 'agent-openrouter',
    providerModel: 'openai/gpt-5.2',
  };

  return {
    manifest: {
      defaultProfileId: 'default',
      displayName: options.displayName ?? 'Codex Agent',
      id: options.agentId ?? 'agent_codex_host',
      mcp: (options.mcpIds ?? []).map((id) => ({ id })),
      models: {
        preferredLogicalModelId: logicalModelId,
        allowedLogicalModelIds: [logicalModelId],
      },
      requiredFeatures: [],
      profiles: [{ id: 'default', instructionsRef: adapter, skills: [], mcp: [] }],
      runtime: {
        adapter,
        binaries: [
          { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
          { id: 'node', path: '/usr/local/bin/node' },
          { id: adapter, path: `/usr/local/bin/${adapter}` },
        ],
        image: {
          kind: 'reference',
          pullPolicy: 'if-not-present',
          ref: options.imageRef ?? `openkit/worker-${adapter}:dev`,
        },
        kind: adapter,
        version: 'test',
      },
      sandbox: {
        backend: {
          allowedKinds: ['openshell'],
          preferred: 'openshell',
          requiredCapabilities: options.requiredCapabilities ?? ['backend-local-inference'],
        },
        credentialDeclarations: options.credentialDeclarations ?? [],
        filesystem: options.filesystem ?? [],
        network: options.network ?? [],
      },
      schemaVersion: 1,
      skills: (options.skillIds ?? []).map((id) => ({ id })),
    },
    profileId: 'default',
    logicalModels: {
      preferredLogicalModelId: logicalModelId,
      allowed: [
        {
          id: logicalModelId,
          displayName: logicalModelId,
          capabilities: [
            'attachment',
            'chat-completions',
            'input:image',
            'input:text',
            'output:text',
            'reasoning',
            'responses',
            'tool-calling',
          ],
          contextManagement: { type: 'compaction', compactThreshold: 8_000 },
          modelFamilyId: 'gpt',
          autoFailover: true,
          routes: [
            {
              available: true,
              unavailableReason: null,
              id: 'test-route',
              providerProfileId: privateRoute.providerProfileId,
              providerModel: privateRoute.providerModel,
            },
          ],
        },
      ],
    },
  };
}

/** Creates authored Gateway configuration, omitting the resolved members' availability projection. */
export function createTestGatewayConfig(
  options: Parameters<typeof createTestAgentSetup>[0] = {}
): GatewayConfig {
  const setup = createTestAgentSetup(options);
  const logicalModel = setup.logicalModels.allowed[0]!;
  return {
    schemaVersion: 1,
    enabled: true,
    defaultLogicalModelId: logicalModel.id,
    logicalModels: [
      {
        id: logicalModel.id,
        displayName: logicalModel.displayName,
        contextManagement: [logicalModel.contextManagement],
        routes: logicalModel.routes.map(({ id, providerProfileId, providerModel }) => ({
          id,
          providerProfileId,
          providerModel,
        })),
      },
    ],
    requiredFeatures: [],
  };
}

/** Input for one deterministic scheduler-recovery AEP fixture. */
export interface RecordTestAgentEnvironmentPackageInput {
  /** Actual Core owner when storage or physical runtime consumers are part of the test. */
  readonly coreDb?: CoreDb;
  /** Stable suffix shared by the scheduler lease and AEP lineage. */
  readonly suffix: string;
  /** Exact actor whose action triggered the test package. */
  readonly triggerActor: ActorRef;
  /** Workspace input ids expected to produce materialization records. */
  readonly workspaceInputIds: readonly string[];
  /** Optional Item lineage the recorded scope carries. */
  readonly itemId?: string;
  /** Optional exact Thread id when a fixture exercises an identifier-owning boundary. */
  readonly threadId?: string;
  /** Exact test-only package facts the resolver input cannot represent before snapshot retention. */
  readonly configurePackage?: (
    environmentPackage: AgentEnvironmentPackage
  ) => AgentEnvironmentPackage;
}

/**
 * Records one deterministic AEP snapshot for scheduler recovery tests.
 *
 * @param workspaceDb Workspace database that owns the package snapshot.
 * @param input Stable lineage suffix, expected workspace input ids, and optional Item lineage.
 * @returns Parsed package snapshot with supported remote Git inputs and exact requested ids.
 */
export async function recordTestAgentEnvironmentPackage(
  workspaceDb: WorkspaceDb,
  input: RecordTestAgentEnvironmentPackageInput
): Promise<AgentEnvironmentPackage> {
  const { resolveAgentEnvironmentPackage } = await import('./prepared-agent-environment.js');
  const sourceCommit = 'a'.repeat(40);
  const catalog = {
    schemaVersion: 1 as const,
    requiredFeatures: [],
    extensions: {},
    sources: input.workspaceInputIds.map((id) => ({
      id,
      displayName: id,
      kind: 'git' as const,
      locator: { commit: sourceCommit, url: 'https://example.invalid/recovery.git' },
      access: 'read-write' as const,
      allowedSlotKinds: ['worktree' as const],
      sensitivity: 'internal' as const,
      status: 'active' as const,
      syncHints: {},
      requiredFeatures: [],
      extensions: {},
    })),
  };
  const environmentPackage = AgentEnvironmentPackageSchema.parse(
    await resolveAgentEnvironmentPackage({
      ...(input.coreDb ? { coreDb: input.coreDb } : {}),
      captureCoverage: { scope: 'server', value: 'off' },
      agentSetup: createTestAgentSetup(),
      launchId: testEntityId('launch', `as_${input.suffix}`),
      triggerActor: input.triggerActor,
      backend: {
        kind: 'openshell',
      },
      requestId: `request_${input.suffix}`,
      turn: {
        id: testEntityId('tu', `turn_${input.suffix}`),
        owner: { kind: 'workspace', workspaceId: workspaceDb.workspaceId },
        threadId: input.threadId ?? testEntityId('th', `thread_${input.suffix}`),
        triggerActor: input.triggerActor,
        items: [],
        status: 'running',
        error: null,
        configVersion: null,
        startedAt: '2026-07-05T00:00:01.000Z',
        completedAt: null,
        durationMs: null,
      },
      turnInput: `Run ${input.suffix}`,
      workspaceCwd: '/workspace',
      workspaceRoots: input.workspaceInputIds.map((inputId) => ({
        access: 'read-write' as const,
        id: inputId,
        sourceKind: 'remote-git' as const,
        sourceCommit,
        workerPath: `/workspace/${inputId}`,
      })),
      workspaceSourceRefs: Object.fromEntries(input.workspaceInputIds.map((id) => [id, id])),
      workspaceDataSourceCatalog: catalog,
      readRuntimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          dataRoot: null,
          workspaceDataSourceCatalogs: [
            { workspaceId: workspaceDb.workspaceId, path: 'data-sources.jsonc', catalog },
          ],
        }),
    })
  );

  const scoped = input.itemId
    ? AgentEnvironmentPackageSchema.parse({
        ...environmentPackage,
        scope: { ...environmentPackage.scope, itemId: input.itemId },
      })
    : environmentPackage;
  const configured = input.configurePackage?.(scoped) ?? scoped;

  await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
    createdAt: '2026-07-05T00:00:01.000Z',
    environmentPackage: configured,
  });
  return configured;
}
