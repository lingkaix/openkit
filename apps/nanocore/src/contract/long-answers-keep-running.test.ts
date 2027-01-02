// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  type ModelReply,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { openOperator } from '../test-support/stored-credentials.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const BUNDLED_CLI = join(REPO_ROOT, 'skills', 'openkit-ops', 'scripts', 'openkit');

function runProcess(
  command: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly stdin?: string }
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(command, args, { env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', rejectDone);
    child.on('close', (code) => resolveDone({ code, stdout, stderr }));
    if (options.stdin !== undefined) child.stdin.write(options.stdin);
    child.stdin.end();
  });
}

/*
 * A-PRT-110, A-PRT-111, A-PRT-112, A-PRT-25:
 * When a Core-answered submission runs past Core's 50-second bounded wait, Core returns 202
 * Accepted with the live running Turn and truthful continuation text instead of letting the
 * caller's connection time out. The Turn keeps running independently, a repeat never starts a
 * second Turn or model call, and turn.read later shows either the complete answer or the failure.
 */

const ASSISTANT = 'internal-role:assistant';
const EXPECTED_CONTINUES_EXPLANATION =
  'The work continues. The answer, or the reason why there is none, will appear in this conversation.';

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(core, team.administrator.session, provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function openPrivateThread(person: typeof team.owner, name: string): Promise<string> {
  return ok(
    await core.call(
      'thread.create',
      { workspaceId: team.workspaceId, name, visibility: 'private' },
      person.session
    )
  ).id as string;
}

/** Calls one public operation with a 90-second client timeout so Core's 50-second wait decides. */
function patientCall(
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller: Caller,
  requestId: string = randomUUID()
) {
  return core.request(
    `/api/app/operations/${operation}`,
    {
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(90_000),
    },
    caller
  );
}

describe('long Core-answered turns return 202 and keep running', () => {
  it('returns 202 after 50s for administration and assistant submissions while fast calls and busy/replay checks overlap, then settles via turn.read', async () => {
    const held = new Map<string, Promise<ModelReply>>();
    const reached = new Set<string>();
    const registerHold = (marker: string) => {
      let resolve!: (reply: ModelReply) => void;
      held.set(
        marker,
        new Promise((done) => {
          resolve = done;
        })
      );
      return { resolve };
    };
    const adminDeferred = registerHold('LONG-ADMIN-HOLD');
    const cliAdminDeferred = registerHold('LONG-CLI-HOLD');
    const assistantDeferred = registerHold('LONG-ASSISTANT-HOLD');
    const failDeferred = registerHold('LONG-FAIL-HOLD');

    provider.answer = (request) => {
      for (const [marker, answer] of held) {
        if (request.raw.includes(marker)) {
          reached.add(marker);
          return answer;
        }
      }
      return { text: 'Quick answer.' };
    };

    const operator = await openOperator(core, team.administrator);
    const adminToken = operator.authorization!.replace(/^Bearer\s+/u, '');
    const ownerThread = await openPrivateThread(team.owner, 'Long Assistant');
    const memberThread = await openPrivateThread(team.member, 'Long Failure');
    const quickThread = await openPrivateThread(team.administrator, 'Quick Assistant');

    const adminRequestId = randomUUID();
    const cliRequestId = randomUUID();
    const assistantRequestId = randomUUID();
    const failRequestId = randomUUID();

    // Start all four held submissions (including the bundled CLI) at t=0 so they share one 50-second wait window.
    const timed = async <T>(promise: Promise<T>, startedAt: number) => ({
      value: await promise,
      elapsedMs: performance.now() - startedAt,
    });
    const heldStartedAt = performance.now();
    const adminPending = timed(
      patientCall(
        'administration.conversation-submit',
        { input: 'LONG-ADMIN-HOLD: prepare status report.' },
        team.administrator.session,
        adminRequestId
      ),
      heldStartedAt
    );
    const cliPending = timed(
      runProcess(
        process.execPath,
        [BUNDLED_CLI, 'ops', 'call', 'administration.conversation-submit', '--input', '-'],
        {
          env: {
            ...process.env,
            OPENKIT_NANOCORE_URL: core.baseUrl,
            OPENKIT_NANOCORE_TOKEN: adminToken,
          },
          stdin: JSON.stringify({
            input: 'LONG-CLI-HOLD: prepare CLI status report.',
            requestId: cliRequestId,
          }),
        }
      ),
      heldStartedAt
    );
    const assistantPending = timed(
      patientCall(
        'conversation.submit',
        {
          workspaceId: team.workspaceId,
          threadId: ownerThread,
          targetRef: ASSISTANT,
          input: 'LONG-ASSISTANT-HOLD: summarize the workspace.',
        },
        team.owner.session,
        assistantRequestId
      ),
      heldStartedAt
    );
    const failPending = timed(
      patientCall(
        'conversation.submit',
        {
          workspaceId: team.workspaceId,
          threadId: memberThread,
          targetRef: ASSISTANT,
          input: 'LONG-FAIL-HOLD: trigger provider failure after 202.',
        },
        team.member.session,
        failRequestId
      ),
      heldStartedAt
    );

    // Wait until all four held requests have reached the model provider.
    await expect.poll(() => reached.size, { timeout: 20_000 }).toBe(4);

    // Overlap fast calls, closed-port CLI failure, busy-thread refusal, and exact replay with the 50-second wait.
    const closed = createServer();
    await new Promise<void>((resolveListen) => closed.listen(0, '127.0.0.1', resolveListen));
    const closedAddress = closed.address();
    const closedPort = typeof closedAddress === 'object' && closedAddress ? closedAddress.port : 0;
    await new Promise<void>((resolveClose) => closed.close(() => resolveClose()));
    const cliUnreachable = await runProcess(
      process.execPath,
      [BUNDLED_CLI, 'ops', 'call', 'administration.conversation-submit', '--input', '-'],
      {
        env: {
          ...process.env,
          OPENKIT_NANOCORE_URL: `http://127.0.0.1:${closedPort}`,
          OPENKIT_NANOCORE_TOKEN: adminToken,
        },
        stdin: JSON.stringify({ input: 'No Core here.' }),
      }
    );
    expect(cliUnreachable.code, cliUnreachable.stderr).toBe(3);
    expect(JSON.parse(cliUnreachable.stdout)).toMatchObject({
      ok: false,
      error: { code: 'connection_failed' },
    });
    const quickAssistant = await core.call(
      'conversation.submit',
      {
        workspaceId: team.workspaceId,
        threadId: quickThread,
        targetRef: ASSISTANT,
        input: 'Quick question while others wait.',
      },
      team.administrator.session
    );
    expect(quickAssistant.status).toBe(200);
    expect(quickAssistant.body).toMatchObject({
      outcome: 'answered',
      turn: { status: 'completed' },
      item: { type: 'assistant-message', text: 'Quick answer.' },
    });

    const busyReply = await core.call(
      'conversation.submit',
      {
        workspaceId: team.workspaceId,
        threadId: ownerThread,
        targetRef: ASSISTANT,
        input: 'Second message while the first is still running.',
      },
      team.owner.session
    );
    expect(busyReply.status).toBe(409);
    expect(busyReply.body.code).toBe('thread_busy');

    const requestsBeforeReplay = provider.requests.length;
    const replayStartedAt = performance.now();
    const inFlightReplay = timed(
      patientCall(
        'conversation.submit',
        {
          workspaceId: team.workspaceId,
          threadId: ownerThread,
          targetRef: ASSISTANT,
          input: 'LONG-ASSISTANT-HOLD: summarize the workspace.',
        },
        team.owner.session,
        assistantRequestId
      ),
      replayStartedAt
    );

    // All four held submissions and the in-flight replay return 202 Accepted after 50 seconds.
    const [adminTimed, cliTimed, assistantTimed, failTimed, replayTimed] = await Promise.all([
      adminPending,
      cliPending,
      assistantPending,
      failPending,
      inFlightReplay,
    ]);
    for (const settled of [adminTimed, cliTimed, assistantTimed, failTimed, replayTimed]) {
      expect(settled.elapsedMs).toBeGreaterThanOrEqual(45_000);
    }
    const adminReply = adminTimed.value;
    const cliResult = cliTimed.value;
    const assistantReply = assistantTimed.value;
    const failReply = failTimed.value;
    const replayReply = replayTimed.value;

    expect(provider.requests).toHaveLength(requestsBeforeReplay);

    for (const reply of [adminReply, assistantReply, failReply, replayReply]) {
      expect(reply.status, reply.raw).toBe(202);
      expect(reply.body).toMatchObject({
        outcome: 'accepted',
        explanation: EXPECTED_CONTINUES_EXPLANATION,
        turn: { status: 'running' },
        item: { type: 'user-message' },
      });
    }
    expect(replayReply.body.turn.id).toBe(assistantReply.body.turn.id);

    expect(cliResult.code, `${cliResult.stdout}\n${cliResult.stderr}`).toBe(0);
    const cliEnvelope = JSON.parse(cliResult.stdout) as {
      readonly ok: boolean;
      readonly notice?: string;
      readonly data: {
        readonly outcome: string;
        readonly explanation: string;
        readonly receivingWorkspaceId: string;
        readonly receivingThreadId: string;
        readonly turn: { readonly id: string; readonly status: string };
      };
    };
    expect(cliEnvelope).toMatchObject({
      ok: true,
      data: {
        outcome: 'accepted',
        explanation: EXPECTED_CONTINUES_EXPLANATION,
        turn: { status: 'running' },
      },
    });
    const expectedLead =
      'Work continues on NanoCore. Do not send this request again. Read the result with: ';
    expect(cliEnvelope.notice?.startsWith(expectedLead)).toBe(true);
    const printedCommand = cliEnvelope.notice!.slice(expectedLead.length);

    // Settle all four held provider calls after the 202 responses arrived.
    adminDeferred.resolve({ text: 'Long administration answer complete.' });
    cliAdminDeferred.resolve({ text: 'Long CLI administration answer complete.' });
    assistantDeferred.resolve({ text: 'Long assistant answer complete.' });
    failDeferred.resolve({ status: 500, message: 'upstream-secret-9912' });

    // Execute the exact command printed in the CLI notice verbatim, without OPENKIT_NANOCORE_URL in env.
    const binDir = await mkdtemp(join(tmpdir(), 'openkit-cli-notice-'));
    try {
      await symlink(BUNDLED_CLI, join(binDir, 'openkit'));
      const { OPENKIT_NANOCORE_URL: _dropped, ...cleanEnv } = process.env;
      const shellEnv: NodeJS.ProcessEnv = {
        ...cleanEnv,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        OPENKIT_NANOCORE_TOKEN: adminToken,
      };
      let readTurnEnvelope: {
        readonly ok: boolean;
        readonly data: {
          readonly id: string;
          readonly status: string;
          readonly items: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
        };
      } | null = null;
      await expect
        .poll(
          async () => {
            const ran = await runProcess('/bin/sh', ['-c', printedCommand], { env: shellEnv });
            expect(ran.code, `${ran.stdout}\n${ran.stderr}`).toBe(0);
            readTurnEnvelope = JSON.parse(ran.stdout);
            return readTurnEnvelope?.data.status;
          },
          { timeout: 20_000 }
        )
        .toBe('completed');
      expect(readTurnEnvelope).toMatchObject({
        ok: true,
        data: {
          id: cliEnvelope.data.turn.id,
          status: 'completed',
          items: expect.arrayContaining([
            expect.objectContaining({
              type: 'assistant-message',
              text: 'Long CLI administration answer complete.',
            }),
          ]),
        },
      });
      const cliThreadItems = ok(
        await core.call(
          'thread.items',
          {
            workspaceId: cliEnvelope.data.receivingWorkspaceId,
            threadId: cliEnvelope.data.receivingThreadId,
            limit: 100,
          },
          operator
        )
      ).items as Array<{ turnId: string }>;
      expect(new Set(cliThreadItems.map(({ turnId }) => turnId)).size).toBe(1);
    } finally {
      await rm(binDir, { recursive: true, force: true });
    }

    const readTurn = (
      body: {
        receivingWorkspaceId: string;
        receivingThreadId: string;
        turn: { id: string };
      },
      session: Caller
    ) =>
      core
        .call(
          'turn.read',
          {
            workspaceId: body.receivingWorkspaceId,
            threadId: body.receivingThreadId,
            turnId: body.turn.id,
          },
          session
        )
        .then((reply) => ok(reply));

    await expect
      .poll(() => readTurn(adminReply.body, team.administrator.session), { timeout: 20_000 })
      .toMatchObject({
        id: adminReply.body.turn.id,
        status: 'completed',
        items: expect.arrayContaining([
          expect.objectContaining({
            type: 'assistant-message',
            text: 'Long administration answer complete.',
          }),
        ]),
      });

    await expect
      .poll(() => readTurn(assistantReply.body, team.owner.session), { timeout: 20_000 })
      .toMatchObject({
        id: assistantReply.body.turn.id,
        status: 'completed',
        items: expect.arrayContaining([
          expect.objectContaining({
            type: 'assistant-message',
            text: 'Long assistant answer complete.',
          }),
        ]),
      });

    await expect
      .poll(() => readTurn(failReply.body, team.member.session), { timeout: 20_000 })
      .toMatchObject({
        id: failReply.body.turn.id,
        status: 'failed',
        error: { code: expect.any(String), message: expect.any(String) },
      });
    const failedTurn = await readTurn(failReply.body, team.member.session);
    expect(JSON.stringify(failedTurn)).not.toContain('upstream-secret-9912');

    // Exactly one Turn exists in each Thread, and an exact replay after completion returns 200.
    const adminItems = ok(
      await core.call(
        'thread.items',
        {
          workspaceId: adminReply.body.receivingWorkspaceId,
          threadId: adminReply.body.receivingThreadId,
          limit: 100,
        },
        team.administrator.session
      )
    ).items as Array<{ turnId: string }>;
    expect(new Set(adminItems.map(({ turnId }) => turnId)).size).toBe(1);

    const postReplay = await core.call(
      'administration.conversation-submit',
      { input: 'LONG-ADMIN-HOLD: prepare status report.' },
      team.administrator.session,
      adminRequestId
    );
    expect(postReplay.status).toBe(200);
    expect(postReplay.body).toMatchObject({
      outcome: 'answered',
      turn: { id: adminReply.body.turn.id, status: 'completed' },
      item: { type: 'assistant-message', text: 'Long administration answer complete.' },
    });
    expect(provider.requests).toHaveLength(requestsBeforeReplay);
  }, 120_000);
});
