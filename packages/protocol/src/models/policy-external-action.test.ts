import {
  allocateEntityId,
  PolicyDocumentV1Schema,
  PolicyResourceV1Schema,
} from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const workspaceId = allocateEntityId('ws');
const adminId = allocateEntityId('usr');
const memberId = allocateEntityId('usr');

describe('external-action PolicyResourceV1 schema contract (ENG-SPC-RULES-1227, DA-2)', () => {
  it('accepts exact mcp and connector external-action resources in PolicyDocumentV1', () => {
    for (const actionOrigin of ['mcp', 'connector'] as const) {
      const resource = {
        kind: 'external-action' as const,
        workspaceId,
        actionOrigin,
        connectionId: `sha256:${'c'.repeat(64)}`,
        actionId: 'issues_create',
        actionVersion: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      };
      expect(PolicyResourceV1Schema.safeParse(resource).success).toBe(true);
      const doc = {
        schemaVersion: 1 as const,
        statements: [
          {
            id: `allow-write-${actionOrigin}`,
            kind: 'permission' as const,
            state: 'active' as const,
            effect: 'allow' as const,
            grant: { kind: 'ordinary' as const },
            author: { kind: 'human' as const, id: adminId },
            authority: { kind: 'human' as const, userId: adminId },
            authoredAt: '2026-12-27T00:00:00.000Z',
            lifetime: {
              anchor: {
                owner: { kind: 'workspace' as const, workspaceId },
                kind: 'workspace',
                id: workspaceId,
              },
            },
            scope: {
              subjects: [{ kind: 'human' as const, id: memberId }],
              actions: ['action.execute'],
              resources: [resource],
            },
          },
        ],
      };
      expect(PolicyDocumentV1Schema.safeParse(doc).success).toBe(true);
    }
  });

  it('rejects incomplete, extra-field, or invalid-origin external-action resources and fails closed on pre-extension strict readers', () => {
    const valid = {
      kind: 'external-action' as const,
      workspaceId,
      actionOrigin: 'mcp' as const,
      connectionId: `sha256:${'c'.repeat(64)}`,
      actionId: 'issues.create',
      actionVersion: `sha256:${'a'.repeat(64)}`,
    };
    expect(PolicyResourceV1Schema.parse(valid)).toEqual(valid);
    for (const invalid of [
      { connectionId: 'github-team' },
      { actionVersion: 'v1' },
      { actionVersion: `sha256:${'A'.repeat(64)}` },
      { actionOrigin: 'connector' },
      { actionId: ' issues' },
    ]) {
      expect(PolicyResourceV1Schema.safeParse({ ...valid, ...invalid }).success).toBe(false);
    }
    expect(PolicyResourceV1Schema.safeParse({ ...valid, extra: true }).success).toBe(false);
    expect(PolicyResourceV1Schema.safeParse({ ...valid, actionOrigin: 'light-app' }).success).toBe(
      false
    );
    expect(PolicyResourceV1Schema.safeParse({ ...valid, actionVersion: '' }).success).toBe(false);
    expect(PolicyResourceV1Schema.safeParse({ ...valid, connectionId: '' }).success).toBe(false);
    expect(PolicyResourceV1Schema.safeParse({ ...valid, workspaceId: 'not-a-ws' }).success).toBe(
      false
    );

    // DA-2 closed core / fail-closed older strict reader without external-action.
    const olderStrictResourceSchema = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('container') }).strict(),
      z.object({ kind: z.literal('mcp-tool') }).strict(),
    ]);
    expect(olderStrictResourceSchema.safeParse(valid).success).toBe(false);
    const source = {
      kind: 'action',
      workspaceId,
      sourceKind: 'mcp',
      sourceId: 'issues',
      sourceScope: 'workspace',
      memberName: null,
    };
    expect(PolicyResourceV1Schema.parse(source)).toEqual(source);
    expect(olderStrictResourceSchema.safeParse(source).success).toBe(false);
  });

  it('distinguishes exact literals and explicit whole sources, enforcing each origin domain', () => {
    const base = { kind: 'action', workspaceId, sourceId: 'issues', memberName: 'issues_create' };
    for (const origin of [
      { sourceKind: 'app' },
      { sourceKind: 'connector', sourceScope: 'server' },
      { sourceKind: 'mcp', sourceScope: 'workspace' },
    ]) {
      const source = { ...base, ...origin };
      expect(PolicyResourceV1Schema.parse(source)).toEqual(source);
      expect(PolicyResourceV1Schema.parse({ ...source, memberName: null })).toEqual({
        ...source,
        memberName: null,
      });
      const { memberName: _member, ...missing } = source;
      expect(PolicyResourceV1Schema.safeParse(missing).success).toBe(false);
      for (const invalid of [
        { memberName: '' },
        { sourceId: '' },
        { sourceScope: 'other' },
        { extra: true },
        { sourceScope: origin.sourceKind === 'app' ? 'server' : undefined },
      ]) {
        expect(PolicyResourceV1Schema.safeParse({ ...source, ...invalid }).success).toBe(false);
      }
      expect(PolicyResourceV1Schema.safeParse({ ...source, memberName: 'issues.*' }).success).toBe(
        origin.sourceKind === 'mcp'
      );
    }
  });
});
