import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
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

/** Names one Host in the read-only `config/boot.jsonc` of a stopped fresh Core. */
export async function configureStandInHost(
  dataRoot: string
): Promise<{ readonly port: number; readonly slots: string }> {
  const port = await reserveHostPort(await configuredCorePorts(dataRoot));
  try {
    const slots = join(dirname(dataRoot), `host-credentials-${randomUUID()}`);
    await mkdir(slots, { recursive: true });
    const { deploymentId } = JSON.parse(
      await readFile(join(dataRoot, 'server', 'layout.json'), 'utf8')
    ) as { deploymentId: string };
    await mergeBootConfig(dataRoot, {
      nanohost: {
        bind: { host: '127.0.0.1', port },
        credentialRef: 'nanohost-transport:stand-in',
        credentialSlots: {
          A: { secretPath: join(slots, 'A.token'), companionPath: join(slots, 'A.meta') },
          B: { secretPath: join(slots, 'B.token'), companionPath: join(slots, 'B.meta') },
        },
        deploymentId,
        identityId: 'stand-in-host',
        rendezvousUrl: `http://127.0.0.1:${port}`,
      },
    });
    return { port, slots };
  } catch (error) {
    releaseHostPorts();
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
  origins: string | readonly string[]
): Promise<StandInWorkers> {
  let host: OutsideHost | null = null;
  try {
    const owner = await bootstrapStandInOwner(coreUrl, dataRoot, origins);
    const core = publicCore(coreUrl, dataRoot);
    const session = { cookie: owner.session.cookie ?? '' };
    ok(await core.call('token.set-delegation', { tokenId: owner.tokenId, enabled: true }, session));
    await configureModelProvider(core, session, provider);
    const administrator: Person = {
      userId: 'owner',
      email: owner.email,
      session,
    };
    host = new OutsideHost(place);
    await enrollHost(core, administrator);
    await host.connect();
    const preparation = await prepareImage(core, host, administrator);
    if (preparation.state !== 'resolved') {
      throw new Error(`Worker preparation ended as ${preparation.state}.`);
    }
    ok(await activateImage(core, administrator, preparation.result));
    const connectedHost = host;
    return {
      host: connectedHost,
      owner,
      place,
      provider,
      async stop() {
        await connectedHost.disconnect();
        await provider.close();
        releaseHostPorts();
      },
    };
  } catch (error) {
    await host?.disconnect();
    await provider.close();
    releaseHostPorts();
    throw error;
  }
}

/** Reconnects the same Host after Core starts again on the same Data Root. */
export async function reconnectStandInHost(workers: StandInWorkers): Promise<void> {
  await workers.host.connect();
}

/**
 * Starts one team echo server, names it on the Agent through public `config.read`/`config.apply`,
 * and binds it to the Workspace.
 * Built-in OpenKit Tools leave no Tool-call Item; a team server does.
 */
export async function bindTeamEcho(
  coreUrl: string,
  workspaceId: string,
  token: string
): Promise<{ close(): Promise<void> }> {
  const upstream = await createMcpHttpStub({ echoStructured: true });
  const client = createCoreClient({
    baseUrl: coreUrl,
    headers: { authorization: `Bearer ${token}` },
  });
  const core = publicCore(coreUrl, '');
  const caller: Caller = { authorization: `Bearer ${token}` };
  try {
    const agentKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent',
      instanceId: 'agent_codex_host',
    };
    const agentPrior = await readStandingConfig(core, caller, agentKey);
    if (!agentPrior.currentRevisionId || !agentPrior.document) {
      throw new Error('Expected selected server agent/agent_codex_host before binding team echo.');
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
        'Bind team echo MCP server to agent_codex_host for Web E2E fixture.'
      );
    }
    const catalog = await client.operations['catalog.read']({ workspaceId });
    const created = await client.operations['catalog.mcp-create']({
      workspaceId,
      id: 'echo',
      displayName: 'Echo fixture',
      allowedTools: ['echo'],
      declaration: { kind: 'http', endpoint: upstream.url },
      expectedRevision: catalog.revision,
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
      expectedRevision: created.revision,
      requestId: randomUUID(),
    });
  } catch (error) {
    await upstream.close();
    throw error;
  }
  return { close: () => upstream.close() };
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
