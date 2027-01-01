import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import {
  type ClientHttp2Session,
  type ClientHttp2Stream,
  connect,
  constants as http2Constants,
  type IncomingHttpHeaders,
} from 'node:http2';
import { createServer, type Server as NetServer, type Socket } from 'node:net';

import { constants as zlibConstants, zstdDecompress } from 'node:zlib';

import {
  type AgentEnvironmentCredentialDeclaration,
  AgentEnvironmentCredentialDeclarationSchema,
} from '@openkit/config-schema';
import { isRecord } from '@openkit/protocol';
import {
  type WorkerCredentialHelperCommand,
  type WorkerCredentialHelperReply,
  WorkerCredentialHelperReplySchema,
  type WorkerLineage,
  WorkerLineageSchema,
  WorkerShimDesiredSetSchema,
  WorkerShimInventorySchema,
} from '@openkit/worker-protocol';
import { openActionClient } from './action-client.js';
import type { WorkerInferenceRuntimeHintMapping } from './adapter-registry.js';
import type { WorkerControlFetch } from './control-client.js';
import { type CredentialAgentSocket, openCredentialAgent } from './credential-helper-agent.js';
import {
  credentialHelperReplyValues,
  selectCredentialHelper,
} from './credential-helper-binding.js';
import { CREDENTIAL_HELPER_NATIVE_PATH } from './credential-helper-client.js';
import { LifecycleDeadline } from './lifecycle-deadline.js';
import type {
  WorkerShimDesiredSet,
  WorkerShimInventory,
  WorkerShimSession,
} from './worker-shim-port.js';

const INTEGRATION_READY_TIMEOUT_MS = 10_000;
const CONNECTION_RECEIVE_WINDOW_BYTES = 5 * 1024 * 1024;
const PER_STREAM_RECEIVE_WINDOW_BYTES = 256 * 1024;
const WORKER_CONTROL_MAX_BYTES = 1024 * 1024;
const WORKER_SHIM_OUTAGE_MS = 300_000;
const INFERENCE_MAX_BYTES = 16 * 1024 * 1024;
/** Per-request collection limit, independent of the capability family DATA reservation. */
const CAPABILITY_MAX_BYTES = 512 * 1024;
const MAX_HTTP2_WRITE_BYTES = 64 * 1024;
const LOOPBACK_CREDENTIAL_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'connection',
  'host',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Fixed image-owned loopback target dialed by the stock OpenShell Supervisor. */
export const SANDBOX_INTEGRATION_TARGET = '127.0.0.1:17891' as const;

/** Fixed image-owned HTTP/1 ingress used only by native inference and capability clients. */
export const SANDBOX_NATIVE_INFERENCE_TARGET = '127.0.0.1:17892' as const;

/** Fixed native inference base URL a resident runtime calls with its inference loopback credential. */
export const SANDBOX_NATIVE_INFERENCE_BASE_URL = `http://${SANDBOX_NATIVE_INFERENCE_TARGET}/inference/v1`;

/** Fixed native capability base URL; an MCP server id follows `/mcp/`. */
export const SANDBOX_NATIVE_CAPABILITY_BASE_URL = `http://${SANDBOX_NATIVE_INFERENCE_TARGET}/capabilities`;

/**
 * Bound on the Turn-barrier drain of one AgentSession's in-flight loopback requests, owned by
 * Worker Agent Capability; requests still open when it expires are cut and their results refused.
 */
export const SANDBOX_TURN_DRAIN_MS = 10_000;

/** Complete route surface carried by the sandbox's single standard HTTP/2 session. */
export const SANDBOX_INTEGRATION_ROUTE_NAMESPACES = [
  '/worker-control/',
  '/inference/',
  '/capabilities/',
] as const;

type RouteFamily = 'capability' | 'worker-control' | 'inference';

const HARNESS_CONTROL_PATHS = new Set([
  '/worker-control/harness/poll',
  '/worker-control/harness/result',
]);

/** Immutable authority selectors and the existing session's confidentiality-only comparison owner. */
export interface CredentialHelperTurnBinding {
  readonly lineage: WorkerLineage;
  readonly declarations: readonly AgentEnvironmentCredentialDeclaration[];
  readonly registerCredentialValues: (values: readonly string[]) => void;
}

/** The three upstream route tokens of the Turn bound to one AgentSession. */
interface BoundTurnRoutes {
  readonly capabilityToken: string;
  readonly controlToken: string;
  /** Set at the Turn barrier; new loopback requests are refused from then on. */
  draining: boolean;
  readonly inferenceToken: string;
  readonly helper?: CredentialHelperTurnBinding;
  actions?: ReturnType<typeof openActionClient>;
  readonly observeInput?: (
    path: string,
    request: Record<string, unknown>,
    kind?: string
  ) => Promise<void>;
}

/** One AgentSession's session loopback credentials and its current Turn binding. */
interface LoopbackSession {
  readonly capabilityCredential: string;
  readonly inferenceCredential: string;
  readonly inferenceRequestKindHeader?: string;
  /** Mapping owned by the adapter bound at session registration. */
  readonly inferenceRuntimeHintMapping?: WorkerInferenceRuntimeHintMapping;
  /** In-flight native requests attributed to the bound Turn. */
  readonly inflight: Set<AbortController>;
  turn: BoundTurnRoutes | null;
  agent?: Promise<CredentialAgentSocket>;
}

/** One streaming response returned by the route-bound Integration client. */
type SandboxIntegrationResponse = {
  /** Streaming HTTP/2 response body. */
  body: ClientHttp2Stream;
  /** HTTP response headers. */
  headers: IncomingHttpHeaders;
  /** Whether the HTTP status is successful. */
  ok: boolean;
  /** HTTP response status. */
  status: number;
};

/** One staged local exchange of an encoded inventory for a streamed desired set. */
type WorkerShimPollPeer = (
  inventory: string,
  signal: AbortSignal
) => Promise<AsyncIterable<Uint8Array>>;

