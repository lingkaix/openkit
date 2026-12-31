import {
  PRODUCT_OPERATION_ACCESS_RIGHTS,
  parseWorkspacePolicyDocument,
} from '@openkit/config-schema';
import { allocateEntityId, type PolicyDocumentV1, PolicyDocumentV1Schema } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { describe, expect, it, vi } from 'vitest';
import {
  compiledPolicyDigest,
  compiledPolicyDocument,
  registerCompiledPolicyDocument,
} from './compiled-policy.js';
import { PolicyInterception } from './interception.js';
import { validatePolicyDocument } from './statements.js';

const adminId = allocateEntityId('usr');
const memberId = allocateEntityId('usr');
const workspaceA = allocateEntityId('ws');
const workspaceB = allocateEntityId('ws');
const threadA = allocateEntityId('th');
const serverAnchor = { owner: { kind: 'server' as const }, kind: 'server', id: 'server' };
const workspaceAnchor = (workspaceId: string) => ({
  owner: { kind: 'workspace' as const, workspaceId },
  kind: 'workspace',
  id: workspaceId,
});

function makeActionProhibition(index: number): PolicyDocumentV1['statements'][number] {
  return {
    id: `prohibit-action-${index}`,
    kind: 'permission',
    state: 'active',
    effect: 'prohibit',
    author: { kind: 'human', id: adminId },
    authority: { kind: 'human', userId: adminId },
    authoredAt: '2026-12-26T00:00:00.000Z',
    grant: { kind: 'ordinary' },
    lifetime: { anchor: serverAnchor },
    scope: {
      subjects: [{ kind: 'human', id: memberId }],
      actions: [index % 2 === 0 ? 'action.discover' : 'action.execute'],
      resources: [{ kind: 'container', container: workspaceAnchor(workspaceA) }],
    },
  };
}

function makeCloseSwitch(group: string): PolicyDocumentV1['statements'][number] {
  return {
    id: `close-${group}`,
    kind: 'permission',
    state: 'active',
    effect: 'prohibit',
    author: { kind: 'human', id: adminId },
    authority: { kind: 'human', userId: adminId },
    authoredAt: '2026-12-26T00:00:00.000Z',
    grant: { kind: 'ordinary' },
    lifetime: { anchor: serverAnchor },
    scope: {
      subjects: [{ kind: 'human', id: adminId }],
      actions: ['workspace.configure'],
      resources: [
        {
          kind: 'container',
          container: { owner: { kind: 'server' }, kind: 'route-group-switch', id: group },
        },
      ],
    },
  };
}

function makeWorkspaceThreadPolicy(workspaceId: string): PolicyDocumentV1 {
  const target = {
    kind: 'container' as const,
    container: {
      owner: { kind: 'workspace' as const, workspaceId },
      kind: 'thread',
      id: threadA,
    },
  };
  return {
    schemaVersion: 1,
    statements: [
      {
        id: 'thread-boundary',
        kind: 'managed-boundary',
        state: 'active',
        author: { kind: 'human', id: adminId },
        authority: { kind: 'human', userId: adminId },
        authoredAt: '2026-12-26T00:00:00.000Z',
        lifetime: { anchor: workspaceAnchor(workspaceId) },
        scope: { subjects: [], actions: [], resources: [target] },
      },
    ],
  };
}

