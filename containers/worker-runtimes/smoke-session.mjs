import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http2';
import { connect } from 'node:net';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const credential = () => randomBytes(32).toString('base64url');

/** Drive a synthetic batch through the same live Harness wire commands as NanoCore. */
export function createSmokeSession(
  harness,
  runtime,
  { launchId, threadId, workspaceId, turnId },
  openAllowanceMs
) {
  const selector = { launchId, harnessHandleId: `binding-${runtime}` };
  const leaseId = `image-smoke-${runtime}-${turnId}`;
  const submissionId = digest(leaseId);
  const turnInput = `Reply OK.\n\nConfirm receipt.\n\nOpenKit submission ${submissionId}`;
  let sequence = 0;
  const send = (operation, body) =>
    harness.handle({
      schemaVersion: 2,
      harnessInstanceId: `image-smoke-${runtime}`,
      operationId: digest(`${runtime}:${sequence}`),
      sequence: sequence++,
      operation,
      body,
    });
  const inspect = () => send('session.inspect', selector);
  return {
    turnInput,
    open: () =>
      send('session.open', {
        ...selector,
        openAllowanceMs,
        adapterId: runtime,
        bindingCompatibilityKey: 'a'.repeat(64),
        capabilityLoopbackCredential: credential(),
        inferenceLoopbackCredential: credential(),
        effectiveSetupGeneration: 1,
        resume: null,
        threadId,
        workspaceId,
      }),
    inspect,
    async runTurn(packageSnapshotId, records, finalStatus) {
      const root = `/openkit/sessions/${launchId}`;
      const deadline = Date.now() + 60_000;
      const started = await send('turn.start', {
        ...selector,
        aepRef: `${root}/config/package.json`,
        capabilityToken: credential(),
        contextPackageId: `ctxpkg_${turnId}`,
        contextRef: `${root}/context`,
        deadline: new Date(deadline).toISOString(),
        inferenceToken: credential(),
        leaseId,
        packageSnapshotId,
        threadId,
        turnId,
        turnSequence: 0,
        workerControlToken: credential(),
        workspaceId,
      });
      assert.equal(started.disposition, 'succeeded', `${runtime} smoke Turn start`);
      // Like Core, acknowledge the final status before asking the runtime to prove its handle.
      // Inspecting the first Pi Turn while it writes the conversation can stop the active host.
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${runtime} smoke Turn timeout`)),
          deadline - Date.now()
        );
      });
      try {
        const report = await Promise.race([finalStatus, timeout]);
        assert.ok(
          report.operation === 'final_status' &&
            report.lineage.launchId === launchId &&
            report.lineage.workspaceId === workspaceId &&
            report.lineage.threadId === threadId &&
            report.lineage.turnId === turnId &&
            report.lineage.packageSnapshotId === packageSnapshotId,
          `${runtime} smoke Turn final status lineage`
        );
        assert.equal(report.body.status, 'completed', `${runtime} smoke Turn final status`);
        const result = await Promise.race([inspect(), timeout]);
        assert.equal(result.disposition, 'succeeded', `${runtime} smoke Turn inspection`);
        assert.equal(result.body.state, 'open', `${runtime} smoke Turn idle`);
        assert.equal(result.body.cleanupState, 'clean', `${runtime} smoke Turn cleanup`);
        assert.ok(Date.now() < deadline, `${runtime} smoke Turn timeout`);
      } finally {
        clearTimeout(timer);
      }
      assert.ok(
        records.some(
          ({ lineage, event }) =>
            lineage.turnId === turnId &&
            event.type === 'input.consumed' &&
            event.data.submissionId === submissionId &&
            event.data.inputDigest === digest(turnInput)
        ),
        `${runtime} smoke requires a matching input.consumed`
      );
    },
    close: () => send('session.close', selector),
  };
}

/** Stand in for Core and the model, downstream of the real Integration input observer. */
export function connectSmokeBridge(target) {
  const records = [];
  const finalStatus = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.url.startsWith('/worker-control/')) {
      if (request.url === '/worker-control/events/append') {
        const { record } = JSON.parse(Buffer.concat(chunks));
        if (record.event.type === 'input.consumed') records.push(record);
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      const reply = JSON.stringify({ schemaVersion: 2, accepted: true, diagnostics: [] });
      if (request.method === 'POST' && request.url === '/worker-control/final-status') {
        const report = JSON.parse(Buffer.concat(chunks));
        response.end(reply, () => finalStatus.resolve(report));
      } else {
        response.end(reply);
      }
      return;
    }
    if (request.url === '/inference/v1/responses') {
      const item = {
        id: 'msg_smoke',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'OK', annotations: [] }],
      };
      const reply = { id: 'resp_smoke', status: 'completed', output: [item] };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of [
        { type: 'response.created', response: { id: reply.id, status: 'in_progress', output: [] } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: reply },
      ])
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
      return;
    }
    if (request.url === '/inference/v1/chat/completions') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = {
        id: 'chatcmpl-smoke',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'reasoning',
      };
      for (const choice of [
        { index: 0, delta: { role: 'assistant', content: 'OK' } },
        { index: 0, delta: {}, finish_reason: 'stop' },
      ])
        response.write(`data: ${JSON.stringify({ ...base, choices: [choice] })}\n\n`);
      response.end('data: [DONE]\n\n');
      return;
    }
    response.writeHead(404).end();
  });
  const { port, hostname } = new URL(`http://${target}`);
  const socket = connect(Number(port), hostname);
  server.emit('connection', socket);
  return { records, finalStatus: finalStatus.promise, close: () => socket.destroy() };
}