/** Fences and bounds local poll exchanges before the caller can apply any desired work. */
export class WorkerShimPollCarrier {
  private generation = -1;
  private revision = -1;
  private outage: LifecycleDeadline | undefined;
  private retired = false;

  /** Starts one carrier owner for the lifetime of an authenticated Sandbox incarnation. */
  public constructor(private readonly incarnationId: string) {}

  /** Installs a newer authenticated carrier while retaining the outstanding outage deadline. */
  public attach(session: WorkerShimSession): void {
    this.requireLive();
    if (
      session.sandboxIncarnationId !== this.incarnationId ||
      !Number.isSafeInteger(session.connectionGeneration) ||
      session.connectionGeneration <= this.generation
    )
      throw new Error('Worker Shim carrier is stale.');
    this.generation = session.connectionGeneration;
    this.revision = -1;
  }

  /** Applies one complete reply. The receiver calls begin immediately before its first effect, after any awaited preparation. */
  public async poll<T>(
    inventory: WorkerShimInventory,
    exchange: WorkerShimPollPeer,
    apply: (desired: WorkerShimDesiredSet, begin: () => void) => T | Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const sent = WorkerShimInventorySchema.parse(inventory);
    const sentSession = sent.session;
    this.requireCurrent(sentSession);
    signal?.throwIfAborted();
    const encoded = JSON.stringify(sent);
    this.outage ??= new LifecycleDeadline(WORKER_SHIM_OUTAGE_MS);
    const deadline = this.outage;
    const expiry = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const reason = new Error('Worker Shim poll outage expired.');
        expiry.abort(reason);
        reject(reason);
      }, Math.ceil(deadline.remainingMs()));
    });
    const requestSignal = signal ? AbortSignal.any([signal, expiry.signal]) : expiry.signal;
    let desired: WorkerShimDesiredSet;
    try {
      const bytes = await Promise.race([
        expired,
        exchange(encoded, requestSignal).then((body) =>
          collectBoundedBody(
            body,
            WORKER_CONTROL_MAX_BYTES,
            'Worker Shim',
            undefined,
            expiry.signal
          )
        ),
      ]);
      requestSignal.throwIfAborted();
      try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        const parsed = WorkerShimDesiredSetSchema.parse(JSON.parse(text));
        desired = {
          ...parsed,
          interrupts: parsed.interrupts.map(({ cause, ...interrupt }) =>
            cause === undefined ? interrupt : { ...interrupt, cause }
          ),
        };
      } catch {
        // An abandoned exchange cannot retire the current carrier.
        this.requireCurrent(sentSession, deadline);
        if (this.revision < 0) this.retired = true;
        throw new TypeError('Worker Shim peer returned an unsupported desired set.');
      }
    } finally {
      clearTimeout(timer);
    }
    const requireAdmissible = () => {
      this.requireCurrent(sentSession, deadline);
      this.requireCurrent(desired.session);
      if (desired.revision <= this.revision) throw new Error('Worker Shim revision is stale.');
    };
    requireAdmissible();
    return apply(desired, () => {
      // A receiver can wait after hand-off, so claim the revision at effect entry.
      requireAdmissible();
      requestSignal.throwIfAborted();
      this.revision = desired.revision;
      this.outage = undefined;
    });
  }

  /** Checks the authenticated identity before issuing or applying a reply. */
  private requireCurrent(session: WorkerShimSession, deadline = this.outage): void {
    this.requireLive(deadline);
    if (
      session.sandboxIncarnationId !== this.incarnationId ||
      session.connectionGeneration !== this.generation
    )
      throw new Error('Worker Shim carrier is stale.');
  }

  /** An expired outage retires this incarnation's carrier owner. */
  private requireLive(deadline = this.outage): void {
    if (deadline?.remainingMs() === 0) {
      if (deadline === this.outage) this.retired = true;
      throw new Error('Worker Shim poll outage expired.');
    }
    if (this.retired) throw new Error('Worker Shim carrier is retired.');
  }
}

/**
 * Detects exact route credential material in a candidate output.
 *
 * @param output Output candidate, or null when the adapter produced none.
 * @param credentialValues Exact child credential values that must never be persisted.
 * @returns True when the candidate contains any exact non-empty credential value.
 */
export function containsExactCredentialValue(
  output: string | null,
  credentialValues: readonly string[]
): boolean {
  return Boolean(
    output &&
      credentialValues
        .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
        .some((value) => value && output.includes(value))
  );
}

/** One accepted socket and its single standard HTTP/2 client session. */
export class SandboxIntegrationClient {
  private acceptedSocket: Socket | null = null;
  private readonly loopbackSessions = new Map<string, LoopbackSession>();
  private readonly nativeRequests = new Set<AbortController>();
  private readonly nativeServer: HttpServer;
  private readyState = false;
  private readyReject!: (reason?: unknown) => void;
  private readyResolve!: () => void;
  private readonly readyTimer: ReturnType<typeof setTimeout>;
  private readonly server: NetServer;
  private session: ClientHttp2Session | null = null;
  private closed = false;

  /** Resolves only after the stock bridge completes the HTTP/2 handshake. */
  public readonly ready: Promise<void>;

  /** Worker-control fetch seam that preserves the existing retry and sequence owner. */
  public readonly workerControlFetch: WorkerControlFetch;

  /**
   * Creates one fixed listener and credential-separated route client.
   *
   * @param server Fixed Supervisor bridge listener.
   * @param nativeServer Fixed native inference listener.
   */
  public constructor(server: NetServer, nativeServer: HttpServer) {
    this.server = server;
    this.nativeServer = nativeServer;
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.readyTimer = setTimeout(() => {
      this.readyReject(new Error('Sandbox Integration readiness timed out.'));
      void this.close();
    }, INTEGRATION_READY_TIMEOUT_MS);
    this.workerControlFetch = async (path, init) => {
      if (HARNESS_CONTROL_PATHS.has(path)) {
        throw new TypeError('Worker-control fetch cannot call a private Harness route.');
      }
      const response = await this.request(path, init);
      init.signal?.throwIfAborted();
      const read = async () => {
        const collected = await collectBoundedResponse(
          response,
          WORKER_CONTROL_MAX_BYTES,
          'Worker-control'
        );
        init.signal?.throwIfAborted();
        return collected.text();
      };
      if (path === '/worker-control/heartbeat') {
        // Core sends the final status after the heartbeat decision. Bound and validate the body independently.
        let body: Promise<string> | undefined;
        return {
          ok: response.ok,
          status: response.status,
          text: () => (body ??= read()),
        };
      }
      const text = await read();
      return { ok: response.ok, status: response.status, text: async () => text };
    };
    nativeServer.on('request', (request, response) => {
      void this.handleNativeRoute(request, response).catch(() => response.destroy());
    });
  }

