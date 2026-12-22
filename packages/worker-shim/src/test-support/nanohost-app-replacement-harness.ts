/** Runs the real resident Harness on test-owned sockets for the NanoHost regression. */
import { runWorkerHarness } from '../harness.js';
import { redirectSandboxIntegrationListeners } from './ephemeral-integration.js';

const listeners = redirectSandboxIntegrationListeners(({ integrationTarget, nativeTarget }) => {
  process.stdout.write(
    `${JSON.stringify({
      integrationPort: Number(integrationTarget.port),
      nativePort: Number(nativeTarget.port),
    })}\n`
  );
});
try {
  await runWorkerHarness({
    report: {
      contract: 'openkit-worker-v2',
      adapters: [
        { kind: 'codex', nativeVersion: '0.169.0', features: ['turn.steer'] },
        { kind: 'opencode', nativeVersion: '2.3.0', features: [] },
        { kind: 'pi', nativeVersion: '1.5.2', features: ['turn.steer'] },
      ],
    },
  });
} finally {
  listeners.restore();
}
