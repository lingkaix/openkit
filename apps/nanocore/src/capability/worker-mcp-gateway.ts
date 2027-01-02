import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  Client,
  InMemoryResponseCacheStore,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import type { ResolvedWorkspaceMcpServer } from '@openkit/config-schema';
import type { ActorRef, AuditEvent } from '@openkit/protocol';
import {
  type AuditEventInput,
  recordServerAuditEvent,
  recordWorkspaceAuditEvent,
} from '../audit-events.js';
import { OperationError } from '../operation-error.js';
import type { AuthorityDataRoot } from '../policy/operation-authorizer.js';
import { WorkerControlGatewayError } from '../runtime/worker-control-gateway.js';

/** Maximum complete MCP result or explicit discovery observation, including metadata. */
export const MCP_RESULT_MAX_BYTES = 512 * 1024;
/** Worker-facing oversized-result refusal shared by upstream and built-in MCP tools. */
export const MCP_RESULT_TOO_LARGE_MESSAGE =
  'MCP tool result exceeds the capability response limit. Route bulk output through artifacts or the data plane.';
const MCP_PROTOCOL_RESPONSE_MAX_BYTES = 2 * MCP_RESULT_MAX_BYTES;
const MCP_HEALTH_CHECK_MS = 15_000;
const MCP_SESSION_IDLE_MS = 60_000;
const MCP_CATALOG_CACHE_MS = 10_000;
/** Page cap for one auto-aggregated tools/list. Matches the SDK default and fails closed without a partial list. */
const MCP_TOOL_LIST_MAX_PAGES = 64;
/** Product-safe process-local MCP server health. */
export type WorkerMcpServerHealth = 'inactive' | 'starting' | 'ready' | 'degraded' | 'failed';

/** Upstream effect certainty attached to a failed MCP tool call. */
export type WorkerMcpUpstreamEffect = 'not-contacted' | 'contacted' | 'unknown';

/** Only local refusal and size or status evidence. No upstream bodies or Tool content. */
interface WorkerMcpFailureDiagnostics {
  readonly credentialRefused?: true;
  readonly upstreamHttpStatus?: number;
  readonly refusedResultBytes?: number;
}

/** Typed MCP tool failure carrying the upstream effect boundary result. */
export class WorkerMcpGatewayCallError extends WorkerControlGatewayError {
  /** A local Vault check stopped this request. No service response can set this. */
  public readonly credentialRefused?: true;
  /** Whether caller cancellation caused this failure. */
  public readonly cancelled: boolean;
  /** Whether gateway-only credentials definitely reached their configured transport sink. */
  public readonly credentialsMaterialized: boolean;
  /** Whether the tool request crossed the upstream effect boundary. */
  public readonly upstreamEffect: WorkerMcpUpstreamEffect;
  /** Actual upstream HTTP response status, when the SDK observed one. */
  public readonly upstreamHttpStatus?: number;
  /** Exact UTF-8 size of a complete semantic result refused by the result bound. */
  public readonly refusedResultBytes?: number;

  /** Creates one bounded gateway call failure. */
  public constructor(
    code: string,
    message: string,
    status: number,
    upstreamEffect: WorkerMcpUpstreamEffect,
    cancelled = false,
    credentialsMaterialized = false,
    diagnostics: WorkerMcpFailureDiagnostics = {},
    options?: ErrorOptions
  ) {
    super(code, message, status, options);
    this.name = 'WorkerMcpGatewayCallError';
    this.cancelled = cancelled;
    if (diagnostics.credentialRefused) this.credentialRefused = true;
    this.credentialsMaterialized = credentialsMaterialized;
    this.upstreamEffect = upstreamEffect;
    if (diagnostics.upstreamHttpStatus !== undefined)
      this.upstreamHttpStatus = diagnostics.upstreamHttpStatus;
    if (diagnostics.refusedResultBytes !== undefined)
      this.refusedResultBytes = diagnostics.refusedResultBytes;
  }
}

/** Contact alone cannot confirm whether an unacknowledged write took effect. */
export function mcpCallFailure(error: unknown, effect: 'read' | 'write') {
  const contact = error instanceof WorkerMcpGatewayCallError ? error.upstreamEffect : undefined;
  const notContacted = contact === 'not-contacted';
  return {
    status: contact === 'unknown' || (effect === 'write' && !notContacted) ? 'unknown' : 'failed',
    notContacted,
  } as const;
}

/** One opening has one delivery record even when the caller lists and invokes on the same pin. */
export function mcpDeliveryRecorder(delivered: () => Promise<void>) {
  let recorded = false;
  return async (failure?: WorkerMcpGatewayCallError) => {
    if (recorded) return;
    try {
      await delivered();
      recorded = true;
    } catch (cause) {
      throw new WorkerMcpGatewayCallError(
        'outcome_unknown',
        'The use of a credential could not be recorded.',
        503,
        failure?.upstreamEffect ?? 'unknown',
        false,
        true,
        failure,
        { cause }
      );
    }
  };
}

/** Gateway-private credentials resolved for one MCP server connection. */
export interface WorkerMcpGatewayCredentials {
  /** Unchanged HTTP bearer material; serializable for private session identity, never a provider. */
  readonly bearer?: string;
  /** HTTP headers visible only to a gateway-owned HTTP transport. */
  readonly headers?: Readonly<Record<string, string>>;
  /** HTTP query values visible only to a gateway-owned HTTP transport. */
  readonly query?: Readonly<Record<string, string>>;
}

/** Product-safe live MCP tools captured from one initialized server. */
export interface WorkerMcpLiveTools {
  /** Whether this credentialed invocation exchanged upstream bytes, rather than serving a catalog hit. */
  readonly credentialsMaterialized?: boolean;
  /** Product-safe server-reported version when present. */
  readonly serverVersion: string | null;
  /** Live MCP tool declarations. */
  readonly tools: Awaited<ReturnType<Client['listTools']>>['tools'];
}