  /** Credential-free Harness fetch; one caller-owned signal bounds headers and body collection. */
  public async harnessControlFetch(
    path: string,
    init: Parameters<WorkerControlFetch>[1]
  ): Promise<Awaited<ReturnType<WorkerControlFetch>>> {
    if (!HARNESS_CONTROL_PATHS.has(path)) {
      throw new TypeError('Sandbox Integration rejected a non-private Harness route.');
    }
    const response = await this.request(path, init);
    init.signal?.throwIfAborted();
    const collected = await collectBoundedResponse(
      response,
      WORKER_CONTROL_MAX_BYTES,
      'Harness-control'
    );
    // A complete body can survive CANCEL after headers; abandonment still refuses its contents.
    init.signal?.throwIfAborted();
    return collected;
  }

  /**
   * Registers one AgentSession's two session loopback credentials delivered by `session.open`.
   *
   * @param launchId Exact AgentSession the credentials belong to.
   * @param credentials The inference and capability loopback credentials.
   */
  public registerSessionLoopback(
    launchId: string,
    credentials: {
      readonly capabilityCredential: string;
      readonly inferenceCredential: string;
      readonly inferenceRequestKindHeader?: string;
      readonly inferenceRuntimeHintMapping?: WorkerInferenceRuntimeHintMapping;
    }
  ): void {
    const { capabilityCredential, inferenceCredential } = credentials;
    if (
      !LOOPBACK_CREDENTIAL_PATTERN.test(capabilityCredential) ||
      !LOOPBACK_CREDENTIAL_PATTERN.test(inferenceCredential) ||
      capabilityCredential === inferenceCredential
    ) {
      throw new Error('Sandbox Integration requires two distinct session loopback credentials.');
    }
    if (this.loopbackSessions.has(launchId)) {
      throw new Error('Sandbox Integration AgentSession loopback is already registered.');
    }
    for (const session of this.loopbackSessions.values()) {
      if (
        [session.capabilityCredential, session.inferenceCredential].some(
          (value) => value === capabilityCredential || value === inferenceCredential
        )
      ) {
        throw new Error('Sandbox Integration session loopback credential is already in use.');
      }
    }
    this.loopbackSessions.set(launchId, {
      capabilityCredential,
      inferenceCredential,
      ...(credentials.inferenceRequestKindHeader
        ? { inferenceRequestKindHeader: credentials.inferenceRequestKindHeader }
        : {}),
      ...(credentials.inferenceRuntimeHintMapping
        ? { inferenceRuntimeHintMapping: credentials.inferenceRuntimeHintMapping }
        : {}),
      inflight: new Set(),
      turn: null,
    });
  }

  /**
   * Destroys one AgentSession's loopback credentials at `session.close`, cutting any request.
   *
   * @param launchId Exact closed AgentSession.
   */
  public destroySessionLoopback(launchId: string): void {
    const session = this.loopbackSessions.get(launchId);
    if (!session) {
      return;
    }
    void this.clearTurnRouteTokens(launchId)?.catch(() => undefined);
    this.loopbackSessions.delete(launchId);
    void session.agent?.then((agent) => agent.close()).catch(() => undefined);
  }