describe('once-per-revision Policy validation and compilation cache (policy-validate-once-per-revision-1226)', () => {
  it('validates an unchanged deep-frozen revision once across repeated admission checks and picks up a new revision immediately', () => {
    const rawDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: Array.from({ length: 20 }, (_, i) => makeActionProhibition(i)),
    };
    const parseSpy = vi.spyOn(PolicyDocumentV1Schema, 'safeParse');
    try {
      const frozen = validatePolicyDocument(rawDoc);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(Object.isFrozen(frozen)).toBe(true);
      expect(Object.isFrozen(frozen.statements)).toBe(true);
      expect(Object.isFrozen(frozen.statements[0])).toBe(true);

      // Mutating a returned validated document throws rather than poisoning the cache.
      expect(() => {
        (frozen.statements as unknown as unknown[]).push(makeCloseSwitch('knowledge'));
      }).toThrow(TypeError);

      // Repeated validatePolicyDocument and exposure checks on the frozen revision do zero Zod parses.
      const knowledgeExposure = {
        kind: 'switchable' as const,
        owner: 'knowledge',
        group: 'knowledge',
      };
      for (let i = 0; i < 50; i += 1) {
        expect(validatePolicyDocument(frozen)).toBe(frozen);
        expect(
          PolicyInterception.isExposureAvailable({
            coreDb: undefined,
            policy: frozen,
            exposure: knowledgeExposure,
          })
        ).toBe(true);
      }
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Static index precomputes operation buckets and memoizes canonical digest lazily.
      const compiled = compiledPolicyDocument(frozen);
      expect(compiled.serverUserProhibitionsByOperation.get('thread.list')).toBeUndefined();
      expect(compiled.serverUserProhibitionsByOperation.get('action.discover')).toHaveLength(10);
      // The kept digest is the one of the content, on the first and on every later read.
      const digest = policyDigest(structuredClone(frozen));
      expect([compiledPolicyDigest(frozen), compiledPolicyDigest(frozen)]).toEqual([
        digest,
        digest,
      ]);

      // A new revision closing the route-group switch detects closure immediately (requiring admission).
      const closed = validatePolicyDocument({
        ...rawDoc,
        statements: [...rawDoc.statements, makeCloseSwitch('knowledge')],
      });
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(compiledPolicyDocument(closed).closedExposureGroups.has('knowledge')).toBe(true);
      expect(() =>
        PolicyInterception.isExposureAvailable({
          coreDb: undefined,
          policy: closed,
          exposure: knowledgeExposure,
        })
      ).toThrow(/Admitted Policy revision snapshot is unavailable/);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('always re-validates mutable caller inputs and fails closed on invalid documents', () => {
    const knowledgeExposure = {
      kind: 'switchable' as const,
      owner: 'knowledge',
      group: 'knowledge',
    };
    const mutable: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [makeActionProhibition(0)],
    };
    expect(
      PolicyInterception.isExposureAvailable({
        coreDb: undefined,
        policy: mutable,
        exposure: knowledgeExposure,
      })
    ).toBe(true);

    // In-place mutation of a caller-owned mutable object must take effect immediately.
    mutable.statements.push(makeCloseSwitch('knowledge'));
    expect(() =>
      PolicyInterception.isExposureAvailable({
        coreDb: undefined,
        policy: mutable,
        exposure: knowledgeExposure,
      })
    ).toThrow(/Admitted Policy revision snapshot is unavailable/);

    // Invalid documents fail closed on every call.
    const invalid = { schemaVersion: 1, statements: [{ id: 'broken' }] };
    expect(() => validatePolicyDocument(invalid)).toThrow();
    expect(() => validatePolicyDocument(invalid)).toThrow();
  });

  it('caches frozen Workspace Policy documents per workspaceId and fails closed across workspaces or mutations', () => {
    const mutableWs = makeWorkspaceThreadPolicy(workspaceA);
    const frozenA = parseWorkspacePolicyDocument(workspaceA, mutableWs);
    expect(Object.isFrozen(frozenA)).toBe(true);
    expect(parseWorkspacePolicyDocument(workspaceA, frozenA)).toBe(frozenA);

    // Passing the same frozen document for a different workspaceId must fail closed.
    expect(() => parseWorkspacePolicyDocument(workspaceB, frozenA)).toThrow();

    // Mutating the original mutable input to an invalid anchor fails closed immediately.
    (
      mutableWs.statements[0]!.lifetime.anchor as {
        owner: { kind: 'workspace'; workspaceId: string };
        id: string;
      }
    ).id = workspaceB;
    expect(() => parseWorkspacePolicyDocument(workspaceA, mutableWs)).toThrow();

    // registerCompiledPolicyDocument accelerates compiledPolicyDocument without bypassing validatePolicyDocument.
    const registered = registerCompiledPolicyDocument(frozenA);
    expect(compiledPolicyDocument(registered).authorIds).toEqual([adminId]);
    const parseSpy = vi.spyOn(PolicyDocumentV1Schema, 'safeParse');
    try {
      expect(() => validatePolicyDocument(registered)).toThrow(
        'This Policy form must remain inactive.'
      );
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('keeps every PRODUCT_OPERATION_ACCESS_RIGHTS value distinct so per-operation Server prohibition lookup never skips a prohibition sharing a Kernel right', () => {
    const entries = Object.entries(PRODUCT_OPERATION_ACCESS_RIGHTS);
    const seen = new Map<string, string>();
    for (const [operation, right] of entries) {
      const existing = seen.get(right);
      expect(
        existing,
        `ProductOperation '${operation}' shares Kernel right '${right}' with '${existing}'`
      ).toBeUndefined();
      seen.set(right, operation);
    }
    expect(seen.size).toBe(entries.length);
  });
});