/** NanoCore-owned MCP client and server lifecycle boundary. */
export interface WorkerMcpGateway {
  /** Lists live tools through one initialized SDK client. */
  listTools(input: WorkerMcpGatewayServerInput): Promise<WorkerMcpLiveTools>;
  /** Calls one tool through one initialized SDK client. */
  callTool(
    input: WorkerMcpGatewayServerInput & {
      readonly arguments: Record<string, unknown>;
      readonly toolName: string;
    }
  ): Promise<Awaited<ReturnType<Client['callTool']>>>;
  /** Stops every gateway-owned MCP HTTP client. */
  close(): Promise<void>;
  /** Stops the cached client for one resolved server. */
  closeServer(input: WorkerMcpGatewayServerInput): Promise<void>;
  /** Stops idle clients for one server. Reload can restrict teardown to the previous generation. */
  closeServerIfIdle(
    input: Omit<WorkerMcpGatewayServerInput, 'credentials'>,
    options?: { exactCatalog: true }
  ): Promise<void>;
  /** Stops cached or initializing clients carrying any of the exact revoked grants. */
  closeCredentialGrants?(grantIds: readonly string[]): Promise<void>;
  /** Stops every cached client owned by one Workspace. */
  closeWorkspace(workspaceId: string): Promise<void>;
  /** Stops Server-origin sessions while preserving local bindings with the same id. */
  closeServerScope?(workspaceId?: string, mcpId?: string): Promise<void>;
  /** Returns the current product-safe server health. */
  getServerHealth(input: WorkerMcpGatewayServerInput): WorkerMcpServerHealth;
}

/** One resolved Workspace server selected for a gateway operation. */
export interface WorkerMcpGatewayServerInput {
  /** Gateway-private credentials already authorized for this operation. */
  readonly credentials?: WorkerMcpGatewayCredentials;
  /** The complete pinned Vault set. Never closes over a caller's invocation admission. */
  readonly recheckCredentials?: (() => Promise<void>) | undefined;
  /** Trusted grant identities captured when the credentials were resolved; never public input. */
  readonly credentialGrantIds?: readonly string[];
  /** Trusted grant and secret-version pairs partitioning sessions across rotations and callers. */
  readonly credentialVersions?: readonly {
    readonly grantId: string;
    readonly secretVersion: number;
  }[];
  /** Partitions Worker and person-Action sessions so cached tool lists and connections never cross. */
  readonly sessionPartition?: 'worker' | 'person-action';
  /** Optional account or principal partition isolating distinct personal accounts on one server (#1116). */
  readonly accountPartition?: string | undefined;
  /** Invocation-only current authority check; never cached or sent to the native writer. */
  readonly recheckAdmission?: () => void | Promise<void>;
  /** Cancellation signal for this operation only. */
  readonly signal?: AbortSignal;
  /** Current strict catalog entry. */
  readonly server: Pick<
    ResolvedWorkspaceMcpServer,
    'id' | 'scope' | 'transport' | 'timeoutMs' | 'packageRootDigest' | 'catalogDigest'
  >;
  /** Consuming Workspace, or the isolated invocation partition for a Server preview. */
  readonly workspaceId: string;
}

/** Trusted administrator preview attribution, supplied only by its admitted native owner. */
export interface McpPreviewAuditContext {
  /** Actual admitted administrator principal; never a fabricated Worker. */
  readonly actor: ActorRef;
  readonly authentication?: NonNullable<AuditEvent['authentication']>;
  /** Real affected Workspace, or null for Server-owned configuration. */
  readonly workspaceId: string | null;
  /** Current explicit preview invocation identity. */
  readonly requestId: string;
}

function requireHttp(input: WorkerMcpGatewayServerInput): void {
  if (input.server.transport.kind !== 'http') {
    throw new WorkerMcpGatewayCallError(
      'mcp-server-unavailable',
      'MCP requires HTTP.',
      503,
      'not-contacted'
    );
  }
}

/** Creates the HTTP Gateway for Worker calls or an isolated administrator preview. */
export function createDefaultWorkerMcpGateway(
  coreDb?: AuthorityDataRoot,
  previewAudit?: McpPreviewAuditContext
): WorkerMcpGateway {
  return new DefaultWorkerMcpGateway(coreDb, previewAudit);
}

/** Prevents an upstream TTL hint from pinning a stale catalog beyond the Gateway's age bound. */
class BoundedMcpCatalogCache extends InMemoryResponseCacheStore {
  public override set(
    key: Parameters<InMemoryResponseCacheStore['set']>[0],
    entry: Parameters<InMemoryResponseCacheStore['set']>[1]
  ): number {
    return super.set(key, {
      ...entry,
      expiresAt: Math.min(entry.expiresAt ?? 0, Date.now() + MCP_CATALOG_CACHE_MS),
    });
  }
}

/** Process-local MCP SDK client supervisor keyed by Workspace catalog identity. */
class DefaultWorkerMcpGateway implements WorkerMcpGateway {
  private closed = false;
  private readonly activeUses = new Map<string, number>();
  private readonly sessions = new Map<string, Promise<WorkerMcpSession>>();
  private readonly sessionInputs = new Map<string, WorkerMcpGatewayServerInput>();
  // The existing health owner keeps only its projection and one content-free publication tail.
  private readonly health = new Map<
    string,
    {
      published?: WorkerMcpServerHealth;
      pending?: { state: WorkerMcpServerHealth; promise: Promise<void> };
    }
  >();
  private readonly healthTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sessionTeardowns = new Map<string, () => Promise<void>>();
  private readonly teardowns = new Map<string, Promise<void>>();
  private readonly teardownRequired = new Set<string>();