  /**
   * Binds the three distinct upstream route tokens of one AgentSession's active Turn.
   *
   * @param launchId AgentSession whose loopback requests the Turn now authorizes.
   * @param tokens The Turn's upstream worker-control, inference, and capability tokens.
   */
  public bindTurnRouteTokens(
    launchId: string,
    tokens: {
      readonly capabilityToken: string;
      readonly controlToken: string;
      readonly inferenceToken: string;
    },
    helper?: CredentialHelperTurnBinding,
    actionClient?: Parameters<typeof openActionClient>[0],
    observeInput?: BoundTurnRoutes['observeInput']
  ): void | Promise<void> {
    const session = this.loopbackSessions.get(launchId);
    if (!session) {
      throw new Error('Sandbox Integration AgentSession loopback is not registered.');
    }
    if (session.turn) {
      throw new Error('Sandbox Integration Turn route tokens are already bound.');
    }
    const { capabilityToken, controlToken, inferenceToken } = tokens;
    if (
      !capabilityToken ||
      !controlToken ||
      !inferenceToken ||
      new Set([capabilityToken, controlToken, inferenceToken]).size !== 3
    ) {
      throw new Error('Sandbox Integration requires distinct non-empty Turn route tokens.');
    }
    const binding = helper
      ? {
          lineage: WorkerLineageSchema.parse(helper.lineage),
          declarations: helper.declarations.map((declaration) =>
            AgentEnvironmentCredentialDeclarationSchema.parse(declaration)
          ),
          registerCredentialValues: helper.registerCredentialValues,
        }
      : undefined;
    if (
      binding &&
      (binding.lineage.launchId !== launchId ||
        typeof binding.registerCredentialValues !== 'function')
    )
      throw new Error('Credential unavailable.');
    session.turn = {
      capabilityToken,
      controlToken,
      draining: false,
      inferenceToken,
      ...(binding ? { helper: binding } : {}),
      ...(observeInput ? { observeInput } : {}),
    };
    if (!actionClient) return;
    const turn = session.turn;
    const current = () =>
      session.turn === turn && !turn.draining && !this.closed && !actionClient.signal.aborted;
    turn.actions = openActionClient(actionClient, CAPABILITY_MAX_BYTES, async (params, signal) => {
      if (!current()) throw new Error('Turn closed.');
      const id = randomUUID();
      const response = await this.request('/capabilities/mcp/openkit-generative', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${turn.capabilityToken}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }),
        signal,
      });
      const bytes = await collectResponseBytes(response, CAPABILITY_MAX_BYTES, 'Action');
      const body: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      );
      if (
        !current() ||
        !response.ok ||
        !isRecord(body) ||
        body.jsonrpc !== '2.0' ||
        body.id !== id ||
        'error' in body ||
        !isRecord(body.result) ||
        !isRecord(body.result.structuredContent)
      )
        throw new Error('Action outcome unknown.');
      const result = body.result.structuredContent;
      const output = JSON.stringify(result);
      if (
        containsExactCredentialValue(output, [
          turn.capabilityToken,
          turn.controlToken,
          turn.inferenceToken,
          session.capabilityCredential,
          session.inferenceCredential,
        ])
      )
        throw new Error('Action output refused.');
      const { isError } = body.result;
      if (result.status === 'login-required') {
        const { outcome, renewer } = result;
        const { content } = body.result;
        if (
          response.status === 200 &&
          isError === true &&
          (params.name === 'action_read' || params.name === 'action_call') &&
          Object.keys(result).length === 3 &&
          (outcome === 'failed' || (outcome === 'unknown' && params.name === 'action_call')) &&
          (renewer === null || (typeof renewer === 'string' && renewer.trim())) &&
          Array.isArray(content) &&
          content.length === 1 &&
          isRecord(content[0]) &&
          content[0].type === 'text' &&
          content[0].text === output
        )
          return { status: 'login-required', outcome, renewer };
        throw new Error('Action outcome unknown.');
      }
      if (result.status === 'pending-approval') {
        const { requestId, nextStep } = result;
        if (
          response.status === 200 &&
          isError === true &&
          (params.name === 'action_read' || params.name === 'action_call') &&
          Object.keys(result).length === 3 &&
          typeof requestId === 'string' &&
          requestId.trim() &&
          requestId !== id &&
          typeof nextStep === 'string' &&
          nextStep.trim()
        )
          return { outcome: 'pending-approval', requestId, nextStep };
        throw new Error('Action outcome unknown.');
      }
      if (isError !== undefined && isError !== false) throw new Error('Action outcome unknown.');
      return { outcome: 'success', result };
    });
    return turn.actions.then(async (actions) => {
      if (!current()) {
        await actions.close();
        throw new Error('Turn closed.');
      }
    });
  }

  /** Opens only this AgentSession's socket; every request still requires a current Turn. */
  public async openCredentialAgentSocket(launchId: string): Promise<string> {
    const session = this.loopbackSessions.get(launchId);
    if (!session) throw new Error('Credential unavailable.');
    const call = async (command: WorkerCredentialHelperCommand) => {
      const turn = session.turn;
      if (!turn?.helper || turn.draining || this.loopbackSessions.get(launchId) !== session)
        throw new Error('Credential unavailable.');
      const abort = new AbortController();
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]);
      session.inflight.add(abort);
      try {
        const declarations = turn.helper.declarations.filter(
          (declaration) => declaration.visibility === 'external-handle'
        );
        const identities: { keyBlob: Buffer; comment: string }[] = [];
        const matches: AgentEnvironmentCredentialDeclaration[] = [];
        for (const declaration of declarations) {
          const selected = selectCredentialHelper([declaration], {
            protocol: 'ssh-agent',
            operation: 'identities',
          });
          const reply = await this.exchangeCredentialHelper(session, turn, selected, signal);
          if (!('identities' in reply)) throw new Error('Credential unavailable.');
          for (const identity of reply.identities) {
            identities.push({
              keyBlob: Buffer.from(identity.keyBlob, 'base64'),
              comment: identity.comment,
            });
            if (command.operation === 'sign' && identity.keyBlob === command.keyBlob)
              matches.push(declaration);
          }
        }
        if (command.operation === 'identities') return identities;
        if (
          command.protocol !== 'ssh-agent' ||
          command.operation !== 'sign' ||
          matches.length !== 1
        )
          throw new Error('Credential unavailable.');
        const selected = selectCredentialHelper(matches, command);
        const signed = await this.exchangeCredentialHelper(session, turn, selected, signal);
        if (!('signature' in signed)) throw new Error('Credential unavailable.');
        return Buffer.from(signed.signature, 'base64');
      } finally {
        session.inflight.delete(abort);
      }
    };
    session.agent ??= openCredentialAgent({
      kind: 'ssh',
      callbacks: {
        identities: () => call({ protocol: 'ssh-agent', operation: 'identities' }),
        sign: (request) => {
          if (request.flags !== 0 && request.flags !== 2 && request.flags !== 4)
            throw new Error('Credential unavailable.');
          return call({
            protocol: 'ssh-agent',
            operation: 'sign',
            keyBlob: request.keyBlob.toString('base64'),
            data: request.data.toString('base64'),
            flags: request.flags,
          });
        },
      },
    });
    const agent = await session.agent;
    if (this.loopbackSessions.get(launchId) !== session) {
      await agent.close();
      throw new Error('Credential unavailable.');
    }
    return agent.path;
  }

  /** Collect and validate before either the child or native codec receives any bytes. */
  private async exchangeCredentialHelper(
    session: LoopbackSession,
    turn: BoundTurnRoutes,
    selected: { declarationId: string; request: WorkerCredentialHelperCommand },
    signal: AbortSignal
  ): Promise<WorkerCredentialHelperReply> {
    const current = () => {
      signal.throwIfAborted();
      if (!turn.helper || session.turn !== turn || turn.draining)
        throw new Error('Credential unavailable.');
      return turn.helper;
    };
    const helper = current();
    const upstream = await this.request(CREDENTIAL_HELPER_NATIVE_PATH, {
      method: 'POST',
      headers: { authorization: `Bearer ${turn.controlToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ lineage: helper.lineage, ...selected }),
      signal,
    });
    const cacheControl = upstream.headers['cache-control'];
    const contentType = upstream.headers['content-type'];
    if (
      !upstream.ok ||
      typeof cacheControl !== 'string' ||
      !cacheControl.split(',').some((value) => value.trim() === 'no-store') ||
      typeof contentType !== 'string' ||
      !contentType.startsWith('application/json')
    ) {
      upstream.body.close(http2Constants.NGHTTP2_CANCEL);
      throw new Error('Credential unavailable.');
    }
    const response = await collectBoundedResponse(
      upstream,
      WORKER_CONTROL_MAX_BYTES,
      'Credential helper'
    );
    const reply = WorkerCredentialHelperReplySchema.parse(JSON.parse(await response.text()));
    const values = await credentialHelperReplyValues(selected.request, reply);
    await current().registerCredentialValues(values);
    current();
    return reply;
  }

  /**
   * Starts the Turn barrier: refuses new loopback requests, waits at most `timeoutMs` for the
   * in-flight ones, then cuts the rest so their results never reach the runtime.
   *
   * @param launchId AgentSession whose bound Turn reached its barrier.
   * @param timeoutMs Drain bound; the owner's value is {@link SANDBOX_TURN_DRAIN_MS}.
   * @returns The number of requests that were cut.
   */
  public async drainTurn(launchId: string, timeoutMs = SANDBOX_TURN_DRAIN_MS): Promise<number> {
    const session = this.loopbackSessions.get(launchId);
    if (!session?.turn) {
      return 0;
    }
    session.turn.draining = true;
    if (session.turn.actions) await (await session.turn.actions).close();
    const deadline = performance.now() + timeoutMs;
    while (session.inflight.size > 0 && performance.now() < deadline) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(1, Math.min(25, deadline - performance.now())))
      );
    }
    const cut = session.inflight.size;
    for (const request of session.inflight) {
      request.abort();
    }
    session.inflight.clear();
    return cut;
  }

  /**
   * Clears one AgentSession's Turn route tokens after its barrier.
   *
   * @param launchId AgentSession whose Turn ended.
   */
  public clearTurnRouteTokens(launchId: string): void | Promise<void> {
    const session = this.loopbackSessions.get(launchId);
    if (!session) {
      return;
    }
    const actions = session.turn?.actions;
    for (const request of session.inflight) {
      request.abort();
    }
    session.inflight.clear();
    session.turn = null;
    return actions?.then((client) => client.close());
  }

  /**
   * Accepts the sole stock bridge socket and starts the HTTP/2 client handshake.
   *
   * @param socket Supervisor-dialed loopback socket.
   */
  public accept(socket: Socket): void {
    if (this.closed || this.acceptedSocket) {
      socket.destroy();
      return;
    }

    this.acceptedSocket = socket;
    this.server.close();
    const session = connect('http://sandbox-integration', {
      createConnection: () => socket,
      settings: { enablePush: false, initialWindowSize: PER_STREAM_RECEIVE_WINDOW_BYTES },
    });
    this.session = session;
    session.once('connect', () => {
      session.setLocalWindowSize(CONNECTION_RECEIVE_WINDOW_BYTES);
      this.readyState = true;
      clearTimeout(this.readyTimer);
      this.readyResolve();
    });
    session.once('error', (error) => {
      this.readyReject(error);
      void this.close();
    });
    session.once('close', () => {
      if (!this.closed) {
        this.readyReject(new Error('Sandbox Integration session closed before readiness.'));
        void this.close();
      }
    });
  }

  /**
   * Sends one origin-form request over the accepted standard HTTP/2 session.
   *
   * @param path Exact route path under one accepted namespace.
   * @param init Method, route token, bounded body, and cancellation signal.
   * @returns Streaming HTTP/2 response.
   */
  public async request(
    path: string,
    init: {
      body?: string | Uint8Array | undefined;
      headers: Record<string, string>;
      method: string;
      signal?: AbortSignal | undefined;
    }
  ): Promise<SandboxIntegrationResponse> {
    await this.ready;
    init.signal?.throwIfAborted();
    const family = routeFamily(path);
    const bodyBytes =
      typeof init.body === 'string' ? Buffer.byteLength(init.body) : (init.body?.byteLength ?? 0);
    const maxBytes =
      family === 'worker-control'
        ? WORKER_CONTROL_MAX_BYTES
        : family === 'inference'
          ? INFERENCE_MAX_BYTES
          : CAPABILITY_MAX_BYTES;

    if (bodyBytes > maxBytes) {
      throw new TypeError(`Sandbox Integration ${family} request exceeds its byte bound.`);
    }
    if (HARNESS_CONTROL_PATHS.has(path)) {
      requireCredentialFreeHarnessHeaders(init.headers);
    } else {
      requireRouteToken(family, init.headers, this.boundTurns());
    }
    const session = this.session;
    if (!session || session.closed || session.destroyed) {
      throw new TypeError('Sandbox Integration session is not available.');
    }
    replenishConnectionWindow(session);

    const headers = Object.fromEntries(
      Object.entries(init.headers).map(([name, value]) => {
        const normalized = name.toLowerCase();
        if (normalized.startsWith(':') || FORBIDDEN_REQUEST_HEADERS.has(normalized)) {
          throw new TypeError('Sandbox Integration callers cannot override the HTTP/2 origin.');
        }
        return [normalized, value];
      })
    );
    const stream = session.request({
      ':method': init.method,
      ':path': path,
      ...headers,
    });

    return await responseForStream(stream, init.body, init.signal);
  }

  /** Relays one authenticated native HTTP/1 inference or capability request over the ready H2 session. */
  private async handleNativeRoute(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const path = request.url ?? '';
    if (path === CREDENTIAL_HELPER_NATIVE_PATH) response.setHeader('cache-control', 'no-store');
    if (!this.readyState) {
      rejectNativeRequest(request, response, 503);
      return;
    }
    if (request.method !== 'POST') {
      rejectNativeRequest(request, response, 405);
      return;
    }
    let family: RouteFamily;
    try {
      family = routeFamily(path);
      if (family === 'worker-control' && path !== CREDENTIAL_HELPER_NATIVE_PATH) {
        rejectNativeRequest(request, response, 404);
        return;
      }
    } catch {
      rejectNativeRequest(request, response, 404);
      return;
    }
    let headers: Record<string, string>;
    let session: LoopbackSession;
    try {
      headers = nativeRequestHeaders(request);
      session = this.requireLoopbackSession(family, headers.authorization);
    } catch {
      rejectNativeRequest(request, response, 401);
      return;
    }
    const turn = session.turn;
    if (!turn || turn.draining) {
      // Idle supplies no authority: with no Turn bound every loopback request is refused.
      rejectNativeRequest(request, response, 403);
      return;
    }
    const maxBytes =
      family === 'inference'
        ? INFERENCE_MAX_BYTES
        : family === 'worker-control'
          ? WORKER_CONTROL_MAX_BYTES
          : CAPABILITY_MAX_BYTES;
    const declaredLength = Number(request.headers['content-length'] ?? 0);
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 0 || declaredLength > maxBytes) {
      rejectNativeRequest(request, response, 413);
      return;
    }

    const abort = new AbortController();
    const cancel = () => abort.abort();
    const cancelIfIncomplete = () => {
      if (!response.writableEnded) {
        cancel();
      }
    };
    // A cut covers the whole HTTP/1 lifetime: a body still uploading and a response still
    // streaming end at once, and no late byte reaches the runtime or a later Turn.
    const cut = () => {
      request.destroy();
      response.destroy();
    };
    this.nativeRequests.add(abort);
    session.inflight.add(abort);
    abort.signal.addEventListener('abort', cut, { once: true });
    request.once('aborted', cancel);
    response.once('close', cancelIfIncomplete);
    try {
      let body = await collectNativeRequest(request, maxBytes);
      if (family === 'worker-control') {
        if (!turn.helper) throw new Error('Credential unavailable.');
        const selected = selectCredentialHelper(
          turn.helper.declarations,
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
        );
        const reply = await this.exchangeCredentialHelper(session, turn, selected, abort.signal);
        response.writeHead(200, {
          'cache-control': 'no-store',
          'content-type': 'application/json',
        });
        response.end(JSON.stringify(reply));
        return;
      }
      if (family === 'inference') {
        try {
          const header = session.inferenceRequestKindHeader;
          const kind = header ? headers[header] : undefined;
          if (header) delete headers[header];
          body = await normalizeNativeInference(
            body,
            headers,
            session.inferenceRuntimeHintMapping,
            async (parsed) => {
              abort.signal.throwIfAborted();
              if (turn === session.turn && !turn.draining)
                await turn.observeInput?.(path, parsed, kind);
            }
          );
        } catch (error) {
          sendNativeError(response, error instanceof RangeError ? 413 : 400);
          return;
        }
      }
      abort.signal.throwIfAborted();
      headers.authorization = `Bearer ${family === 'inference' ? turn.inferenceToken : turn.capabilityToken}`;
      const upstream = await this.request(path, {
        body,
        headers,
        method: 'POST',
        signal: abort.signal,
      });
      response.writeHead(upstream.status, nativeResponseHeaders(upstream.headers));
      for await (const chunk of upstream.body) {
        if (!response.write(chunk)) {
          await once(response, 'drain', { signal: abort.signal });
        }
      }
      response.end();
    } catch (error) {
      if (!abort.signal.aborted) {
        if (!response.headersSent) {
          sendNativeError(response, error instanceof RangeError ? 413 : 502);
        } else {
          response.destroy();
        }
      } else {
        // A cut request's result is refused: the runtime never receives its response.
        response.destroy();
      }
    } finally {
      abort.signal.removeEventListener('abort', cut);
      request.off('aborted', cancel);
      response.off('close', cancelIfIncomplete);
      this.nativeRequests.delete(abort);
      session.inflight.delete(abort);
    }
  }

  /** Lists the route tokens of every currently bound Turn. */
  private boundTurns(): BoundTurnRoutes[] {
    return [...this.loopbackSessions.values()].flatMap((session) =>
      session.turn ? [session.turn] : []
    );
  }

  /**
   * Maps one native bearer to the AgentSession that owns it for exactly that route family.
   *
   * @param family Route family of the requested path.
   * @param authorization The single native authorization header value.
   * @returns The owning AgentSession.
   */
  private requireLoopbackSession(
    family: RouteFamily,
    authorization: string | undefined
  ): LoopbackSession {
    const credential = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
    for (const session of this.loopbackSessions.values()) {
      const expected =
        family === 'inference' ? session.inferenceCredential : session.capabilityCredential;
      if (credential === expected) {
        return session;
      }
    }
    throw new TypeError(`Sandbox Integration rejected the ${family} loopback credential.`);
  }

  /** Closes both listeners, active native requests, accepted socket, and H2 session. */
  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    clearTimeout(this.readyTimer);
    this.readyReject(new Error('Sandbox Integration closed.'));
    this.server.close();
    this.nativeServer.closeAllConnections();
    this.nativeServer.close();
    for (const request of this.nativeRequests) {
      request.abort();
    }
    this.nativeRequests.clear();
    const agents = [...this.loopbackSessions.values()].flatMap((session) => [
      ...(session.agent ? [session.agent] : []),
      ...(session.turn?.actions ? [session.turn.actions] : []),
    ]);
    for (const id of this.loopbackSessions.keys()) this.destroySessionLoopback(id);
    await Promise.allSettled(agents.map(async (agent) => (await agent).close()));
    this.session?.destroy();
    this.acceptedSocket?.destroy();
  }
}

/**
 * Opens the fixed sandbox-loopback Integration listener.
 *
 * @param options Optional supervisor cancellation.
 * @returns Route client with bounded readiness and definite close.
 */
export async function openSandboxIntegration(
  options: { signal?: AbortSignal | undefined } = {}
): Promise<SandboxIntegrationClient> {
  options.signal?.throwIfAborted();

  const server = createServer({ allowHalfOpen: true });
  const nativeServer = createHttpServer();
  const client = new SandboxIntegrationClient(server, nativeServer);
  const target = new URL(`http://${SANDBOX_INTEGRATION_TARGET}`);
  const nativeTarget = new URL(`http://${SANDBOX_NATIVE_INFERENCE_TARGET}`);
  server.on('connection', (socket) => client.accept(socket));
  try {
    await Promise.all([listen(server, target), listen(nativeServer, nativeTarget)]);
  } catch (error) {
    void client.ready.catch(() => undefined);
    await client.close();
    throw error;
  }
  server.on('error', () => void client.close());
  nativeServer.on('error', () => void client.close());

  if (options.signal?.aborted) {
    void client.ready.catch(() => undefined);
    await client.close();
    options.signal.throwIfAborted();
  }
  options.signal?.addEventListener('abort', () => void client.close(), { once: true });
  return client;
}

/** Binds one fixed listener and rejects startup when its port is unavailable. */
function listen(server: NetServer | HttpServer, target: URL): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => reject(error);
    server.once('error', fail);
    server.listen(Number(target.port), target.hostname, () => {
      server.off('error', fail);
      resolve();
    });
  });
}

