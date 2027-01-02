// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterAll, expect, it, onTestFinished } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { localMcp, workspaceMcpSetup } from '../test-support/mcp-action-fixture.js';
import { createMcpHttpStub } from '../test-support/mcp-http-stub.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';

afterAll(disposeCores);

it('A-PRT-103/106: an old MCP receipt needs the original Gate and both input pins, and damaged proof never resends', async () => {
  const received: string[] = [];
  const stub = await createMcpHttpStub({
    toolNames: ['write_note'],
    onCall: (message) => received.push(message),
  });
  onTestFinished(() => stub.close());
  const local = localMcp(stub);
  const team = await seedTeam();
  const { dataRoot } = team;
  await placeVaultKey(dataRoot);
  const setupWorkspaceMcpServer = workspaceMcpSetup(team);
  const { workspaceId, member, administrator } = team;
  let core = await startCore({ dataRoot, mode: 'server', env: local.env });
  try {
    const operator = await openOperator(core, administrator);
    await setupWorkspaceMcpServer(core, operator, {
      mcpId: 'notes',
      endpoint: local.endpoint(stub),
      allowedTools: ['write_note'],
      personTools: [{ name: 'write_note', effect: 'write' }],
    });
    const { key, version, bindingRevision } = ok(
      await core.call('action.search', { workspaceId, query: '', limit: 100 }, member.session)
    ).items.find((item: { key: { toolName?: string } }) => item.key.toolName === 'write_note');
    const issue = async (message: string) => {
      const requestId = randomUUID();
      const input = {
        workspaceId,
        key,
        version,
        bindingRevision,
        arguments: { message },
        requestId,
      };
      const response = await core.call('action.call', input, member.session, requestId);
      expect(response.body.code).toBe('approval_required');
      const details = response.body.details;
      ok(
        await core.call(
          'approval.respond',
          { workspaceId, ...details, decision: 'granted' },
          member.session
        )
      );
      const result = ok(await core.call('action.call', input, member.session, requestId));
      return { input, approvalId: details.approvalRequestId, result };
    };
    const legacy = await issue('legacy');
    const withoutGate = await issue('without-gate');
    const damaged = await issue('damaged');
    const missing = await issue('missing');
    expect(received).toEqual(['legacy', 'without-gate', 'damaged', 'missing']);
    await core.stop();
    const db = new Database(
      workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, 1),
      { fileMustExist: true }
    );
    try {
      // Reproduce the pre-R2 shape on current rows. The older Gate lacked a decision digest and binding.
      const dropPins =
        db.prepare(`UPDATE capability_calls SET extensions_json=json_remove(extensions_json,
        '$."openkit.action/receipt".targetKey.version', '$."openkit.action/receipt".targetKey.bindingRevision')
        WHERE operation='action.call' AND request_id=?`);
      expect(dropPins.run(legacy.input.requestId).changes).toBe(1);
      expect(
        db
          .prepare(
            `UPDATE pending_requests SET catalog_revision=NULL,governed_intent_json=json_remove(governed_intent_json,'$.binding') WHERE request_id=?`
          )
          .run(legacy.approvalId).changes
      ).toBe(1);
      // An unpinned legacy receipt without its original Gate cannot prove input equality.
      expect(dropPins.run(withoutGate.input.requestId).changes).toBe(1);
      expect(
        db.prepare(`DELETE FROM pending_requests WHERE request_id=?`).run(withoutGate.approvalId) // write-time-exception: remove the Gate row to simulate an unpinned legacy receipt without its original Gate
      ).toHaveProperty('changes', 1);
      // The same lost pins alongside a current binding are damage, not legacy evidence.
      expect(dropPins.run(damaged.input.requestId).changes).toBe(1);
      expect(
        db
          .prepare(
            `UPDATE capability_calls SET extensions_json=json_remove(extensions_json,'$."openkit.action/receipt".result') WHERE operation='action.call' AND request_id=?`
          )
          .run(missing.input.requestId).changes
      ).toBe(1);
    } finally {
      db.close();
    }
    core = await startCore({ dataRoot, mode: 'server', env: local.env });
    const repeat = (input: typeof legacy.input) =>
      core.call('action.call', input, member.session, input.requestId);
    expect(ok(await repeat(legacy.input))).toEqual(legacy.result);
    for (const changed of [
      { bindingRevision: bindingRevision + 1 },
      { version: 'sha256:' + 'a'.repeat(64) },
      { arguments: { message: 'changed' } },
    ]) {
      expect((await repeat({ ...legacy.input, ...changed })).body.code).toBe(
        'idempotency_key_conflict'
      );
    }
    expect((await repeat(withoutGate.input)).body.code).toBe('idempotency_key_conflict');
    for (const { input } of [damaged, missing]) {
      expect((await repeat(input)).body.code).toBe('recovery_required');
      expect((await repeat({ ...input, arguments: { message: 'changed' } })).body.code).toBe(
        'recovery_required'
      );
    }
    expect(received).toEqual(['legacy', 'without-gate', 'damaged', 'missing']);
  } finally {
    await core.stop();
  }
}, 120_000);