  public constructor(
    private readonly coreDb?: AuthorityDataRoot,
    private readonly previewAudit?: McpPreviewAuditContext
  ) {}
  /** Lists live tools, following pagination up to the page cap and the result byte bound. */
  public async listTools(input: WorkerMcpGatewayServerInput): Promise<WorkerMcpLiveTools> {
    requireHttp(input);
    if (input.signal?.aborted) {
      throw new WorkerMcpGatewayCallError(
        'mcp-server-unavailable',
        'MCP server is unavailable.',
        503,
        'not-contacted',
        true
      );
    }
    const cancellationReason = mcpCancellationReason();
    const cancellation = new AbortController();
    const forwardCancellation = () => cancellation.abort(cancellationReason);
    input.signal?.addEventListener('abort', forwardCancellation, { once: true });
    const operationInput = { ...input, signal: cancellation.signal };
    const key = workerMcpSessionKey(operationInput);
    const evidence = new McpExchange(input.server.timeoutMs);
    const pending = this.session(operationInput, evidence);
    let connected = false;
    try {
      const session = await pending;
      connected = true;
      const admission = input.recheckAdmission?.();
      if (admission !== undefined) await admission;
      if (
        this.sessions.get(key) !== pending ||
        this.teardownRequired.has(key) ||
        cancellation.signal.aborted
      )
        throw new WorkerMcpGatewayCallError(
          'mcp-server-unavailable',
          'MCP server is unavailable.',
          503,
          'not-contacted',
          cancellation.signal.aborted,
          evidence.delivered
        );
      const page = await evidence.run(cancellation.signal, false, () =>
        session.client.listTools(undefined, {
          ...requestOptions(input.server.timeoutMs, cancellation.signal),
          cacheMode: session.client.getServerCapabilities()?.tools?.listChanged ? 'use' : 'refresh',
        })
      );
      if (this.sessions.get(key) !== pending || this.teardownRequired.has(key)) {
        throw new WorkerMcpGatewayCallError(
          'mcp-server-unavailable',
          'MCP server session closed during tool listing.',
          503,
          evidence.effect,
          false,
          evidence.delivered
        );
      }
      const resultBytes = Buffer.byteLength(JSON.stringify(page.tools), 'utf8');
      if (resultBytes > MCP_RESULT_MAX_BYTES) {
        throw new WorkerMcpGatewayCallError(
          'mcp-result-too-large',
          MCP_RESULT_TOO_LARGE_MESSAGE,
          413,
          evidence.effect,
          false,
          evidence.delivered,
          { refusedResultBytes: resultBytes }
        );
      }
      const live = {
        ...(hasCredentials(input) ? { credentialsMaterialized: evidence.delivered } : {}),
        serverVersion: session.client.getServerVersion()?.version ?? null,
        tools: page.tools,
      };
      if (containsCredential(live, input.credentials)) {
        throw new WorkerMcpGatewayCallError(
          'mcp-server-unavailable',
          'MCP tool listing was rejected.',
          503,
          evidence.effect,
          false,
          evidence.delivered
        );
      }
      await this.transition(input, 'ready');
      return live;
    } catch (error) {
      const failure = normalizeMcpListError(credentialCause(error), connected);
      if (this.sessions.get(key) === pending) {
        await this.transition(input, connected ? 'degraded' : 'failed');
        try {
          await this.discard(key, undefined, pending);
        } catch (cause) {
          throw new McpExchangeFailure(evidence, failure, { cleanup: true, cause });
        }
      }
      if (error instanceof OperationError && !evidence.delivered) throw error;
      throw new McpExchangeFailure(evidence, failure, {
        cancelled: error === cancellationReason,
        cause: error,
      });
    } finally {
      try {
        await this.release(key, pending);
      } finally {
        input.signal?.removeEventListener('abort', forwardCancellation);
      }
    }
  }

  /** Calls one MCP tool and rejects oversized results without truncation. */
  public async callTool(
    input: WorkerMcpGatewayServerInput & {
      readonly arguments: Record<string, unknown>;
      readonly toolName: string;
    }
  ): Promise<Awaited<ReturnType<Client['callTool']>>> {
    requireHttp(input);
    if (input.signal?.aborted) {
      throw new WorkerMcpGatewayCallError(
        'mcp-call-failed',
        'MCP tool call failed.',
        503,
        'not-contacted',
        true
      );
    }
    const cancellationReason = mcpCancellationReason();
    const cancellation = new AbortController();
    const forwardCancellation = () => cancellation.abort(cancellationReason);
    input.signal?.addEventListener('abort', forwardCancellation, { once: true });
    const operationInput = { ...input, signal: cancellation.signal };
    const key = workerMcpSessionKey(operationInput);
    const evidence = new McpExchange(input.server.timeoutMs);
    const pending = this.session(operationInput, evidence);
    let session: WorkerMcpSession;
    try {
      session = await pending;
    } catch (error) {
      const failure = normalizeMcpCallError(
        credentialCause(error),
        'not-contacted',
        error === cancellationReason
      );
      try {
        if (this.sessions.get(key) === pending) {
          await this.transition(input, 'failed');
          try {
            await this.discard(key, undefined, pending);
          } catch (cause) {
            throw new McpExchangeFailure(evidence, failure, { cleanup: true, cause });
          }
        }
      } finally {
        try {
          await this.release(key, pending);
        } finally {
          input.signal?.removeEventListener('abort', forwardCancellation);
        }
      }
      throw new McpExchangeFailure(evidence, failure, { cause: error });
    }

    try {
      try {
        const admission = input.recheckAdmission?.();
        if (admission !== undefined) await admission;
      } catch (error) {
        throw new McpExchangeFailure(
          evidence,
          normalizeMcpCallError(error, 'not-contacted', error === cancellationReason),
          { cause: error }
        );
      }
      if (
        this.sessions.get(key) !== pending ||
        this.teardownRequired.has(key) ||
        cancellation.signal.aborted
      ) {
        const refused = new WorkerMcpGatewayCallError(
          'mcp-call-failed',
          'MCP tool call failed.',
          503,
          'not-contacted',
          cancellation.signal.aborted,
          evidence.delivered
        );
        // No Tool request was entered, but the original HTTP session can still require recovery.
        if (this.sessions.get(key) === pending && this.teardownRequired.has(key)) {
          const teardown = this.teardowns.get(key);
          if (!teardown)
            throw new McpExchangeFailure(evidence, refused, { cleanup: true, cause: refused });
          try {
            await teardown;
          } catch (cause) {
            throw new McpExchangeFailure(evidence, refused, { cleanup: true, cause });
          }
        }
        throw refused;
      }
      let result: Awaited<ReturnType<Client['callTool']>>;
      try {
        result = await evidence.run(cancellation.signal, false, () =>
          session.client.callTool(
            { arguments: input.arguments, name: input.toolName },
            requestOptions(input.server.timeoutMs, cancellation.signal)
          )
        );
      } catch (error) {
        // Headers prove credential delivery, not how the Tool ended if the reply broke off.
        if (
          evidence.effect === 'contacted' &&
          !(
            error instanceof ProtocolError ||
            error instanceof SdkHttpError ||
            error instanceof McpHttpResponseTooLargeError
          )
        ) {
          evidence.effect = 'unknown';
        }
        const failure = normalizeMcpCallError(
          credentialCause(error),
          evidence.effect,
          error === cancellationReason
        );
        if (this.sessions.get(key) === pending) {
          await this.transition(input, 'degraded');
          try {
            await this.discard(key, undefined, pending);
          } catch (cause) {
            throw new McpExchangeFailure(evidence, failure, { cleanup: true, cause });
          }
        }
        throw new McpExchangeFailure(evidence, failure, { cause: error });
      }
      if (this.sessions.get(key) !== pending || this.teardownRequired.has(key)) {
        throw new WorkerMcpGatewayCallError(
          'mcp-call-failed',
          'MCP tool call completed after its session closed.',
          502,
          'contacted',
          false,
          evidence.delivered
        );
      }
      const resultBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
      if (resultBytes > MCP_RESULT_MAX_BYTES) {
        throw new WorkerMcpGatewayCallError(
          'mcp-result-too-large',
          MCP_RESULT_TOO_LARGE_MESSAGE,
          413,
          'contacted',
          false,
          evidence.delivered,
          { refusedResultBytes: resultBytes }
        );
      }
      if (containsCredential(result, input.credentials)) {
        await this.transition(input, 'degraded');
        const rejected = new WorkerMcpGatewayCallError(
          'mcp-call-failed',
          'MCP tool result was rejected.',
          502,
          'contacted',
          false,
          true
        );
        try {
          await this.discard(key, undefined, pending);
        } catch (cause) {
          throw new McpExchangeFailure(evidence, rejected, { cleanup: true, cause });
        }
        throw rejected;
      }
      await this.transition(input, 'ready');
      if (result.isError === true) {
        throw new WorkerMcpGatewayCallError(
          'mcp-call-failed',
          'MCP tool call failed.',
          502,
          'contacted',
          false,
          evidence.delivered
        );
      }
      return result;
    } finally {
      try {
        await this.release(key, pending);
      } finally {
        input.signal?.removeEventListener('abort', forwardCancellation);
      }
    }
  }

