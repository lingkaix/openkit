import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { boundErrorText, formatToolInputError, modelToolInputSchema } from './tool-input.js';

describe('modelToolInputSchema', () => {
  it('uses input-side projection, strips $schema, and rejects non-object or top-level union schemas', () => {
    const published = modelToolInputSchema(
      z.strictObject({
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).default(20),
      })
    );
    expect(published).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: { query: { type: 'string' }, limit: { type: 'integer', default: 20 } },
    });
    expect(published).not.toHaveProperty('$schema');

    expect(() => modelToolInputSchema(z.string())).toThrow(/top-level object/i);
    expect(() => modelToolInputSchema(z.record(z.string(), z.unknown()))).toThrow(
      /top-level object/i
    );
    expect(() =>
      modelToolInputSchema(
        z.union([z.strictObject({ a: z.string() }), z.strictObject({ b: z.number() })])
      )
    ).toThrow(/top-level object/i);
  });
});

describe('formatToolInputError', () => {
  it('names the failing field and expected type without repeating sent values, unknown keys, or custom text', () => {
    const valueMarker = 'marker-private-value-9988';
    const keyMarker = 'marker_unknown_key_9988';
    const schema = z
      .strictObject({
        changes: z.record(z.string(), z.unknown()),
        token: z.string(),
      })
      .superRefine((value, ctx) => {
        ctx.addIssue({ code: 'custom', path: ['token'], message: `Bad token ${value.token}` });
      });

    const wrongType = schema.safeParse({
      changes: JSON.stringify({ secret: valueMarker }),
      token: 'ok',
      [keyMarker]: valueMarker,
    });
    expect(wrongType.success).toBe(false);
    const typeText = formatToolInputError(wrongType.error!);
    expect(typeText).toContain('changes: Invalid input: expected record, received string');
    expect(typeText).toContain('Unknown field.');
    expect(typeText).not.toContain(valueMarker);
    expect(typeText).not.toContain(keyMarker);

    const customFail = schema.safeParse({ changes: {}, token: valueMarker });
    expect(customFail.success).toBe(false);
    const customText = formatToolInputError(customFail.error!);
    expect(customText).toBe('token: Invalid value.');
    expect(customText).not.toContain(valueMarker);

    const buildArgs = z.strictObject({
      arguments: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.number()),
    });
    const invalidKey = buildArgs.safeParse({ arguments: { 'BAD_ARG=marker9988': 1 } });
    expect(invalidKey.success).toBe(false);
    const invalidKeyText = formatToolInputError(invalidKey.error!);
    expect(invalidKeyText).toBe('arguments: Invalid key in record');
    expect(invalidKeyText).not.toContain('BAD_ARG=marker9988');

    const validKeyBadVal = buildArgs.safeParse({ arguments: { VALID_ARG: 'wrong' } });
    expect(validKeyBadVal.success).toBe(false);
    expect(formatToolInputError(validKeyBadVal.error!)).toBe(
      'arguments.VALID_ARG: Invalid input: expected number, received string'
    );
  });

  it('bounds both issue count and length with an omitted-problem notice', () => {
    const many = z.strictObject(
      Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`field${i + 1}`, z.string()]))
    );
    const parsed = many.safeParse({});
    expect(parsed.success).toBe(false);
    const text = formatToolInputError(parsed.error!);
    expect(text).toContain('3 more problems are not shown.');
    expect(text.length).toBeLessThanOrEqual(1024);

    const oversized = boundErrorText('word '.repeat(300));
    expect(oversized.length).toBeLessThanOrEqual(1024);
    expect(oversized.endsWith('...')).toBe(true);
  });
});
