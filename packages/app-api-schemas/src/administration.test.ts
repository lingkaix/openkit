import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';

import {
  ApplyAdministrationConfigurationRequestSchema,
  ApplyDelegatedAdministrationConfigurationRequestSchema,
  ConfigurationCandidateArtifactSchema,
  ProposeAdministrationConfigurationRequestSchema,
  SubmitAdministrationConversationRequestSchema,
} from './administration.js';

describe('administration App API schemas', () => {
  it('retains typed Policy warnings and the effect on the shipped defaults, and never accepts them as author input', () => {
    const request = {
      targetFamily: 'policy',
      targetId: 'server',
      expectedRevision: `sha256:${'a'.repeat(64)}`,
      changes: {
        proposed: { schemaVersion: 1, statements: [] },
        rationale: 'Restrict future Tool use.',
      },
    };
    const candidate = {
      ...request,
      kind: 'administration-configuration-candidate',
      before: {},
      after: {},
      restartRequired: false,
      command: 'administration.configuration.apply',
      operation: 'update',
      reviewContextDigest: `sha256:${'b'.repeat(64)}`,
      originalEdit: request.changes,
      policyProposal: {
        schemaVersion: 1,
        proposer: { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000001' },
        rationale: request.changes.rationale,
        baseRevision: request.expectedRevision,
        proposed: request.changes.proposed,
        validation: 'valid',
      },
    };
    const warning = {
      code: 'mcp_tool_unobserved',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      serverId: 'issues',
      toolName: 'future-tool',
      message: 'Exact-name restriction applies when this Tool is exposed.',
    };
    expect(ConfigurationCandidateArtifactSchema.safeParse(candidate).success).toBe(true);
    expect(
      ConfigurationCandidateArtifactSchema.safeParse({ ...candidate, warnings: [] }).success
    ).toBe(true);
    expect(
      ConfigurationCandidateArtifactSchema.parse({ ...candidate, warnings: [warning] })
    ).toMatchObject({ warnings: [warning] });
    expect(
      ConfigurationCandidateArtifactSchema.safeParse({
        ...candidate,
        warnings: [{ ...warning, code: 'unknown' }],
      }).success
    ).toBe(false);
    expect(
      ProposeAdministrationConfigurationRequestSchema.safeParse({ ...request, warnings: [warning] })
        .success
    ).toBe(false);
    expect(
      ConfigurationCandidateArtifactSchema.safeParse({
        ...candidate,
        policyProposal: { ...candidate.policyProposal, warnings: [warning] },
      }).success
    ).toBe(false);

    const accepts = (shippedDefaults: unknown) =>
      ConfigurationCandidateArtifactSchema.safeParse({ ...candidate, shippedDefaults }).success;
    const [owner, members, agent] = ['owner-direct', 'workspace-members', 'agent-initiated'];
    expect(accepts({ kept: [owner, agent], ended: [members] })).toBe(true);
    expect(accepts({ kept: [], ended: [owner, members, agent] })).toBe(true);
    // A stored candidate stays readable after a later release ships another preset.
    expect(accepts({ kept: [owner], ended: [members] })).toBe(true);
    for (const refused of [
      { kept: [owner, members], ended: [members, agent] },
      { kept: [owner, owner], ended: [members] },
      { kept: [owner, owner, members, agent], ended: [] },
      { kept: [agent, owner], ended: [members] },
      { kept: [owner, members, agent, 'external-group'], ended: [] },
      { kept: [owner, members, agent] },
      { kept: [owner, members, agent], ended: [], note: 'x' },
    ])
      expect(accepts(refused), JSON.stringify(refused)).toBe(false);
    const shippedDefaults = { kept: [owner, members, agent], ended: [] };
    expect(
      ProposeAdministrationConfigurationRequestSchema.safeParse({ ...request, shippedDefaults })
        .success
    ).toBe(false);
  });
  it('accepts a first request without a Thread and a continuation with one', () => {
    const first = SubmitAdministrationConversationRequestSchema.parse({
      input: 'Prepare a Worker image with jq.',
      requestId: '11111111-1111-4111-8111-111111111111',
    });
    const continuation = SubmitAdministrationConversationRequestSchema.parse({
      input: 'Show the current preparation status.',
      logicalModelId: 'logical-model-admin',
      requestId: '22222222-2222-4222-8222-222222222222',
      threadId: 'th_00000000-0000-79b7-9009-e76cfeceddee',
    });

    expect(first.threadId).toBeUndefined();
    expect(continuation.threadId).toBe('th_00000000-0000-79b7-9009-e76cfeceddee');
  });

  it('rejects empty input and undeclared fields', () => {
    expect(
      SubmitAdministrationConversationRequestSchema.safeParse({
        input: '',
        requestId: '11111111-1111-4111-8111-111111111111',
      }).success
    ).toBe(false);
    expect(
      SubmitAdministrationConversationRequestSchema.safeParse({
        artifactRefs: [],
        input: 'Prepare an image.',
        requestId: '11111111-1111-4111-8111-111111111111',
      }).success
    ).toBe(false);
  });
});

it('binds configuration confirmation to the exact immutable digest and rejects model authority fields', () => {
  const contentDigest = `sha256:${'a'.repeat(64)}`;
  const request = {
    requestId: '11111111-1111-4111-8111-111111111111',
    candidate: {
      artifactId: 'ar_00000000-0000-7124-bbaa-516a6d18c0e9',
      artifactVersion: 1,
      contentDigest,
    },
    confirmation: { action: 'administration.configuration.apply', contentDigest },
  };
  expect(ApplyAdministrationConfigurationRequestSchema.safeParse(request).success).toBe(true);
  expect(
    ApplyAdministrationConfigurationRequestSchema.safeParse({
      ...request,
      confirmation: { ...request.confirmation, contentDigest: `sha256:${'b'.repeat(64)}` },
    }).success
  ).toBe(false);
  expect(
    ApplyAdministrationConfigurationRequestSchema.safeParse({ ...request, deploymentAdmin: true })
      .success
  ).toBe(false);
});

describe('finite Worker Git-read proposal', () => {
  it('accepts only exact candidate and request identity in the private apply input', () => {
    const request = {
      requestId: randomUUID(),
      candidate: {
        artifactId: allocateEntityId('ar'),
        artifactVersion: 1,
        contentDigest: `sha256:${'1'.repeat(64)}`,
      },
    };
    expect(ApplyDelegatedAdministrationConfigurationRequestSchema.safeParse(request).success).toBe(
      true
    );
    for (const extra of [
      { actor: 'administrator' },
      { threadId: randomUUID() },
      { authorized: true },
      { assignment: {} },
      { confirmation: { action: 'administration.configuration.apply' } },
      { content: 'replacement source' },
    ]) {
      expect(
        ApplyDelegatedAdministrationConfigurationRequestSchema.safeParse({ ...request, ...extra })
          .success
      ).toBe(false);
    }
  });
  it('admits only a registered Agent identity, exact source revision and retained failure reference', () => {
    const request = {
      targetFamily: 'agent',
      targetId: randomUUID(),
      expectedRevision: `sha256:${'1'.repeat(64)}`,
      failure: {
        workspaceId: allocateEntityId('ws'),
        threadId: allocateEntityId('th'),
        turnId: allocateEntityId('tu'),
      },
      changes: {
        networkGrantId: 'git-read',
        rules: [
          { method: 'GET', path: '/team/project.git/info/refs*' },
          { method: 'POST', path: '/team/project.git/git-upload-pack' },
        ],
      },
    };
    expect(ProposeAdministrationConfigurationRequestSchema.safeParse(request).success).toBe(true);
    for (const change of [
      { failure: undefined },
      { failure: { ...request.failure, workspaceId: allocateEntityId('th') } },
      { failure: { ...request.failure, threadId: randomUUID() } },
      { failure: { ...request.failure, turnId: allocateEntityId('it') } },
      { path: '/caller-selected-file' },
      { changes: { ...request.changes, host: 'other.example.com' } },
      { changes: { ...request.changes, binaries: ['/bin/other'] } },
      { changes: { ...request.changes, rules: [{ method: 'DELETE', path: '/' }] } },
    ]) {
      expect(
        ProposeAdministrationConfigurationRequestSchema.safeParse({ ...request, ...change }).success
      ).toBe(false);
    }
  });
});
