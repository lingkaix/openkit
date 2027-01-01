import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import type {
  Caller,
  Core,
  Person,
  Reply,
} from '../../../nanocore/src/test-support/core-process.js';
import {
  applyStandingConfig,
  configuredCorePorts,
  mergeBootConfig,
  ok,
  readStandingConfig,
} from '../../../nanocore/src/test-support/core-process.js';
import { releaseHostPorts, reserveHostPort } from '../../../nanocore/src/test-support/host-port.js';
import { createMcpHttpStub } from '../../../nanocore/src/test-support/mcp-http-stub.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../../../nanocore/src/test-support/model-provider-stub.js';
import {
  accepted,
  activateImage,
  enrollHost,
  OutsideHost,
  prepareImage,
  type WorkerScript,
} from '../../../nanocore/src/test-support/outside-host.js';

/** Owner session that a server-mode browser stack uses for public operations. */
export interface StandInOwner {
  readonly email: string;
  readonly password: string;
  readonly session: Caller;
  readonly token: string;
  readonly tokenId: string;
}

/** Running stand-in Host and the model provider that Worker Turns call. */
export interface StandInWorkers {
  readonly host: OutsideHost;
  readonly owner: StandInOwner;
  readonly place: { readonly port: number; readonly slots: string };
  readonly provider: ModelProvider;
  stop(): Promise<void>;
}

/** Single logical model declared by the Web e2e stand-in and simulator stacks for shipped Workers. */
export const STAND_IN_LOGICAL_MODEL = {
  id: 'core',
  displayName: 'Core',
} as const;

/** Starts the stand-in model that Worker Turns call. */
export function startStandInModel(): Promise<ModelProvider> {
  return startModelProvider(() => ({ text: 'The work is done.' }));
}

/** Publishes browser origins, publicBaseUrl, and sign-up on `server.runtime/default` via public `config.apply`. */
export async function applyServerRuntimeOriginPolicy(
  core: Core,
  caller: Caller,
  origins: readonly string[],
  publicBaseUrl: string
): Promise<void> {
  const key = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'server.runtime',
    instanceId: 'default',
  };
  const current = await readStandingConfig(core, caller, key);
  if (!current.currentRevisionId || !current.document) {
    throw new Error('Expected selected Server runtime configuration before browser origin setup.');
  }
  const existingOrigins = Array.isArray(current.document.server?.cors?.origins)
    ? (current.document.server.cors.origins as string[])
    : [];
  const mergedOrigins = [...new Set([...existingOrigins, ...origins])];
  await applyStandingConfig(
    core,
    caller,
    key,
    {
      ...current.document,
      auth: { ...(current.document.auth ?? {}), signup: { enabled: true } },
      server: {
        ...(current.document.server ?? {}),
        cors: { origins: mergedOrigins },
        publicBaseUrl,
      },
    },
    current,
    'Enable sign-up and trusted Web E2E browser origins on server.runtime/default.'
  );
}

/** Injectable hooks for deterministic, inert testing of Host setup cleanup. */
export interface ConfigureStandInHostOps {
  readonly readConfiguredPorts?: (dataRoot: string) => Promise<ReadonlySet<number>>;
  readonly reservePort?: (exclude: ReadonlySet<number>) => Promise<number>;
  readonly releasePorts?: () => void;
  readonly mkdir?: (path: string, options: { recursive: true }) => Promise<string | undefined>;
  readonly rm?: (path: string, options: { force: true; recursive: true }) => Promise<void>;
  readonly readFile?: (path: string, encoding: 'utf8') => Promise<string>;
  readonly writeFile?: (path: string, content: string) => Promise<void>;
}

/** Minimal Host lifecycle handle required by Worker setup and teardown. */
export interface StandInHostHandle {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
}