/** Restores consumed connection credit before opening the next bounded stream. */
function replenishConnectionWindow(session: ClientHttp2Session): void {
  const receivedBytes = session.state.effectiveRecvDataLength ?? 0;
  if (receivedBytes > 0) {
    session.setLocalWindowSize(CONNECTION_RECEIVE_WINDOW_BYTES + receivedBytes);
  }
}

/** Returns the exact route family or rejects non-origin and undeclared paths. */
function routeFamily(path: string): RouteFamily {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('#')) {
    throw new TypeError('Sandbox Integration accepts only origin-form route paths.');
  }
  const pathname = path.split('?', 1)[0] ?? '';
  if (pathname.startsWith('/worker-control/')) {
    return 'worker-control';
  }
  if (pathname.startsWith('/inference/')) {
    return 'inference';
  }
  if (pathname.startsWith('/capabilities/')) {
    return 'capability';
  }
  throw new TypeError('Sandbox Integration route namespace is not declared.');
}

/** Rejects a bearer that is not the same-family route token of a currently bound Turn. */
function requireRouteToken(
  family: RouteFamily,
  headers: Record<string, string>,
  turns: readonly BoundTurnRoutes[]
): void {
  const authorization = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === 'authorization'
  )?.[1];
  const expected = turns.map((turn) =>
    family === 'worker-control'
      ? turn.controlToken
      : family === 'inference'
        ? turn.inferenceToken
        : turn.capabilityToken
  );
  if (expected.length === 0) {
    throw new TypeError(`Sandbox Integration ${family} route token is not bound.`);
  }
  if (!expected.some((token) => authorization === `Bearer ${token}`)) {
    throw new TypeError(`Sandbox Integration rejected the ${family} route token.`);
  }
}

