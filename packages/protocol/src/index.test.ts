import { describe, expect, it } from 'vitest';
import type { StopReason } from './index.js';
import {
  ActorRefSchema,
  AgentSandboxSummarySchema,
  ApprovalStatusSchema,
  ArchiveThreadRequestSchema,
  ArtifactSchema,
  AssistantHandoffSchema,
  allocateEntityId,
  CancelTurnRequestSchema,
  CreateThreadRequestSchema,
  CreateWorkspaceRequestSchema,
  ForwardCompatibleSseEventEnvelopeSchema,
  GetArtifactResponseSchema,
  GetThreadRequestSchema,
  GetThreadResponseSchema,
  InterruptTurnRequestSchema,
  ItemDeltaKindSchema,
  ItemSchema,
  ItemStatusSchema,
  KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION,
  KnowledgeMaintenanceOutcomeSchema,
  KnowledgeNotebookAdmissionSchema,
  KnowledgeNotebookCommitMetadataSchema,
  KnowledgeNotebookPageSchema,
  ListArtifactsRequestSchema,
  ListArtifactsResponseSchema,
  ListThreadItemsResponseSchema,
  ListThreadsRequestSchema,
  ListThreadsResponseSchema,
  ListWorkspacesResponseSchema,
  MAX_ARTIFACT_FILE_BYTES,
  MetaResponseSchema,
  PROTOCOL_VERSION,
  ProductSseEventEnvelopeSchema,
  ProductTurnSchema,
  RespondToApprovalRequestSchema,
  RetainedKnowledgeMaintenanceOutcomeSchema,
  responsibleUserIdForActor,
  ServerEventSchema,
  ServerUsageRecordSchema,
  SseEventEnvelopeSchema,
  SseEventNameSchema,
  StopReasonSchema,
  SubmitTurnInputRequestSchema,
  ThreadSchema,
  TurnFileInputsSchema,
  TurnReadProjectionSchema,
  TurnSchema,
  TurnStatusSchema,
  UpdateThreadRequestSchema,
  UpdateWorkspaceRequestSchema,
  UsageRecordSchema,
  WorkspaceRecordSchema,
  WorkspaceResourcesSchema,
  workspaceIdForOwner,
} from './index.js';

describe('canonical enums', () => {
  it('exports the canonical turn status values', () => {
    expect(TurnStatusSchema.options).toEqual([
      'pending',
      'running',
      'completed',
      'interrupted',
      'cancelled',
      'failed',
    ]);
    expect(TurnStatusSchema.safeParse('awaiting_human').success).toBe(false);
  });

  it('exports the canonical approval status values', () => {
    expect(ApprovalStatusSchema.options).toEqual([
      'pending',
      'granted',
      'denied',
      'expired',
      'superseded',
      'withdrawn',
    ]);
  });

  it('exports the canonical item delta kind values', () => {
    expect(ItemDeltaKindSchema.options).toEqual([
      'text-delta',
      'indexed-text-delta',
      'part-started',
      'output-delta',
      'snapshot-updated',
      'progress-updated',
      'request-started',
      'request-resolved',
      'interaction-delta',
      'artifact-updated',
      'knowledge-injection-updated',
    ]);
  });

  it('exports the canonical item status values', () => {
    expect(ItemStatusSchema.options).toEqual(['in_progress', 'completed', 'failed', 'declined']);
  });

  it('accepts only compact attributable actor references', () => {
    const actor = {
      kind: 'user',
      id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
    } as const;

    expect(ActorRefSchema.parse(actor)).toEqual(actor);
    expect(
      ActorRefSchema.safeParse({
        ...actor,
        responsibleUserId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
      }).success
    ).toBe(false);
    expect(
      ActorRefSchema.safeParse({
        kind: 'automation',
        id: 'auto_00000000-0000-78f1-8515-ecaa54916cbe',
        responsibleUserId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
      }).success
    ).toBe(true);
    expect(
      ActorRefSchema.safeParse({
        kind: 'automation',
        id: 'auto_00000000-0000-78f1-8515-ecaa54916cbe',
      }).success
    ).toBe(false);
    expect(ActorRefSchema.safeParse({ ...actor, displayName: 'Demo User' }).success).toBe(false);
  });

  it('exports the canonical stop reason values', () => {
    const validStopReason: StopReason = 'completed';

    expect(validStopReason).toBe('completed');
    expect(StopReasonSchema.options).toEqual([
      'completed',
      'error',
      'aborted',
      'length',
      'budget_exhausted',
    ]);
    expect(StopReasonSchema.safeParse('completed' satisfies StopReason).success).toBe(true);
    expect(StopReasonSchema.safeParse('error').success).toBe(true);
    expect(StopReasonSchema.safeParse('aborted').success).toBe(true);
    expect(StopReasonSchema.safeParse('length').success).toBe(true);
    expect(StopReasonSchema.safeParse('ask_user').success).toBe(false);
    expect(StopReasonSchema.safeParse('budget_exhausted').success).toBe(true);
    expect(StopReasonSchema.safeParse('unknown').success).toBe(false);
  });
});

