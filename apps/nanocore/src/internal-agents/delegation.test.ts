import { describe, expect, it } from 'vitest';
import { WORKER_REPORTING_GUIDANCE } from './agent-reporting.js';

import {
  createStructuredWorkerDelegationRequest,
  type StructuredWorkerDelegationRequestInput,
  StructuredWorkerDelegationRequestSchema,
  serializeStructuredWorkerDelegationRequest,
} from './delegation.js';

describe('structured worker delegation requests', () => {
  it('retains exact typed Policy selectors separately from descriptive resources', () => {
    const expectedResources = [
      { kind: 'external', reference: 'sis/application.read', reason: 'Descriptive context' },
      {
        kind: 'policy',
        resource: {
          kind: 'mcp-tool',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          serverId: 'sis',
          toolName: 'application.read',
        },
        reason: 'Only this exact Tool is selected',
      },
    ] as const;
    const request = createStructuredWorkerDelegationRequest({
      objective: 'Read one application',
      acceptanceCriteria: ['The application is reviewed'],
      contextRefs: [{ kind: 'workspace', id: 'ws_00000000-0000-7000-8000-000000000001' }],
      resources: structuredClone(expectedResources),
      expectedArtifacts: [],
      constraints: { maxContextTokens: 12_000, maxWorkerIterations: 1 },
      verification: [{ kind: 'manual', description: 'Inspect the result' }],
      reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Inspect the result' },
      escalationConditions: [],
      reviewContext: null,
    });
    expect(request.resources).toEqual(expectedResources);
    expect(
      StructuredWorkerDelegationRequestSchema.parse(
        JSON.parse(serializeStructuredWorkerDelegationRequest(request))
      ).resources
    ).toEqual(expectedResources);
    const typed = expectedResources[1];
    expect(
      StructuredWorkerDelegationRequestSchema.safeParse({
        ...request,
        resources: [{ ...typed, reference: 'an untyped replacement' }],
      }).success
    ).toBe(false);
    expect(
      StructuredWorkerDelegationRequestSchema.safeParse({
        ...request,
        resources: [{ ...typed, reason: '' }],
      }).success
    ).toBe(false);
  });

  it('creates a structured app-local worker delegation request', () => {
    const request = createStructuredWorkerDelegationRequest({
      objective: 'Fix the failing projection test.',
      acceptanceCriteria: ['The focused test passes.', 'No unrelated files are changed.'],
      contextRefs: [
        { kind: 'workspace', id: 'ws_00000000-0000-7000-8000-000000000001' },
        { kind: 'thread', id: 'th_00000000-0000-7000-8000-000000000001' },
        { kind: 'artifact', id: 'ar_00000000-0000-7000-8000-000000000007', artifactVersion: 7 },
        { kind: 'artifact', id: 'ar_00000000-0000-7000-8000-000000000008' },
      ],
      resources: [
        {
          kind: 'repository',
          reference: 'linked workspace repository',
          reason: 'The task changes repository code.',
        },
      ],
      expectedArtifacts: [
        {
          kind: 'code-change',
          description: 'Patch implementing the projection fix.',
        },
      ],
      constraints: {
        maxContextTokens: 12_000,
        maxWorkerIterations: 1,
      },
      verification: [
        {
          kind: 'command',
          description: 'Run the focused projection test.',
          command:
            'pnpm --filter @openkit/nanocore exec vitest run src/context/llm-projection.test.ts',
        },
      ],
      reviewPolicy: {
        required: true,
        reviewers: ['human'],
        instructions: 'Review the diff and test output before continuing.',
      },
      escalationConditions: ['Escalate if repository setup is invalid.'],
      reviewContext: null,
    });

    expect(request).toEqual({
      schemaVersion: 1,
      reporting: WORKER_REPORTING_GUIDANCE,
      objective: 'Fix the failing projection test.',
      acceptanceCriteria: ['The focused test passes.', 'No unrelated files are changed.'],
      contextRefs: [
        { kind: 'workspace', id: 'ws_00000000-0000-7000-8000-000000000001' },
        { kind: 'thread', id: 'th_00000000-0000-7000-8000-000000000001' },
        { kind: 'artifact', id: 'ar_00000000-0000-7000-8000-000000000007', artifactVersion: 7 },
        { kind: 'artifact', id: 'ar_00000000-0000-7000-8000-000000000008' },
      ],
      resources: [
        {
          kind: 'repository',
          reference: 'linked workspace repository',
          reason: 'The task changes repository code.',
        },
      ],
      expectedArtifacts: [
        {
          kind: 'code-change',
          description: 'Patch implementing the projection fix.',
        },
      ],
      constraints: {
        maxContextTokens: 12_000,
        maxWorkerIterations: 1,
      },
      verification: [
        {
          kind: 'command',
          description: 'Run the focused projection test.',
          command:
            'pnpm --filter @openkit/nanocore exec vitest run src/context/llm-projection.test.ts',
        },
      ],
      reviewPolicy: {
        required: true,
        reviewers: ['human'],
        instructions: 'Review the diff and test output before continuing.',
      },
      escalationConditions: ['Escalate if repository setup is invalid.'],
      reviewContext: null,
    });
    expect(JSON.parse(serializeStructuredWorkerDelegationRequest(request))).toEqual(request);
  });

  it('allows positive Artifact versions only on Artifact context references', () => {
    const refs = StructuredWorkerDelegationRequestSchema.shape.contextRefs;
    expect(
      refs.safeParse([
        { kind: 'artifact', id: 'ar_00000000-0000-7000-8000-0000000003ea', artifactVersion: 0 },
      ]).success
    ).toBe(false);
    expect(
      refs.safeParse([
        { kind: 'item', id: 'it_00000000-0000-7000-8000-0000000003ea', artifactVersion: 7 },
      ]).success
    ).toBe(false);
  });

  it('rejects malformed or oversized structured worker delegation requests', () => {
    const valid: StructuredWorkerDelegationRequestInput = {
      objective: 'Inspect the current build.',
      acceptanceCriteria: ['The check completes.'],
      contextRefs: [{ kind: 'workspace', id: 'ws_00000000-0000-7000-8000-000000000001' }],
      resources: [],
      expectedArtifacts: [],
      constraints: {
        maxContextTokens: 240_000,
        maxWorkerIterations: 1,
      },
      verification: [{ kind: 'manual', description: 'Inspect the result.' }],
      reviewPolicy: {
        required: true,
        reviewers: ['human'],
        instructions: 'Review the work.',
      },
      escalationConditions: [],
      reviewContext: null,
    };
    expect(createStructuredWorkerDelegationRequest(valid).constraints.maxContextTokens).toBe(
      240_000
    );
    expect(() =>
      createStructuredWorkerDelegationRequest({
        ...valid,
        constraints: { ...valid.constraints, maxContextTokens: 240_001 },
      })
    ).toThrow();
    expect(() =>
      createStructuredWorkerDelegationRequest({ ...valid, acceptanceCriteria: [] })
    ).toThrow();
    expect(() => createStructuredWorkerDelegationRequest({ ...valid, verification: [] })).toThrow();
    expect(() =>
      createStructuredWorkerDelegationRequest({
        ...valid,
        reviewPolicy: { ...valid.reviewPolicy, reviewers: [] as unknown as ['human'] },
      })
    ).toThrow();
  });

  it('rejects retired execution policy fields', () => {
    expect(
      StructuredWorkerDelegationRequestSchema.shape.constraints.safeParse({
        maxContextTokens: 12_000,
        maxWorkerIterations: 1,
        requiresUserConfirmation: true,
        stopConditions: ['Stop after one turn.'],
      }).success
    ).toBe(false);
  });

  it('rejects non-human review authority', () => {
    expect(
      StructuredWorkerDelegationRequestSchema.shape.reviewPolicy.safeParse({
        required: true,
        reviewers: ['internal'],
        instructions: 'Review the work.',
      }).success
    ).toBe(false);
  });
});
