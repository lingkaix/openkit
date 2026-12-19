import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createLightApp, listRecords } from './generative-kernel/commands.js';
import { testEntityId } from './test-support/entity-ids.js';
import {
  generativeRequest,
  operationFixture,
  operationProjections,
} from './test-support/operation-projections.js';
import { closeTestCoreDb, shutdownTestStoreWorker } from './test-support/store.js';

describe('operation projection cutover', () => {
  // ACTION-REGISTRY-DESIGN-V2-1219 §6. Only the verified Worker package binds invocation identity.
  it('supplies four fixed Worker Action tools and discovers a pinned export through the relay', async () => {
    const f = await operationFixture();
    try {
      const { mcp } = await operationProjections(f);
      const request = generativeRequest(mcp);
      const tools = async () => {
        const reply = await request('tools/list', {});
        return (
          reply.result.tools as {
            name: string;
            inputSchema: { properties: Record<string, unknown> };
          }[]
        ).filter((tool) => tool.name.startsWith('action_'));
      };
      const before = await tools();
      expect(before.map((tool) => tool.name).sort()).toEqual([
        'action_call',
        'action_describe',
        'action_read',
        'action_search',
      ]);
      for (const tool of before) {
        for (const name of [
          'workspaceId',
          'requestId',
          'threadId',
          'turnId',
          'actor',
          'packageSnapshotId',
          'connectors',
        ]) {
          expect(tool.inputSchema.properties).not.toHaveProperty(name);
        }
      }
      const call = (name: string, args: Record<string, unknown>) =>
        request('tools/call', { name, arguments: args });
      const search = () => call('action_search', { query: 'add_entry', limit: 1 });
      const initial = await search();
      expect(initial.error?.data?.code).toBeUndefined();
      expect(initial.result.structuredContent).toEqual({ items: [] });
      const forged = await call('action_search', { query: '', connectors: [] });
      expect(forged.error).toBeDefined();
      expect(forged.result).toBeUndefined();
      const app = await createLightApp(
        { ...f.command, requestId: randomUUID() },
        {
          ...f.schema,
          title: 'Worker Action notes',
          exports: [
            {
              id: 'add_entry',
              purpose: 'Add an entry',
              objectType: 'note',
              command: 'kernel.records.create',
              collection: 'entries',
              fields: [{ field: 'note', dataClass: 'workspace' }],
            },
          ],
        }
      );
      const pin = {
        key: { origin: 'app', appId: app.appId, actionId: 'add_entry' },
        version: app.schemaDigest,
        bindingRevision: app.schemaRevision,
      };
      expect(await tools()).toEqual(before);
      expect((await search()).result.structuredContent).toMatchObject({
        items: [{ ...pin, effect: 'write' }],
      });
      const details = await call('action_describe', pin);
      expect(details.result.structuredContent).toMatchObject({
        ...pin,
        input: { required: ['note'] },
      });
      expect(
        (await call('action_describe', { ...pin, bindingRevision: app.schemaRevision + 1 })).error
          .data.code
      ).toBe('not_found');
      for (const [name, args] of [
        ['action_search', { query: '', workspaceId: testEntityId('ws', 'foreign') }],
        ['action_call', { ...pin, arguments: { note: 'untrusted' }, requestId: randomUUID() }],
      ] as const) {
        expect((await call(name, args)).error.data.code).toBe('bound_input_conflict');
      }
      for (const name of ['action_read', 'action_call']) {
        expect(
          (await call(name, { ...pin, arguments: { note: 'withheld' } })).error.data.code
        ).toBe('not_found');
      }
      expect(
        listRecords(f.command.dataRoot, f.command.workspaceId, app.appId, 'entries', {
          schemaRevision: app.schemaRevision,
        }).totalItems
      ).toBe(0);
    } finally {
      closeTestCoreDb(f.coreDb);
    }
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownTestStoreWorker();
});