describe('protocol schemas', () => {
  it('keeps launch identity off ordinary SSE and rejects retired events in canonical history', () => {
    const turn = {
      id: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      triggerActor: { kind: 'user' as const, id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
      items: [],
      status: 'running' as const,
      error: null,
      launchId: 'launch_00000000-0000-7860-9e37-d1a60b30c856',
      configVersion: null,
      startedAt: '2026-04-15T00:00:00Z',
      completedAt: null,
      durationMs: null,
    };
    const envelope = {
      protocolVersion: PROTOCOL_VERSION,
      sequence: 1,
      requestId: null,
      timestamp: '2026-04-15T00:00:00Z',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
    };

    for (const turnEvent of [
      { event: 'turn.updated', data: { type: 'turn-updated', turn } },
      {
        event: 'turn.completed',
        data: {
          type: 'turn-completed',
          stopReason: 'completed',
          turn: { ...turn, status: 'completed', completedAt: '2026-04-15T00:00:01Z' },
        },
      },
    ]) {
      const parsed = ProductSseEventEnvelopeSchema.parse({ ...envelope, ...turnEvent });

      expect(parsed.data).not.toHaveProperty('turn.launchId');
    }

    const retired = {
      ...envelope,
      event: 'agent.session.updated',
      data: { type: 'agent-session-updated' },
    };
    expect(SseEventEnvelopeSchema.safeParse(retired).success).toBe(false);
    expect(ForwardCompatibleSseEventEnvelopeSchema.parse(retired).data).toEqual(retired.data);
    expect(ProductSseEventEnvelopeSchema.parse(retired).data).toEqual(retired.data);

    const malformedTurn = {
      ...turn,
      items: [
        {
          id: 'it_00000000-0000-76f4-b126-04a05f2f3735',
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
          status: 'completed' as const,
          createdAt: '2026-04-15T00:00:02Z',
          completedAt: '2026-04-15T00:00:03Z',
          type: 'user-input-response' as const,
          actor: { kind: 'user' as const, id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
          causationId: 'req_answer_demo',
          userInputRequestId: 'ui_demo',
          answers: { question: ['Answer'] },
        },
      ],
    };

    expect(
      ProductSseEventEnvelopeSchema.safeParse({
        ...envelope,
        event: 'turn.updated',
        data: { type: 'turn-updated', turn: malformedTurn },
      }).success
    ).toBe(false);
  });

  it('accepts a workspace-scoped SSE envelope', () => {
    const parsed = SseEventEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      event: 'turn.started',
      sequence: 1,
      requestId: '0190f4c8-0000-7000-8000-000000000201',
      timestamp: '2026-04-15T00:00:00Z',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      data: {
        type: 'turn-started',
        turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        status: 'running',
      },
    });

    expect(parsed.workspaceId).toBe('ws_00000000-0000-7000-8000-000000000001');
  });

  it('projects one canonical Notebook page with its exact full Markdown and digest', () => {
    const page = {
      id: 'plans/release',
      path: 'plans/release.md',
      content: '---\ntype: KnowledgePage\ntitle: Release plan\n---\nRelease cadence is weekly.\n',
      contentDigest: `sha256:${'a'.repeat(64)}`,
    };
    expect(KnowledgeNotebookPageSchema.parse(page)).toEqual(page);
    expect(KnowledgeNotebookPageSchema.safeParse({ ...page, path: undefined }).success).toBe(false);
    expect(
      KnowledgeNotebookPageSchema.safeParse({ ...page, contentDigest: 'invalid' }).success
    ).toBe(false);
  });

  it('accepts durable thread item replay responses from the protocol package', () => {
    const parsed = ListThreadItemsResponseSchema.parse({
      items: [
        {
          id: 'it_00000000-0000-7d53-9abb-fba003a3df39',
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
          type: 'assistant-message',
          status: 'completed',
          text: 'Ready.',
          createdAt: '2026-04-15T00:00:00Z',
          completedAt: '2026-04-15T00:00:00Z',
        },
      ],
      nextCursor: null,
    });

    expect(parsed.nextCursor).toBeNull();
    expect(ListThreadItemsResponseSchema.safeParse({ items: [], nextCursor: '' }).success).toBe(
      false
    );
  });

  it('accepts item delta events with explicit delta kinds', () => {
    const parsed = SseEventEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      event: 'item.delta',
      sequence: 2,
      requestId: '0190f4c8-0000-7000-8000-000000000202',
      timestamp: '2026-04-15T00:00:00Z',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      data: {
        type: 'item-delta',
        itemId: 'it_00000000-0000-7d53-9abb-fba003a3df39',
        itemType: 'command-execution',
        deltaKind: 'output-delta',
        delta: 'stdout line',
      },
    });

    expect(parsed.data).toMatchObject({ type: 'item-delta', deltaKind: 'output-delta' });
  });

  it('requires nullable request correlation on strict SSE envelopes', () => {
    expect(() =>
      SseEventEnvelopeSchema.parse({
        event: 'turn.started',
        sequence: 1,
        timestamp: '2026-04-15T00:00:00Z',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        data: {
          type: 'turn-started',
          turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
          status: 'running',
        },
      })
    ).toThrow();

    const parsed = SseEventEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      event: 'workspace.updated',
      sequence: 1,
      requestId: null,
      timestamp: '2026-04-15T00:00:00Z',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      data: {
        type: 'workspace-updated',
        workspace: {
          id: 'ws_00000000-0000-7000-8000-000000000001',
          name: 'Workspace',
          kind: 'code',
          status: 'active',
          counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
          createdAt: '2026-04-15T00:00:00Z',
          updatedAt: '2026-04-15T00:00:00Z',
        },
      },
    });

    expect(parsed.requestId).toBeNull();
  });

  it('requires protocol versions on strict SSE envelopes', () => {
    expect(() =>
      SseEventEnvelopeSchema.parse({
        event: 'turn.started',
        sequence: 1,
        requestId: '0190f4c8-0000-7000-8000-000000000202',
        timestamp: '2026-04-15T00:00:00Z',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        data: {
          type: 'turn-started',
          turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
          status: 'running',
        },
      })
    ).toThrow();
  });

  it('accepts forward-compatible unknown stream payloads without relaxing strict parsing', () => {
    const payload = {
      protocolVersion: PROTOCOL_VERSION,
      event: 'item.futureDelta',
      sequence: 3,
      requestId: '0190f4c8-0000-7000-8000-000000000203',
      timestamp: '2026-04-15T00:00:00Z',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      data: {
        type: 'item-delta',
        itemId: 'it_00000000-0000-7d53-9abb-fba003a3df39',
        itemType: 'future-item',
        deltaKind: 'future-delta',
        payload: { summary: 'Future payload.' },
      },
    };

    expect(() => SseEventEnvelopeSchema.parse(payload)).toThrow();
    expect(ForwardCompatibleSseEventEnvelopeSchema.parse(payload).data.type).toBe('item-delta');
    expect(() =>
      ForwardCompatibleSseEventEnvelopeSchema.parse({
        ...payload,
        event: 'turn.started',
        data: {
          type: 'turn-started',
          turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        },
      })
    ).toThrow();
    expect(
      ForwardCompatibleSseEventEnvelopeSchema.parse({
        ...payload,
        event: 'item.created',
        data: {
          type: 'item-created',
          item: {
            id: 'it_00000000-0000-7141-8463-0f19478227d7',
            type: 'future-item',
            payload: { title: 'Future item payload.' },
          },
        },
      }).data.type
    ).toBe('item-created');
  });

  it('requires a workspace on turn requests', () => {
    const parsed = SubmitTurnInputRequestSchema.parse({
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      requestId: '0190f4c8-0000-7000-8000-000000000123',
      input: 'Summarize progress',
      modelId: 'model_codex',
    });

    expect(parsed.workspaceId).toBe('ws_00000000-0000-7000-8000-000000000001');
    expect(parsed.requestId).toBe('0190f4c8-0000-7000-8000-000000000123');
    expect(parsed.modelId).toBe('model_codex');
  });

  it('preserves exact run Skill input and retained omission while refusing duplicate selectors', () => {
    const input = {
      workspaceId: allocateEntityId('ws'),
      threadId: allocateEntityId('th'),
      requestId: '00000000-0000-4000-8000-000000000129',
      input: 'Use exact Skill',
    };
    const skillSelections = [{ skillId: 'run-skill', digest: `sha256:${'a'.repeat(64)}` }];
    expect(SubmitTurnInputRequestSchema.parse({ ...input, skillSelections })).toEqual({
      ...input,
      skillSelections,
    });
    expect(SubmitTurnInputRequestSchema.parse(input)).not.toHaveProperty('skillSelections');
    expect(
      SubmitTurnInputRequestSchema.safeParse({
        ...input,
        skillSelections: [...skillSelections, ...skillSelections],
      }).success
    ).toBe(false);
    expect(
      SubmitTurnInputRequestSchema.safeParse({
        ...input,
        skillSelections: [{ skillId: 'run-skill', digest: 'latest' }],
      }).success
    ).toBe(false);
    const turn = {
      id: allocateEntityId('tu'),
      owner: { kind: 'workspace', workspaceId: input.workspaceId },
      threadId: input.threadId,
      triggerActor: { kind: 'user', id: allocateEntityId('usr') },
      items: [],
      status: 'pending',
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    };
    expect(TurnSchema.parse(turn)).not.toHaveProperty('skillSelections');
    expect(ProductTurnSchema.parse({ ...turn, skillSelections })).toHaveProperty(
      'skillSelections',
      skillSelections
    );
  });

  it('rejects empty model overrides on turn requests', () => {
    expect(() =>
      SubmitTurnInputRequestSchema.parse({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        requestId: '0190f4c8-0000-7000-8000-000000000128',
        input: 'Summarize progress',
        modelId: '',
      })
    ).toThrow();
  });

  it.each([
    {
      name: 'mixed ordinary and Gate fields',
      request: {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        requestId: '0190f4c8-0000-7000-8000-000000000130',
        input: 'main',
        answers: { branch: ['main'] },
      },
    },
    {
      name: 'empty answer selection',
      request: {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        requestId: '0190f4c8-0000-7000-8000-000000000131',
        answers: { branch: [] },
      },
    },
    {
      name: 'multiple answer selection',
      request: {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        requestId: '0190f4c8-0000-7000-8000-000000000132',
        answers: { branch: ['main', 'release'] },
      },
    },
  ])('rejects $name on turn requests', ({ request }) => {
    expect(() => SubmitTurnInputRequestSchema.parse(request)).toThrow();
  });

  it('accepts request correlation ids on interrupt requests', () => {
    const parsed = InterruptTurnRequestSchema.parse({
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      requestId: '0190f4c8-0000-7000-8000-000000000124',
    });

    expect(parsed.requestId).toBe('0190f4c8-0000-7000-8000-000000000124');
  });

  it('accepts request correlation ids on approval responses', () => {
    const parsed = RespondToApprovalRequestSchema.parse({
      approvalRequestId: 'ap_demo',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      decision: 'granted',
      requestId: '0190f4c8-0000-7000-8000-000000000125',
    });

    expect(parsed.requestId).toBe('0190f4c8-0000-7000-8000-000000000125');
  });

  it('rejects meta responses that advertise unknown SSE event families', () => {
    expect(() =>
      MetaResponseSchema.parse({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: ['core.approvals', 'core.interrupt'],
        eventFamilies: ['turn.started', 'item.unknown'],
      })
    ).toThrow();
  });

  it('exports the pinned protocol version', () => {
    expect(PROTOCOL_VERSION).toBe('0.7.0');
  });

  it('requires an explicit nullable responsible user on every usage record', () => {
    const usage = {
      id: 'use_00000000-0000-7dfc-a3f3-1245e26431d9',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: null,
      turnId: null,
      unit: 'requests',
      quantity: 1,
      recordedAt: '2026-07-19T00:00:00Z',
    } as const;

    expect(UsageRecordSchema.safeParse(usage).success).toBe(false);
    expect(UsageRecordSchema.safeParse({ ...usage, responsibleUserId: null }).success).toBe(true);
    expect(
      UsageRecordSchema.parse({
        ...usage,
        responsibleUserId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
      }).responsibleUserId
    ).toBe('usr_00000000-0000-7e68-be9b-ac7521cb7be0');
  });

  it('keeps sandbox summaries on the Agent catalog boundary', () => {
    const summary = {
      access: 'read-write',
      workspaceRootRefs: ['outputs'],
      summary: 'Workspace artifacts are writable.',
    };
    expect(AgentSandboxSummarySchema.parse(summary)).toEqual(summary);
    expect(AgentSandboxSummarySchema.safeParse({ ...summary, access: 'unknown' }).success).toBe(
      false
    );
  });

  it('round-trips meta responses with namespaced capability flags and optional item metadata', () => {
    const metaResponse = {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: [
        'core.approvals',
        'core.artifacts',
        'core.interrupt',
        'core.knowledge.edit',
        'core.stream.replay',
      ],
      eventFamilies: ['turn.started', 'item.delta', 'item.completed'],
      itemTypes: ['assistant-message', 'command-execution'],
      itemDeltaKinds: ['text-delta', 'output-delta'],
    };

    expect(MetaResponseSchema.parse(metaResponse)).toEqual(metaResponse);
  });

  it('parses a thin workspace record without inline resources', () => {
    const parsed = WorkspaceRecordSchema.parse({
      id: 'ws_00000000-0000-7000-8000-000000000001',
      name: 'Demo Workspace',
      kind: 'code',
      status: 'active',
      counts: {
        threadCount: 2,
        artifactCount: 1,
        knowledgeEntryCount: 3,
      },
      importedFrom: {
        sourceDeploymentId: 'dep_00000000-0000-7737-8fe7-61ca07c79d45',
        sourceWorkspaceId: 'ws_00000000-0000-71b1-9af2-985861a05396',
        exportCreatedAt: '2026-04-14T00:00:00Z',
        manifestDigest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
      createdAt: '2026-04-15T00:00:00Z',
      updatedAt: '2026-04-15T00:00:00Z',
    });

    expect(parsed.name).toBe('Demo Workspace');
    expect(parsed.importedFrom?.sourceWorkspaceId).toBe('ws_00000000-0000-71b1-9af2-985861a05396');
  });

  it('rejects retired workspace execution defaults', () => {
    expect(() =>
      WorkspaceRecordSchema.parse({
        id: 'ws_00000000-0000-7cd8-b1e3-fc3ae5703f61',
        name: 'Retired defaults',
        kind: 'general',
        status: 'active',
        defaults: { defaultAgentId: 'agent_planner' },
        counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
        createdAt: '2026-04-15T00:00:00Z',
        updatedAt: '2026-04-15T00:00:00Z',
      })
    ).toThrow();
  });

  it('accepts the Quick Chat workspace kind', () => {
    const parsed = WorkspaceRecordSchema.parse({
      id: 'ws_7d54f339-a119-5221-bbbf-bfbf3e8a3f28',
      name: 'Quick Chat',
      kind: 'personal',
      status: 'active',
      counts: {
        threadCount: 0,
        artifactCount: 0,
        knowledgeEntryCount: 0,
      },
      createdAt: '2026-04-15T00:00:00Z',
      updatedAt: '2026-04-15T00:00:00Z',
    });

    expect(parsed.kind).toBe('personal');
  });

  it('accepts an unknown knowledge count and keeps a known zero', () => {
    const unknown = WorkspaceRecordSchema.parse({
      id: 'ws_00000000-0000-7000-8000-000000000001',
      name: 'Unread notebook',
      kind: 'general',
      status: 'active',
      counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: null },
      createdAt: '2026-04-15T00:00:00Z',
      updatedAt: '2026-04-15T00:00:00Z',
    });
    expect(unknown.counts.knowledgeEntryCount).toBeNull();
  });

  it('parses workspace resources separately from the workspace record', () => {
    const parsed = WorkspaceResourcesSchema.parse({
      knowledge: [],
      skills: [{ id: 'skill_protocol', name: 'Protocol Design', enabled: true }],
      agents: [
        {
          id: 'agent_planner',
          name: 'Planner',
          kind: 'planner',
          status: 'enabled',
          modelId: 'model_gpt_5_4',
          skillIds: ['skill_protocol'],
          profiles: [
            {
              id: 'default',
              displayName: 'Default Planning Profile',
              instructionsRef: null,
              modelId: null,
              skillIds: [],
              capabilityIds: [],
            },
          ],
          defaultProfileId: 'default',
          capabilities: [
            { id: 'turns', label: 'Turns', description: 'Can execute turn requests.' },
            { id: 'streaming', label: 'Streaming', description: null },
          ],
          sandboxSummary: {
            access: 'read-write',
            workspaceRootRefs: ['workspace'],
            summary: 'Workspace access is available.',
          },
          health: {
            status: 'ready',
            message: null,
            checkedAt: '2026-04-15T00:00:00Z',
          },
        },
      ],
      models: [{ id: 'model_gpt_5_4', name: 'GPT-5.4', enabled: true, isDefault: true }],
    });

    expect(parsed.agents).toHaveLength(1);
  });

  it('parses a codex-like thread summary', () => {
    const parsed = ThreadSchema.parse({
      id: 'th_00000000-0000-7000-8000-000000000001',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      name: 'Protocol design review',
      preview: 'Update the protocol package to thin workspace payloads.',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: '2026-04-15T00:00:00Z',
      updatedAt: '2026-04-15T00:00:00Z',
    });

    expect(parsed.preview).toContain('thin workspace payloads');
    expect(parsed.entryPath).toBe('conversation');
    expect(
      ThreadSchema.safeParse({
        ...parsed,
        entryPath: undefined,
      }).success
    ).toBe(false);
    expect(
      ThreadSchema.parse({
        ...parsed,
        entryPath: 'administration',
        visibility: 'private',
        privateOwnerUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
      }).entryPath
    ).toBe('administration');
  });

  it('parses a codex-like turn with separately streamed items', () => {
    const parsed = TurnSchema.parse({
      id: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
      items: [],
      status: 'running',
      error: null,
      configVersion: 7,
      startedAt: '2026-04-15T00:00:00Z',
      completedAt: null,
      durationMs: null,
    });

    expect(parsed.items).toEqual([]);
    expect(parsed.configVersion).toBe(7);
  });

  it('keeps the turn read projection strict and separate from durable Turn authority', () => {
    const turn = {
      id: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
      items: [],
      status: 'completed',
      error: null,
      configVersion: 7,
      startedAt: '2026-04-15T00:00:00Z',
      completedAt: '2026-04-15T00:00:01Z',
      durationMs: 1_000,
    } as const;
    const contextPackageDigest = `ctxpkg_sha256_${'a'.repeat(64)}`;

    expect(TurnSchema.safeParse(turn).success).toBe(true);
    expect(TurnReadProjectionSchema.safeParse(turn).success).toBe(false);
    expect(
      TurnReadProjectionSchema.parse({
        ...turn,
        contextPackageDigest,
      })
    ).toMatchObject({ contextPackageDigest });
    expect(
      TurnReadProjectionSchema.parse({
        ...turn,
        contextPackageDigest: null,
      }).contextPackageDigest
    ).toBeNull();
    expect(
      TurnReadProjectionSchema.safeParse({
        ...turn,
        contextPackageDigest,
        undocumentedProjectionField: true,
      }).success
    ).toBe(true);
  });

  it('keeps launch identity off both canonical and ordinary Turns', () => {
    const turn = {
      id: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
      items: [],
      status: 'running' as const,
      error: null,
      launchId: 'launch_00000000-0000-7860-9e37-d1a60b30c856',
      configVersion: null,
      startedAt: '2026-04-15T00:00:00Z',
      completedAt: null,
      durationMs: null,
    };

    expect(TurnSchema.parse(turn)).not.toHaveProperty('launchId');
    const ordinaryTurn = ProductTurnSchema.parse(turn);
    expect(ordinaryTurn).not.toHaveProperty('launchId');
    expect(
      JSON.stringify(
        TurnReadProjectionSchema.parse({
          ...ordinaryTurn,
          contextPackageDigest: null,
        })
      )
    ).not.toContain('launchId');

    const malformedTurn = {
      ...turn,
      items: [
        {
          id: 'it_00000000-0000-76f4-b126-04a05f2f3735',
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
          status: 'completed' as const,
          createdAt: '2026-04-15T00:00:02Z',
          completedAt: '2026-04-15T00:00:03Z',
          type: 'user-input-response' as const,
          actor: { kind: 'user' as const, id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
          causationId: 'req_answer_demo',
          userInputRequestId: 'ui_demo',
          answers: { question: ['Answer'] },
        },
      ],
    };
    expect(TurnSchema.safeParse(malformedTurn).success).toBe(false);
    expect(ProductTurnSchema.safeParse(malformedTurn).success).toBe(false);
  });

  it('requires immutable source actors only on the three human-authored item variants', () => {
    const baseItem = {
      id: 'it_00000000-0000-7d53-9abb-fba003a3df39',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      status: 'completed',
      createdAt: '2026-04-15T00:00:00Z',
      completedAt: '2026-04-15T00:00:01Z',
    } as const;
    const userActor = { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' } as const;
    const automationActor = {
      kind: 'automation',
      id: 'auto_00000000-0000-78f1-8515-ecaa54916cbe',
      responsibleUserId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
    } as const;

    expect(
      ItemSchema.safeParse({ ...baseItem, type: 'user-message', text: 'Hello.' }).success
    ).toBe(false);
    expect(
      ItemSchema.safeParse({
        ...baseItem,
        type: 'user-message',
        text: 'Hello.',
        actor: automationActor,
      }).success
    ).toBe(true);

    for (const item of [
      { ...baseItem, type: 'approval-decision', approvalRequestId: 'ap_demo', decision: 'granted' },
      {
        ...baseItem,
        type: 'user-input-response',
        userInputRequestId: 'ui_demo',
        answers: { question: ['Answer'] },
      },
    ] as const) {
      expect(ItemSchema.safeParse(item).success).toBe(false);
      expect(ItemSchema.safeParse({ ...item, actor: automationActor }).success).toBe(false);
      expect(ItemSchema.safeParse({ ...item, actor: userActor }).success).toBe(false);
      expect(ItemSchema.safeParse({ ...item, actor: userActor, causationId: '' }).success).toBe(
        false
      );
      expect(
        ItemSchema.safeParse({
          ...item,
          actor: userActor,
          causationId: 'req_demo',
          ...(item.type === 'approval-decision' ? { decidedAt: baseItem.completedAt } : {}),
          ...(item.type === 'user-input-response' ? { answeredAt: baseItem.completedAt } : {}),
        }).success
      ).toBe(true);
    }
  });

  it('requires every user-input request to name the owning turn responsible user', () => {
    const requestItem = {
      id: 'it_00000000-0000-72e3-96d6-1643f43f9ac5',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      status: 'completed',
      createdAt: '2026-04-15T00:00:00Z',
      completedAt: '2026-04-15T00:00:01Z',
      type: 'user-input-request',
      userInputRequestId: 'ui_demo',
      prompt: 'Choose.',
      questions: [
        {
          id: 'question',
          header: 'Choice',
          question: 'Which option?',
          options: null,
          isOther: true,
          isSecret: false,
        },
      ],
    } as const;
    const baseTurn = {
      id: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      status: 'running',
      error: null,
      configVersion: null,
      startedAt: '2026-04-15T00:00:00Z',
      completedAt: null,
      durationMs: null,
    } as const;
    const responseItem = {
      id: 'it_00000000-0000-76f4-b126-04a05f2f3735',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      status: 'completed',
      createdAt: '2026-04-15T00:00:02Z',
      completedAt: '2026-04-15T00:00:03Z',
      type: 'user-input-response',
      actor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
      causationId: 'req_answer_demo',
      userInputRequestId: 'ui_demo',
      answers: { question: ['Answer'] },
    } as const;

    expect(ItemSchema.safeParse(requestItem).success).toBe(false);
    expect(
      TurnSchema.safeParse({
        ...baseTurn,
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
        items: [{ ...requestItem, responsibleUserId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' }],
      }).success
    ).toBe(true);
    expect(
      TurnSchema.safeParse({
        ...baseTurn,
        triggerActor: {
          kind: 'automation',
          id: 'auto_00000000-0000-78f1-8515-ecaa54916cbe',
          responsibleUserId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
        },
        items: [{ ...requestItem, responsibleUserId: 'usr_00000000-0000-72ed-b94d-21178ba6c393' }],
      }).success
    ).toBe(false);
    expect(
      TurnSchema.safeParse({
        ...baseTurn,
        triggerActor: {
          kind: 'system',
          id: 'system_demo',
          responsibleUserId: null,
        },
        items: [{ ...requestItem, responsibleUserId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' }],
      }).success
    ).toBe(false);
    const request = {
      ...requestItem,
      responsibleUserId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
    } as const;
    for (const items of [
      [
        request,
        {
          ...responseItem,
          actor: { kind: 'user', id: 'usr_00000000-0000-73d4-904a-d4c4b905df7c' },
        },
      ],
      [responseItem],
      [request, { ...request, id: 'it_00000000-0000-7455-af50-98e1776e7fcf' }, responseItem],
    ]) {
      expect(
        TurnSchema.safeParse({
          ...baseTurn,
          triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
          items,
        }).success
      ).toBe(false);
    }
  });

  it('rejects a turn without its immutable trigger actor', () => {
    expect(
      TurnSchema.safeParse({
        id: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        items: [],
        status: 'running',
        error: null,
        configVersion: null,
        startedAt: '2026-04-15T00:00:00Z',
        completedAt: null,
        durationMs: null,
      }).success
    ).toBe(false);
  });

  it('rejects turn records without an explicit nullable config version', () => {
    expect(() =>
      TurnSchema.parse({
        id: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        items: [],
        status: 'running',
        error: null,
        startedAt: '2026-04-15T00:00:00Z',
        completedAt: null,
        durationMs: null,
      })
    ).toThrow();
  });

  it('rejects command execution items without an explicit output snapshot', () => {
    expect(() =>
      ItemSchema.parse({
        id: 'it_00000000-0000-7a80-9e75-ec0915e1f8ca',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        status: 'completed',
        createdAt: '2026-04-15T00:00:00Z',
        completedAt: '2026-04-15T00:00:01Z',
        type: 'command-execution',
        command: 'pnpm test',
        cwd: '/workspace',
        exitCode: 0,
        durationMs: 100,
      })
    ).toThrow();

    const parsed = ItemSchema.parse({
      id: 'it_00000000-0000-7a80-9e75-ec0915e1f8ca',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      status: 'completed',
      createdAt: '2026-04-15T00:00:00Z',
      completedAt: '2026-04-15T00:00:01Z',
      type: 'command-execution',
      command: 'pnpm test',
      cwd: '/workspace',
      output: '',
      exitCode: 0,
      durationMs: 100,
    });

    expect(parsed.type).toBe('command-execution');
    if (parsed.type !== 'command-execution') {
      throw new Error(`Expected command-execution item, got ${parsed.type}`);
    }
    expect(parsed.output).toBe('');
  });

  it('requires artifact-reference items to identify the exact artifact version', () => {
    const item = {
      id: 'it_00000000-0000-7b7c-87e5-09f6aff91ab9',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      status: 'completed',
      createdAt: '2026-04-15T00:00:00Z',
      completedAt: '2026-04-15T00:00:01Z',
      type: 'artifact-reference',
      artifactId: 'ar_00000000-0000-7f52-a2ff-8f9bfabc26a1',
      title: 'Artifact',
      summary: null,
    } as const;

    expect.soft(() => ItemSchema.parse(item)).toThrow();
    expect.soft(() => ItemSchema.parse({ ...item, artifactVersion: 2 })).toThrow();
    expect(
      ItemSchema.parse({
        ...item,
        artifactVersion: 2,
        lastMutationRequestId: 'req_artifact_communicate',
      })
    ).toMatchObject({
      artifactId: 'ar_00000000-0000-7f52-a2ff-8f9bfabc26a1',
      artifactVersion: 2,
      lastMutationRequestId: 'req_artifact_communicate',
    });
  });

  it('rejects the removed awaiting_human turn status', () => {
    expect(TurnStatusSchema.safeParse('awaiting_human').success).toBe(false);
    expect(() =>
      TurnSchema.parse({
        id: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
        items: [],
        status: 'awaiting_human',
        error: null,
        configVersion: null,
        startedAt: '2026-04-15T00:00:00Z',
        completedAt: null,
        durationMs: null,
      })
    ).toThrow();
  });

  it('rejects the removed approval-specific turn status', () => {
    expect(() =>
      TurnSchema.parse({
        id: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        items: [],
        status: 'awaiting_approval',
        error: null,
        configVersion: null,
        startedAt: '2026-04-15T00:00:00Z',
        completedAt: null,
        durationMs: null,
      })
    ).toThrow();
  });

  it('allows an empty assistant message while streaming deltas through item lifecycle events', () => {
    const parsed = ItemSchema.parse({
      id: 'it_00000000-0000-7087-9ee5-fdce2705f2fa',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      type: 'assistant-message',
      status: 'in_progress',
      text: '',
      createdAt: '2026-04-15T00:00:00Z',
      completedAt: null,
    });

    expect(parsed.type).toBe('assistant-message');
  });

  it('parses item completion events with authoritative item snapshots', () => {
    const parsed = ServerEventSchema.parse({
      type: 'item-completed',
      itemId: 'it_00000000-0000-7087-9ee5-fdce2705f2fa',
      item: {
        id: 'it_00000000-0000-7087-9ee5-fdce2705f2fa',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        type: 'assistant-message',
        status: 'completed',
        text: 'Final assistant payload.',
        createdAt: '2026-04-15T00:00:00Z',
        completedAt: '2026-04-15T00:00:01Z',
      },
    });

    expect(parsed.type).toBe('item-completed');
    if (parsed.type !== 'item-completed') {
      throw new Error(`Expected item-completed event, got ${parsed.type}`);
    }
    expect(parsed.item.type).toBe('assistant-message');
    if (parsed.item.type !== 'assistant-message') {
      throw new Error(`Expected assistant-message item, got ${parsed.item.type}`);
    }
    expect(parsed.item.text).toBe('Final assistant payload.');
  });

  it('requires digest, mutation proof, and matching turn-output provenance for artifacts', () => {
    const contentDigest = `sha256:${'a'.repeat(64)}`;
    const artifact = {
      id: 'ar_00000000-0000-7f52-a2ff-8f9bfabc26a1',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      kind: 'report',
      title: 'Protocol migration proposal',
      status: 'ready',
      summary: 'Summarizes the protocol restructuring and rollout plan.',
      version: 1,
      content: {
        format: 'markdown',
        body: '# Proposal',
      },
      contentDigest,
      lastMutationRequestId: 'req_artifact_create',
      origin: {
        kind: 'turn-output',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        requestId: 'req_artifact_create',
      },
      createdAt: '2026-04-15T00:00:00Z',
      updatedAt: '2026-04-15T00:00:00Z',
    } as const;

    expect.soft(ArtifactSchema.parse(artifact)).toMatchObject({
      contentDigest,
      lastMutationRequestId: 'req_artifact_create',
      origin: artifact.origin,
    });
    expect
      .soft(ArtifactSchema.safeParse({ ...artifact, contentDigest: undefined }).success)
      .toBe(false);
    expect
      .soft(ArtifactSchema.safeParse({ ...artifact, lastMutationRequestId: undefined }).success)
      .toBe(false);
    for (const invalidDigest of [
      `sha256:${'A'.repeat(64)}`,
      `sha256:${'a'.repeat(63)}`,
      'a'.repeat(64),
    ]) {
      expect
        .soft(ArtifactSchema.safeParse({ ...artifact, contentDigest: invalidDigest }).success)
        .toBe(false);
    }
    for (const field of Object.keys(artifact.origin)) {
      const origin: Record<string, unknown> = { ...artifact.origin };
      delete origin[field];
      expect.soft(ArtifactSchema.safeParse({ ...artifact, origin }).success).toBe(false);
    }
    for (const mismatch of [
      { threadId: 'th_00000000-0000-78ce-b458-8347d12d1da2' },
      { turnId: 'tu_00000000-0000-7bf1-990f-799cdaa2a481' },
    ]) {
      expect.soft(ArtifactSchema.safeParse({ ...artifact, ...mismatch }).success).toBe(false);
    }

    const importedDigest = `sha256:${'b'.repeat(64)}`;
    const importedOrigin = {
      kind: 'imported',
      sourceKind: 'direct-import',
      sourceId: 'req_artifact_import',
      sourceDigest: importedDigest,
      actor: {
        kind: 'user',
        id: 'usr_00000000-0000-748c-969e-774025b992bf',
      },
      requestId: 'req_artifact_import',
      recordedAt: '2026-04-15T00:00:00Z',
    } as const;
    const importedArtifact = {
      ...artifact,
      id: 'ar_00000000-0000-71c9-b41a-81eb67540d91',
      threadId: null,
      turnId: null,
      kind: 'file',
      title: 'Imported material',
      summary: null,
      content: {
        format: 'text',
        body: 'Imported material',
      },
      contentDigest: importedDigest,
      lastMutationRequestId: 'req_artifact_import',
      origin: importedOrigin,
    } as const;

    expect.soft(ArtifactSchema.parse(importedArtifact)).toMatchObject({ origin: importedOrigin });
    for (const field of Object.keys(importedOrigin)) {
      const origin: Record<string, unknown> = { ...importedOrigin };
      delete origin[field];
      expect.soft(ArtifactSchema.safeParse({ ...importedArtifact, origin }).success).toBe(false);
    }
    for (const invalid of [
      { ...importedArtifact, threadId: 'th_00000000-0000-7000-8000-000000000001' },
      { ...importedArtifact, turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6' },
      { ...importedArtifact, origin: { ...importedOrigin, sourceKind: 'registered' } },
      { ...importedArtifact, origin: { ...importedOrigin, sourceId: 'req_other' } },
      {
        ...importedArtifact,
        origin: { ...importedOrigin, actorId: 'usr_00000000-0000-748c-969e-774025b992bf' },
      },
      {
        ...importedArtifact,
        origin: { ...importedOrigin, sourceDigest: `sha256:${'c'.repeat(64)}` },
      },
    ]) {
      expect.soft(ArtifactSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('parses a command-execution item aligned with codex CommandExecution', () => {
    const parsed = ItemSchema.parse({
      id: 'it_00000000-0000-7a80-9e75-ec0915e1f8ca',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      type: 'command-execution',
      status: 'completed',
      command: 'pnpm test',
      cwd: '/workspace',
      output: '',
      exitCode: 0,
      durationMs: 1234,
      createdAt: '2026-04-15T00:00:00Z',
      completedAt: '2026-04-15T00:00:01Z',
    });

    expect(parsed.type).toBe('command-execution');
  });

  it('parses approval request and decision items', () => {
    const approvalRequest = ItemSchema.parse({
      id: 'it_00000000-0000-72bd-895c-4502f9d34207',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      type: 'approval-request',
      status: 'completed',
      approvalRequestId: 'ap_demo',
      title: 'Approve command',
      description: 'Run `pnpm test`.',
      kind: 'permission',
      createdAt: '2026-04-15T00:00:00Z',
      completedAt: '2026-04-15T00:00:00Z',
    });
    const approvalDecision = ItemSchema.parse({
      id: 'it_00000000-0000-70d9-8e42-c6f29b67b136',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      type: 'approval-decision',
      status: 'completed',
      actor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
      causationId: 'req_approval_decision_demo',
      approvalRequestId: 'ap_demo',
      decision: 'granted',
      decidedAt: '2026-04-15T00:00:01Z',
      createdAt: '2026-04-15T00:00:01Z',
      completedAt: '2026-04-15T00:00:01Z',
    });

    expect(approvalRequest.type).toBe('approval-request');
    expect(approvalDecision.type).toBe('approval-decision');
    const unknownSystemDenial = {
      ...approvalDecision,
      actor: { kind: 'system', id: 'unknown-system', responsibleUserId: null },
      decision: 'denied',
    };
    expect(ItemSchema.safeParse(unknownSystemDenial).success).toBe(false);
    expect(ItemSchema.safeParse({ ...unknownSystemDenial, decision: 'granted' }).success).toBe(
      false
    );
    const policyGrant = {
      ...approvalDecision,
      actor: { kind: 'system', id: 'nanocore-repo-push-policy', responsibleUserId: null },
    };
    expect(ItemSchema.safeParse(policyGrant).success).toBe(true);
    expect(ItemSchema.safeParse({ ...policyGrant, decision: 'denied' }).success).toBe(false);
    expect(
      ItemSchema.safeParse({
        ...policyGrant,
        actor: {
          ...policyGrant.actor,
          responsibleUserId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
        },
      }).success
    ).toBe(false);
    expect(
      ItemSchema.safeParse({
        ...unknownSystemDenial,
        actor: { kind: 'system', id: 'another-system', responsibleUserId: null },
      }).success
    ).toBe(false);
  });

  it('parses user input request and response items', () => {
    const userInputRequest = ItemSchema.parse({
      id: 'it_00000000-0000-73db-a3d1-8ef841cf236b',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      type: 'user-input-request',
      status: 'completed',
      responsibleUserId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
      userInputRequestId: 'question_item_1',
      prompt: 'Which branch should I use?',
      questions: [
        {
          id: 'branch',
          header: 'Branch',
          question: 'Which branch should I use?',
          options: [
            {
              label: 'main',
              description: 'Use the main branch.',
            },
          ],
          isOther: false,
          isSecret: false,
        },
      ],
      createdAt: '2026-04-15T00:00:00Z',
      completedAt: '2026-04-15T00:00:00Z',
    });
    const userInputResponse = ItemSchema.parse({
      id: 'it_00000000-0000-7f51-84c1-8fec30f0304b',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      type: 'user-input-response',
      status: 'completed',
      actor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
      causationId: 'req_user_input_response_demo',
      userInputRequestId: 'question_item_1',
      answers: {
        branch: ['main'],
      },
      answeredAt: '2026-04-15T00:00:01Z',
      createdAt: '2026-04-15T00:00:01Z',
      completedAt: '2026-04-15T00:00:01Z',
    });

    expect(userInputRequest.type).toBe('user-input-request');
    expect(userInputResponse.type).toBe('user-input-response');
    expect(() =>
      ItemSchema.parse({
        ...userInputResponse,
        answers: { branch: ['main', 'release'] },
      })
    ).toThrow();
  });

  it('parses a tool-call item aligned with codex McpToolCall', () => {
    const parsed = ItemSchema.parse({
      id: 'it_00000000-0000-7f0e-b88b-b92d0888ddf9',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      type: 'tool-call',
      status: 'completed',
      tool: 'read_file',
      server: 'filesystem-server',
      arguments: { path: '/src/index.ts' },
      result: 'file contents...',
      error: null,
      durationMs: 50,
      createdAt: '2026-04-15T00:00:00Z',
      completedAt: '2026-04-15T00:00:00Z',
    });

    expect(parsed.type).toBe('tool-call');
  });

  it('parses an agent-handoff item', () => {
    const parsed = ItemSchema.parse({
      id: 'it_00000000-0000-770b-b660-2f7ff8a8c550',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      type: 'agent-handoff',
      status: 'completed',
      fromAgentId: 'agent_planner',
      toAgentId: 'agent_coder',
      reason: 'Implementation ready',
      createdAt: '2026-04-15T00:00:00Z',
      completedAt: '2026-04-15T00:00:00Z',
    });

    expect(parsed.type).toBe('agent-handoff');
  });

  it('parses stable Codex and OpenCode agent catalog summaries', () => {
    const resources = WorkspaceResourcesSchema.parse({
      knowledge: [],
      skills: [],
      agents: [
        {
          id: 'agent_codex_host',
          name: 'Codex Host Agent',
          kind: 'coder',
          status: 'enabled',
          modelId: 'model_codex',
          skillIds: [],
          profiles: [
            {
              id: 'default',
              displayName: 'Default Coding Profile',
              instructionsRef: null,
              modelId: null,
              skillIds: [],
              capabilityIds: [],
            },
          ],
          defaultProfileId: 'default',
          capabilities: [
            { id: 'turns', label: 'Turns', description: 'Can execute turn requests.' },
            { id: 'streaming', label: 'Streaming', description: null },
            { id: 'interrupts', label: 'Interrupts', description: null },
          ],
          sandboxSummary: {
            access: 'read-write',
            workspaceRootRefs: ['repo'],
            summary: 'Repo access is available.',
          },
          health: {
            status: 'ready',
            message: null,
            checkedAt: '2026-05-05T00:00:00Z',
          },
        },
        {
          id: 'agent_opencode_host',
          name: 'OpenCode Host Agent',
          kind: 'coder',
          status: 'enabled',
          modelId: 'model_opencode',
          skillIds: [],
          profiles: [
            {
              id: 'default',
              displayName: 'Default Coding Profile',
              instructionsRef: null,
              modelId: null,
              skillIds: [],
              capabilityIds: [],
            },
          ],
          defaultProfileId: 'default',
          capabilities: [
            { id: 'turns', label: 'Turns', description: 'Can execute turn requests.' },
            { id: 'streaming', label: 'Streaming', description: null },
          ],
          sandboxSummary: {
            access: 'read-write',
            workspaceRootRefs: ['repo'],
            summary: 'Repo access is available.',
          },
          health: {
            status: 'unknown',
            message: 'Not checked yet',
            checkedAt: null,
          },
        },
      ],
      models: [
        { id: 'model_codex', name: 'Codex', enabled: true, isDefault: true },
        { id: 'model_opencode', name: 'OpenCode', enabled: true, isDefault: false },
      ],
    });

    const unspecifiedRole = WorkspaceResourcesSchema.parse({
      ...resources,
      agents: [{ ...resources.agents[0], kind: null }],
    });
    expect(unspecifiedRole.agents[0]?.kind).toBeNull();
    expect(
      WorkspaceResourcesSchema.safeParse({
        ...resources,
        agents: [{ ...resources.agents[0], kind: 'codex' }],
      }).success
    ).toBe(false);

    expect(
      resources.agents.map((agent) => agent.capabilities.map((capability) => capability.id))
    ).toEqual([
      ['turns', 'streaming', 'interrupts'],
      ['turns', 'streaming'],
    ]);
  });

  it('rejects invalid SSE event names', () => {
    expect(() => SseEventNameSchema.parse('invalid.event')).toThrow();
  });

  it('accepts a thread-updated event in the SSE envelope', () => {
    const parsed = SseEventEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      event: 'thread.updated',
      sequence: 2,
      requestId: '0190f4c8-0000-7000-8000-000000000204',
      timestamp: '2026-04-15T00:00:00Z',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      data: {
        type: 'thread-updated',
        thread: {
          id: 'th_00000000-0000-7000-8000-000000000001',
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          name: 'Updated thread',
          preview: 'Some preview',
          status: 'active',
          entryPath: 'conversation',
          visibility: 'workspace',
          createdAt: '2026-04-15T00:00:00Z',
          updatedAt: '2026-04-15T00:00:01Z',
        },
      },
    });

    expect(parsed.data.type).toBe('thread-updated');
  });

  it('requires request ids on thin mutating thread and turn commands', () => {
    expect(() =>
      UpdateThreadRequestSchema.parse({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        name: 'Updated thread',
      })
    ).toThrow();
    expect(() =>
      ArchiveThreadRequestSchema.parse({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
      })
    ).toThrow();
    expect(() =>
      CancelTurnRequestSchema.parse({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      })
    ).toThrow();
    const parsed = UpdateThreadRequestSchema.parse({
      requestId: '0190f4c8-0000-7000-8000-000000000205',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      name: 'Updated thread',
    });

    expect(parsed.name).toBe('Updated thread');
  });

  it('validates workspace kind as a closed enum in update requests', () => {
    const parsed = UpdateWorkspaceRequestSchema.parse({
      requestId: '0190f4c8-0000-7000-8000-000000000126',
      kind: 'research',
    });

    expect(parsed.kind).toBe('research');
    expect(() =>
      UpdateWorkspaceRequestSchema.parse({
        requestId: '0190f4c8-0000-7000-8000-000000000126',
        kind: 'invalid',
      })
    ).toThrow();
  });

  it('uses name (not title) for thread creation aligned with ThreadSchema', () => {
    const parsed = CreateThreadRequestSchema.parse({
      requestId: '0190f4c8-0000-7000-8000-000000000127',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      name: 'My new thread',
    });

    expect(parsed.name).toBe('My new thread');
  });

  it('parses paginated thread listing response', () => {
    const parsed = ListThreadsResponseSchema.parse({
      items: [
        {
          id: 'th_00000000-0000-7267-800d-a65e1b6a22d7',
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          name: 'Thread one',
          preview: 'First thread',
          status: 'active',
          entryPath: 'conversation',
          visibility: 'workspace',
          createdAt: '2026-04-15T00:00:00Z',
          updatedAt: '2026-04-15T00:00:00Z',
        },
      ],
      nextCursor: 'cursor_abc',
    });

    expect(parsed.items).toHaveLength(1);
    expect(parsed.nextCursor).toBe('cursor_abc');
  });

  it('parses a bare thread detail response', () => {
    const parsed = GetThreadResponseSchema.parse({
      id: 'th_00000000-0000-7000-8000-000000000001',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      name: null,
      preview: 'Preview text',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: '2026-04-15T00:00:00Z',
      updatedAt: '2026-04-15T00:00:00Z',
    });

    expect(parsed.id).toBe('th_00000000-0000-7000-8000-000000000001');
  });

  it('parses a bare turn submission response', () => {
    const parsed = TurnSchema.parse({
      id: 'tu_00000000-0000-7d96-ae2f-ca4c2600ccce',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
      items: [],
      status: 'running',
      error: null,
      configVersion: null,
      startedAt: '2026-04-15T00:00:00Z',
      completedAt: null,
      durationMs: null,
    });

    expect(parsed.status).toBe('running');
  });

  it('parses an artifact listing response without a cursor', () => {
    const parsed = ListArtifactsResponseSchema.parse({
      items: [],
    });

    expect(parsed.items).toEqual([]);
    expect(parsed.nextCursor).toBeUndefined();
  });

  it('parses a thread listing response without a cursor', () => {
    const parsed = ListThreadsResponseSchema.parse({
      items: [],
    });

    expect(parsed.items).toEqual([]);
    expect(parsed.nextCursor).toBeUndefined();
  });

  it('parses a bare artifact detail response', () => {
    const parsed = GetArtifactResponseSchema.parse({
      id: 'ar_00000000-0000-7f52-a2ff-8f9bfabc26a1',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      kind: 'report',
      title: 'Protocol report',
      status: 'ready',
      summary: 'Summary',
      version: 1,
      content: {
        format: 'markdown',
        body: '# Report',
      },
      contentDigest: `sha256:${'a'.repeat(64)}`,
      lastMutationRequestId: 'req_artifact_create',
      origin: {
        kind: 'turn-output',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
        requestId: 'req_artifact_create',
      },
      createdAt: '2026-04-15T00:00:00Z',
      updatedAt: '2026-04-15T00:00:00Z',
    });

    expect(parsed.id).toBe('ar_00000000-0000-7f52-a2ff-8f9bfabc26a1');
  });

  it('derives responsibleUserIdForActor across user and non-human actors', () => {
    const userId = 'usr_00000000-0000-7e68-be9b-ac7521cb7be0';
    expect(responsibleUserIdForActor({ kind: 'user', id: userId })).toBe(userId);
    expect(
      responsibleUserIdForActor({
        kind: 'agent',
        id: 'agent_1',
        responsibleUserId: userId,
      })
    ).toBe(userId);
    expect(
      responsibleUserIdForActor({
        kind: 'system',
        id: 'scheduler',
        responsibleUserId: null,
      })
    ).toBeNull();
  });

  it('resolves workspaceIdForOwner for absent or workspace owners and refuses server owners', () => {
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    expect(workspaceIdForOwner(undefined)).toBeUndefined();
    expect(workspaceIdForOwner({ kind: 'workspace', workspaceId })).toBe(workspaceId);
    expect(() => workspaceIdForOwner({ kind: 'server' })).toThrow(
      'Workspace-owned work is required.'
    );
  });

  it('enforces TurnFileInputs combined byte limit and filename length bounds', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const half = MAX_ARTIFACT_FILE_BYTES / 2;
    const validFiles = [
      {
        name: 'part-1.bin',
        mediaType: 'application/octet-stream',
        sizeBytes: half,
        contentDigest: digest,
      },
      {
        name: 'part-2.bin',
        mediaType: 'application/octet-stream',
        sizeBytes: half,
        contentDigest: digest,
      },
    ];
    expect(TurnFileInputsSchema.parse(validFiles)).toEqual(validFiles);
    expect(
      TurnFileInputsSchema.safeParse([validFiles[0], { ...validFiles[1], sizeBytes: half + 1 }])
        .success
    ).toBe(false);
    for (const name of ['', 'a'.repeat(1025)]) {
      expect(
        TurnFileInputsSchema.safeParse([{ ...validFiles[0], name, sizeBytes: 1 }]).success
      ).toBe(false);
    }
  });

  it('strips unknown internalExecution limit hints while enforcing positive Turn thresholds', () => {
    const baseTurn = {
      id: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      owner: { kind: 'workspace' as const, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      triggerActor: { kind: 'user' as const, id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0' },
      items: [],
      status: 'running' as const,
      error: null,
      configVersion: null,
      startedAt: '2026-04-15T00:00:00Z',
      completedAt: null,
      durationMs: null,
    };
    const internalExecution = {
      roleId: 'knowledge-manager',
      logicalModelId: 'tier-fast',
      profileId: null,
      limits: {
        maxModelTurns: 4,
        maxToolCalls: 8,
        deadlineMs: 30_000,
      },
      contextStrategy: 'rolling' as const,
      threshold: 4096,
      knowledge: {
        purpose: 'maintenance' as const,
        ownerScope: { kind: 'server' as const },
        baseRevision: '1'.repeat(64),
        trigger: 'schedule' as const,
        instructions: 'Consolidate notes.',
        sourceRange: [
          {
            threadId: baseTurn.threadId,
            turnId: baseTurn.id,
            firstItemId: 'it_00000000-0000-7087-9ee5-fdce2705f2fa',
            lastItemId: 'it_00000000-0000-7087-9ee5-fdce2705f2fa',
          },
        ],
      },
    };
    const parsedTurn = TurnSchema.parse({
      ...baseTurn,
      internalExecution: {
        ...internalExecution,
        limits: { ...internalExecution.limits, extraLimitHint: 1 },
      },
    });
    expect(parsedTurn.internalExecution).toEqual(internalExecution);
    expect(
      TurnSchema.safeParse({
        ...baseTurn,
        internalExecution: { ...internalExecution, threshold: 0 },
      }).success
    ).toBe(false);
  });

  it('enforces AssistantHandoff task and goal bounds and strictness', () => {
    const targetWorkspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    expect(
      AssistantHandoffSchema.parse({
        kind: 'task',
        targetWorkspaceId,
        input: 'Implement feature',
        agentId: 'coder',
      })
    ).toMatchObject({ kind: 'task', targetWorkspaceId });
    expect(
      AssistantHandoffSchema.parse({
        kind: 'goal',
        targetWorkspaceId,
        intent: 'Ship release',
      })
    ).toMatchObject({ kind: 'goal', targetWorkspaceId });
    for (const invalid of [
      { kind: 'task', targetWorkspaceId, input: '' },
      { kind: 'task', targetWorkspaceId, input: 'x'.repeat(65_537) },
      { kind: 'task', targetWorkspaceId, input: 'ok', extra: true },
      { kind: 'goal', targetWorkspaceId, intent: '' },
      { kind: 'goal', targetWorkspaceId, intent: 'x'.repeat(65_537) },
      { kind: 'goal', targetWorkspaceId, intent: 'ok', agentId: 'coder' },
    ]) {
      expect(AssistantHandoffSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('accepts ServerUsageRecordSchema without a workspace anchor and rejects workspaceId', () => {
    const serverUsage = {
      id: 'use_00000000-0000-7dfc-a3f3-1245e26431d9',
      owner: { kind: 'server' as const },
      responsibleUserId: null,
      threadId: null,
      turnId: null,
      unit: 'tokens' as const,
      quantity: 120,
      recordedAt: '2026-07-19T00:00:00Z',
    };
    expect(ServerUsageRecordSchema.parse(serverUsage)).toMatchObject(serverUsage);
    expect(
      ServerUsageRecordSchema.safeParse({
        ...serverUsage,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      }).success
    ).toBe(false);
    expect(
      ServerUsageRecordSchema.safeParse({
        ...serverUsage,
        owner: { kind: 'server', extra: true },
      }).success
    ).toBe(false);
  });

  it('strips schemaVersion and enforces 4096-byte UTF-8 summary bounds on KnowledgeNotebookCommitMetadataSchema', () => {
    const digest = `sha256:${'c'.repeat(64)}`;
    const producer = {
      kind: 'user' as const,
      id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
    };
    const metadataCore = {
      summary: 'x'.repeat(4096),
      changeRequest: { requestId: 'req_1', inputDigest: digest },
      producer,
      authority: {
        kind: 'delegated' as const,
        settingReference: 'setting_1',
        settingDigest: digest,
      },
      sourceReferences: ['openkit:page/server/kb_0190f4c8-0000-7000-8000-000000000001/index'],
    };
    expect(
      KnowledgeNotebookCommitMetadataSchema.parse({
        schemaVersion: KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION,
        ...metadataCore,
      })
    ).toEqual(metadataCore);
    for (const invalidSummary of ['x'.repeat(4097), '\u00e9'.repeat(2049)]) {
      expect(
        KnowledgeNotebookCommitMetadataSchema.safeParse({
          ...metadataCore,
          summary: invalidSummary,
        }).success
      ).toBe(false);
    }
    expect(
      KnowledgeNotebookCommitMetadataSchema.safeParse({
        ...metadataCore,
        schemaVersion: 'unsupported-v2',
      }).success
    ).toBe(false);
  });

  it('enforces strict fields on KnowledgeNotebookAdmissionSchema and KnowledgeMaintenanceOutcomeSchema', () => {
    const digest = `sha256:${'c'.repeat(64)}`;
    const producer = {
      kind: 'user' as const,
      id: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
    };
    const revBase = '1'.repeat(64);
    const revCand = '2'.repeat(64);
    const admission = {
      ownerScope: {
        kind: 'workspace' as const,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      },
      requestId: '0190f4c8-0000-7000-8000-000000000201',
      inputDigest: digest,
      baseRevision: null,
      candidateRevision: revCand,
      producer,
      authority: { kind: 'direct' as const, instructionReference: 'turn_1' },
      sourceReferences: ['ref_1'],
    };
    expect(KnowledgeNotebookAdmissionSchema.parse(admission)).toEqual(admission);
    expect(KnowledgeNotebookAdmissionSchema.safeParse({ ...admission, extra: true }).success).toBe(
      false
    );
    expect(
      KnowledgeNotebookAdmissionSchema.safeParse({
        ...admission,
        candidateRevision: 'a'.repeat(40),
      }).success
    ).toBe(false);

    const outcome = {
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-7bde-8e11-bbfbdf1c1bf6',
      outcome: 'review-required' as const,
      notebookRevision: revBase,
      candidateRevision: revCand,
      proposalId: 'kr_00000000-0000-7000-8000-000000000001',
      summary: 'Proposed 1 page update.',
    };
    expect(KnowledgeMaintenanceOutcomeSchema.parse(outcome)).toEqual(outcome);
    expect(KnowledgeMaintenanceOutcomeSchema.safeParse({ ...outcome, extra: true }).success).toBe(
      false
    );
    expect(
      KnowledgeMaintenanceOutcomeSchema.safeParse({ ...outcome, notebookRevision: 'a'.repeat(40) })
        .success
    ).toBe(false);

    const keptOutcome = {
      threadId: outcome.threadId,
      outcome: 'kept' as const,
      keptReason: 'busy' as const,
      sourceId: 'ks_00000000-0000-7000-8000-000000000001',
      notebookRevision: revBase,
      waitingMessages: 3,
      summary: 'Kept while another maintenance run is active.',
    };
    expect(KnowledgeMaintenanceOutcomeSchema.parse(keptOutcome)).toEqual(keptOutcome);
    expect(
      KnowledgeMaintenanceOutcomeSchema.parse({
        ...outcome,
        sourceId: keptOutcome.sourceId,
        waitingMessages: 0,
      })
    ).toEqual({
      ...outcome,
      sourceId: keptOutcome.sourceId,
      waitingMessages: 0,
    });
    expect(
      KnowledgeMaintenanceOutcomeSchema.safeParse({ ...keptOutcome, turnId: outcome.turnId })
        .success
    ).toBe(false);
    expect(
      KnowledgeMaintenanceOutcomeSchema.safeParse({ ...keptOutcome, keptReason: undefined }).success
    ).toBe(false);
    expect(
      KnowledgeMaintenanceOutcomeSchema.safeParse({ ...keptOutcome, sourceId: undefined }).success
    ).toBe(false);
    expect(
      KnowledgeMaintenanceOutcomeSchema.safeParse({ ...outcome, turnId: undefined }).success
    ).toBe(false);
    expect(
      KnowledgeMaintenanceOutcomeSchema.safeParse({ ...outcome, keptReason: 'busy' }).success
    ).toBe(false);
    expect(RetainedKnowledgeMaintenanceOutcomeSchema.safeParse(keptOutcome).success).toBe(false);
    expect(
      RetainedKnowledgeMaintenanceOutcomeSchema.safeParse({ ...outcome, waitingMessages: 1 })
        .success
    ).toBe(false);
    expect(
      RetainedKnowledgeMaintenanceOutcomeSchema.safeParse({
        ...outcome,
        sourceId: keptOutcome.sourceId,
      }).success
    ).toBe(false);

    // Retained StatusItem, Turn, and RetrievalTraceReader keep historical 40-hex revisions readable
    // while still rejecting non-hex/corrupt revision strings (Committee K3 / Case 28).
    const sha1Rev = 'a'.repeat(40);
    expect(
      RetainedKnowledgeMaintenanceOutcomeSchema.parse({
        ...outcome,
        notebookRevision: sha1Rev,
        candidateRevision: sha1Rev,
      }).notebookRevision
    ).toBe(sha1Rev);
    expect(
      RetainedKnowledgeMaintenanceOutcomeSchema.safeParse({
        ...outcome,
        notebookRevision: 'not-a-revision',
      }).success
    ).toBe(false);
    expect(
      ItemSchema.parse({
        id: 'it_00000000-0000-7000-8000-000000000001',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        threadId: outcome.threadId,
        turnId: outcome.turnId,
        type: 'status',
        status: 'completed',
        level: 'info',
        title: 'Maintenance finished',
        summary: 'Proposed 1 page update.',
        createdAt: '2026-10-16T00:00:00.000Z',
        completedAt: '2026-10-16T00:00:01.000Z',
        knowledgeMaintenanceResult: {
          ...outcome,
          notebookRevision: sha1Rev,
          candidateRevision: sha1Rev,
        },
      })
    ).toMatchObject({
      knowledgeMaintenanceResult: { notebookRevision: sha1Rev, candidateRevision: sha1Rev },
    });
    expect(
      TurnSchema.parse({
        id: outcome.turnId,
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        threadId: outcome.threadId,
        triggerActor: producer,
        items: [],
        status: 'completed',
        error: null,
        configVersion: 1,
        startedAt: '2026-10-16T00:00:00.000Z',
        completedAt: '2026-10-16T00:00:01.000Z',
        durationMs: 1000,
        internalExecution: {
          roleId: 'knowledge-manager',
          logicalModelId: 'model:default',
          contextStrategy: 'rolling',
          threshold: 1000,
          knowledge: {
            purpose: 'maintenance',
            ownerScope: {
              kind: 'workspace',
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            },
            baseRevision: sha1Rev,
            trigger: 'request',
            instructions: 'Check notebook',
            sourceRange: [],
          },
        },
      }).internalExecution?.knowledge?.baseRevision
    ).toBe(sha1Rev);
  });

  it('enforces strict fields on CreateWorkspaceRequestSchema', () => {
    expect(
      CreateWorkspaceRequestSchema.parse({
        requestId: '0190f4c8-0000-7000-8000-000000000201',
        name: 'Workspace',
      }).name
    ).toBe('Workspace');
    expect(
      CreateWorkspaceRequestSchema.safeParse({
        requestId: '0190f4c8-0000-7000-8000-000000000201',
        name: 'Workspace',
        extra: true,
      }).success
    ).toBe(false);
  });

  it('enforces pagination limit and cursor bounds on list and thread read requests', () => {
    expect(ListWorkspacesResponseSchema.parse({ items: [] }).items).toEqual([]);
    expect(
      GetThreadRequestSchema.parse({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        includeTurns: true,
      }).includeTurns
    ).toBe(true);

    for (const schema of [ListArtifactsRequestSchema, ListThreadsRequestSchema]) {
      expect(schema.parse({ limit: 1, cursor: 'c_1' }).limit).toBe(1);
      expect(schema.parse({ limit: 100 }).limit).toBe(100);
      for (const bad of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { cursor: '' }]) {
        expect(schema.safeParse(bad).success).toBe(false);
      }
    }
  });
});
