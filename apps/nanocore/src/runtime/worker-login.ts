import { isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { PolicyDecision } from '@openkit/policy-kernel';
import { responsibleUserIdForActor } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreApp, CoreServices } from '../composition/core-module.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { type GoalTaskScope, goalTaskOperations } from '../goals/goal-task-operations.js';
import {
  evaluateGoalTaskEnvelopeEffect,
  workspaceContainerResource,
} from '../goals/goal-task-plan.js';
import { OperationError } from '../operation-error.js';
import {
  currentWorkerLineageWorkspaceAuthority,
  type SchedulerAdmissionAuthorityRecord,
  selectorForSchedulerAdmission,
  turnDecisionSubject,
} from '../policy/worker-lineage-authorizer.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { type AbsoluteMonotonicDeadline, hasRemainingTime } from '../storage/core-write-time.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import type { WorkerHolderPlace } from '../vault/program-place.js';
import { claimVaultValue, recordVaultUseDeliveredOffMain } from '../vault/vault-claim.js';
import { HarnessLoginObservationsSchema } from '../vault/vault-native-codecs.js';
import {
  findVaultReferenceOffMain,
  getVaultGrantOffMain,
  getVaultUseRecordOffMain,
  hasOpenStopRequestForLaunchOffMain,
  listVaultSharesOffMain,
  observeVaultLoginOffMain,
} from '../vault/vault-storage.js';
import { isTargetIssuedEffectAuthority } from '../workspace/workspace-import-authority.js';
import type { WorkerControlGateway } from './worker-control-gateway.js';
import type { WorkerToolPorts } from './worker-tools.js';

const REQUEST_BYTES = 16 * 1024;
const ACCESS_TOKEN_BYTES = 64 * 1024;
const REFUSED = {
  code: 'worker_login_unavailable',
  message: 'This Worker cannot use a login now.',
} as const;
const UNKNOWN_CODE = 'worker_login_outcome_unknown';
/** What a Worker does after an unknown record. Only the receipt answers a repeated request the same. */
const UNKNOWN = {
  complete: {
    code: UNKNOWN_CODE,
    message: 'It is not known whether the delivery was recorded. Send the same request again.',
  },
  observe: {
    code: UNKNOWN_CODE,
    message:
      'It is not known whether the report was recorded. Do not send it again: a newer report can exist. Read the usage again and report that.',
  },
} as const;

const runFields = {
  workspaceId: z.string(),
  threadId: z.string(),
  turnId: z.string(),
  launchId: z.string(),
  packageSnapshotId: z.string(),
  harnessHandleId: z.string(),
  leaseId: z.string(),
  turnSequence: z.number(),
};
const deliveryFields = { receiptId: z.string(), materialGeneration: z.number() };
const RequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('acquire'),
    reason: z.enum(['activate', 'refresh']),
    ...runFields,
  }),
  z.strictObject({ kind: z.literal('complete'), ...deliveryFields, ...runFields }),
  z.strictObject({
    kind: z.literal('observe'),
    ...deliveryFields,
    observation: HarnessLoginObservationsSchema.pick({ state: true, windows: true, source: true }),
    ...runFields,
  }),
]);
type LoginRequest = z.output<typeof RequestSchema>;

/** The part of a stored Codex login that a Worker can get. Its refresh token never leaves Core. */
const MaterialSchema = z.object({
  tokens: z.object({
    access_token: z
      .string()
      .min(1)
      .refine((value) => Buffer.byteLength(value) <= ACCESS_TOKEN_BYTES && !value.includes('\0')),
    account_id: z.string().min(1).max(256),
  }),
});

/** The run that this process works on for one Turn. */
export interface WorkerLoginRun {
  readonly attemptId: string;
  readonly snapshotId: string;
  readonly launchId: string;
  readonly harnessHandleId: string;
  readonly turnSequence: number;
  /** The original time limit of the Turn. No login goes out after it. */
  readonly deadline: AbsoluteMonotonicDeadline;
  /** Durable Worker Sandbox identity recorded on each claimed login use. */
  readonly holderPlace?: WorkerHolderPlace | undefined;
  /** Adds a credential to those that may not appear in anything that the run leaves behind. */
  readonly keepSecret: (secret: string) => void;
}