/** Rejects credentials and client binding authority on the private Harness carriage. */
function requireCredentialFreeHarnessHeaders(headers: Record<string, string>): void {
  for (const name of Object.keys(headers)) {
    const normalized = name.toLowerCase();
    if (normalized === 'authorization' || normalized === 'x-openkit-harness-binding') {
      throw new TypeError('Private Harness carriage must remain credential-free.');
    }
  }
}

/** Projects safe native HTTP/1 headers without hop-by-hop or duplicate authorization fields. */
function nativeRequestHeaders(request: IncomingMessage): Record<string, string> {
  const authorizationCount = request.rawHeaders.filter(
    (value, index) => index % 2 === 0 && value.toLowerCase() === 'authorization'
  ).length;
  if (authorizationCount !== 1) {
    throw new TypeError('Native inference requires one authorization header.');
  }
  const connectionHeaders = new Set(
    (request.headers.connection ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean)
  );
  return Object.fromEntries(
    Object.entries(request.headers).flatMap(([name, value]) => {
      const normalized = name.toLowerCase();
      if (
        value === undefined ||
        FORBIDDEN_REQUEST_HEADERS.has(normalized) ||
        connectionHeaders.has(normalized)
      ) {
        return [];
      }
      return [[normalized, Array.isArray(value) ? value.join(', ') : value]];
    })
  );
}

