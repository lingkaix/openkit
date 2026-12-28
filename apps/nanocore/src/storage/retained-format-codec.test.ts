import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import {
  assertAggregateSchemaVersion,
  assertLosslessNanoseconds,
  assertNoDuplicateJsonKeys,
  assertSafeSqlInteger,
  assertSqlFlag,
  decodePrincipalColumns,
  encodePrincipalColumns,
  MAX_EXTENSION_BYTES,
  mergeDescriptiveRewrite,
  parseStrictJsonText,
  serializeExtensionsJson,
  validateExtensionsJson,
  validateOwnedReferenceColumns,
} from './retained-format-codec.js';

describe('retained-format-codec (S3 §4.1, A-EVO-13/15-17/84-88)', () => {
  it('rejects duplicate object keys at top-level and nested depths before decoding', () => {
    expect(() => assertNoDuplicateJsonKeys('{"a":1,"a":2}')).toThrow();
    expect(() => assertNoDuplicateJsonKeys('{"outer":{"k":true,"k":false}}')).toThrow();
    expect(() => parseStrictJsonText('{"schemaVersion":1,"schemaVersion":1}')).toThrow();
    expect(parseStrictJsonText('{"schemaVersion":1,"nested":{"a":1,"b":2}}')).toEqual({
      schemaVersion: 1,
      nested: { a: 1, b: 2 },
    });
  });

  it('enforces authority-bearing extensions closed and preserves descriptive additions with located warnings', () => {
    expect(validateExtensionsJson(null, { authority: 'authority' })).toEqual({
      value: null,
      warnings: [],
    });
    expect(validateExtensionsJson('{"schemaVersion":1}', { authority: 'authority' })).toEqual({
      value: { schemaVersion: 1 },
      warnings: [],
    });
    // Authority-bearing rejects any unregistered key so a misspelled restriction cannot disappear.
    expect(() =>
      validateExtensionsJson('{"schemaVersion":1,"prohbit":true}', { authority: 'authority' })
    ).toThrow();
    // Descriptive preserves unknown additive members (including nested) and emits located warnings.
    const descriptive = validateExtensionsJson(
      '{"schemaVersion":1,"futureHint":{"nestedFlag":true,"items":[1,2]}}',
      { authority: 'descriptive' }
    );
    expect(descriptive.value).toEqual({
      schemaVersion: 1,
      futureHint: { nestedFlag: true, items: [1, 2] },
    });
    expect(descriptive.warnings).toHaveLength(1);
    expect(descriptive.warnings[0]?.path).toBe('extensions.futureHint');
  });

  it('rejects unsupported extension versions, oversized payloads, and forbidden nested bags/requiredFeatures', () => {
    expect(() =>
      validateExtensionsJson('{"schemaVersion":2}', { authority: 'descriptive' })
    ).toThrow();
    expect(() =>
      validateExtensionsJson('{"schemaVersion":1,"requiredFeatures":["x.y.z"]}', {
        authority: 'descriptive',
      })
    ).toThrow();
    expect(() =>
      validateExtensionsJson('{"schemaVersion":1,"nested":{"extensions":{"schemaVersion":1}}}', {
        authority: 'descriptive',
      })
    ).toThrow();
    const oversized = JSON.stringify({
      schemaVersion: 1,
      pad: 'x'.repeat(MAX_EXTENSION_BYTES + 1),
    });
    expect(() => validateExtensionsJson(oversized, { authority: 'descriptive' })).toThrow();
    expect(() =>
      serializeExtensionsJson(
        { schemaVersion: 1, pad: 'x'.repeat(128) },
        { authority: 'descriptive', maxBytes: 64 }
      )
    ).toThrow();
  });

  it('merges known-field edits onto stored descriptive objects without stripping unknown nested members', () => {
    const existing = {
      title: 'Old',
      nested: { known: 'a', futureAdded: { keep: 42 } },
      futureTop: ['preserved'],
    };
    const merged = mergeDescriptiveRewrite(existing, {
      title: 'New',
      nested: { known: 'b' },
    });
    expect(merged).toEqual({
      title: 'New',
      nested: { known: 'b', futureAdded: { keep: 42 } },
      futureTop: ['preserved'],
    });
  });

  it('enforces aggregate schema versions, native integers, flags, lossless nanoseconds, principals, and owned refs', () => {
    expect(assertAggregateSchemaVersion(1)).toBe(1);
    expect(() => assertAggregateSchemaVersion(2)).toThrow();
    expect(assertSafeSqlInteger(5, 'count', { min: 1, max: 10 })).toBe(5);
    expect(() => assertSafeSqlInteger(1.5, 'count')).toThrow();
    expect(assertSqlFlag(1, 'removed')).toBe(1);
    expect(() => assertSqlFlag(2, 'removed')).toThrow();

    expect(assertLosslessNanoseconds(1798400000123456789n, 'ns')).toBe(1798400000123456789n);
    expect(assertLosslessNanoseconds('1798400000123456789', 'ns')).toBe(1798400000123456789n);
    // Reject JS Numbers for lossless nanoseconds.
    expect(() => assertLosslessNanoseconds(1798400000123456800, 'ns')).toThrow();

    const userId = allocateEntityId('usr');
    const userCols = encodePrincipalColumns({ kind: 'user', id: userId });
    expect(userCols).toEqual({ kind: 'user', id: userId, responsibleUserId: null });
    expect(decodePrincipalColumns(userCols)).toEqual({ kind: 'user', id: userId });
    expect(() =>
      decodePrincipalColumns({ kind: 'user', id: userId, responsibleUserId: userId })
    ).toThrow();

    const agentCols = encodePrincipalColumns({
      kind: 'agent',
      id: 'worker-1',
      responsibleUserId: userId,
    });
    expect(decodePrincipalColumns(agentCols)).toEqual({
      kind: 'agent',
      id: 'worker-1',
      responsibleUserId: userId,
    });

    expect(
      validateOwnedReferenceColumns({
        ownerKind: 'workspace',
        ownerId: 'ws_1',
        objectId: 'turn_1',
      })
    ).toEqual({ ownerKind: 'workspace', ownerId: 'ws_1', objectId: 'turn_1' });
    expect(() =>
      validateOwnedReferenceColumns({
        ownerKind: 'bogus',
        ownerId: 'ws_1',
        objectId: 'turn_1',
      })
    ).toThrow();
  });
});