export interface WorkerLoginPorts {
  readonly gateway: Pick<WorkerControlGateway, 'authenticatePackageToken'>;
  readonly readWorkerAdmission: WorkerToolPorts['readWorkerAdmission'];
  /** Whether the Host sent this request for the Sandbox in which this package runs. */
  readonly isFromSandboxOf: (snapshotId: string, integrationBinding: string | undefined) => boolean;
  readonly runOf: (turnId: string) => WorkerLoginRun | null;
}

/** The one login that a package declares, or null when its Worker uses the gateway of Core. */
function loginOf(environment: AgentEnvironmentPackage) {
  if (environment.llm.mode !== 'harness') return null;
  const declared = environment.credentials.declarations.filter(
    (entry) => entry.visibility === 'runtime-token' && entry.consumer === 'codex-login'
  );
  const [declaration] = declared;
  const grant = environment.vault.grants.find(({ id }) => id === declaration?.vaultGrantId);
  if (!declaration || declared.length !== 1 || !grant)
    throw new Error('A package with a harness login needs exactly one login and its grant.');
  return {
    grantId: grant.id,
    referenceId: grant.vaultRefId,
    declarationId: declaration.id,
  };
}
type DeclaredLogin = NonNullable<ReturnType<typeof loginOf>>;

/** Process-local pinned login version fixed at Worker start (`planWorkerLogin`) for one snapshot. */
const plannedLoginVersions = new Map<
  string,
  { readonly grantId: string; readonly version: number; readonly ownerId: string }
>();
const plannedLoginKey = (dataRoot: string, snapshotId: string) => `${dataRoot}\0${snapshotId}`;

/** The grant of the Workspace and the login of its owner, when this Worker may have them now. */
async function requireCurrent(
  dataRoot: string,
  { agent, scope: { workspaceId, launchId, triggerActor } }: AgentEnvironmentPackage,
  { grantId, referenceId }: DeclaredLogin
) {
  const grant = await getVaultGrantOffMain(
    dataRoot,
    { ownerScope: 'workspace', workspaceId },
    grantId
  );
  const reference = grant && (await findVaultReferenceOffMain(dataRoot, referenceId));
  const isNamedOr = (target: string | null, value: string) => target === null || target === value;
  if (
    !grant ||
    !reference?.userId ||
    !reference.login ||
    grant.vaultReferenceId !== referenceId ||
    grant.workspaceId !== workspaceId ||
    grant.issuance !== 'target' ||
    !isTargetIssuedEffectAuthority(grant.grantId) ||
    (grant.approvalId !== null &&
      (!isTargetIssuedEffectAuthority(grant.approvalId) || grant.policyDecisionId === null)) ||
    grant.status !== 'active' ||
    (grant.expiresAt !== null && !(Date.parse(grant.expiresAt) > Date.now())) ||
    !grant.allowedInjectionPaths.includes('runtime-token') ||
    !isNamedOr(grant.targetAgentId, agent.agentId) ||
    !isNamedOr(grant.targetLaunchId, launchId) ||
    grant.targetCapabilityId !== null ||
    reference.ownerScope !== 'user' ||
    reference.status !== 'active' ||
    reference.secretKind !== 'codex-auth-json' ||
    reference.login.provider !== 'codex' ||
    reference.login.quarantined ||
    !grant.shareId ||
    !(await listVaultSharesOffMain(dataRoot, reference.userId, workspaceId)).some(
      (share) =>
        share.shareId === grant.shareId &&
        share.referenceId === referenceId &&
        share.status === 'active' &&
        (share.audience === 'workspace' || responsibleUserIdForActor(triggerActor) === share.userId)
    )
  )
    throw new Error('The login of a Worker or its grant is not current.');
  return {
    grant,
    reference,
    login: reference.login,
    ownerId: reference.userId,
    version: reference.currentVersion,
  };
}

/** Reads the Goal Task scope for one login package, or null for a non-Goal Worker. */
async function readLoginGoalScope(
  dataRoot: string,
  { scope: { workspaceId, threadId, turnId } }: AgentEnvironmentPackage
): Promise<GoalTaskScope | null> {
  return getCoreStorageClient(dataRoot).read(
    await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
    goalTaskOperations.ops.scope,
    { workspaceId, threadId, turnId, caller: CORE_CALLER }
  );
}

