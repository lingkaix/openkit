// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { AuditEvent, CapabilityCall, UsageRecord } from '@openkit/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import { lightAppDbPath } from '../generative-kernel/app-db.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  PASSWORD,
  type Person,
  seedTeam,
  startCore,
  walkLiveTree,
} from '../test-support/core-process.js';
import {
  admitConversations,
  configureModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';
import { importFile } from '../test-support/workspace-content.js';

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

const LIGHT_APP_DEF = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Ledger Notes',
  purpose: 'Track isolated operational records.',
  collections: [
    {
      name: 'entries',
      type: 'base',
      description: 'Entries.',
      indexes: [],
      fields: [
        { name: 'label', type: 'text', required: true, description: 'Label' },
        { name: 'count', type: 'number', required: false, description: 'Count' },
      ],
    },
  ],
};

interface OtlpProbe {
  readonly endpoint: string;
  readonly payloads: { path: string | undefined; body: string }[];
  close(): Promise<void>;
}

async function startOtlpProbe(statusCode: number): Promise<OtlpProbe> {
  const payloads: OtlpProbe['payloads'] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      payloads.push({ path: req.url, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(statusCode, { 'content-type': 'application/json' });
      res.end(statusCode === 200 ? '{}' : '{"error":"collector unavailable"}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind OTLP probe server.');
  }
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    payloads,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function exportedTable(core: Core, exportId: string, table: string, markers: string[]) {
  const rows = [];
  for (const entry of await walkLiveTree(core.dataRoot)) {
    if (entry.kind !== 'file' || !entry.path.includes(exportId)) continue;
    const text = await readFile(entry.path, 'utf8');
    for (const marker of markers) expect(text).not.toContain(marker);
    if (entry.path.endsWith(`/records/tables/${table}.jsonl`)) {
      for (const line of text.split('\n')) if (line) rows.push(JSON.parse(line));
    }
  }
  return rows;
}

afterAll(async () => {
  await disposeCores();
});

describe('M8 governed operations, optional Telemetry separation, evaluation/export exposure, and isolated Light App / App-update authorization (A-EVD-4/7/8/17/19, A-PRT-58/60/103-106)', () => {
  it('A-EVD-4/17/19: keeps durable Turn, Usage, and Audit outcomes identical with Telemetry disabled, exporting, and failing OTLP export without leaking secrets or content', async () => {
    const baseTeam = await seedTeam();
    const promptSecret = `prompt-marker-${randomUUID()}`;
    const answerSecret = `answer-marker-${randomUUID()}`;
    const provider = await startModelProvider(() => ({ text: `Reply ${answerSecret}` }));
    const workingOtlp = await startOtlpProbe(200);
    const failingOtlp = await startOtlpProbe(500);

    try {
      const setupCore = await startCore({ dataRoot: baseTeam.dataRoot, mode: 'server' });
      await configureModelProvider(setupCore, baseTeam.administrator.session, provider);
      await setupCore.stop();
      const runMode = async (probe?: OtlpProbe) => {
        const dataRoot = await copyRoot(baseTeam.dataRoot);
        const core = await startCore({
          dataRoot,
          mode: 'server',
          env: probe
            ? { OTEL_EXPORTER_OTLP_ENDPOINT: probe.endpoint }
            : { OTEL_SDK_DISABLED: 'true' },
        });
        try {
          await admitConversations(core, provider, baseTeam.administrator);
          const { workspaceId, owner } = baseTeam;
          const { id: threadId } = ok(
            await core.call(
              'thread.create',
              { workspaceId, name: 'Telemetry parity' },
              owner.session
            )
          );
          const reqId = randomUUID();
          ok(
            await core.call(
              'conversation.submit',
              {
                workspaceId,
                threadId,
                input: `Question ${promptSecret}`,
                targetRef: 'internal-role:assistant',
              },
              owner.session,
              reqId
            )
          );
          const { items } = ok(
            await core.call('thread.items', { workspaceId, threadId, limit: 50 }, owner.session)
          );
          const userItem = items.find((i: { type: string }) => i.type === 'user-message');
          const assistantItem = items.find((i: { type: string }) => i.type === 'assistant-message');
          const turn = ok(
            await core.call(
              'turn.read',
              { workspaceId, threadId, turnId: userItem.turnId },
              owner.session
            )
          );
          const usage = ok(
            await core.call(
              'usage.read',
              { workspaceId, turnId: userItem.turnId, limit: 50 },
              owner.session
            )
          );
          const audit = ok(
            await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
          );
          // Check the links within this Turn before comparing runs with different generated IDs.
          const turnId = userItem.turnId;
          const calls: CapabilityCall[] = usage.capabilityCalls;
          const records: UsageRecord[] = usage.usageRecords;
          expect(calls).toMatchObject([{ threadId, turnId, status: 'succeeded' }]);
          const capabilityCallId = calls[0]!.id;
          const work = { workspaceId, threadId, turnId, capabilityCallId };
          const events = (audit.auditEvents as AuditEvent[]).filter(
            (event) =>
              event.threadId === threadId &&
              (event.action === 'capability.admit' || event.action === 'capability.finish')
          );
          for (const event of events) {
            expect(event).toMatchObject({ ...work, actor: { kind: 'user', id: owner.userId } });
          }
          for (const record of records) {
            expect(record).toMatchObject({ ...work, responsibleUserId: owner.userId });
          }

          // A-EVD-14: the permitted export must carry the measurements, not just their call.
          if (!probe) {
            const { exportId } = ok(
              await core.call('workspace.export', { workspaceId }, baseTeam.administrator.session)
            );
            const rows = await exportedTable(core, exportId, 'usage_records', [PASSWORD]);
            for (const record of records) {
              expect(rows.filter((row) => row.usage_id === record.id)).toMatchObject([
                {
                  workspace_id: workspaceId,
                  thread_id: threadId,
                  turn_id: turnId,
                  capability_call_id: capabilityCallId,
                  responsible_user_id: owner.userId,
                  unit: record.unit,
                  quantity: record.quantity,
                  source: record.source,
                },
              ]);
            }
          }
          const capAudits = events
            .map(({ action, outcome }) => ({ action, outcome }))
            .sort((a, b) => a.action.localeCompare(b.action));
          const normalizedUsage = records
            .map(({ category, unit, quantity, modelId, source, responsibleUserId }) => ({
              category,
              unit,
              quantity,
              modelId,
              source,
              responsibleUserId,
            }))
            .sort((a, b) => `${a.unit}:${a.source}`.localeCompare(`${b.unit}:${b.source}`));
          const normalizedCalls = calls.map(({ capabilityId, status }) => ({
            capabilityId,
            status,
          }));
          return {
            turnId,
            durable: {
              turnStatus: turn.status,
              answerText: assistantItem?.text,
              normalizedCalls,
              normalizedUsage,
              capAudits,
            },
          };
        } finally {
          await core.stop();
        }
      };

      const { durable: disabled } = await runMode();

      expect(disabled.turnStatus).toBe('completed');
      expect(disabled.answerText).toBe(`Reply ${answerSecret}`);
      expect(disabled.normalizedCalls.length).toBeGreaterThan(0);
      expect(disabled.normalizedUsage.length).toBeGreaterThan(0);
      expect(disabled.capAudits).toEqual([
        { action: 'capability.admit', outcome: 'unknown' },
        { action: 'capability.finish', outcome: 'succeeded' },
      ]);

      for (const probe of [workingOtlp, failingOtlp]) {
        const { durable, turnId } = await runMode(probe);
        expect(durable).toEqual(disabled);
        // Metrics alone do not prove that this Turn reached the accepting or rejecting receiver.
        const spans = probe.payloads
          .filter(({ path }) => path === '/v1/traces')
          .flatMap(({ body }) => JSON.parse(body).resourceSpans)
          .flatMap((resource) => resource.scopeSpans)
          .flatMap((scope) => scope.spans);
        expect(spans).toContainEqual(
          expect.objectContaining({
            attributes: expect.arrayContaining([
              { key: 'openkit.turn.id', value: { stringValue: turnId } },
            ]),
          })
        );
        const combinedOtlp = probe.payloads.map(({ body }) => body).join('\n');
        expect(combinedOtlp).not.toContain(PASSWORD);
        expect(combinedOtlp).not.toContain(promptSecret);
        expect(combinedOtlp).not.toContain(answerSecret);
      }
    } finally {
      await workingOtlp.close();
      await failingOtlp.close();
      await provider.close();
    }
  });

  it('A-EVD-4/7/8, A-PRT-103..106: traces actor, exposure, evaluation replay/conflict, and permitted Workspace export without leaking secrets', async () => {
    const team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    try {
      const { workspaceId, administrator, owner, member } = team;
      const secretValue = `m8-vault-secret-${randomUUID()}`;
      ok(
        await core.call(
          'vault.secret-create',
          { workspaceId, secretKind: 'api-key', material: secretValue },
          administrator.session
        )
      );

      // Import two shared Artifacts and create a candidate set + human selection + judgement.
      const textA = `Shared evaluation draft A ${randomUUID()}`;
      const textB = `Shared evaluation draft B ${randomUUID()}`;
      const artA = ok(
        await importFile(core, workspaceId, { title: 'Eval A', bytes: textA }, owner.session)
      );
      const artB = ok(
        await importFile(core, workspaceId, { title: 'Eval B', bytes: textB }, owner.session)
      );

      const createReqId = randomUUID();
      const candidates = [
        {
          artifactId: artA.artifactId,
          artifactVersion: artA.artifactVersion,
          contentDigest: sha256(textA),
        },
        {
          artifactId: artB.artifactId,
          artifactVersion: artB.artifactVersion,
          contentDigest: sha256(textB),
        },
      ];
      const createdSet = ok(
        await core.call(
          'evaluation.candidate-set-create',
          { workspaceId, requestId: createReqId, candidates },
          owner.session,
          createReqId
        )
      );
      // Exact replay returns the same candidate set without creating a second record.
      const replayedSet = ok(
        await core.call(
          'evaluation.candidate-set-create',
          { workspaceId, requestId: createReqId, candidates },
          owner.session,
          createReqId
        )
      );
      expect(replayedSet.candidateSetId).toBe(createdSet.candidateSetId);

      // Conflicting semantic input under the same requestId fails with idempotency conflict.
      const conflictReply = await core.call(
        'evaluation.candidate-set-create',
        { workspaceId, requestId: createReqId, candidates: [candidates[1]!, candidates[0]!] },
        owner.session,
        createReqId
      );
      expect(conflictReply.status).toBe(409);

      const selectReqId = randomUUID();
      const selected = ok(
        await core.call(
          'evaluation.candidate-set-select',
          {
            workspaceId,
            candidateSetId: createdSet.candidateSetId,
            requestId: selectReqId,
            choice: candidates[0]!,
            note: 'Verified primary output',
          },
          owner.session,
          selectReqId
        )
      );
      expect(selected.judgements).toHaveLength(1);
      expect(selected.judgements[0].actor).toEqual({ kind: 'user', id: owner.userId });

      // Permitted Workspace export: refused to non-admin owner/member, allowed for administrator,
      // contains evaluation + Audit records and never contains the Vault secret.
      for (const nonAdmin of [owner, member] as readonly Person[]) {
        const denied = await core.call('workspace.export', { workspaceId }, nonAdmin.session);
        expect(denied.status).toBe(403);
      }
      const exported = ok(
        await core.call('workspace.export', { workspaceId }, administrator.session)
      );
      const sets = await exportedTable(core, exported.exportId, 'evaluation_candidate_sets', [
        secretValue,
        PASSWORD,
      ]);
      const matching = sets.filter((row) => row.candidate_set_id === createdSet.candidateSetId);
      expect(matching).toHaveLength(1);
      expect(JSON.parse(matching[0].payload_json).judgements).toMatchObject([
        {
          workspaceId,
          requestId: selectReqId,
          actor: { kind: 'user', id: owner.userId },
          kind: 'select',
          target: { kind: 'candidate-set', candidateSetId: createdSet.candidateSetId },
          choice: candidates[0],
          note: 'Verified primary output',
          recordedAt: selected.judgements[0].recordedAt,
        },
      ]);
    } finally {
      await core.stop();
    }
  });

  it('A-EVD-8, A-PRT-58/60: isolates Light App schema update, snapshot rollback, and unavailable App storage across sibling Apps, and enforces App-update preflight authorization', async () => {
    const team = await seedTeam();
    let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const { workspaceId, administrator, owner, member } = team;

    try {
      // (a) Create two isolated Light Apps in the same Workspace.
      const appA = ok(
        await core.call(
          'kernel.apps.create',
          { workspaceId, ...LIGHT_APP_DEF, title: 'App A' },
          owner.session
        )
      );
      const appB = ok(
        await core.call(
          'kernel.apps.create',
          { workspaceId, ...LIGHT_APP_DEF, title: 'App B' },
          owner.session
        )
      );
      const recA = ok(
        await core.call(
          'kernel.records.create',
          {
            workspaceId,
            appId: appA.appId,
            collection: 'entries',
            schemaRevision: 1,
            data: { label: 'alpha-v1', count: 1 },
          },
          owner.session
        )
      );
      const recB = ok(
        await core.call(
          'kernel.records.create',
          {
            workspaceId,
            appId: appB.appId,
            collection: 'entries',
            schemaRevision: 1,
            data: { label: 'beta-intact', count: 9 },
          },
          owner.session
        )
      );

      // Update App A schema (creates pre-update snapshot), mutate a record, then roll App A back.
      const initialA = ok(
        await core.call('kernel.apps.get', { workspaceId, appId: appA.appId }, owner.session)
      );
      const updatedA = ok(
        await core.call(
          'kernel.schema.update',
          {
            workspaceId,
            appId: appA.appId,
            expectedAppRevision: initialA.appRevision,
            expectedSchemaRevision: initialA.schemaRevision,
            schema: {
              ...LIGHT_APP_DEF,
              title: 'App A v2',
              purpose: 'Updated purpose.',
              collections: initialA.schema.collections,
            },
          },
          owner.session
        )
      );
      expect(updatedA.schemaRevision).toBe(2);
      ok(
        await core.call(
          'kernel.records.update',
          {
            workspaceId,
            appId: appA.appId,
            collection: 'entries',
            recordId: recA.id,
            schemaRevision: 2,
            expectedRecordRevision: recA.revision,
            data: { label: 'alpha-v2-mutated', count: 2 },
          },
          owner.session
        )
      );

      const { snapshots } = ok(
        await core.call('kernel.snapshots.list', { workspaceId, appId: appA.appId }, owner.session)
      );
      expect(snapshots).toHaveLength(1);
      const beforeRollback = ok(
        await core.call('kernel.apps.get', { workspaceId, appId: appA.appId }, owner.session)
      );
      ok(
        await core.call(
          'kernel.snapshots.rollback',
          {
            workspaceId,
            appId: appA.appId,
            expectedAppRevision: beforeRollback.appRevision,
            snapshotId: snapshots[0].snapshotId,
          },
          owner.session
        )
      );

      // App A is restored to v1 record state; sibling App B is completely untouched.
      const rolledBackA = ok(
        await core.call('kernel.apps.get', { workspaceId, appId: appA.appId }, owner.session)
      );
      const listA = ok(
        await core.call(
          'kernel.records.list',
          {
            workspaceId,
            appId: appA.appId,
            collection: 'entries',
            schemaRevision: rolledBackA.schemaRevision,
          },
          owner.session
        )
      );
      expect(listA.items).toHaveLength(1);
      expect(listA.items[0].data.label).toBe('alpha-v1');

      const listB = ok(
        await core.call(
          'kernel.records.list',
          { workspaceId, appId: appB.appId, collection: 'entries', schemaRevision: 1 },
          owner.session
        )
      );
      expect(listB.items).toHaveLength(1);
      expect(listB.items[0].id).toBe(recB.id);
      expect(listB.items[0].data.label).toBe('beta-intact');

      // Remove App A's SQLite file while Core is stopped: App A must report typed unavailable state
      // on inspection and refuse record reads without damaging sibling App B or Workspace operations.
      await core.stop();
      await rm(lightAppDbPath(team.dataRoot, workspaceId, appA.appId), { force: true });
      core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });

      const missingA = ok(
        await core.call('kernel.apps.get', { workspaceId, appId: appA.appId }, owner.session)
      );
      expect(missingA.appId).toBe(appA.appId);
      expect(missingA.lifecycle).toBe('unavailable');
      expect(missingA.schema).toBeNull();

      const refusedRecordsA = await core.call(
        'kernel.records.list',
        { workspaceId, appId: appA.appId, collection: 'entries', schemaRevision: 1 },
        owner.session
      );
      expect(refusedRecordsA.status).toBe(503);

      const healthyB = ok(
        await core.call(
          'kernel.records.list',
          { workspaceId, appId: appB.appId, collection: 'entries', schemaRevision: 1 },
          owner.session
        )
      );
      expect(healthyB.items[0].data.label).toBe('beta-intact');

      // Non-administrator is refused app-update.preflight; administrator sees unconfigured status cleanly.
      const deniedPreflight = await core.call('app-update.preflight', {}, member.session);
      expect(deniedPreflight.status).toBe(403);
      const adminPreflight = ok(await core.call('app-update.preflight', {}, administrator.session));
      expect(adminPreflight.state).toBe('idle');
    } finally {
      await core.stop();
    }
  });

  // A-EVD-4, A-EVD-19
  it('suppresses fast successful public probes and read polls while recording failed and mutating requests', async () => {
    const team = await seedTeam();
    const probe = await startOtlpProbe(200);
    const core = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: probe.endpoint },
    });
    const bootOutputLength = core.output().length;
    try {
      const { workspaceId, owner } = team;
      for (let index = 0; index < 8; index += 1) {
        expect((await core.request('/health', { method: 'GET' })).status).toBe(200);
        expect((await core.request('/api/health', { method: 'GET' })).status).toBe(200);
        expect((await core.request('/api/meta', { method: 'GET' }, owner.session)).status).toBe(
          200
        );
        ok(await core.call('attention.list', { workspaceId }, owner.session));
        ok(await core.call('conversation.navigation', { workspaceId }, owner.session));
      }
      const denied = await core.call('workspace.export', { workspaceId }, owner.session);
      expect(denied.status).toBe(403);
      ok(
        await core.call('thread.create', { workspaceId, name: 'Recorded mutation' }, owner.session)
      );
    } finally {
      await core.stop();
      await probe.close();
    }

    type ExportedHttpSpan = {
      name: string;
      attributes: Array<{ key: string; value: { intValue?: number; stringValue?: string } }>;
    };
    const statusOf = (span: ExportedHttpSpan) =>
      span.attributes.find((attribute) => attribute.key === 'http.response.status_code')?.value
        .intValue;
    const routeOf = (span: ExportedHttpSpan) =>
      span.attributes.find((attribute) => attribute.key === 'http.route')?.value.stringValue;

    const httpSpans = probe.payloads
      .filter(({ path }) => path === '/v1/traces')
      .flatMap(({ body }) => JSON.parse(body).resourceSpans)
      .flatMap((resource) => resource.scopeSpans)
      .flatMap((scope) => scope.spans)
      .filter((span: ExportedHttpSpan) => span.name === 'http.server.request');
    const bootHealthFailures = httpSpans.filter((span) => statusOf(span) === 503);
    expect(bootHealthFailures.every((span) => routeOf(span) === '/api/health')).toBe(true);
    const steadySpans = httpSpans.filter((span) => statusOf(span) !== 503);
    expect(steadySpans.map(statusOf)).toEqual([403, 200]);
    const stdoutHttpLines = core
      .output()
      .slice(bootOutputLength)
      .split('\n')
      .filter((line) => line.includes('nanocore http.server.request'));
    expect(stdoutHttpLines).toHaveLength(2);
    expect(stdoutHttpLines[0]).toContain('status=403');
    expect(stdoutHttpLines[1]).toContain('status=200');
  });

  // A-EVD-4, A-EVD-19
  it('stores compressed local telemetry in the canonical .telemetry sibling outside backups, survives SIGKILL on the same UTC day, and creates no directory when disabled', async () => {
    const team = await seedTeam();
    const canonicalRoot = realpathSync(team.dataRoot);
    const telemetryDir = `${canonicalRoot}.telemetry`;
    await rm(telemetryDir, { recursive: true, force: true });

    // 1. OTEL_SDK_DISABLED=true writes no records, creates no .telemetry directory, and reports local: null.
    const disabledCore = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      env: { OTEL_SDK_DISABLED: 'true' },
    });
    try {
      ok(
        await disabledCore.call(
          'thread.create',
          { workspaceId: team.workspaceId, name: 'Disabled telemetry mutation' },
          team.owner.session
        )
      );
      const disabledDiag = ok(
        await disabledCore.call('diagnostics.app', {}, team.administrator.session)
      );
      expect(disabledDiag.process.telemetry.local).toBeNull();
    } finally {
      await disabledCore.stop();
    }
    await expect(lstat(telemetryDir)).rejects.toMatchObject({ code: 'ENOENT' });

    // 2. Core refuses a symlinked Data Root without creating a symlink sibling, and normalizes relative/parent segments to one canonical .telemetry sibling outside backups while surviving SIGKILL + same-day restart.
    const symlinkHolder = await mkdtemp(join(tmpdir(), 'telemetry-symlink-root-'));
    const outsideSentinel = join(
      dirname(dirname(canonicalRoot)),
      `telemetry-sentinel-${randomUUID()}`
    );
    await writeFile(outsideSentinel, 'unrelated-sentinel');
    try {
      const symlinkRoot = join(symlinkHolder, 'linked-data-root');
      await symlink(team.dataRoot, symlinkRoot, 'dir');
      await expect(startCore({ dataRoot: symlinkRoot, mode: 'server' })).rejects.toThrow(
        /symbolic link/
      );
      await expect(lstat(`${symlinkRoot}.telemetry`)).rejects.toMatchObject({ code: 'ENOENT' });

      const unnormalizedRoot = join(team.dataRoot, '..', basename(canonicalRoot));
      const liveCore = await startCore({
        dataRoot: unnormalizedRoot,
        mode: 'server',
        env: {
          OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: '1048576',
          OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: '524288',
        },
      });
      for (let index = 0; index < 4; index += 1) {
        ok(
          await liveCore.call(
            'thread.create',
            { workspaceId: team.workspaceId, name: `Telemetry Turn ${index}` },
            team.owner.session
          )
        );
      }

      const flushDeadline = Date.now() + 8_000;
      let preKillFiles: string[] = [];
      while (Date.now() < flushDeadline) {
        preKillFiles = (await readdir(telemetryDir).catch(() => [] as string[])).filter((name) =>
          name.endsWith('.jsonl.gz')
        );
        if (preKillFiles.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(preKillFiles.length).toBeGreaterThan(0);
      expect(await readdir(symlinkHolder)).toEqual(['linked-data-root']);
      await expect(lstat(join(canonicalRoot, 'server', 'logs', 'telemetry'))).rejects.toMatchObject(
        {
          code: 'ENOENT',
        }
      );

      const backup = ok(await liveCore.call('backup.create', {}, team.administrator.session));
      const backupRoot = `${canonicalRoot}.backups`;
      const backupEntries: string[] = [];
      const walkBackup = async (dir: string): Promise<void> => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          backupEntries.push(full);
          if (entry.isDirectory()) await walkBackup(full);
        }
      };
      await walkBackup(backupRoot);
      expect(backupEntries.length).toBeGreaterThan(0);
      expect(backupEntries.some((entry) => entry.includes('.telemetry'))).toBe(false);
      expect(backupEntries.some((entry) => entry.endsWith('.jsonl.gz'))).toBe(false);
      expect(JSON.stringify(backup)).not.toContain('.telemetry');

      const diagBeforeKill = ok(
        await liveCore.call('diagnostics.app', {}, team.administrator.session)
      );
      const diskBytesBeforeKill = (
        await Promise.all(
          preKillFiles.map(async (name) => (await lstat(join(telemetryDir, name))).size)
        )
      ).reduce((sum, size) => sum + size, 0);
      expect(diagBeforeKill.process.telemetry.local).toEqual({
        usedBytes: diskBytesBeforeKill,
        limitBytes: 1_048_576,
        todayBytes: diskBytesBeforeKill,
        dailyLimitBytes: 524_288,
        droppedRequests: 0,
      });
      expect(JSON.stringify(diagBeforeKill)).not.toContain(canonicalRoot);

      const preKillContent = await readFile(join(telemetryDir, preKillFiles[0]!));
      expect(() => gunzipSync(preKillContent)).not.toThrow();

      const pendingBurst = Promise.allSettled(
        Array.from({ length: 6 }, (_, index) =>
          liveCore.call(
            'thread.create',
            { workspaceId: team.workspaceId, name: `Kill burst ${index}` },
            team.owner.session
          )
        )
      );
      await liveCore.kill();
      await pendingBurst;

      const afterKillSnapshot = new Map<string, Buffer>();
      let preKillTotalBytes = 0;
      for (const name of (await readdir(telemetryDir)).filter((entry) =>
        entry.endsWith('.jsonl.gz')
      )) {
        const raw = await readFile(join(telemetryDir, name));
        afterKillSnapshot.set(name, raw);
        preKillTotalBytes += raw.byteLength;
      }
      expect(preKillTotalBytes).toBeGreaterThan(0);

      // Restart under a binding cap just above pre-kill bytes so pre-kill usage blocks further writes today.
      const bindingCap = preKillTotalBytes + 20;
      const tightlyBounded = await startCore({
        dataRoot: team.dataRoot,
        mode: 'server',
        env: {
          OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: String(bindingCap),
          OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: String(bindingCap),
        },
      });
      try {
        ok(
          await tightlyBounded.call(
            'thread.create',
            { workspaceId: team.workspaceId, name: 'Post-SIGKILL capped mutation' },
            team.owner.session
          )
        );
        const dropDeadline = Date.now() + 8_000;
        let boundedDiag = ok(
          await tightlyBounded.call('diagnostics.app', {}, team.administrator.session)
        );
        while (
          Date.now() < dropDeadline &&
          (boundedDiag.process.telemetry.local?.droppedRequests ?? 0) === 0
        ) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          boundedDiag = ok(
            await tightlyBounded.call('diagnostics.app', {}, team.administrator.session)
          );
        }
        expect(boundedDiag.process.telemetry.local).toMatchObject({
          usedBytes: preKillTotalBytes,
          limitBytes: bindingCap,
          todayBytes: preKillTotalBytes,
          dailyLimitBytes: bindingCap,
        });
        expect(boundedDiag.process.telemetry.local.droppedRequests).toBeGreaterThan(0);
      } finally {
        await tightlyBounded.stop();
      }

      // Now restart with headroom: a new segment is created while pre-kill bytes stay untouched.
      const restarted = await startCore({
        dataRoot: team.dataRoot,
        mode: 'server',
        env: {
          OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: '1048576',
          OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: '524288',
        },
      });
      try {
        ok(
          await restarted.call(
            'thread.create',
            { workspaceId: team.workspaceId, name: 'Post-SIGKILL mutation' },
            team.owner.session
          )
        );
      } finally {
        await restarted.stop();
      }

      const postRestartFiles = (await readdir(telemetryDir)).filter((name) =>
        name.endsWith('.jsonl.gz')
      );
      expect(postRestartFiles.length).toBeGreaterThan(afterKillSnapshot.size);
      for (const [name, priorBytes] of afterKillSnapshot) {
        expect(await readFile(join(telemetryDir, name))).toEqual(priorBytes);
      }
      expect(await readFile(outsideSentinel, 'utf8')).toBe('unrelated-sentinel');
    } finally {
      await rm(symlinkHolder, { recursive: true, force: true });
      await rm(outsideSentinel, { force: true });
    }
  });
});
