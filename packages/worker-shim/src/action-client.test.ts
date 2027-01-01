// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerHttp2Stream } from 'node:http2';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { selectActionClient } from './action-client.js';
import { openEphemeralSandboxIntegration } from './test-support/ephemeral-integration.js';

async function cli(root: string, command: string, input: unknown) {
  const child = spawn(process.execPath, [join(root, 'scripts/actions.mjs'), command], {
    env: {},
    timeout: 5000,
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stdin.end(JSON.stringify(input));
  const [code] = await once(child, 'close');
  return { code, ...JSON.parse(output) };
}

// ACTION-REGISTRY-DESIGN-V2-1219 §§6–7. Run the packaged client against the real Turn barrier.
it('relays only the selected Action Skill through one Turn and cuts an outstanding reply', async () => {
  const root = await mkdtemp(join(tmpdir(), 'action-turn-'));
  const installed = join(root, 'openkit-actions');
  const saved = join(root, 'saved');
  const launch = 'launch_00000000-0000-7e21-a5ac-a39ca3d5f979';
  const tokens = {
    capabilityToken: 'test-cap',
    controlToken: 'test-ctrl',
    inferenceToken: 'test-inf',
  };
  const entries: unknown[] = [];
  let approval: { requestId: string; nextStep: string } | undefined;
  let login:
    | { status: 'login-required'; outcome: 'failed' | 'unknown'; renewer: string | null }
    | undefined;
  let foreignReply = false;
  const pending = Promise.withResolvers<void>();
  const bridge = createServer();
  bridge.on('stream', (stream: ServerHttp2Stream, headers) => {
    let body = '';
    stream.on('error', () => undefined);
    stream.on('data', (chunk) => {
      body += chunk;
    });
    stream.on('end', () => {
      const rpc = JSON.parse(body);
      entries.push({
        path: headers[':path'],
        bound: headers.authorization === `Bearer ${tokens.capabilityToken}`,
        method: rpc.method,
        params: rpc.params,
      });
      if (login) {
        stream.respond({ ':status': 200 });
        stream.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: foreignReply ? 'foreign' : rpc.id,
            result: {
              isError: true,
              structuredContent: login,
              content: [{ type: 'text', text: JSON.stringify(login) }],
            },
          })
        );
        return;
      }
      if (approval) {
        stream.respond({ ':status': 200 });
        const reply = Buffer.from(
          JSON.stringify({
            jsonrpc: '2.0',
            id: foreignReply ? 'foreign' : rpc.id,
            result: {
              isError: true,
              structuredContent: { status: 'pending-approval', ...approval },
            },
          })
        );
        if (approval.requestId === 'ap_corrupt') reply[reply.indexOf(approval.requestId)] = 0xff;
        stream.end(reply);
        return;
      }
      if (rpc.params.name === 'action_call') {
        pending.resolve();
        return;
      }
      stream.respond({ ':status': 200 });
      stream.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.params.arguments.query === 'wrong-id' ? 'foreign' : rpc.id,
          result: {
            structuredContent:
              rpc.params.arguments.query === 'echo'
                ? { value: tokens.capabilityToken }
                : { items: [] },
          },
        })
      );
    });
  });
  const { integration, integrationTarget } = await openEphemeralSandboxIntegration();
  const socket = connect(Number(integrationTarget.port), integrationTarget.hostname);
  bridge.emit('connection', socket);
  try {
    await integration.ready;
    await cp(
      fileURLToPath(new URL('../../../skills/openkit-actions', import.meta.url)),
      installed,
      { recursive: true }
    );
    await cp(installed, saved, { recursive: true });
    integration.registerSessionLoopback(launch, {
      capabilityCredential: 'C'.repeat(43),
      inferenceCredential: 'I'.repeat(43),
    });
    const skills = [{ id: 'openkit-actions', materialization: { targetPath: installed } }];
    const servers = [{ id: 'openkit-generative' }];
    const signal = new AbortController().signal;
    expect(selectActionClient(skills, undefined, signal)).toBeUndefined();
    expect(selectActionClient(skills, [{ id: 'unrelated' }], signal)).toBeUndefined();
    await integration.bindTurnRouteTokens(
      launch,
      tokens,
      undefined,
      selectActionClient(skills, servers, signal)
    );
    const query = { query: 'feedback' };
    expect(await cli(installed, 'list', query)).toEqual({
      code: 0,
      outcome: 'success',
      result: { items: [] },
    });
    expect(await cli(saved, 'list', query)).toEqual({ code: 1, outcome: 'unavailable' });
    expect(await cli(installed, 'list', { ...query, workspaceId: 'foreign' })).toEqual({
      code: 1,
      outcome: 'unavailable',
    });
    expect(await cli(installed, 'list', { ...query, url: 'elsewhere' })).toEqual({
      code: 1,
      outcome: 'unavailable',
    });
    expect(await cli(installed, 'control', {})).toEqual({ code: 1, outcome: 'unavailable' });
    expect(entries).toEqual([
      {
        path: '/capabilities/mcp/openkit-generative',
        bound: true,
        method: 'tools/call',
        params: { name: 'action_search', arguments: query },
      },
    ]);
    const pin = {
      key: { origin: 'app', appId: 'form', actionId: 'submit_feedback' },
      version: `sha256:${'a'.repeat(64)}`,
      bindingRevision: 1,
    };
    const call = cli(installed, 'call', { ...pin, arguments: { text: 'example' } });
    await Promise.race([
      pending.promise,
      call.then(() => {
        throw new Error('Call did not reach the relay.');
      }),
    ]);
    await integration.drainTurn(launch, 0);
    expect(await call).toEqual({ code: 1, outcome: 'unknown' });
    await integration.clearTurnRouteTokens(launch);
    await integration.bindTurnRouteTokens(
      launch,
      tokens,
      undefined,
      selectActionClient([], servers, signal)
    );
    expect(await cli(installed, 'list', query)).toEqual({ code: 1, outcome: 'unavailable' });
    expect(entries).toHaveLength(2);
    await integration.clearTurnRouteTokens(launch);
    const next = new AbortController();
    await integration.bindTurnRouteTokens(
      launch,
      tokens,
      undefined,
      selectActionClient(skills, servers, next.signal)
    );
    expect((await cli(installed, 'describe', pin)).outcome).toBe('success');
    const readArgs = { ...pin, arguments: { page: 1 } };
    expect((await cli(installed, 'read', readArgs)).outcome).toBe('success');
    expect(entries.slice(2)).toMatchObject([
      { params: { name: 'action_describe', arguments: pin } },
      { params: { name: 'action_read', arguments: readArgs } },
    ]);
    for (const query of ['echo', 'wrong-id']) {
      expect(await cli(installed, 'list', { query })).toEqual({ code: 1, outcome: 'unknown' });
    }
    next.abort();
    await integration.clearTurnRouteTokens(launch);
    expect(await cli(installed, 'list', query)).toEqual({ code: 1, outcome: 'unavailable' });
    expect(entries).toHaveLength(6);
    await integration.bindTurnRouteTokens(
      launch,
      tokens,
      undefined,
      selectActionClient(skills, servers, signal)
    );
    for (const [command, nextStep] of [
      ['read', 'This request ends when this Turn ends.'],
      ['call', 'The outcome arrives as input of a later Turn.'],
    ] as const) {
      approval = { requestId: `ap_${command}`, nextStep };
      const before = entries.length;
      expect(await cli(installed, command, readArgs)).toEqual({
        code: 1,
        outcome: 'pending-approval',
        ...approval,
      });
      expect(entries.slice(before)).toMatchObject([
        { params: { name: `action_${command}`, arguments: readArgs } },
      ]);
    }
    const unknown = { code: 1, outcome: 'unknown' };
    expect(await cli(installed, 'list', query)).toEqual(unknown);
    expect(await cli(installed, 'describe', pin)).toEqual(unknown);
    approval = { requestId: 'ap_bad', nextStep: '' };
    expect(await cli(installed, 'call', readArgs)).toEqual(unknown);
    approval = { requestId: 'ap_not_public', nextStep: tokens.controlToken };
    expect(await cli(installed, 'read', readArgs)).toEqual(unknown);
    approval = { requestId: 'ap_corrupt', nextStep: 'This request ends when this Turn ends.' };
    const before = entries.length;
    expect(await cli(installed, 'read', readArgs)).toEqual(unknown);
    expect(entries).toHaveLength(before + 1);
    approval = { requestId: 'ap_other', nextStep: 'Do not retry.' };
    foreignReply = true;
    expect(await cli(installed, 'call', readArgs)).toEqual(unknown);

    // Only the correlated Tool error may carry login guidance to this Skill.
    approval = undefined;
    login = { status: 'login-required', outcome: 'failed', renewer: null };
    expect(await cli(installed, 'read', readArgs)).toEqual(unknown);
    foreignReply = false;
    expect(await cli(installed, 'describe', pin)).toEqual(unknown);
    const firstStop = entries.length;
    expect(await cli(installed, 'read', readArgs)).toEqual({ code: 1, ...login });
    login = { status: 'login-required', outcome: 'unknown', renewer: 'Casey' };
    expect(await cli(installed, 'call', readArgs)).toEqual({ code: 1, ...login });
    expect(entries.slice(firstStop)).toMatchObject([
      { params: { name: 'action_read', arguments: readArgs } },
      { params: { name: 'action_call', arguments: readArgs } },
    ]);
    expect(await cli(installed, 'read', readArgs)).toEqual(unknown);
    await integration.clearTurnRouteTokens(launch);
  } finally {
    await integration.close();
    socket.destroy();
    bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});