  /** Stops every initialized or initializing session. */
  public async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.sessions.keys()].map((key) => this.discard(key, 'inactive')));
    // A concurrent explicit close can publish without a cached transport. Drain that same owner too.
    for (const entry of this.health.values()) {
      while (entry.pending) await entry.pending.promise.catch(() => undefined);
    }
    this.health.clear();
  }

  /** Stops every cached session for one Workspace server authority. */
  public async closeServer(input: WorkerMcpGatewayServerInput): Promise<void> {
    const keys = [...this.sessions.keys()].filter((key) => {
      const cached = this.sessionInputs.get(key);
      return (
        cached?.workspaceId === input.workspaceId &&
        cached.server.id === input.server.id &&
        cached.server.scope === input.server.scope
      );
    });
    await Promise.all(keys.map((key) => this.discard(key, 'inactive')));
    if (keys.length === 0) await this.transition(input, 'inactive');
  }

  /** Stops only idle sessions so one operation cannot terminate another in-flight call. */
  public async closeServerIfIdle(
    input: Omit<WorkerMcpGatewayServerInput, 'credentials'>,
    options?: { exactCatalog: true }
  ): Promise<void> {
    const keys = [...this.sessions.keys()].filter((key) => {
      const cached = this.sessionInputs.get(key);
      return (
        cached?.workspaceId === input.workspaceId &&
        cached.server.id === input.server.id &&
        cached.server.scope === input.server.scope &&
        (!options?.exactCatalog || cached.server.catalogDigest === input.server.catalogDigest) &&
        (this.activeUses.get(key) ?? 0) === 0
      );
    });
    await Promise.all(keys.map((key) => this.discard(key, 'inactive')));
  }

  /** Joins every affected physical teardown, including failures, before reporting revocation. */
  public async closeCredentialGrants(grantIds: readonly string[]): Promise<void> {
    const revoked = new Set(grantIds);
    const keys = [...this.sessionInputs.entries()]
      .filter(([, cached]) => cached.credentialGrantIds?.some((id) => revoked.has(id)))
      .map(([key]) => key);
    const results = await Promise.allSettled(keys.map((key) => this.discard(key, 'inactive')));
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map((result) => result.reason));
  }

  /** Stops every cached session before its Workspace can be deleted. */
  public async closeWorkspace(workspaceId: string): Promise<void> {
    const keys = [...this.sessions.keys()].filter(
      (key) => this.sessionInputs.get(key)?.workspaceId === workspaceId
    );
    await Promise.all(keys.map((key) => this.discard(key, 'inactive')));
  }

  /** Fences shared sessions across consumers without closing Workspace-origin collisions. */
  public async closeServerScope(workspaceId?: string, mcpId?: string): Promise<void> {
    const keys = [...this.sessions.keys()].filter((key) => {
      const cached = this.sessionInputs.get(key);
      return (
        cached?.server.scope === 'server' &&
        (workspaceId === undefined || cached.workspaceId === workspaceId) &&
        (mcpId === undefined || cached.server.id === mcpId)
      );
    });
    await Promise.all(keys.map((key) => this.discard(key, 'inactive')));
  }

  /** Reads health without contacting the server. */
  public getServerHealth(input: WorkerMcpGatewayServerInput): WorkerMcpServerHealth {
    return this.health.get(workerMcpSessionPrefix(input))?.published ?? 'inactive';
  }

  /** Returns the shared initialized session for one exact resolved server. */
  private session(
    input: WorkerMcpGatewayServerInput,
    evidence: McpExchange
  ): Promise<WorkerMcpSession> {
    if (this.closed) {
      return Promise.reject(
        new WorkerMcpGatewayCallError(
          'mcp-server-unavailable',
          'MCP server is unavailable.',
          503,
          'not-contacted'
        )
      );
    }
    const key = workerMcpSessionKey(input);
    if (this.teardownRequired.has(key)) {
      return Promise.reject(
        new WorkerMcpGatewayCallError(
          'recovery_required',
          'MCP server cleanup recovery is required.',
          409,
          'not-contacted'
        )
      );
    }
    const timer = this.idleTimers.get(key);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(key);
    this.activeUses.set(key, (this.activeUses.get(key) ?? 0) + 1);
    let pending = this.sessions.get(key);
    if (!pending) {
      // Register the original pending owner before starting can wait for native evidence.
      pending = Promise.resolve().then(() => this.connect(input, evidence));
      this.sessions.set(key, pending);
      const sessionInput = {
        ...input,
        ...(input.credentialGrantIds ? { credentialGrantIds: [...input.credentialGrantIds] } : {}),
      };
      delete sessionInput.recheckAdmission;
      delete sessionInput.signal;
      this.sessionInputs.set(key, sessionInput);
      const started = pending;
      void started.then(
        (session) => {
          if (this.sessions.get(key) === started && !this.teardownRequired.has(key)) {
            this.scheduleHealthCheck(key, sessionInput, started, session.client);
          }
        },
        () => undefined
      );
    }
    return pending;
  }

  /** Connects one catalog-declared transport through the official MCP SDK. */
  private async connect(
    operationInput: WorkerMcpGatewayServerInput,
    evidence: McpExchange
  ): Promise<WorkerMcpSession> {
    // Transport callbacks outlive this invocation; retain no caller admission closure in them.
    const input = { ...operationInput };
    delete input.recheckAdmission;
    delete input.signal;
    const headers = httpHeaders(input);
    const key = workerMcpSessionKey(input);
    await this.transition(input, 'starting');
    const admission = operationInput.recheckAdmission?.();
    if (admission !== undefined) await admission;
    if (this.closed || this.teardownRequired.has(key) || operationInput.signal?.aborted) {
      throw new WorkerMcpGatewayCallError(
        'mcp-server-unavailable',
        'MCP server is unavailable.',
        503,
        'not-contacted',
        operationInput.signal?.aborted === true
      );
    }
    const client = new Client(
      { name: 'openkit-nanocore', version: '1.0.0' },
      {
        listMaxPages: MCP_TOOL_LIST_MAX_PAGES,
        versionNegotiation: { mode: 'auto' },
        defaultCacheTtlMs: MCP_CATALOG_CACHE_MS,
        responseCacheStore: new BoundedMcpCatalogCache(),
        listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged: () => undefined } },
      }
    );
    client.onclose = () => {
      if (this.teardownRequired.has(key)) return;
      const pending = this.sessions.get(key);
      if (!pending) return;
      void pending.then(
        async (session) => {
          if (this.sessions.get(key) !== pending || session.client !== client) return;
          await this.transition(input, 'degraded');
          await this.discard(key, undefined, pending).catch(() => this.transition(input, 'failed'));
        },
        () => undefined
      );
    };
    const transport = new StreamableHTTPClientTransport(httpEndpoint(input), {
      fetch: boundedMcpFetch(
        input.server.timeoutMs,
        hasCredentials(input),
        input.recheckCredentials
      ),
      ...(input.credentials?.bearer !== undefined
        ? { authProvider: { token: async () => input.credentials!.bearer } }
        : {}),
      onInsufficientScope: 'throw',
      requestInit: {
        headers,
      },
    });
    // The SDK's optional sessionId declaration conflicts with exactOptionalPropertyTypes.
    const connection = evidence.run(operationInput.signal, true, () =>
      client.connect(
        transport as Parameters<Client['connect']>[0],
        requestOptions(input.server.timeoutMs, operationInput.signal)
      )
    );
    // A failed temporary DELETE remains unproved even if local close clears the SDK session id.
    let previewClose: Promise<void> | undefined;
    this.sessionTeardowns.set(key, () => {
      if (!this.previewAudit) return closeMcpSession(client, transport, false);
      previewClose ??= closeMcpSession(client, transport, true);
      return previewClose;
    });
    await connection;
    return { client };
  }

  /** Fences and closes one cached session, retaining cleanup ownership until closure is proved. */
  private async discard(
    key: string,
    nextHealth?: Extract<WorkerMcpServerHealth, 'inactive'>,
    expected?: Promise<WorkerMcpSession>
  ): Promise<void> {
    const pending = this.sessions.get(key);
    if (expected && pending !== expected) return;
    const activeTeardown = this.teardowns.get(key);
    if (activeTeardown) return activeTeardown;
    const input = this.sessionInputs.get(key);
    const healthTimer = this.healthTimers.get(key);
    if (healthTimer) clearTimeout(healthTimer);
    this.healthTimers.delete(key);
    const timer = this.idleTimers.get(key);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(key);
    // The cached promise retains cleanup ownership, but late results must not restore its authority or health.
    this.teardownRequired.add(key);
    const teardown = Promise.resolve().then(async () => {
      // Close the registered transport first: initialization may be waiting on that same connection.
      await this.sessionTeardowns.get(key)?.();
      await pending?.catch(() => null);
      // Retain the existing input and teardown fence until the original close publication settles.
      if (input && nextHealth) await this.transition(input, nextHealth);
      // Late failure settlement still belongs to this teardown, not to a detached Audit lifetime.
      if (input) {
        const entry = this.health.get(workerMcpSessionPrefix(input));
        while (entry?.pending) await entry.pending.promise.catch(() => undefined);
      }
      this.sessions.delete(key);
      this.sessionInputs.delete(key);
      this.sessionTeardowns.delete(key);
      this.activeUses.delete(key);
      this.teardownRequired.delete(key);
    });
    this.teardowns.set(key, teardown);
    try {
      await teardown;
    } finally {
      if (this.teardowns.get(key) === teardown) this.teardowns.delete(key);
    }
  }

  /** Probes one still-current live session and degrades it when the upstream disappears. */
  private async checkHealth(
    key: string,
    input: WorkerMcpGatewayServerInput,
    pending: Promise<WorkerMcpSession>,
    client: Client
  ): Promise<void> {
    if (this.sessions.get(key) !== pending) return;
    if ((this.activeUses.get(key) ?? 0) > 0) {
      this.scheduleHealthCheck(key, input, pending, client);
      return;
    }
    try {
      await probeMcpSession(client, input.server.timeoutMs);
    } catch {
      if (this.sessions.get(key) !== pending) return;
      await this.transition(input, 'degraded');
      await this.discard(key, undefined, pending);
      return;
    }
    if (this.sessions.get(key) === pending && !this.teardownRequired.has(key)) {
      await this.transition(input, 'ready');
      this.scheduleHealthCheck(key, input, pending, client);
    }
  }

  /** Schedules the next bounded health check for one exact cached session. */
  private scheduleHealthCheck(
    key: string,
    input: WorkerMcpGatewayServerInput,
    pending: Promise<WorkerMcpSession>,
    client: Client
  ): void {
    if (hasCredentials(input)) return;
    const previous = this.healthTimers.get(key);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      void this.checkHealth(key, input, pending, client).catch(() => {
        if (this.sessions.get(key) === pending) return this.transition(input, 'failed');
      });
    }, MCP_HEALTH_CHECK_MS);
    timer.unref();
    this.healthTimers.set(key, timer);
  }

  private async release(key: string, pending: Promise<WorkerMcpSession>): Promise<void> {
    if (this.sessions.get(key) !== pending) return;
    const active = (this.activeUses.get(key) ?? 1) - 1;
    if (active > 0) {
      this.activeUses.set(key, active);
      return;
    }
    this.activeUses.delete(key);
    if (this.teardownRequired.has(key)) return;
    const input = this.sessionInputs.get(key);
    const timer = setTimeout(() => {
      void this.discard(key, 'inactive', pending).catch(async () => {
        if (input) await this.transition(input, 'failed');
      });
    }, MCP_SESSION_IDLE_MS);
    timer.unref();
    this.idleTimers.set(key, timer);
  }

  /** Records changed health under the consuming Workspace or the actual administrator preview actor. */
  private async transition(
    input: WorkerMcpGatewayServerInput,
    state: WorkerMcpServerHealth
  ): Promise<void> {
    const key = workerMcpSessionPrefix(input);
    let entry = this.health.get(key);
    if (!entry) {
      entry = {};
      this.health.set(key, entry);
    }
    let publication = entry.pending;
    if (!publication && entry.published === state) return;
    if (!publication || publication.state !== state) {
      const predecessor = publication?.promise;
      const coreDb = this.coreDb;
      const workspaceId = input.workspaceId;
      const preview = this.previewAudit !== undefined;
      let event: AuditEventInput | undefined;
      let preparationError: unknown;
      try {
        if (!coreDb?.dataRoot) throw new Error('MCP lifecycle Audit owner is unavailable.');
        event = {
          ...(this.previewAudit ?? { workspaceId }),
          action: `mcp.server.lifecycle.${state}`,
          category: 'capability',
          errorCode: state === 'degraded' || state === 'failed' ? 'mcp-server-unavailable' : null,
          outcome: state === 'degraded' || state === 'failed' ? 'failed' : 'succeeded',
          resource: `mcp-server:${input.server.id}`,
          severity: state === 'degraded' || state === 'failed' ? 'warning' : 'info',
          summary: preview
            ? `Temporary MCP preview server entered ${state}${hasCredentials(input) && state === 'starting' ? ' with gateway-only credentials' : ''}.`
            : `MCP server ${input.server.id} entered ${state}${hasCredentials(input) && state === 'starting' ? ' with gateway-only credentials' : ''}.`,
        };
      } catch (error) {
        preparationError = error;
      }
      // Only adjacent equal states join. Distinct states retain their original order and identity.
      // Observing a predecessor's failure orders this different event; its callers keep that rejection.
      const promise = (predecessor ?? Promise.resolve())
        .catch(() => undefined)
        .then(async () => {
          if (!coreDb || !event) throw preparationError;
          if (preview) {
            await recordServerAuditEvent(coreDb.dataRoot, event);
          } else {
            await recordWorkspaceAuditEvent(coreDb.dataRoot, { ...event, workspaceId });
          }
        });
      publication = { state, promise };
      entry.pending = publication;
    }
    try {
      try {
        // The shared promise preserves the raw failure. Each caller applies its own original fence.
        await publication.promise;
      } catch (cause) {
        if (state === 'starting' && hasCredentials(input)) {
          throw new WorkerControlGatewayError(
            'mcp-server-unavailable',
            'MCP credential-bearing server start could not be audited.',
            503,
            { cause }
          );
        }
      }
      // Best-effort failure retains its original health semantics, but never publishes before settlement.
      if (this.health.get(key) === entry) entry.published = state;
    } finally {
      // Startup retains this same result only through the existing initialization lifetime.
      // A different credential key must not mistake best-effort failed startup for an ACK.
      // The original ready/failed/inactive transition supersedes it; close joins that transition.
      if (entry.pending === publication && state !== 'starting') delete entry.pending;
    }
  }
}