/** Evaluates Goal Task `vault.use` envelope authority inside an active authority snapshot. */
function assertGoalLoginAllowedInSnapshot(
  goal: GoalTaskScope,
  environment: AgentEnvironmentPackage,
  admission: Pick<CoreServices['admission'], 'dataRoot'>,
  runtimeConfig: Pick<RuntimeConfigManager, 'current'> | undefined,
  record: SchedulerAdmissionAuthorityRecord,
  humanKernel: PolicyDecision
): void {
  if (!runtimeConfig) {
    throw new OperationError(REFUSED.code, REFUSED.message, 403);
  }
  const decisionSubject = turnDecisionSubject(admission, record, environment.agent.agentId, {
    goalTask: true,
    isAgentCurrent: (id) =>
      runtimeConfig.current().agentManifests.some((manifest) => manifest.id === id),
  });
  if (!decisionSubject) {
    throw new OperationError(REFUSED.code, REFUSED.message, 403);
  }
  const access = evaluateGoalTaskEnvelopeEffect(goal, {
    subject: decisionSubject.subject,
    operation: 'vault.use',
    resource: workspaceContainerResource(environment.scope.workspaceId),
    humanKernel,
  });
  if (access.kernel.effect !== 'allow' || !goal.domain || goal.ended !== null) {
    throw new OperationError(REFUSED.code, REFUSED.message, 403);
  }
}

/**
 * Fixes the version of the login that a Worker gets when it starts. A package without a login of its
 * own needs nothing.
 */
export async function planWorkerLogin(
  dataRoot: string,
  environment: AgentEnvironmentPackage,
  authority?: {
    readonly admission: Pick<CoreServices['admission'], 'dataRoot'>;
    readonly runtimeConfig: Pick<RuntimeConfigManager, 'current'>;
    readonly record: SchedulerAdmissionAuthorityRecord;
  }
): Promise<void> {
  const declared = loginOf(environment);
  if (!declared) return;
  const goal = await readLoginGoalScope(dataRoot, environment);
  if (goal) {
    if (!authority) throw new OperationError(REFUSED.code, REFUSED.message, 403);
    await withWorkerWorkspaceMembership(
      authority.admission,
      selectorForSchedulerAdmission(authority.record),
      () => {
        let humanKernel: PolicyDecision | undefined;
        const allowed = currentWorkerLineageWorkspaceAuthority(
          authority.admission,
          authority.record,
          environment.scope.triggerActor,
          'vault.use',
          true,
          {
            onEvaluation: ({ decision }) => {
              humanKernel = decision;
            },
          }
        );
        if (!allowed || !humanKernel) {
          throw new OperationError(REFUSED.code, REFUSED.message, 403);
        }
        assertGoalLoginAllowedInSnapshot(
          goal,
          environment,
          authority.admission,
          authority.runtimeConfig,
          authority.record,
          humanKernel
        );
      }
    );
  }
  const { grant, version, ownerId } = await requireCurrent(dataRoot, environment, declared);
  plannedLoginVersions.set(plannedLoginKey(dataRoot, environment.snapshotId), {
    grantId: grant.grantId,
    version,
    ownerId,
  });
}

/**
 * Gives a running Worker the login that its package declares, and records that it arrived.
 *
 * A request counts only when its token, its package, the current run and the Sandbox agree. The
 * Worker learns nothing from a refusal: it is the same answer for every reason.
 */