/** Injectable hooks for deterministic, inert testing of Worker startup and teardown. */
export interface StartStandInWorkersOps {
  readonly onHost?: (host: Pick<OutsideHost, 'disconnect'>) => void;
  readonly bootstrapOwner?: (
    coreUrl: string,
    dataRoot: string,
    origin: string
  ) => Promise<StandInOwner>;
  readonly createCore?: (coreUrl: string, dataRoot: string) => Core;
  readonly readServerConfig?: (path: string, encoding: 'utf8') => Promise<string>;
  readonly createHost?: (place: {
    readonly port: number;
    readonly slots: string;
  }) => StandInHostHandle;
  readonly prepare?: (
    core: Core,
    host: OutsideHost,
    administrator: Person
  ) => Promise<{ readonly state: string; readonly result: unknown }>;
  readonly activate?: (core: Core, administrator: Person, result: unknown) => Promise<Reply>;
  readonly releasePorts?: () => void;
}

function formatWorkerError(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function combineWithCleanupError(primary: unknown, cleanup: unknown): AggregateError {
  const cleanupErrors = cleanup instanceof AggregateError ? cleanup.errors : [cleanup];
  return new AggregateError(
    [primary, ...cleanupErrors],
    `${formatWorkerError(primary)}; teardown failed: ${cleanupErrors.map(formatWorkerError).join('; ')}`
  );
}

/**
 * Stops the stand-in Host, settles the model provider close even if disconnect fails,
 * and releases reserved Host ports only when Host disconnect positively succeeded.
 */
export async function stopStandInWorkersHandles(handles: {
  readonly disconnect: () => Promise<void>;
  readonly closeProvider: () => Promise<void>;
  readonly releasePorts: () => void;
}): Promise<void> {
  const errors: unknown[] = [];
  let hostDisconnected = false;
  try {
    await handles.disconnect();
    hostDisconnected = true;
  } catch (error) {
    errors.push(error);
  }
  try {
    await handles.closeProvider();
  } catch (error) {
    errors.push(error);
  }
  if (hostDisconnected) {
    try {
      handles.releasePorts();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      `Stand-in Worker stop failed (${errors.length} errors): ${errors.map(formatWorkerError).join('; ')}`
    );
  }
}

/** Names one Host in the read-only `config/boot.jsonc` of a stopped fresh Core. */
export async function configureStandInHost(
  dataRoot: string,
  ops?: ConfigureStandInHostOps
): Promise<{ readonly port: number; readonly slots: string }> {
  const readPorts = ops?.readConfiguredPorts ?? configuredCorePorts;
  const reserve = ops?.reservePort ?? reserveHostPort;
  const releasePorts = ops?.releasePorts ?? releaseHostPorts;
  const mkdirFn = ops?.mkdir ?? mkdir;
  const rmFn = ops?.rm ?? rm;
  const readFileFn = ops?.readFile ?? readFile;
  const writeFileFn = ops?.writeFile ?? writeFile;
  const port = await reserve(await readPorts(dataRoot));
  const slots = join(dirname(dataRoot), `host-credentials-${randomUUID()}`);
  let slotsCreated = false;
  try {
    await mkdirFn(slots, { recursive: true });
    slotsCreated = true;
    const { deploymentId } = JSON.parse(
      await readFileFn(join(dataRoot, 'server', 'layout.json'), 'utf8')
    ) as { deploymentId: string };
    const nanohost = {
      bind: { host: '127.0.0.1', port },
      credentialRef: 'nanohost-transport:stand-in',
      credentialSlots: {
        A: { secretPath: join(slots, 'A.token'), companionPath: join(slots, 'A.meta') },
        B: { secretPath: join(slots, 'B.token'), companionPath: join(slots, 'B.meta') },
      },
      deploymentId,
      identityId: 'stand-in-host',
      rendezvousUrl: `http://127.0.0.1:${port}`,
    };
    if (ops?.readFile || ops?.writeFile) {
      const path = join(dataRoot, 'config', 'boot.jsonc');
      const authored = JSON.parse(await readFileFn(path, 'utf8')) as Record<string, unknown>;
      await writeFileFn(path, JSON.stringify({ ...authored, nanohost }));
    } else {
      await mergeBootConfig(dataRoot, { nanohost });
    }
    return { port, slots };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    try {
      releasePorts();
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    if (slotsCreated) {
      try {
        await rmFn(slots, { force: true, recursive: true });
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (cleanupErrors.length > 0) {
      throw combineWithCleanupError(
        error,
        cleanupErrors.length === 1
          ? cleanupErrors[0]
          : new AggregateError(cleanupErrors, cleanupErrors.map(formatWorkerError).join('; '))
      );
    }
    throw error;
  }
}

/** Public JSON caller for one running Core. */
export function publicCore(baseUrl: string, dataRoot: string): Core {
  const call = async (
    operation: string,
    input: Readonly<Record<string, unknown>> = {},
    caller?: Caller,
    requestId: string = randomUUID()
  ): Promise<Reply> => {
    const response = await fetch(`${baseUrl}/api/app/operations/${operation}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openkit-request-id': requestId,
        ...caller,
      },
      body: JSON.stringify(input),
    });
    const raw = await response.text();
    let body: unknown = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = raw;
    }
    return { status: response.status, body, raw };
  };
  return { baseUrl, dataRoot, call } as Core;
}

/** Creates the first owner of a disposable server and signs that owner in. */
export async function bootstrapStandInOwner(
  coreUrl: string,
  dataRoot: string,
  origins: string | readonly string[]
): Promise<StandInOwner> {
  const originList = typeof origins === 'string' ? [origins] : origins;
  const primaryOrigin = originList[0];
  if (!primaryOrigin) throw new Error('Expected at least one trusted browser origin.');
  const email = `owner-${randomUUID()}@example.test`;
  const password = randomUUID();
  const emission = await readFile(
    join(dataRoot, 'server', 'files', 'auth', 'bootstrap-token.txt'),
    'utf8'
  );
  const token = /^Token: (\S+)$/m.exec(emission)?.[1];
  if (!token) throw new Error('Disposable server bootstrap emission is unavailable.');
  const created = await fetch(`${coreUrl}/api/app/operations/bootstrap.consume`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-openkit-request-id': randomUUID() },
    body: JSON.stringify({
      token,
      ownerUserId: allocateEntityId('usr'),
      displayName: 'Browser owner',
      email,
      password,
      tokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  });
  if (created.status !== 201) {
    throw new Error(
      `Public server bootstrap returned HTTP ${created.status}: ${await created.text()}`
    );
  }
  const body = (await created.json()) as { token?: string; record?: { tokenId?: string } };
  if (typeof body.token !== 'string' || typeof body.record?.tokenId !== 'string') {
    throw new Error('Public server bootstrap did not return administrator access.');
  }
  await applyServerRuntimeOriginPolicy(
    publicCore(coreUrl, dataRoot),
    { authorization: `Bearer ${body.token}` },
    originList,
    coreUrl
  );
  const signedIn = await fetch(`${coreUrl}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: primaryOrigin },
    body: JSON.stringify({ email, password }),
  });
  if (!signedIn.ok) {
    throw new Error(`Owner sign-in returned HTTP ${signedIn.status}: ${await signedIn.text()}`);
  }
  const cookie = signedIn.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  return {
    email,
    password,
    session: { cookie, authorization: `Bearer ${body.token}` },
    token: body.token,
    tokenId: body.record.tokenId,
  };
}

/**
 * Connects the stand-in Host and prepares the Worker environment of one running server Core.
 *
 * @param coreUrl HTTP base URL of the running Core.
 * @param dataRoot Data Root of that Core.
 * @param place Host port and credential slots written before this Core start.
 * @param provider Model provider published via public `config.apply`.
 * @param origins Trusted browser origins for the owner sign-in and CORS admission.
 */
export async function startStandInWorkers(
  coreUrl: string,
  dataRoot: string,
  place: { readonly port: number; readonly slots: string },
  provider: ModelProvider,
  origins: string | readonly string[],
  ops?: StartStandInWorkersOps
): Promise<StandInWorkers> {
  const createCore = ops?.createCore ?? publicCore;
  const createHost = ops?.createHost ?? ((p) => new OutsideHost(p));
  const prepare = ops?.prepare ?? prepareImage;
  const activate = ops?.activate ?? activateImage;
  const releasePorts = ops?.releasePorts ?? releaseHostPorts;
  const primaryOrigin = Array.isArray(origins) ? origins[0]! : origins;
  const owner = ops?.bootstrapOwner
    ? await ops.bootstrapOwner(coreUrl, dataRoot, primaryOrigin)
    : await bootstrapStandInOwner(coreUrl, dataRoot, origins);
  const core = createCore(coreUrl, dataRoot);
  const session = { cookie: owner.session.cookie ?? '' };
  ok(await core.call('token.set-delegation', { tokenId: owner.tokenId, enabled: true }, session));
  if (!ops?.createCore) {
    await configureModelProvider(core, session, provider);
  }
  const administrator: Person = {
    userId: 'owner',
    email: owner.email,
    session,
  };
  const host = createHost(place) as OutsideHost;
  if (ops?.readServerConfig) {
    const configuredHostId =
      (
        JSON.parse(await ops.readServerConfig(join(dataRoot, 'config', 'boot.jsonc'), 'utf8')) as {
          nanohost?: { identityId?: string };
        }
      ).nanohost?.identityId ?? 'stand-in-host';
    const enrolled = await core.call(
      'nanohost.enroll',
      {
        hostId: configuredHostId,
        targetSlot: 'A',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
      session
    );
    if (enrolled.status !== 201) {
      throw new Error(`nanohost.enroll returned HTTP ${enrolled.status}: ${enrolled.raw}`);
    }
  } else {
    await enrollHost(core, administrator);
  }
  ops?.onHost?.(host);
  try {
    await host.connect();
    const preparation = await prepare(core, host, administrator);
    if (preparation.state !== 'resolved') {
      throw new Error(`Worker preparation ended as ${preparation.state}.`);
    }
    ok(await activate(core, administrator, preparation.result as never));
  } catch (error) {
    if (ops?.onHost) {
      throw error;
    }
    let disconnectError: unknown;
    let disconnectFailed = false;
    try {
      await host.disconnect();
    } catch (cleanupError) {
      disconnectError = cleanupError;
      disconnectFailed = true;
    }
    if (disconnectFailed) {
      throw combineWithCleanupError(error, disconnectError);
    }
    throw error;
  }
  return {
    host,
    owner,
    place,
    provider,
    stop: () =>
      stopStandInWorkersHandles({
        disconnect: () => host.disconnect(),
        closeProvider: () => provider.close(),
        releasePorts,
      }),
  };
}

/** Reconnects the same Host after Core starts again on the same Data Root. */
export async function reconnectStandInHost(workers: StandInWorkers): Promise<void> {
  await workers.host.connect();
}

/**
 * Starts one team echo server, names it on the active default Agent (and `agent_codex_host`)
 * through public `config.read`/`config.apply`, and binds it to the Workspace without marking any
 * tool's approval posture (each case sets the read/approval posture its own fact needs).
 * Built-in OpenKit Tools leave no Tool-call Item; a team server does.
 */
export async function bindTeamEcho(
  coreUrl: string,
  workspaceId: string,
  token: string
): Promise<{ url: string; close(): Promise<void> }> {
  const upstream = await createMcpHttpStub({ echoStructured: true });
  const client = createCoreClient({
    baseUrl: coreUrl,
    headers: { authorization: `Bearer ${token}` },
  });
  const core = publicCore(coreUrl, '');
  const caller: Caller = { authorization: `Bearer ${token}` };
  try {
    const runtimePrior = await readStandingConfig(core, caller, {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'server.runtime',
      instanceId: 'default',
    });
    const defaultAgentId =
      typeof runtimePrior.document?.defaults?.defaultAgentId === 'string'
        ? runtimePrior.document.defaults.defaultAgentId
        : null;
    const agentIds = [...new Set([defaultAgentId, 'agent_codex_host'].filter(Boolean))] as string[];
    for (const agentId of agentIds) {
      const agentKey = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'agent',
        instanceId: agentId,
      };
      const agentPrior = await readStandingConfig(core, caller, agentKey);
      if (!agentPrior.currentRevisionId || !agentPrior.document) {
        throw new Error(`Expected selected server agent/${agentId} before binding team echo.`);
      }
      const existingMcp = Array.isArray(agentPrior.document.mcp)
        ? (agentPrior.document.mcp as Array<{ id: string }>)
        : [];
      if (!existingMcp.some((server) => server.id === 'echo')) {
        await applyStandingConfig(
          core,
          caller,
          agentKey,
          { ...agentPrior.document, mcp: [...existingMcp, { id: 'echo' }] },
          agentPrior,
          `Bind team echo MCP server to ${agentId} for Web E2E fixture.`
        );
      }
    }
    const catalog = await client.operations['catalog.read']({ workspaceId });
    const created = await client.operations['catalog.mcp-create']({
      workspaceId,
      id: 'echo',
      displayName: 'Echo fixture',
      allowedTools: ['echo'],
      declaration: { kind: 'http', endpoint: upstream.url },
      expectedReadSet: catalog.readSet,
      requestId: randomUUID(),
    });
    await client.operations['catalog.mcp-binding']({
      workspaceId,
      mcpId: created.entry.id,
      allowedTools: ['echo'],
      enabled: true,
      schemaPolicy: 'tracking',
      timeoutMs: 10_000,
      credentialBindings: [],
      bindingRevision: created.entry.bindingRevision,
      expectedReadSet: (await client.operations['catalog.read']({ workspaceId })).readSet,
      requestId: randomUUID(),
    });
  } catch (error) {
    await upstream.close();
    throw error;
  }
  return { url: upstream.url, close: () => upstream.close() };
}

/**
 * Reads the Workspace catalog and runs public discovery for the bound `echo` MCP server without
 * changing its approval posture.
 */
export async function discoverTeamEchoTool(coreUrl: string, workspaceId: string, token: string) {
  const client = createCoreClient({
    baseUrl: coreUrl,
    headers: { authorization: `Bearer ${token}` },
  });
  const catalog = await client.operations['catalog.read']({ workspaceId });
  const entry = catalog.mcp.find((server) => server.id === 'echo');
  if (!entry?.currentVersionDigest) throw new Error('Expected bound echo MCP entry.');
  const preview = await client.operations['administration.mcp-discovery-preview']({
    catalogScope: { kind: 'workspace', workspaceId },
    mcpId: entry.id,
    versionDigest: entry.currentVersionDigest,
    expectedReadSet: catalog.readSet,
    expectedBindingRevision: entry.bindingRevision || null,
    credentialBindings: [],
    timeoutMs: 10_000,
  });
  const tool = preview.tools.find((candidate) => candidate.name === 'echo');
  if (!tool) throw new Error('Expected discovered echo tool definition.');
  return { client, readSet: catalog.readSet, entry, tool };
}

/**
 * Explicitly marks the bound `echo` tool as an approved read tool through public catalog discovery
 * and binding operations. Call only from cases whose fact opts into an automatic read.
 */
export async function markTeamEchoRead(
  coreUrl: string,
  workspaceId: string,
  token: string
): Promise<void> {
  const { client, readSet, entry, tool } = await discoverTeamEchoTool(coreUrl, workspaceId, token);
  await client.operations['catalog.mcp-binding']({
    workspaceId,
    mcpId: entry.id,
    allowedTools: ['echo'],
    enabled: true,
    schemaPolicy: 'tracking',
    timeoutMs: 10_000,
    credentialBindings: [],
    bindingRevision: entry.bindingRevision,
    expectedReadSet: readSet,
    personActions: {
      tools: [{ name: 'echo', effect: 'read', definition: tool }],
      credentialBindings: [],
    },
    requestId: randomUUID(),
  });
}

/** Holds one Worker Turn open until the case releases it. */
export function holdTurn(): { readonly worker: WorkerScript; release(): void } {
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    worker: async (turn) => {
      await turn.start();
      await held;
      turn.say('The work is done.');
      accepted(await turn.finish());
    },
    release: () => release(),
  };
}
