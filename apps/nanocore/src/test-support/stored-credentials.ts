import { randomBytes, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ConfigReadSet } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import {
  resolveSessionDeploymentAdminTokenIdOffMain,
  writeBetterAuthOffMain,
} from '../auth/identity-storage.js';
import { commandSender } from '../catalog/catalog-operations.js';
import {
  type Caller,
  type Core,
  mergeBootConfig,
  ok,
  type Person,
  type Reply,
} from './core-process.js';
import type { McpHttpStub } from './mcp-http-stub.js';

/** Where a secret, its grants and the tool that uses them live. */
export type CredentialScope =
  | { readonly kind: 'server' }
  | { readonly kind: 'workspace'; readonly workspaceId: string };

/** One registered tool server; Core presents a stored credential to it when its tools are read. */
export interface RegisteredTool {
  readonly scope: CredentialScope;
  readonly mcpId: string;
  readonly versionDigest: string;
  readonly readSet: ConfigReadSet;
}

/** Gives the encrypted Vault of a stopped current-shape deployment a key file outside its Data Root via `config/boot.jsonc`. */
export async function placeVaultKey(dataRoot: string): Promise<string> {
  const keyFilePath = join(dirname(dataRoot), 'vault-key');
  await writeFile(keyFilePath, randomBytes(32), { mode: 0o600 });
  await mergeBootConfig(dataRoot, { vault: { encryptedFile: { keyFilePath } } });
  return keyFilePath;
}

/** Open an administrator session for direct Supply setup on an already seeded deployment. */
export async function supplyAdministrator(dataRoot: string, userId: string) {
  const adminTokenId = await resolveSessionDeploymentAdminTokenIdOffMain(dataRoot, userId);
  if (!adminTokenId) throw new Error('Supply setup requires a current administrator grant.');
  const sessionId = allocateEntityId('auth');
  const now = new Date();
  const created = await writeBetterAuthOffMain(dataRoot, {
    kind: 'session-create',
    record: {
      id: sessionId,
      userId,
      token: randomUUID(),
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(now.getTime() + 3_600_000),
    },
  });
  if (!created.ok) throw new Error('Supply setup session refused.');
  const caller = { kind: 'user', userId, isDeploymentAdministrator: true } as const;
  const sender = commandSender({
    kind: 'public',
    modelRole: null,
    caller,
    scope: { kind: 'server' },
    actor: { kind: 'session', userId, sessionId, adminTokenId },
    actorRef: { kind: 'user', id: userId },
  });
  return { caller, sender };
}

/** An administrator Token with the delegation for technical operations, which tool server changes need. */
export async function openOperator(core: Core, administrator: Person): Promise<Caller> {
  const { token, record } = ok(
    await core.call(
      'token.create',
      {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: administrator.userId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      administrator.session
    )
  );
  ok(
    await core.call(
      'token.set-delegation',
      { tokenId: record.tokenId, enabled: true },
      administrator.session
    )
  );
  return { authorization: `Bearer ${token}` };
}

/** Registers one tool server in a scope. */
export async function registerTool(
  core: Core,
  operator: Caller,
  scope: CredentialScope,
  endpoint: string
): Promise<RegisteredTool> {
  const [list, create, place] =
    scope.kind === 'server'
      ? ['administration.server-mcp-list', 'administration.server-mcp-create', {}]
      : ['catalog.read', 'catalog.mcp-create', { workspaceId: scope.workspaceId }];
  const { readSet } = ok(await core.call(list, place, operator));
  const mcpId = 'team-tool';
  const created = ok(
    await core.call(
      create,
      {
        ...place,
        id: mcpId,
        displayName: 'Team tool',
        allowedTools: [],
        declaration: { kind: 'http', endpoint },
        expectedReadSet: readSet,
      },
      operator
    )
  );
  return {
    scope,
    mcpId,
    versionDigest: created.versionDigest,
    readSet: ok(await core.call(list, place, operator)).readSet,
  };
}

/** Reads the tools of a registered server with one stored credential, and reports what that server saw. */
export async function presentCredential(
  core: Core,
  operator: Caller,
  upstream: McpHttpStub,
  tool: RegisteredTool,
  vaultGrantId: string
): Promise<{ readonly reply: Reply; readonly presented: readonly (string | null)[] }> {
  const before = upstream.observedHeaders.length;
  const reply = await core.call(
    'administration.mcp-discovery-preview',
    {
      catalogScope: tool.scope,
      mcpId: tool.mcpId,
      versionDigest: tool.versionDigest,
      expectedReadSet: tool.readSet,
      expectedBindingRevision: null,
      credentialBindings: [
        {
          slot: 'token',
          vaultGrantId,
          sink: { kind: 'header', name: 'Authorization' },
          presentation: 'bearer',
        },
      ],
      timeoutMs: 10_000,
    },
    operator
  );
  const presented = upstream.observedHeaders
    .slice(before)
    .map((headers) => headers.get('authorization'));
  return { reply, presented };
}
