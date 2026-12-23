import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import { validatePolicyDocument } from './statements.js';

const workspaceId = 'ws_00000000-0000-7000-8000-0000000000d1';
const owner = { kind: 'workspace' as const, workspaceId };
const allowance = {
  id: 'delegated-refresh-allow',
  kind: 'permission' as const,
  author: { kind: 'human' as const, id: 'usr_00000000-0000-7000-8000-0000000000a1' },
  authority: { kind: 'human' as const, userId: 'usr_00000000-0000-7000-8000-0000000000a1' },
  authoredAt: '2026-11-15T00:00:00.000Z',
  state: 'active' as const,
  lifetime: { anchor: { owner, kind: 'workspace' as const, id: workspaceId } },
  scope: {
    subjects: [{ kind: 'human' as const, id: 'usr_00000000-0000-7000-8000-0000000000a2' }],
    actions: ['vault.delegate-refresh'],
    resources: [
      {
        kind: 'container' as const,
        container: { owner, kind: 'workspace' as const, id: workspaceId },
      },
    ],
  },
  effect: 'allow' as const,
  grant: { kind: 'ordinary' as const },
};
const document = (statements: unknown[]) =>
  ({ schemaVersion: 1, statements }) as unknown as PolicyDocumentV1;

describe('human delegated-refresh allowance admission', () => {
  it('keeps every other human allow on the existing Tool-condition refusal', () => {
    expect(() =>
      validatePolicyDocument(
        document([{ ...allowance, scope: { ...allowance.scope, actions: ['workspace.read'] } }])
      )
    ).toThrow('Human Tool conditions require exact Workspace Tool scope without finite uses.');
  });

  // rc.9-to-stable freeze: an rc.9-admitted human Tool condition admits byte-identically.
  it('admits an rc.9-shape Policy document byte-identically', () => {
    // Canonical member order, as rc.9 admission already re-emits statements in schema order.
    const rc9 = JSON.stringify(
      document([
        {
          id: 'tool-approval',
          author: allowance.author,
          authority: allowance.authority,
          authoredAt: allowance.authoredAt,
          scope: {
            subjects: allowance.scope.subjects,
            actions: ['tool.use'],
            resources: [{ kind: 'mcp-tool', workspaceId, serverId: 'server', toolName: 'tool' }],
          },
          lifetime: allowance.lifetime,
          kind: 'permission',
          state: 'active',
          effect: 'require_approval',
          grant: { kind: 'ordinary' },
        },
      ])
    );
    const admitted = validatePolicyDocument(JSON.parse(rc9));
    expect(JSON.stringify(admitted)).toBe(rc9);
    expect(policyDigest(admitted)).toBe(policyDigest(JSON.parse(rc9)));
  });

  it('admits the exact Workspace allowance', () => {
    expect(validatePolicyDocument(document([allowance])).statements).toHaveLength(1);
  });

  it.each([
    [
      'extra action',
      { scope: { ...allowance.scope, actions: ['vault.delegate-refresh', 'vault.use'] } },
    ],
    ['finite uses', { lifetime: { ...allowance.lifetime, uses: 1 } }],
    [
      'agent subject',
      { scope: { ...allowance.scope, subjects: [{ kind: 'agent', id: 'agent' }] } },
    ],
    [
      'Tool resource',
      {
        scope: {
          ...allowance.scope,
          resources: [{ kind: 'mcp-tool', workspaceId, serverId: 'server', toolName: 'tool' }],
        },
      },
    ],
  ])('refuses a human allow with %s', (_name, change) => {
    expect(() => validatePolicyDocument(document([{ ...allowance, ...change }]))).toThrow(
      'Human delegated-refresh allowance requires one exact Workspace scope.'
    );
  });
});
