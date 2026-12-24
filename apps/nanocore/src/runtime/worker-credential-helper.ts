import { isDeepStrictEqual } from 'node:util';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  WORKER_CREDENTIAL_HELPER_BODY_MAX_BYTES,
  type WorkerCredentialHelperCommand,
  WorkerCredentialHelperCommandSchema,
  type WorkerCredentialHelperReply,
  WorkerLineageSchema,
} from '@openkit/worker-protocol';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { CoreApp } from '../composition/core-module.js';
import { type AbsoluteMonotonicDeadline, hasRemainingTime } from '../storage/core-write-time.js';
import type { WorkerControlGateway } from './worker-control-gateway.js';

const REFUSED = {
  code: 'credential_helper_unavailable',
  message: 'Credential unavailable.',
} as const;

const RequestSchema = z.strictObject({
  lineage: WorkerLineageSchema,
  declarationId: z.string().min(1),
  request: WorkerCredentialHelperCommandSchema,
});

/** The run that this process works on for one Turn, as a credential program in its Sandbox needs it. */
export interface WorkerHelperRun {
  readonly snapshotId: string;
  /** The original time limit of the Turn. No credential goes out after it. */
  readonly deadline: AbsoluteMonotonicDeadline;
  /**
   * Answers one request with the current version of its secret.
   *
   * @param requireRun Fails when the run ended. The answer is recorded only after it.
   */
  readonly useCredentialHelper: (
    declarationId: string,
    command: WorkerCredentialHelperCommand,
    requireRun: () => Promise<void>
  ) => Promise<WorkerCredentialHelperReply>;
}

/**
 * Answers the credential programs in the Sandbox of a running Worker: those of Git, Docker, AWS,
 * Kubernetes and Google, and its SSH agent.
 *
 * Each request is decided anew, so a withdrawn grant ends the next one. The program learns nothing from
 * a refusal: it is the same answer for every reason.
 */
export function createWorkerCredentialHelper({
  gateway,
  runOf: findRun,
}: {
  readonly gateway: Pick<WorkerControlGateway, 'authenticatePackageToken'>;
  /** The run that this process works on for one Turn. */
  readonly runOf: (turnId: string) => WorkerHelperRun | null;
}): { readonly mountRoutes: (app: CoreApp) => void } {
  /**
   * Proves that the run of this place asks, and that it has time left. The token and the place decide:
   * the Host names the Sandbox only on the requests of the Harness and of a login.
   */
  async function runOf(c: Context, lineage: z.output<typeof WorkerLineageSchema>) {
    const environment = await gateway.authenticatePackageToken(
      c.req.header('authorization') ?? null
    );
    const run = findRun(environment.scope.turnId);
    if (run?.snapshotId !== environment.snapshotId)
      throw new Error('A Worker asked for a credential outside its run.');
    const { workspaceId, threadId, turnId, launchId } = environment.scope;
    const { requestId: _requestId, ...place } = lineage;
    if (
      !isDeepStrictEqual(place, {
        ...{ workspaceId, threadId, turnId, launchId },
        packageSnapshotId: environment.snapshotId,
      })
    )
      throw new Error('A credential program names another Turn than its own.');
    if (!hasRemainingTime(run.deadline))
      throw new Error('The Turn of a credential program has no time left.');
    return run;
  }

  return {
    mountRoutes(app) {
      const refuse = (c: Context) => c.json(REFUSED, 403);
      app.post(
        '/worker-control/credential-helper',
        bodyLimit({ maxSize: WORKER_CREDENTIAL_HELPER_BODY_MAX_BYTES, onError: refuse }),
        async (c) => {
          c.header('cache-control', 'no-store');
          const parsed = RequestSchema.safeParse(await c.req.json().catch(() => null));
          if (!parsed.success) return refuse(c);
          const { lineage, declarationId, request } = parsed.data;
          try {
            const run = await runOf(c, lineage);
            const reply = await run.useCredentialHelper(declarationId, request, async () => {
              await runOf(c, lineage);
            });
            return c.json(reply);
          } catch (error) {
            const { protocol, operation } = request;
            logRedactedErrorCause('worker.credential_helper.refused', error, {
              protocol,
              operation,
            });
            return refuse(c);
          }
        }
      );
    },
  };
}