/** Collects one encoded native request under the semantic aggregate bound. */
async function collectNativeRequest(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk as Uint8Array);
    bytes += buffer.byteLength;
    if (bytes > maxBytes) {
      throw new RangeError('Native Integration request exceeds its byte bound.');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, bytes);
}

/** Projects end-to-end response headers from H2 onto the local HTTP/1 response. */
function nativeResponseHeaders(headers: IncomingHttpHeaders): NodeJS.Dict<string | string[]> {
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name, value]) =>
        value !== undefined && !name.startsWith(':') && !FORBIDDEN_REQUEST_HEADERS.has(name)
    )
  );
}

/** Returns one value-free local admission or relay failure. */
function sendNativeError(response: ServerResponse, status: number): void {
  response.writeHead(status, { 'content-length': '0' });
  response.end();
}

/** Drains one locally rejected request without opening an outer stream. */
function rejectNativeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  status: number
): void {
  request.resume();
  sendNativeError(response, status);
}

/** Cancels an oversized Integration stream before decoding any response text. */
function collectResponseBytes(
  response: SandboxIntegrationResponse,
  maxBytes: number,
  label: string
): Promise<Buffer> {
  return collectBoundedBody(response.body, maxBytes, label, () => {
    response.body.close(http2Constants.NGHTTP2_CANCEL);
  });
}

/** Collects one bounded Integration response into the existing fetch-shaped surface. */
async function collectBoundedResponse(
  response: SandboxIntegrationResponse,
  maxBytes: number,
  label: string
): Promise<Awaited<ReturnType<WorkerControlFetch>>> {
  const bytes = await collectResponseBytes(response, maxBytes, label);
  const text = bytes.toString('utf8');
  return { ok: response.ok, status: response.status, text: async () => text };
}