/** One initialized upstream SDK client. */
interface WorkerMcpSession {
  readonly client: Client;
}

/** Proves one initialized or initializing SDK transport closed before ownership is released. */
async function closeMcpSession(
  client: Client,
  transport: StreamableHTTPClientTransport,
  temporaryPreview: boolean
): Promise<void> {
  try {
    await transport.terminateSession();
  } catch (error) {
    if (temporaryPreview) throw error;
    // Remote session deletion is best effort; local transport closure still owns cleanup proof.
    try {
      console.warn(
        JSON.stringify({
          event: 'worker.mcp.session-termination-failed',
          method: 'DELETE',
          cleanup: 'best-effort',
        })
      );
    } catch {
      // A diagnostic sink failure cannot turn cleanup into a Tool or Turn failure.
    }
  } finally {
    // The SDK can still be negotiating and have no transport attached to the client.
    if (!client.transport) await transport.close();
    await client.close();
  }
}

/** Builds the in-memory identity for one exact catalog, caller partition, and credential selection. */
function workerMcpSessionKey(input: WorkerMcpGatewayServerInput): string {
  const credentialVersions = [...(input.credentialVersions ?? [])]
    .map(({ grantId, secretVersion }) => [grantId, secretVersion] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const credentialDigest = createHash('sha256')
    .update(
      JSON.stringify([
        input.sessionPartition ?? 'worker',
        input.accountPartition ?? null,
        input.credentials ?? {},
        [...new Set(input.credentialGrantIds ?? [])].sort(),
        credentialVersions,
      ])
    )
    .digest('hex');
  return `${workerMcpSessionPrefix(input)}${credentialDigest}`;
}

/** Builds the non-secret prefix shared by every credential version of a catalog entry. */
function workerMcpSessionPrefix(input: WorkerMcpGatewayServerInput): string {
  return `${input.workspaceId}:${input.server.id}:${input.server.catalogDigest}:`;
}

/** Builds the credential-bearing HTTP URL only inside the gateway transport boundary. */
function httpEndpoint(input: WorkerMcpGatewayServerInput): URL {
  if (input.server.transport.kind !== 'http') throw new Error('Expected HTTP MCP transport.');
  const endpoint = new URL(input.server.transport.endpoint);
  if (
    hasCredentials(input) &&
    endpoint.protocol === 'http:' &&
    !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
  ) {
    throw new Error('Credential-bearing remote MCP endpoints must use HTTPS.');
  }
  for (const [name, value] of Object.entries(input.credentials?.query ?? {})) {
    endpoint.searchParams.set(name, value);
  }
  return endpoint;
}

/** Replaces ordinary headers case-insensitively and refuses credential bytes the HTTP sink would alter or reject. */
function httpHeaders(input: WorkerMcpGatewayServerInput): Headers {
  if (input.server.transport.kind !== 'http') throw new Error('Expected HTTP MCP transport.');
  const headers = new Headers(input.server.transport.headers);
  const injected = Object.entries(input.credentials?.headers ?? {});
  const bearer = input.credentials?.bearer;
  if (bearer !== undefined) {
    if (bearer.length === 0) {
      throw new WorkerMcpGatewayCallError(
        'mcp-server-unavailable',
        'MCP credential material was rejected.',
        503,
        'not-contacted'
      );
    }
    // Validate the complete value here; the SDK alone constructs and sends this header.
    injected.push(['Authorization', `Bearer ${bearer}`]);
  }
  for (const [name, value] of injected) {
    try {
      if (new Headers([[name, value]]).get(name) !== value) throw new Error();
    } catch (cause) {
      throw new WorkerMcpGatewayCallError(
        'mcp-server-unavailable',
        'MCP credential material was rejected.',
        503,
        'not-contacted',
        undefined,
        undefined,
        undefined,
        { cause }
      );
    }
    if (bearer === undefined || name.toLowerCase() !== 'authorization') headers.set(name, value);
  }
  if (bearer !== undefined) headers.delete('authorization');
  return headers;
}

/** Internal marker for an upstream HTTP body that crossed the response byte bound. */
class McpHttpResponseTooLargeError extends Error {
  public constructor(public readonly credentialsMaterialized: boolean) {
    super('MCP HTTP response exceeds the capability response limit.');
    this.name = 'McpHttpResponseTooLargeError';
  }
}

// Only the initiating call owns initialization. A cached session stores neither this evidence nor admission.
const mcpSend = new AsyncLocalStorage<{
  exchange: McpExchange;
  opening: boolean;
  signal: AbortSignal;
  active: boolean;
}>();
class McpExchange {
  constructor(private readonly timeoutMs: number) {}
  effect: WorkerMcpUpstreamEffect = 'not-contacted';
  delivered = false;

  async run<T>(signal: AbortSignal | undefined, opening: boolean, send: () => Promise<T>) {
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const leg = {
      exchange: this,
      opening,
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
      active: true,
    };
    try {
      return await mcpSend.run(leg, send);
    } finally {
      // Legacy SDK timeout can settle without cancelling the fetch that is still waiting for Vault.
      leg.active = false;
    }
  }
}

/** Keep contact and delivery separate from the private cause of a call or cleanup failure. */
class McpExchangeFailure extends WorkerMcpGatewayCallError {
  constructor(
    exchange: McpExchange,
    failure: WorkerControlGatewayError | OperationError,
    options: ErrorOptions & { cleanup?: true; cancelled?: boolean }
  ) {
    const call = failure instanceof WorkerMcpGatewayCallError ? failure : undefined;
    super(
      options.cleanup ? 'recovery_required' : failure.code,
      options.cleanup ? 'MCP server cleanup recovery is required.' : failure.message,
      options.cleanup ? 409 : failure.status,
      exchange.effect,
      !options.cleanup && (options.cancelled || call?.cancelled || false),
      exchange.delivered,
      failure instanceof McpCredentialRefusal ? failure : call,
      options
    );
  }
}

// The SDK wraps failures of its initial HTTP negotiation. Only unwrap our own local refusal.
class McpCredentialRefusal extends OperationError {
  readonly credentialRefused = true;
}

/** Only a local refusal warrants checking for an authorized login stop. */
export function mcpCredentialRefused(error: unknown) {
  return (
    error instanceof McpCredentialRefusal ||
    (error instanceof WorkerMcpGatewayCallError && error.credentialRefused === true)
  );
}

function credentialCause(error: unknown) {
  return error instanceof Error && error.cause instanceof McpCredentialRefusal
    ? error.cause
    : error;
}

async function checkBeforeSend(
  check: WorkerMcpGatewayServerInput['recheckCredentials'],
  signal: AbortSignal
) {
  if (!check)
    throw new McpCredentialRefusal('forbidden', 'MCP credential verification is unavailable.', 403);
  signal.throwIfAborted();
  let onAbort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([check(), cancelled]);
  } catch (cause) {
    signal.throwIfAborted();
    throw new McpCredentialRefusal('forbidden', 'MCP credential is no longer current.', 403, {
      cause,
    });
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
}

/** One bounded check for every HTTP leg, including SDK follow-ups and authenticated teardown. */
function boundedMcpFetch(
  timeoutMs: number,
  credentialed: boolean,
  check: WorkerMcpGatewayServerInput['recheckCredentials']
): typeof fetch {
  return async (request, init) => {
    const current = mcpSend.getStore();
    const method = init?.method ?? (request instanceof Request ? request.method : 'GET');
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (init?.signal) signals.push(init.signal);
    if (request instanceof Request) signals.push(request.signal);
    if (current?.signal && method === 'POST') signals.push(current.signal);
    const signal = AbortSignal.any(signals);
    const target =
      request instanceof Request ? new Request(request, { redirect: 'error' }) : request;
    if (credentialed) await checkBeforeSend(check, signal);
    signal.throwIfAborted();
    if (method === 'POST' && current && !current.active)
      throw new DOMException('MCP request ended.', 'AbortError');
    const exchange = method === 'POST' ? current?.exchange : undefined;
    if (exchange && !current?.opening) exchange.effect = 'unknown';
    const response = await fetch(target, { ...init, redirect: 'error', signal });
    if (exchange) {
      if (!current?.opening) exchange.effect = 'contacted';
      if (credentialed) exchange.delivered = true;
    }
    return method === 'DELETE' ? response : boundMcpHttpResponse(response, credentialed);
  };
}

/** Returns one response whose body fails before buffering more than the MCP byte bound. */
function boundMcpHttpResponse(response: Response, credentialsMaterialized: boolean): Response {
  if (!response.body) return response;
  const declaredBytes = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredBytes) && declaredBytes > MCP_PROTOCOL_RESPONSE_MAX_BYTES) {
    void response.body.cancel();
    throw new McpHttpResponseTooLargeError(credentialsMaterialized);
  }
  let observedBytes = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        observedBytes += chunk.byteLength;
        if (observedBytes > MCP_PROTOCOL_RESPONSE_MAX_BYTES) {
          controller.error(new McpHttpResponseTooLargeError(credentialsMaterialized));
          return;
        }
        controller.enqueue(chunk);
      },
    })
  );
  return new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/** Rejects a whole result containing a credential or its query sink's serialized wire value. */
