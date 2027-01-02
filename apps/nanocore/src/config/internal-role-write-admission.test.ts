import { InternalRolesConfigV1Schema } from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';
import { internalRolesKindDescriptor } from './config-kind-descriptors.js';

const key = {
  scopeKind: 'server',
  ownerId: 'server',
  kind: 'internal-roles',
  instanceId: 'default',
} as const;
function profileDocument(deadlineMs: number) {
  return {
    schemaVersion: 1,
    profiles: [
      {
        id: 'assistant-explicit',
        roleId: 'assistant',
        limits: { maxModelTurns: 4, maxToolCalls: 8, deadlineMs },
      },
    ],
  };
}

describe('internal-role write admission', () => {
  it('rejects a new write below the objective-derived deadline floor while the retained reader preserves it', () => {
    const document = profileDocument(119_999);
    expect(() => internalRolesKindDescriptor.parseDocument(document, key)).toThrow(/deadlineMs/);
    expect(InternalRolesConfigV1Schema.parse(document).profiles[0]?.limits.deadlineMs).toBe(
      119_999
    );
  });
  it('admits the exact objective-derived deadline floor for a new write', () => {
    const document = profileDocument(120_000);
    const expected = structuredClone(document);
    const parsed = internalRolesKindDescriptor.parseDocument(document, key).document;
    expect(parsed).toMatchObject(expected);
    expect(parsed.profiles[0]?.limits.deadlineMs).toBe(120_000);
  });
});
