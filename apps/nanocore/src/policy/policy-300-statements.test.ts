import { allocateEntityId, type PolicyDocumentV1, PolicyDocumentV1Schema } from '@openkit/protocol';
import { describe, expect, it, vi } from 'vitest';
import { compiledPolicyDigest, compiledPolicyDocument } from './compiled-policy.js';
import {
  selectExternalActionWriteExceptions,
  selectHumanActionConditions,
  validatePolicyDocument,
} from './statements.js';

const adminId = allocateEntityId('usr');
const memberA = allocateEntityId('usr');
const memberB = allocateEntityId('usr');
const workspaceA = allocateEntityId('ws');
const serverAnchor = { owner: { kind: 'server' as const }, kind: 'server', id: 'server' };
const workspaceAnchor = {
  owner: { kind: 'workspace' as const, workspaceId: workspaceA },
  kind: 'workspace',
  id: workspaceA,
};

function digestOf(index: number) {
  return `sha256:${index.toString(16).padStart(64, '0')}`;
}

function buildPopulated300StatementPolicy(): PolicyDocumentV1 {
  const statements: PolicyDocumentV1['statements'] = [];
  for (let i = 0; i < 100; i += 1) {
    statements.push({
      id: `server-prohibit-${i}`,
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: adminId },
      authority: { kind: 'human', userId: adminId },
      authoredAt: '2026-12-27T00:00:00.000Z',
      lifetime: { anchor: serverAnchor },
      scope: {
        subjects: [{ kind: 'human', id: memberB }],
        actions: ['action.discover'],
        resources: [{ kind: 'container', container: serverAnchor }],
      },
    });
  }
  for (let i = 0; i < 100; i += 1) {
    statements.push({
      id: `ws-read-approval-${i}`,
      kind: 'permission',
      state: 'active',
      effect: 'require_approval',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: adminId },
      authority: { kind: 'human', userId: adminId },
      authoredAt: '2026-12-27T00:00:00.000Z',
      lifetime: { anchor: workspaceAnchor },
      scope: {
        subjects: [{ kind: 'human', id: memberA }],
        actions: ['action.read', 'action.execute'],
        resources: [
          {
            kind: 'action',
            workspaceId: workspaceA,
            sourceKind: 'mcp',
            sourceScope: 'server',
            sourceId: `conn-${i}`,
            memberName: 'records.read',
          },
        ],
      },
    });
  }
  for (let i = 0; i < 100; i += 1) {
    statements.push({
      id: `ws-write-exception-${i}`,
      kind: 'permission',
      state: 'active',
      effect: 'allow',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: adminId },
      authority: { kind: 'human', userId: adminId },
      authoredAt: '2026-12-27T00:00:00.000Z',
      lifetime: { anchor: workspaceAnchor },
      scope: {
        subjects: [{ kind: 'human', id: memberA }],
        actions: ['action.execute'],
        resources: [
          {
            kind: 'external-action',
            workspaceId: workspaceA,
            actionOrigin: 'mcp',
            connectionId: digestOf(i),
            actionId: 'records.write',
            actionVersion: digestOf(i + 100),
          },
        ],
      },
    });
  }
  return { schemaVersion: 1, statements };
}

describe('Populated 300-statement Policy validation reuse and safety (policy-validate-once-per-revision-1226)', () => {
  it('validates a 300-statement Policy once per frozen revision across repeated requests, picks up revision edits, and fails closed on malformed input', () => {
    const raw300 = buildPopulated300StatementPolicy();
    expect(raw300.statements).toHaveLength(300);

    const parseSpy = vi.spyOn(PolicyDocumentV1Schema, 'safeParse');
    try {
      const frozen = validatePolicyDocument(raw300);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      const digest1 = compiledPolicyDigest(frozen);

      // 200 repeated lookups across all three indexed families do ZERO Zod parses.
      for (let i = 0; i < 200; i += 1) {
        const idx = i % 100;
        expect(validatePolicyDocument(frozen)).toBe(frozen);
        expect(compiledPolicyDigest(frozen)).toBe(digest1);
        const readConds = selectHumanActionConditions({
          document: frozen,
          workspaceId: workspaceA,
          userIds: [memberA],
          action: 'action.read',
          member: {
            kind: 'action',
            workspaceId: workspaceA,
            sourceKind: 'mcp',
            sourceScope: 'server',
            sourceId: `conn-${idx}`,
            memberName: 'records.read',
          },
        });
        expect(readConds.map((c) => c.id)).toEqual([`ws-read-approval-${idx}`]);

        const writeExceptions = selectExternalActionWriteExceptions({
          document: frozen,
          target: {
            workspaceId: workspaceA,
            actionOrigin: 'mcp',
            connectionId: digestOf(idx),
            actionId: 'records.write',
            actionVersion: digestOf(idx + 100),
          },
          userIds: [memberA],
          authorCurrent: (id) => id === adminId,
        });
        expect(writeExceptions.map((c) => c.id)).toEqual([`ws-write-exception-${idx}`]);
      }
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(compiledPolicyDocument(frozen).externalActionWriteExceptions.size).toBe(100);

      // Changed revision re-validates once and immediately reflects the removal of conn-42 exception.
      const nextRaw: PolicyDocumentV1 = {
        schemaVersion: 1,
        statements: raw300.statements.filter((s) => s.id !== 'ws-write-exception-42'),
      };
      const frozenNext = validatePolicyDocument(nextRaw);
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(compiledPolicyDigest(frozenNext)).not.toBe(digest1);
      expect(
        selectExternalActionWriteExceptions({
          document: frozenNext,
          target: {
            workspaceId: workspaceA,
            actionOrigin: 'mcp',
            connectionId: digestOf(42),
            actionId: 'records.write',
            actionVersion: digestOf(142),
          },
          userIds: [memberA],
          authorCurrent: (id) => id === adminId,
        })
      ).toHaveLength(0);

      // Malformed input and mutable copy never reuse the frozen cache and fail closed every time.
      const malformed = {
        schemaVersion: 1,
        statements: [...raw300.statements.slice(0, 10), { id: 'malformed-entry' }],
      };
      expect(() => validatePolicyDocument(malformed)).toThrow();
      expect(() => validatePolicyDocument(malformed)).toThrow();
      expect(parseSpy).toHaveBeenCalledTimes(4);
    } finally {
      parseSpy.mockRestore();
    }
  });
});