function containsCredential(result: unknown, credentials?: WorkerMcpGatewayCredentials): boolean {
  if (!credentials) return false;
  const queryValues = Object.values(credentials.query ?? {});
  // This set is Gateway-private live memory, never a catalog field or evidence payload.
  const credentialValues = new Set(
    [
      ...(credentials.bearer !== undefined
        ? [credentials.bearer, `Bearer ${credentials.bearer}`]
        : []),
      ...Object.values(credentials.headers ?? {}),
      ...queryValues,
      ...queryValues.map((value) =>
        new URLSearchParams({ credential: value }).toString().slice('credential='.length)
      ),
    ].filter(Boolean)
  );
  const pending: unknown[] = [result];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'string') {
      for (const credential of credentialValues) {
        if (value.includes(credential)) return true;
      }
    } else if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      pending.push(...Object.keys(value), ...Object.values(value));
    }
  }
  return false;
}

/** Returns true when one server operation carries gateway-only credential material. */
function hasCredentials(input: WorkerMcpGatewayServerInput): boolean {
  return (
    input.credentials?.bearer !== undefined ||
    Object.keys(input.credentials?.headers ?? {}).length > 0 ||
    Object.keys(input.credentials?.query ?? {}).length > 0
  );
}

/** Abort reason the SDK rethrows by identity when the caller cancels one in-flight request. */
function mcpCancellationReason(): SdkError {
  return new SdkError(SdkErrorCode.RequestTimeout, 'MCP caller cancelled request.');
}

