import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import type {
  Caller,
  Core,
  Person,
  Reply,
} from '../../../nanocore/src/test-support/core-process.js';
import { configuredCorePorts, ok } from '../../../nanocore/src/test-support/core-process.js';
import { releaseHostPorts, reserveHostPort } from '../../../nanocore/src/test-support/host-port.js';
import { createMcpHttpStub } from '../../../nanocore/src/test-support/mcp-http-stub.js';
import {
  useModelProvider as applyModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../../../nanocore/src/test-support/model-provider-stub.js';
import {
  accepted,
  activateImage,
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

/** Writes the stand-in model into a stopped Data Root. */
export async function seedStandInModel(dataRoot: string, provider: ModelProvider): Promise<void> {
  const gatewayPath = join(dataRoot, 'config', 'gateway.jsonc');
  try {
    await readFile(gatewayPath, 'utf8');
  } catch {
    await mkdir(join(dataRoot, 'config'), { recursive: true });
    await writeFile(
      gatewayPath,
      JSON.stringify({
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: STAND_IN_LOGICAL_MODEL.id,
        requiredFeatures: ['gateway.routing.v1'],
        logicalModels: [
          {
            id: STAND_IN_LOGICAL_MODEL.id,
            displayName: STAND_IN_LOGICAL_MODEL.displayName,
            routes: [],
          },
        ],
      })
    );
  }
  await mkdir(join(dataRoot, 'config', 'providers'), { recursive: true });
  await applyModelProvider(dataRoot, provider);
}

/** Names one Host in the authored configuration of a stopped Core. */
export async function configureStandInHost(
  dataRoot: string
): Promise<{ readonly port: number; readonly slots: string }> {
  const port = await reserveHostPort(await configuredCorePorts(dataRoot));
  const slots = join(dirname(dataRoot), `host-credentials-${randomUUID()}`);
  await mkdir(slots, { recursive: true });
  const { deploymentId } = JSON.parse(
    await readFile(join(dataRoot, 'server', 'layout.json'), 'utf8')
  ) as { deploymentId: string };
  const path = join(dataRoot, 'config', 'server.jsonc');
  const authored = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  await writeFile(
    path,
    JSON.stringify({
      ...authored,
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
    })
  );
  return { port, slots };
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
  origin: string
): Promise<StandInOwner> {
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
  const signedIn = await fetch(`${coreUrl}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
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
 * @param provider Model provider already written into the Data Root.
 * @param origin Trusted browser origin for the owner sign-in.
 */
export async function startStandInWorkers(
  coreUrl: string,
  dataRoot: string,
  place: { readonly port: number; readonly slots: string },
  provider: ModelProvider,
  origin: string
): Promise<StandInWorkers> {
  const owner = await bootstrapStandInOwner(coreUrl, dataRoot, origin);
  const core = publicCore(coreUrl, dataRoot);
  const session = { cookie: owner.session.cookie ?? '' };
  ok(await core.call('token.set-delegation', { tokenId: owner.tokenId, enabled: true }, session));
  const administrator: Person = {
    userId: 'owner',
    email: owner.email,
    session,
  };
  const host = new OutsideHost(place);
  const configuredHostId =
    (
      JSON.parse(await readFile(join(dataRoot, 'config', 'server.jsonc'), 'utf8')) as {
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
  await host.connect();
  const preparation = await prepareImage(core, host, administrator);
  if (preparation.state !== 'resolved') {
    throw new Error(`Worker preparation ended as ${preparation.state}.`);
  }
  ok(await activateImage(core, administrator, preparation.result));
  return {
    host,
    owner,
    place,
    provider,
    async stop() {
      await host.disconnect();
      await provider.close();
      releaseHostPorts();
    },
  };
}

/** Reconnects the same Host after Core starts again on the same Data Root. */
export async function reconnectStandInHost(workers: StandInWorkers): Promise<void> {
  await workers.host.connect();
}

/** One administrator call. Some runtime schemas refuse a body requestId. */
async function administratorCall(
  coreUrl: string,
  token: string,
  operation: string,
  input: Readonly<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const response = await fetch(`${coreUrl}/api/app/operations/${operation}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-openkit-request-id': randomUUID(),
    },
    body: JSON.stringify(input),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`${operation} returned HTTP ${response.status}: ${raw}`);
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

/**
 * Starts one team echo server, names it on the Agent, and binds it to the Workspace.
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
  try {
    const agent = await administratorCall(coreUrl, token, 'runtime.file-read', {
      id: 'agents/codex.agent.jsonc',
    });
    const file = agent.file as { revision?: string | null };
    const manifest = JSON.parse(String(agent.content)) as { mcp?: Array<{ id: string }> };
    if (!manifest.mcp?.some((server) => server.id === 'echo')) {
      await administratorCall(coreUrl, token, 'runtime.file-update', {
        id: 'agents/codex.agent.jsonc',
        kind: 'agent',
        expectedRevision: file.revision,
        content: JSON.stringify({ ...manifest, mcp: [{ id: 'echo' }] }),
      });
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
