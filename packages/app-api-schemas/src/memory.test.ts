import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import {
  ForgetMemoryPageRequestSchema,
  MEMORY_CLIENT_OPERATIONS,
  MEMORY_OPERATION_DEFINITIONS,
  memoryClientOperationClass,
} from './memory.js';

describe('explicit self Memory contracts', () => {
  it('keeps KM ask and tell bound to self, with no model-selected scope or publication authority', () => {
    const workspaceId = allocateEntityId('ws');
    expect(
      MEMORY_OPERATION_DEFINITIONS['memory.ask'].inputSchema.parse({
        workspaceId,
        question: 'What are my preferences?',
      })
    ).toEqual({ workspaceId, question: 'What are my preferences?' });
    const tell = {
      workspaceId,
      requestId: '00000000-0000-4000-8000-000000000001',
      content: 'Keep answers short.',
    };
    expect(MEMORY_OPERATION_DEFINITIONS['memory.tell'].inputSchema.parse(tell)).toMatchObject({
      sources: [],
    });
    for (const [id, input] of [
      ['memory.ask', { workspaceId, question: 'Preference?' }],
      ['memory.tell', tell],
    ] as const) {
      const schema = MEMORY_OPERATION_DEFINITIONS[id].inputSchema;
      expect(schema.safeParse({ ...input, userId: allocateEntityId('usr') }).success).toBe(false);
      expect(schema.safeParse({ ...input, sourceScope: 'server' }).success).toBe(false);
      expect(schema.safeParse({ ...input, approved: true }).success).toBe(false);
    }
  });

  it('keeps Memory search within one current self scope and an independent bounded budget', () => {
    const schema = MEMORY_OPERATION_DEFINITIONS['memory.search'].inputSchema;
    const input = { workspaceId: allocateEntityId('ws'), query: 'personal preference' };
    expect(schema.parse(input)).toMatchObject({
      limit: 5,
      states: ['active'],
      pinnedReferences: [],
    });
    for (const extra of [
      { userId: allocateEntityId('usr') },
      { sourceScope: 'workspace' },
      { limit: 21 },
      { limit: 0 },
    ]) {
      expect(schema.safeParse({ ...input, ...extra }).success).toBe(false);
    }
  });

  it('admits no caller-selected owner, Worker or caller confirmation flag', () => {
    expect(
      MEMORY_OPERATION_DEFINITIONS['memory.list'].inputSchema.safeParse({ userId: 'another' })
        .success
    ).toBe(false);
    expect(ForgetMemoryPageRequestSchema.safeParse({ confirmed: true }).success).toBe(false);
    expect(
      ForgetMemoryPageRequestSchema.safeParse({
        requestId: '00000000-0000-4000-8000-000000000001',
        pageId: 'tea',
        baseRevision: 'a'.repeat(64),
        confirmed: true,
      }).success
    ).toBe(false);
    for (const operation of Object.values(MEMORY_OPERATION_DEFINITIONS)) {
      expect(operation.scope).toEqual({ kind: 'user' });
      expect(operation.credentials).not.toContain('worker-package');
      expect(operation.credentials).not.toContain('coordinator');
    }
  });

  it('derives client bearer admission from the single personal Memory client class table', () => {
    expect(MEMORY_CLIENT_OPERATIONS).toEqual({
      'memory.source.list': 'read',
      'memory.source.read': 'read',
      'memory.list': 'read',
      'memory.read': 'read',
      'memory.create': 'create',
    });
    for (const [id, operation] of Object.entries(MEMORY_OPERATION_DEFINITIONS)) {
      const clientClass = memoryClientOperationClass(id);
      expect(operation.credentials.includes('user-bearer' as never)).toBe(
        clientClass !== undefined
      );
    }
    expect(memoryClientOperationClass('memory.update')).toBeUndefined();
    expect(memoryClientOperationClass('memory.forget')).toBeUndefined();
    expect(memoryClientOperationClass('memory.source.register')).toBeUndefined();
    expect(memoryClientOperationClass('toString')).toBeUndefined();
    expect(memoryClientOperationClass(null)).toBeUndefined();
    expect(memoryClientOperationClass(undefined)).toBeUndefined();
  });
});