/**
 * Pings a legacy session.
 * A 2026-07-28 session cannot answer ping. That era's request registry requires
 * `server/discover` and gives it no capability precondition, so the probe sends
 * that request under the same server timeout.
 */
async function probeMcpSession(client: Client, timeoutMs: number): Promise<void> {
  try {
    await client.ping(requestOptions(timeoutMs));
  } catch (error) {
    if (
      error instanceof SdkError &&
      error.code === SdkErrorCode.MethodNotSupportedByProtocolVersion
    ) {
      await client.discover(requestOptions(timeoutMs));
      return;
    }
    throw error;
  }
}

/** Returns whether one SDK failure is a request timeout rather than a caller cancellation identity. */
function isMcpTimeout(error: unknown): boolean {
  return error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout;
}

/** Returns one hard total timeout for MCP SDK requests. */
function requestOptions(
  timeout: number,
  signal?: AbortSignal
): { maxTotalTimeout: number; signal?: AbortSignal; timeout: number } {
  return { maxTotalTimeout: timeout, ...(signal ? { signal } : {}), timeout };
}

/**
 * Maps native SDK and transport failures of a connect or tool-list request to the worker
 * capability vocabulary. Tool calls use `normalizeMcpCallError`, which also retains upstream
 * effect certainty. Only an actual Tool listing admits the semantic result-size code;
 * an oversized initialization response remains a server-availability failure.
 *
 * @param error Upstream request failure.
 * @param toolList Whether the failed request was tools/list after initialization.
 * @returns Existing typed capability failure.
 */