/** Collects the original bytes of one local or HTTP/2 response under its fixed byte limit. */
async function collectBoundedBody(
  body: AsyncIterable<Uint8Array>,
  maxBytes: number,
  label: string,
  onOversize?: () => void,
  signal?: AbortSignal
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    signal?.throwIfAborted();
    for await (const chunk of body) {
      signal?.throwIfAborted();
      const buffer = Buffer.from(chunk);
      bytes += buffer.byteLength;
      if (bytes > maxBytes) {
        onOversize?.();
        throw new TypeError(`${label} response exceeds the Integration byte bound.`);
      }
      chunks.push(buffer);
    }
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError(`${label} response failed.`, { cause: error });
  }
  return Buffer.concat(chunks, bytes);
}

/** Resolves one response and normalizes stream failures to fetch transport errors. */
async function responseForStream(
  stream: ClientHttp2Stream,
  body: string | Uint8Array | undefined,
  signal: AbortSignal | undefined
): Promise<SandboxIntegrationResponse> {
  const response = new Promise<SandboxIntegrationResponse>((resolve, reject) => {
    let settled = false;
    const abort = () => {
      stream.close(http2Constants.NGHTTP2_CANCEL);
      if (!settled) {
        settled = true;
        reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      }
    };
    const cleanup = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
    stream.once('close', () => {
      cleanup();
      if (!settled) {
        settled = true;
        reject(new TypeError('Sandbox Integration request closed before response.'));
      }
    });
    stream.once('error', (error) => {
      if (!settled) {
        settled = true;
        reject(new TypeError('Sandbox Integration request failed.', { cause: error }));
      }
    });
    stream.once('response', (headers) => {
      if (settled) {
        return;
      }
      settled = true;
      const status = Number(headers[':status'] ?? 500);
      resolve({ body: stream, headers, ok: status >= 200 && status < 300, status });
    });
  });
  try {
    await writeRequestBody(stream, body, signal);
    return await response;
  } catch (error) {
    stream.close(http2Constants.NGHTTP2_CANCEL);
    throw error;
  }
}

/** Writes one bounded H2 request in fixed chunks while honoring peer backpressure. */
async function writeRequestBody(
  stream: ClientHttp2Stream,
  body: string | Uint8Array | undefined,
  signal: AbortSignal | undefined
): Promise<void> {
  const bytes = typeof body === 'string' ? Buffer.from(body) : body;
  if (bytes) {
    for (let offset = 0; offset < bytes.byteLength; offset += MAX_HTTP2_WRITE_BYTES) {
      signal?.throwIfAborted();
      if (!stream.write(bytes.subarray(offset, offset + MAX_HTTP2_WRITE_BYTES))) {
        await waitForHttp2Drain(stream, signal);
      }
    }
  }
  stream.end();
}

/** Waits for H2 request capacity and fails if the stream closes first. */
function waitForHttp2Drain(
  stream: ClientHttp2Stream,
  signal: AbortSignal | undefined
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const cleanup = () => {
      stream.off('close', closed);
      stream.off('drain', drained);
      stream.off('error', failed);
      signal?.removeEventListener('abort', aborted);
    };
    const aborted = () => {
      cleanup();
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    const closed = () => {
      cleanup();
      reject(new Error('Sandbox Integration request stream closed before drain.'));
    };
    const drained = () => {
      cleanup();
      resolve();
    };
    const failed = (error: Error) => {
      cleanup();
      reject(error);
    };
    stream.once('close', closed);
    stream.once('drain', drained);
    stream.once('error', failed);
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

/**
 * Applies only the registered adapter's mapping and removes native fields before Core.
 * The carriage field belongs to Integration: an unmapped runtime cannot supply one itself.
 * Unmapped opaque bodies retain their transport behavior; Core owns representation admission.
 *
 * @param body Bounded encoded native body.
 * @param headers Native headers, mutated only when the body is rewritten or fields consumed.
 * @param mapping The bound adapter's optional pinned mapping.
 * @returns Bounded JSON with at most one first-party normalized hint field.
 */
async function normalizeNativeInference(
  body: Buffer,
  headers: Record<string, string>,
  mapping: WorkerInferenceRuntimeHintMapping | undefined,
  observe: (request: Record<string, unknown>) => Promise<void>
): Promise<Buffer> {
  let request: Record<string, unknown>;
  try {
    const encoding = (headers['content-encoding'] ?? 'identity').trim().toLowerCase();
    let decoded = body;
    if (encoding === 'zstd') {
      decoded = await new Promise<Buffer>((resolve, reject) => {
        zstdDecompress(
          body,
          {
            maxOutputLength: INFERENCE_MAX_BYTES,
            params: { [zlibConstants.ZSTD_d_windowLogMax]: 24 },
          },
          (error, result) => (error ? reject(error) : resolve(result))
        );
      });
    } else if (encoding !== 'identity') {
      throw new Error('Unsupported native inference encoding.');
    }
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid native inference body.');
    }
    request = parsed as Record<string, unknown>;
  } catch (error) {
    if (!mapping) return body;
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      throw new RangeError('Native inference body exceeds its limit.');
    }
    throw error;
  }
  const suppliedCarriage = Object.hasOwn(request, 'openkit_runtime_hint');
  delete request.openkit_runtime_hint;
  if (!mapping && !suppliedCarriage) {
    await observe(request);
    return body;
  }
  if (mapping) {
    const hint = mapping.map(new Headers(headers), request);
    for (const name of mapping.headers) delete headers[name];
    for (const name of mapping.bodyFields) delete request[name];
    if (hint !== undefined) request.openkit_runtime_hint = hint;
  }
  const normalized = Buffer.from(JSON.stringify(request));
  if (normalized.length > INFERENCE_MAX_BYTES) {
    throw new RangeError('Native inference body exceeds its limit.');
  }
  delete headers['content-length'];
  delete headers['content-encoding'];
  await observe(request);
  return normalized;
}