export function createWorkerLogin(
  {
    dataRoot,
    vault,
    admission,
    runtimeConfig,
  }: Pick<CoreServices, 'dataRoot' | 'vault' | 'admission'> & {
    readonly runtimeConfig?: Pick<RuntimeConfigManager, 'current'>;
  },
  ports: WorkerLoginPorts
): { readonly mountRoutes: (app: CoreApp) => void } {
  /** Proves that the current run of this package sent the request from its own Sandbox. */
  async function callerOf(c: Context, request: LoginRequest) {
    const environment = await ports.gateway.authenticatePackageToken(
      c.req.header('authorization') ?? null
    );
    const { workspaceId, threadId, turnId, launchId } = environment.scope;
    const run = ports.runOf(turnId);
    const declared = loginOf(environment);
    if (
      !run ||
      !declared ||
      run.snapshotId !== environment.snapshotId ||
      !ports.isFromSandboxOf(
        environment.snapshotId,
        c.req.header('x-openkit-integration-binding')
      ) ||
      !isDeepStrictEqual(
        {
          workspaceId,
          threadId,
          turnId,
          launchId,
          packageSnapshotId: environment.snapshotId,
          harnessHandleId: run.harnessHandleId,
          leaseId: run.attemptId,
          turnSequence: run.turnSequence,
        },
        {
          workspaceId: request.workspaceId,
          threadId: request.threadId,
          turnId: request.turnId,
          launchId: request.launchId,
          packageSnapshotId: request.packageSnapshotId,
          harnessHandleId: request.harnessHandleId,
          leaseId: request.leaseId,
          turnSequence: request.turnSequence,
        }
      )
    )
      throw new Error('A login was asked for outside its run.');
    const planned = plannedLoginVersions.get(plannedLoginKey(dataRoot, environment.snapshotId));
    if (!planned || planned.grantId !== declared.grantId)
      throw new Error('A login was asked for that the start of the Worker did not plan.');
    return { environment, run, declared, version: planned.version, ownerId: planned.ownerId };
  }
  type Caller = Awaited<ReturnType<typeof callerOf>>;

  /** Runs `work` while the person of this Worker may still use credentials here. */
  async function whileAuthorized<T>({ environment }: Caller, work: () => Promise<T>): Promise<T> {
    const { workspaceId, threadId, turnId, launchId, triggerActor } = environment.scope;
    const record = await ports.readWorkerAdmission({
      workspaceId,
      threadId,
      turnId,
      launchId,
      packageSnapshotId: environment.snapshotId,
    });
    if (!record) throw new Error('The Turn of a login is over.');
    const goal = await readLoginGoalScope(dataRoot, environment);
    return withWorkerWorkspaceMembership(
      admission,
      selectorForSchedulerAdmission(record),
      async () => {
        let humanKernel: PolicyDecision | undefined;
        const allowed = currentWorkerLineageWorkspaceAuthority(
          admission,
          record,
          triggerActor,
          'vault.use',
          true,
          {
            onEvaluation: ({ decision }) => {
              humanKernel = decision;
            },
          }
        );
        if (!allowed || !humanKernel)
          throw new Error('The person of a Worker may not use credentials now.');
        if (goal) {
          assertGoalLoginAllowedInSnapshot(
            goal,
            environment,
            admission,
            runtimeConfig,
            record,
            humanKernel
          );
        }
        return work();
      }
    );
  }

  /** The login, when it is still the version that the start of the Worker planned. */
  async function plannedLogin({ environment, declared, version }: Caller) {
    const current = await requireCurrent(dataRoot, environment, declared);
    if (current.version !== version) throw new Error('A login changed after the Worker started.');
    return current;
  }

  async function acquire(c: Context, request: LoginRequest) {
    const caller = await callerOf(c, request);
    const { environment, run, declared, version } = caller;
    requireTime(run);
    const { workspaceId, triggerActor, launchId, delegatedBy } = environment.scope;
    const workerActor = {
      kind: 'agent' as const,
      id: environment.agent.agentId,
      responsibleUserId: responsibleUserIdForActor(triggerActor),
    };
    const { login, material, useId } = await whileAuthorized(caller, async () => {
      if (await hasOpenStopRequestForLaunchOffMain(dataRoot, { workspaceId, launchId }))
        throw new Error('The Worker was asked to stop.');
      const planned = await plannedLogin(caller);
      const claimed = await claimVaultValue({
        dataRoot,
        backend: vault.backend(),
        owner: { ownerScope: 'user', userId: planned.ownerId },
        consumerWorkspaceId: workspaceId,
        grantOwnerScope: 'workspace',
        referenceId: declared.referenceId,
        expectedVersion: version,
        resolvingPath: 'grant',
        grantId: declared.grantId,
        injectionPath: 'runtime-token',
        target: declared.declarationId,
        agentId: environment.agent.agentId,
        launchId,
        responsibleUserId: responsibleUserIdForActor(triggerActor) ?? null,
        holderKind: 'worker',
        holderId: run.attemptId,
        holderPlace: run.holderPlace ?? null,
        actor: workerActor,
        ...(delegatedBy === undefined ? {} : { delegatedBy }),
      });
      const text = claimed.value.toString('utf8');
      claimed.value.fill(0);
      const material = readMaterial(text);
      return { login: planned.login, material, useId: claimed.use.useId };
    });
    if (material.account_id !== login.accountId)
      throw new Error('A stored login belongs to another account.');
    run.keepSecret(material.access_token);
    // The run, the person, a stop wish, the grant or the login can have ended while the material was opened.
    if (await hasOpenStopRequestForLaunchOffMain(dataRoot, { workspaceId, launchId }))
      throw new Error('The Worker was asked to stop.');
    const later = await callerOf(c, request);
    await whileAuthorized(later, () => plannedLogin(later));
    requireTime(later.run);
    return {
      accessToken: material.access_token,
      accountId: login.accountId,
      planType: null,
      receiptId: useId,
      materialGeneration: version,
    };
  }

  /** Records that the login arrived. A repeated report changes nothing. */
  async function complete(
    { environment, run, declared, version, ownerId }: Caller,
    useId: string
  ): Promise<void> {
    const owner = { ownerScope: 'user', userId: ownerId } as const;
    const use = await getVaultUseRecordOffMain(dataRoot, owner, useId);
    if (
      !use ||
      use.outcome !== 'succeeded' ||
      use.grantId !== declared.grantId ||
      use.launchId !== environment.scope.launchId ||
      use.vaultReferenceId !== declared.referenceId ||
      use.materialVersion !== version
    )
      throw new Error('A Worker reports a login that Core did not open for it.');
    if (use.deliveredAt !== null) return;
    await recordVaultUseDeliveredOffMain(dataRoot, owner, {
      useIds: [use.useId],
      deliveredAt: new Date().toISOString(),
      deliveryProof: {
        kind: 'codex-login',
        attemptId: run.attemptId,
        harnessHandleId: run.harnessHandleId,
      },
    });
  }

  async function observe(
    caller: Caller,
    useId: string,
    observation: Extract<LoginRequest, { kind: 'observe' }>['observation']
  ): Promise<void> {
    const owner = { ownerScope: 'user', userId: caller.ownerId } as const;
    const use = await getVaultUseRecordOffMain(dataRoot, owner, useId);
    if (
      !use ||
      use.outcome !== 'succeeded' ||
      use.deliveredAt === null ||
      use.grantId !== caller.declared.grantId ||
      use.launchId !== caller.environment.scope.launchId ||
      use.vaultReferenceId !== caller.declared.referenceId ||
      use.materialVersion !== caller.version
    )
      throw new Error('A Worker reports about a login that it did not receive.');
    const { login, ownerId } = await plannedLogin(caller);
    const now = new Date().toISOString();
    await observeVaultLoginOffMain(dataRoot, {
      userId: ownerId,
      referenceId: caller.declared.referenceId,
      accountId: login.accountId,
      materialGeneration: caller.version,
      observations: {
        ...observation,
        observedAt: now,
        bindingId: caller.run.harnessHandleId,
        materialGeneration: caller.version,
      },
      now,
    });
  }

  return {
    mountRoutes(app) {
      const refuse = (c: Context) => c.json(REFUSED, 403);
      app.post(
        '/worker-control/harness/login',
        bodyLimit({ maxSize: REQUEST_BYTES, onError: refuse }),
        async (c) => {
          c.header('cache-control', 'no-store');
          const parsed = RequestSchema.safeParse(await c.req.json().catch(() => null));
          if (!parsed.success) return refuse(c);
          const request = parsed.data;
          try {
            if (request.kind === 'acquire') {
              // Core does not renew a login for a Worker: storage has no guarded write for it.
              if (request.reason === 'refresh') return refuse(c);
              return c.json(await acquire(c, request));
            }
            const caller = await callerOf(c, request);
            if (request.materialGeneration !== caller.version) return refuse(c);
            await (request.kind === 'complete'
              ? complete(caller, request.receiptId)
              : observe(caller, request.receiptId, request.observation));
            return c.body(null, 204);
          } catch (error) {
            logRedactedErrorCause('worker.login.refused', error, { kind: request.kind });
            return request.kind !== 'acquire' && isUnknown(error)
              ? c.json(UNKNOWN[request.kind], 503)
              : refuse(c);
          }
        }
      );
    },
  };
}

function requireTime({ deadline }: WorkerLoginRun): void {
  if (!hasRemainingTime(deadline)) throw new Error('The Turn of a login has no time left.');
}

function isUnknown(error: unknown): boolean {
  return error instanceof ControlStoreWorkerError && error.commit === 'unknown';
}

/** Reads the login. A failure says nothing about the text, because that text is the secret. */
function readMaterial(text: string): z.output<typeof MaterialSchema>['tokens'] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const parsed = MaterialSchema.safeParse(value);
  if (!parsed.success) throw new Error('A stored login cannot be read.');
  if (hasExpired(parsed.data.tokens.access_token)) throw new Error('A stored login has expired.');
  return parsed.data.tokens;
}

/** Whether the token names a time that is over. A token that names none is left to its vendor. */
function hasExpired(token: string): boolean {
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')
    );
    const { exp } = z.object({ exp: z.number() }).parse(claims);
    return exp * 1000 <= Date.now();
  } catch {
    return false;
  }
}