function normalizeMcpListError(
  error: unknown,
  toolList = false
): WorkerControlGatewayError | OperationError {
  // A caller-owned admission refusal is not an SDK failure or evidence of contact.
  if (error instanceof WorkerControlGatewayError || error instanceof OperationError) return error;
  if (error instanceof McpHttpResponseTooLargeError) {
    return new WorkerMcpGatewayCallError(
      toolList ? 'mcp-result-too-large' : 'mcp-server-unavailable',
      toolList ? MCP_RESULT_TOO_LARGE_MESSAGE : 'MCP server is unavailable.',
      toolList ? 413 : 503,
      'contacted',
      false,
      error.credentialsMaterialized,
      {},
      { cause: error }
    );
  }
  if (isMcpTimeout(error)) {
    return new WorkerControlGatewayError('mcp-timeout', 'MCP request timed out.', 504, {
      cause: error,
    });
  }
  const diagnostics = mcpHttpFailureDiagnostics(error);
  if (diagnostics.upstreamHttpStatus === 429)
    return new WorkerMcpGatewayCallError(
      'mcp-rate-limited',
      'MCP server rate-limited the request. Wait before retrying.',
      429,
      'not-contacted',
      false,
      false,
      diagnostics,
      { cause: error }
    );
  if (diagnostics.upstreamHttpStatus !== undefined)
    return new WorkerMcpGatewayCallError(
      'mcp-server-unavailable',
      'MCP server is unavailable.',
      503,
      'not-contacted',
      false,
      false,
      diagnostics,
      { cause: error }
    );
  return new WorkerControlGatewayError(
    'mcp-server-unavailable',
    'MCP server is unavailable.',
    503,
    { cause: error }
  );
}

/** Captures the SDK's typed status and logs rate limits even before a Tool Call exists. */
function mcpHttpFailureDiagnostics(error: unknown): WorkerMcpFailureDiagnostics {
  if (error instanceof WorkerMcpGatewayCallError) return error;
  if (
    !(error instanceof SdkHttpError) ||
    !Number.isInteger(error.status) ||
    error.status < 100 ||
    error.status > 599
  )
    return {};
  if (error.status === 429) {
    try {
      console.warn(
        JSON.stringify({
          severityText: 'WARN',
          body: 'MCP upstream rate limit.',
          attributes: {
            'openkit.error.code': 'mcp.upstream_rate_limited',
            'http.response.status_code': 429,
          },
        })
      );
    } catch {
      // A diagnostic sink failure cannot change contact certainty or cause an upstream retry.
    }
  }
  return { upstreamHttpStatus: error.status };
}

/** Maps one failed tool request while retaining its upstream effect certainty. */
function normalizeMcpCallError(
  error: unknown,
  upstreamEffect: WorkerMcpUpstreamEffect,
  cancelled = false
): WorkerMcpGatewayCallError {
  const diagnostics = mcpHttpFailureDiagnostics(error);
  if (cancelled) {
    return new WorkerMcpGatewayCallError(
      'mcp-call-failed',
      'MCP tool call failed.',
      503,
      upstreamEffect,
      true,
      false,
      diagnostics
    );
  }
  if (error instanceof McpHttpResponseTooLargeError) {
    if (upstreamEffect === 'not-contacted') {
      return new WorkerMcpGatewayCallError(
        'mcp-server-unavailable',
        'MCP server is unavailable.',
        503,
        'not-contacted',
        false,
        error.credentialsMaterialized
      );
    }
    return new WorkerMcpGatewayCallError(
      'mcp-result-too-large',
      MCP_RESULT_TOO_LARGE_MESSAGE,
      413,
      'contacted',
      false,
      error.credentialsMaterialized
    );
  }
  if (error instanceof WorkerMcpGatewayCallError) return error;
  if (error instanceof WorkerControlGatewayError || error instanceof OperationError) {
    return new WorkerMcpGatewayCallError(
      error.code,
      error.message,
      error.status,
      upstreamEffect,
      cancelled,
      false,
      error instanceof McpCredentialRefusal ? error : {}
    );
  }
  if (isMcpTimeout(error)) {
    return new WorkerMcpGatewayCallError(
      'mcp-timeout',
      'MCP request timed out.',
      504,
      upstreamEffect,
      cancelled
    );
  }
  if (diagnostics.upstreamHttpStatus === 429) {
    return new WorkerMcpGatewayCallError(
      'mcp-rate-limited',
      'MCP server rate-limited the request. Wait before retrying.',
      429,
      upstreamEffect,
      cancelled,
      false,
      diagnostics
    );
  }
  return new WorkerMcpGatewayCallError(
    upstreamEffect === 'not-contacted' ? 'mcp-server-unavailable' : 'mcp-call-failed',
    upstreamEffect === 'not-contacted' ? 'MCP server is unavailable.' : 'MCP tool call failed.',
    503,
    upstreamEffect,
    cancelled,
    false,
    diagnostics
  );
}
