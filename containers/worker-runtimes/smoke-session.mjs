import { createHash, randomBytes } from 'node:crypto';

/** Drive the image's no-Turn session through the same live Harness wire commands as NanoCore. */
export function createSmokeSession(
  harness,
  runtime,
  { launchId, threadId, workspaceId },
  openAllowanceMs
) {
  const selector = { launchId, harnessHandleId: `binding-${runtime}` };
  let sequence = 0;
  const send = (operation, body) =>
    harness.handle({
      schemaVersion: 2,
      harnessInstanceId: `image-smoke-${runtime}`,
      operationId: createHash('sha256').update(`${runtime}:${sequence}`).digest('hex'),
      sequence: sequence++,
      operation,
      body,
    });
  return {
    open: () =>
      send('session.open', {
        ...selector,
        openAllowanceMs,
        adapterId: runtime,
        bindingCompatibilityKey: 'a'.repeat(64),
        capabilityLoopbackCredential: randomBytes(32).toString('base64url'),
        inferenceLoopbackCredential: randomBytes(32).toString('base64url'),
        effectiveSetupGeneration: 1,
        resume: null,
        threadId,
        workspaceId,
      }),
    inspect: () => send('session.inspect', selector),
    close: () => send('session.close', selector),
  };
}
