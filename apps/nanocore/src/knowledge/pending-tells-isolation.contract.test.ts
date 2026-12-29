// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId, type KnowledgeNotebookAdmission } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { prepareAuditEvent, readTellEvents, recordWorkspaceAuditEvent } from '../audit-events.js';
import { workspaceHistory } from '../history/work-history.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { workspaceNotebookStorageOperations } from '../storage-operations/knowledge.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';
import { notebookAuditEventId } from './knowledge-records.js';
import { KnowledgeNotebook } from './notebook.js';
import { maintenanceThread, waitingTells } from './pending-tells.js';
import { serializeSourcePointer } from './source-pointers.js';
import { readHeadOffMain } from './workspace-knowledge-service.js';

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, team.administrator.session, provider);
});

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
});

it('L152: isolates a tell missing its register Audit event and a malformed pointer so healthy tells still proceed', async () => {
  const { workspaceId, owner } = team;
  const baseline = ok(
    await core.call(
      'knowledge.source.register',
      {
        workspaceId,
        kind: 'document',
        title: 'Baseline doc',
        content: 'Baseline content.',
      },
      owner.session
    )
  ).source as { id: string };

  provider.answer = (request) => {
    if (toolNames(request).includes('knowledge_notebook_update')) {
      return {
        toolCalls: [
          { name: 'knowledge_notebook_update', arguments: { summary: 'No-op baseline.' } },
        ],
      };
    }
    return { text: 'Done.' };
  };
  const { threadId: maintenanceThreadId } = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId, instruction: 'Initialize maintenance thread.' },
      owner.session
    )
  ) as { threadId: string };

  await core.stop();
  const healthyId = allocateEntityId('ks');
  const missingAuditId = allocateEntityId('ks');
  const malformedId = allocateEntityId('ks');

  const ownerScope = { kind: 'workspace' as const, workspaceId };
  const [registerAudit] = await readTellEvents(team.dataRoot, ownerScope, [baseline.id]);
  expect(registerAudit?.actor?.id).toBe(owner.userId);

  const { head } = await readHeadOffMain(team.dataRoot, workspaceId, CORE_CALLER);
  expect(head).not.toBeNull();
  const workspaceRoot = join(team.dataRoot, 'workspaces', workspaceId);
  const rawRoot = join(workspaceRoot, 'knowledge', 'raw');
  await mkdir(rawRoot, { recursive: true });

  const writeRaw = async (id: string, text: string) => {
    const buf = Buffer.from(text, 'utf8');
    const digest = `sha256:${createHash('sha256').update(buf).digest('hex')}`;
    const rel = `${id}.txt`;
    await writeFile(join(rawRoot, rel), buf);
    return { digest, rel, byteLength: buf.byteLength };
  };

  const healthyRaw = await writeRaw(healthyId, 'Healthy waiting tell body.');
  const missingAuditRaw = await writeRaw(missingAuditId, 'Orphaned tell without register audit.');
  const capturedAt = '2026-12-28T03:00:00.000Z';

  const notebook = new KnowledgeNotebook({
    repositoryPath: join(workspaceRoot, 'knowledge', 'notebook.git'),
    selectedRevision: head!.notebookCommit,
  });
  const scopeSchemaText = await notebook.readScopeSchemaAsync(head!.notebookCommit);

  const makePointer = (
    id: string,
    title: string,
    raw: { digest: string; rel: string; byteLength: number }
  ) =>
    serializeSourcePointer({
      ownerScope,
      knowledgeBaseId: head!.knowledgeBaseId,
      scopeSchemaText,
      source: {
        id,
        kind: 'document',
        title,
        uri: null,
        contentDigest: raw.digest,
        originatingThreadId: maintenanceThreadId,
        originatingTurnId: null,
        originatingFileId: null,
        capturedAt,
        createdAt: capturedAt,
        updatedAt: capturedAt,
      },
      fields: {
        contentRef: {
          knowledgeBaseId: head!.knowledgeBaseId,
          contentDigest: raw.digest,
          availability: 'available',
          range: null,
          locator: {
            mount: 'raw',
            path: raw.rel,
            ownerScope,
          },
        },
        byteLength: raw.byteLength,
        mediaType: 'text/plain',
        sourceKind: 'document',
        uri: null,
        capturedAt,
        captureChannel: 'knowledge.tell',
        originatingThreadId: maintenanceThreadId,
        originatingTurnId: null,
        originatingFileId: null,
      },
      summary: `${JSON.stringify(id === healthyId ? [`source:${missingAuditId}@${missingAuditRaw.digest}`] : [])}\n`,
    });

  const publishRequestId = randomUUID();
  const authority = {
    kind: 'direct' as const,
    instructionReference: `knowledge.source.register:${publishRequestId}`,
  };
  const semanticInput = { test: 'l152', healthyId, missingAuditId, malformedId };
  const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
  const actor = registerAudit!.actor!;
  const nextRevision = await notebook.prepareAsync({
    baseRevision: head!.notebookCommit,
    changes: {},
    sourcePointers: {
      [healthyId]: makePointer(healthyId, 'Healthy tell', healthyRaw),
      [missingAuditId]: makePointer(missingAuditId, 'Missing audit tell', missingAuditRaw),
      [malformedId]: '---\ntitle: [broken yaml\n',
    },
    metadata: {
      summary: 'Seed healthy and damaged waiting tells',
      changeRequest: {
        requestId: publishRequestId,
        inputDigest,
      },
      producer: actor,
      authority,
      sourceReferences: [],
      externallyInfluenced: false,
    },
  });

  // Publish through the Workspace Knowledge storage owner with the register Audit pair ONLY for
  // healthyId, leaving missingAuditId without a register Audit event and malformedId unreadable.
  const evidence: KnowledgeNotebookAdmission = {
    ownerScope,
    requestId: publishRequestId,
    inputDigest,
    baseRevision: head!.notebookCommit,
    candidateRevision: nextRevision,
    producer: actor,
    authority,
    sourceReferences: [],
  };
  const resource = `knowledge-source:${healthyId}`;
  const audits = (['knowledge.notebook.admit', 'knowledge.source.register'] as const).map(
    (action) =>
      prepareAuditEvent({
        auditEventId: notebookAuditEventId({
          ownerScope,
          action,
          resource,
          actor,
          requestId: publishRequestId,
        }),
        workspaceId,
        requestId: publishRequestId,
        actor,
        ...(registerAudit!.authentication ? { authentication: registerAudit!.authentication } : {}),
        category: 'knowledge',
        action,
        resource,
        outcome: 'succeeded',
        summary: 'Registered healthy tell.',
        notebookAdmission: evidence,
      })
  );
  const client = getCoreStorageClient(team.dataRoot);
  const target = await workspaceTarget(team.dataRoot, workspaceId, { access: 'write' });
  await client.write(target, workspaceNotebookStorageOperations.ops.publish, {
    workspaceId,
    caller: CORE_CALLER,
    requestId: publishRequestId,
    actor,
    commandName: 'knowledge.source.register',
    responseKind: 'knowledge_source',
    responseId: healthyId,
    sourceId: healthyId,
    committedRevision: nextRevision,
    authority,
    originatingThreadId: maintenanceThreadId,
    originatingTurnId: null,
    expectedHead: head!,
    nextHead: { ...head!, notebookCommit: nextRevision },
    semanticInput,
    audits,
  });
  await notebook.syncPublishedRefAsync(nextRevision);

  const history = workspaceHistory(team.dataRoot, workspaceId, CORE_CALLER);
  const thread = await maintenanceThread(history, ownerScope);
  expect(thread?.id).toBe(maintenanceThreadId);

  const result = await waitingTells(history, ownerScope, maintenanceThreadId);
  expect(result.waiting.map((entry) => entry.id)).toEqual([healthyId]);
  expect(result.damaged).toEqual(
    expect.arrayContaining([
      { id: missingAuditId, reason: 'missing_teller_audit' },
      { id: malformedId, reason: 'pointer_unreadable' },
    ])
  );

  await shutdownAllCoreStorageClients();
  const deliveries: unknown[] = [];
  let edit: unknown;
  provider.answer = (request) => {
    const prior = lastToolResult(request);
    if (prior !== undefined) edit = prior;
    else {
      const texts = JSON.stringify(request.body?.messages ?? []).matchAll(/"((?:[^"\\]|\\.)*)"/g);
      for (const [encoded] of texts) {
        const text = JSON.parse(encoded);
        if (!text.startsWith('{"task":"maintenance"')) continue;
        const { information, sources } = JSON.parse(text);
        if (!information) break;
        deliveries.push({ information, sources });
        return {
          toolCalls: [
            {
              name: 'knowledge_notebook_edit',
              arguments: {
                changes: [
                  {
                    path: 'healthy.md',
                    content: page('Healthy', information.content, ownerScope, [
                      information.reference,
                    ]),
                  },
                ],
              },
            },
          ],
        };
      }
    }
    return {
      toolCalls: [
        { name: 'knowledge_notebook_update', arguments: { summary: 'Maintain healthy tells.' } },
      ],
    };
  };
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  // Boot can already be processing this same queue when the explicit request arrives.
  const trigger = await core.call(
    'knowledge.maintain',
    { workspaceId, instruction: 'Process outstanding tells.' },
    owner.session
  );
  if (trigger.status === 409) expect(trigger.body.code).toBe('thread_busy');
  else expect(ok(trigger)).toMatchObject({ outcome: 'no-change' });
  await expect
    .poll(
      async () => {
        const { runs } = ok(
          await core.call(
            'thread.timeline',
            { workspaceId, threadId: maintenanceThreadId, view: 'runs' },
            owner.session
          )
        );
        return (
          edit !== undefined && runs.every((run: { status: string }) => run.status === 'completed')
        );
      },
      { timeout: 20_000 }
    )
    .toBe(true);
  expect(edit).toMatchObject({ changedPaths: ['healthy.md'] });
  expect(deliveries).toMatchObject([
    {
      information: {
        reference: `source:${healthyId}@${healthyRaw.digest}`,
        content: 'Healthy waiting tell body.',
      },
      sources: expect.arrayContaining([
        { reference: `source:${missingAuditId}@${missingAuditRaw.digest}`, isAvailable: false },
      ]),
    },
  ]);
  await core.stop();
  const after = await waitingTells(history, ownerScope, maintenanceThreadId);
  expect(after.waiting).toEqual([]);
  expect(after.damaged).toEqual(result.damaged);
  await recordWorkspaceAuditEvent(team.dataRoot, {
    workspaceId,
    actor,
    authentication: registerAudit!.authentication,
    action: 'knowledge.source.register',
    resource: `knowledge-source:${missingAuditId}`,
    outcome: 'succeeded',
    summary: 'Restored teller record.',
  });
  const repaired = await waitingTells(history, ownerScope, maintenanceThreadId);
  expect(repaired.revision).toBe(after.revision);
  expect(repaired.waiting.map((entry) => entry.id)).toEqual([missingAuditId]);
  expect(repaired.damaged).toEqual([{ id: malformedId, reason: 'pointer_unreadable' }]);
}, 120_000);
