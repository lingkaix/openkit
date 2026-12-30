// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type {
  ConnectorConnection,
  ConnectorDeclaration,
} from '@openkit/config-schema/action-declaration';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findActionReceiptOffMain } from '../capability/gateway-storage.js';
import {
  checkConnectorProposal,
  compileConnectorDeclaration,
} from '../catalog/connector-compiler.js';
import { readSupplyPolicy } from '../catalog/connector-review.js';
import { connectorCatalog, resourceCatalogDocumentPath } from '../catalog/resource-catalog.js';
import { evaluateSupplyRestrictionHold } from '../catalog/restriction-hold.js';
import {
  publishSupplyCatalogDocumentInTx,
  readSupplyCatalogDocumentInTx,
  readSupplyCatalogHeadStateInTx,
} from '../catalog/supply-catalog-sql.js';
import { projectCatalogToolResetInTx } from '../catalog/supply-copy.js';
import {
  projectServerCatalogToolResetOffMain,
  readServerCatalogOffMain,
  selectConnectorOffMain,
  stageConnectorOffMain,
} from '../catalog/supply-storage.js';
import { createActionCalls } from '../generative-kernel/action-calls.js';
import {
  type ExternalActionRuntime,
  executeConnectorActionRead,
  executeConnectorActionWrite,
  findPinnedConnectorAction,
  type WorkerConnectorBindingPin,
} from '../generative-kernel/external-actions.js';
import {
  ACTION_APPROVAL_NAMESPACES,
  actionApprovalIds,
  actionApprovalOperations,
} from '../history/action-approval-operations.js';
import { createGate, getGate } from '../history/gate.js';
import { workspaceHistory } from '../history/work-history.js';
import { cancelTurn, createThread, createTurn, endTurn } from '../history/work-history-writes.js';
import type { OperationAdmissionOwner } from '../operation-admission.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { createOperationEngine } from '../operation-invocation.js';
import { OPENKIT_GENERATIVE_MCP_ID } from '../runtime/built-in-tool-servers.js';
import { workerEntry } from '../runtime/worker-operation-entry.js';
import { readWorkerConnectorSupply } from '../runtime/worker-supply.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { coreDbPath } from '../storage/fs-layout.js';
import { withReadOnlyTxInWorker, withStagedDatabaseWrite } from '../storage/migrate.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { seedActionRequesters } from '../test-support/action-requester.js';
import { copyRoot, disposeCores } from '../test-support/core-process.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { supplyAdministrator } from '../test-support/stored-credentials.js';
import { createVaultUnlockState, type VaultUnlockState } from '../vault/vault-unlock-state.js';

/**
 * End-to-end M3 Action lifecycle contract tests against a real loopback counted HTTP server
 * and real SQLite workspace storage:
 * - Zero-contact proposal check, address substitution, constant-only diff, restriction holds
 * - Staged activation, serving-version preservation, concurrent edit refusal, A -> B -> A rev bump
 * - Zero-secret public tool requiring explicit Worker audience (Design §11)
 * - Fixed starter ordinary rights & mid-pagination revocation stopping page 2 with 0 server calls
 * - Lost write reply -> outcome_unknown, with an unknown receipt after reopening storage
 * - A-PRT-106: identical and changed repeats require recovery without another send
 * - Independent post-record disclosure recheck (Withdrawal rule)
 * - Destination-enforced conditional write (412 precondition_failed)
 * - Redirect refusal & base64 secret echo refusal
 */

interface SyntheticServerState {
  mode: 'ok' | 'drop-write' | 'precondition-412' | 'redirect-302';
  calls: { method: string; path: string; auth: string | null; ifMatch: string | null }[];
}

function makeDeclaration(options: {
  readonly authKind: 'none' | 'header';
  readonly versionHeader?: string;
  readonly extraActionId?: string;
}): ConnectorDeclaration {
  const versionHeader = options.versionHeader ?? '2026-01';
  const auth =
    options.authKind === 'none'
      ? ({ kind: 'none' } as const)
      : ({ kind: 'header', headerName: 'Authorization', scheme: 'bearer' } as const);
  const actions: ConnectorDeclaration['actions'] = [
    {
      id: 'list_tickets',
      purpose: 'List tickets page by cursor.',
      effect: 'read',
      objectType: 'ticket',
      targets: ['projectId'],
      dataClass: 'workspace',
      openapi: {
        method: 'GET',
        path: '/projects/{projectId}/tickets',
        parameters: [
          {
            name: 'projectId',
            in: 'path',
            required: true,
            schema: { type: 'string', maxLength: 64 },
          },
          {
            name: 'cursor',
            in: 'query',
            required: false,
            schema: { type: 'string', maxLength: 64 },
          },
          { name: 'X-Api-Version', in: 'header', required: true, schema: { const: versionHeader } },
        ],
        response: {
          successStatus: [200],
          schema: {
            type: 'object',
            properties: {
              items: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 64 } },
              nextCursor: { type: 'string', maxLength: 64 },
            },
            required: ['items'],
          },
        },
      },
    },
    {
      id: options.extraActionId ?? 'create_ticket',
      purpose: 'Create or update one ticket.',
      effect: 'write',
      objectType: 'ticket',
      targets: ['projectId', 'title'],
      dataClass: 'workspace',
      openapi: {
        method: 'POST',
        path: '/projects/{projectId}/tickets',
        parameters: [
          {
            name: 'projectId',
            in: 'path',
            required: true,
            schema: { type: 'string', maxLength: 64 },
          },
          { name: 'X-Api-Version', in: 'header', required: true, schema: { const: versionHeader } },
        ],
        requestBody: {
          contentType: 'application/json',
          schema: {
            type: 'object',
            properties: { title: { type: 'string', maxLength: 120 } },
            required: ['title'],
          },
        },
        conditionalWrite: { kind: 'header', name: 'If-Match', inputField: 'ifMatch' },
        response: {
          successStatus: [201],
          schema: {
            type: 'object',
            properties: {
              id: { type: 'string', maxLength: 64 },
              status: { type: 'string', maxLength: 32 },
            },
            required: ['id', 'status'],
          },
        },
      },
    },
  ];
  return {
    kind: 'http-openapi',
    authentication: auth,
    connectionFields: [],
    actions,
  };
}

let server: Server;
let serverUrl: string;
const serverState: SyntheticServerState = { mode: 'ok', calls: [] };
let team: Awaited<ReturnType<typeof seedActionRequesters>>;

beforeAll(async () => {
  team = await seedActionRequesters();
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = req.url ?? '/';
      serverState.calls.push({
        method: req.method ?? 'GET',
        path: url,
        auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : null,
        ifMatch: typeof req.headers['if-match'] === 'string' ? req.headers['if-match'] : null,
      });
      if (serverState.mode === 'redirect-302') {
        res.statusCode = 302;
        res.setHeader('Location', 'https://other.example.test/steal');
        res.end();
        return;
      }
      if (req.method === 'POST' && serverState.mode === 'drop-write') {
        // Server received and counted the write, then dropped TCP before answering.
        req.socket.destroy();
        return;
      }
      if (req.method === 'POST' && serverState.mode === 'precondition-412') {
        res.statusCode = 412;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'etag_mismatch' }));
        return;
      }
      if (req.method === 'GET') {
        const parsed = new URL(url, 'http://127.0.0.1');
        const cursor = parsed.searchParams.get('cursor');
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify(
            cursor === 'p2'
              ? { items: ['tk_3', 'tk_4'], extraUnprojected: 'dropped' }
              : { items: ['tk_1', 'tk_2'], nextCursor: 'p2', extraUnprojected: 'dropped' }
          )
        );
        return;
      }
      res.statusCode = 201;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: `tk_${serverState.calls.length}`, status: 'created' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  serverUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await disposeCores();
});

async function loopbackExchange(request: Request): Promise<Response> {
  const rewritten = new URL(request.url);
  const local = new URL(`${rewritten.pathname}${rewritten.search}`, serverUrl);
  const init: RequestInit = {
    method: request.method,
    headers: request.headers,
    redirect: 'manual',
    signal: request.signal,
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
    (init as { duplex?: string }).duplex = 'half';
  }
  const upstream = await fetch(local, init);
  const body = await upstream.arrayBuffer();
  return new Response(body.byteLength > 0 ? body : null, {
    status: upstream.status,
    headers: upstream.headers,
  });
}

describe('M3 Action lifecycle end-to-end proofs', () => {
  it('checks proposals with zero contact, detects address substitution & constant diffs, holds restriction-evading switches, and advances bindingRevision on A -> B -> A', async () => {
    const dataRoot = await copyRoot(team.dataRoot);
    const declA = makeDeclaration({ authKind: 'none', versionHeader: '2026-01' });
    const declB = makeDeclaration({ authKind: 'none', versionHeader: '2026-02' });

    const beforeCalls = serverState.calls.length;
    const previewA = checkConnectorProposal({
      entryId: 'issue-tracker',
      endpoint: 'https://api.example.test',
      declaration: declA,
    });
    const previewSubstituted = checkConnectorProposal({
      entryId: 'issue-tracker',
      endpoint: 'https://evil.example.test',
      declaration: declA,
    });
    // Zero external calls during check; address substitution changes proposalDigest.
    expect(serverState.calls.length).toBe(beforeCalls);
    expect(previewA.proposalDigest).not.toBe(previewSubstituted.proposalDigest);
    expect(previewA.actions.map((a) => a.id)).toEqual(['create_ticket', 'list_tickets']);
    expect(previewA.versionHeadersToConfirm[0]?.value).toBe('2026-01');

    const digestA = compileConnectorDeclaration(declA).digest;
    const digestB = compileConnectorDeclaration(declB).digest;

    // Constant-only diff between version A and B is explicitly surfaced.
    const previewB = checkConnectorProposal({
      entryId: 'issue-tracker',
      endpoint: 'https://api.example.test',
      declaration: declB,
      currentSelection: {
        versionDigest: digestA,
        bindingRevision: 1,
        endpoint: 'https://api.example.test',
        accountId: 'public-demo',
        audiences: { people: true, workers: true },
        declaration: declA,
      },
    });
    const listDiff = previewB.diff.find((d) => d.actionId === 'list_tickets');
    expect(listDiff?.change).toBe('changed');
    expect(listDiff?.constantDiffs).toEqual([
      { place: 'header', name: 'X-Api-Version', before: '2026-01', after: '2026-02' },
    ]);

    // Restriction hold catches class change (write -> read) across historical versions.
    const downgradedDecl: ConnectorDeclaration = {
      ...declA,
      actions: declA.actions.map((a) => {
        if (a.id !== 'create_ticket') return a;
        const { conditionalWrite: _cw, ...openapiWithoutCond } = a.openapi;
        return { ...a, effect: 'read' as const, openapi: openapiWithoutCond };
      }),
    };
    const hold = evaluateSupplyRestrictionHold({
      sourceKind: 'connector',
      sourceScope: { kind: 'server' },
      sourceId: 'issue-tracker',
      affectedWorkspaceIds: [team.workspaceId],
      previousActions: compileConnectorDeclaration(declA).actions,
      keptHistoricalActions: compileConnectorDeclaration(declA).actions,
      nextActions: compileConnectorDeclaration(downgradedDecl).actions,
      restrictions: [
        {
          statementId: 'pol_deny_ticket_write',
          workspaceId: team.workspaceId,
          effect: 'prohibit',
          resourceKind: 'workspace',
          workspaceOperation: 'action.execute',
        },
      ],
    });
    expect(hold.held).toBe(true);
    expect(
      hold.affectedRestrictions.some(
        (item) => item.reason === 'workspace-rule-lifted-by-class-change'
      )
    ).toBe(true);

    // Stage A, preserve serving state until selected, verify A -> B -> A increments bindingRevision 1 -> 2 -> 3.
    const owner = { kind: 'server' as const };
    const serverDb = coreDbPath(dataRoot);
    const readServerCatalog = () =>
      withReadOnlyTxInWorker(serverDb, (tx) => readSupplyCatalogDocumentInTx(tx, owner));
    const publishServerConnector = (
      step: (
        baseCatalog: ReturnType<typeof readServerCatalog>
      ) => ReturnType<typeof connectorCatalog.publishConnector>
    ) =>
      withStagedDatabaseWrite(serverDb, 'core', (tx) => {
        const current = readSupplyCatalogHeadStateInTx(tx, owner);
        const base = readSupplyCatalogDocumentInTx(tx, owner);
        const next = step(base);
        const published = publishSupplyCatalogDocumentInTx(tx, {
          owner,
          document: next,
          proposer: { kind: 'user', id: team.administrator.userId },
          reason: 'test server connector publication',
          decisionId: `dec_${randomUUID()}`,
          auditEventId: `aud_${randomUUID()}`,
          publishedAt: '2026-10-30T00:00:00.000Z',
          expectedReadSet: {
            expectedRevision: current.revisionId,
            targetGeneration: 'gen-m3-test',
            dependencies: [],
          },
          resolvedDependencies: [],
          targetGeneration: 'gen-m3-test',
          requestKey: `req_${randomUUID()}`,
          inputHash: `sha256:${'0'.repeat(64)}`,
        });
        return { ...published.catalog, versionDigest: next.versionDigest };
      });

    const stageA = publishServerConnector((baseCatalog) =>
      connectorCatalog.publishConnector({
        baseCatalog,
        dataRoot,
        owner,
        expectedRevision: 0,
        entryId: 'issue-tracker',
        kind: 'stage',
        declaration: declA,
      })
    );
    expect(readServerCatalog().connectors?.entries[0]?.binding).toBeNull();

    const conn: ConnectorConnection = {
      kind: 'http-openapi',
      connectionId: 'conn-public-demo',
      endpoint: 'https://api.example.test',
      accountId: 'public-demo',
      connectionValues: {},
      workspaceIds: [team.workspaceId],
      audiences: { people: true, workers: true },
      grants: {},
    };

    const selectA1 = publishServerConnector((baseCatalog) =>
      connectorCatalog.publishConnector({
        baseCatalog,
        dataRoot,
        owner,
        expectedRevision: stageA.revision,
        entryId: 'issue-tracker',
        kind: 'select',
        versionDigest: digestA,
        connection: conn,
        authorize: () => true,
        confirmedVersionHeaders: [{ name: 'X-Api-Version', value: '2026-01' }],
      })
    );
    expect(readServerCatalog().connectors?.entries[0]?.binding?.revision).toBe(1);

    const stageB = publishServerConnector((baseCatalog) =>
      connectorCatalog.publishConnector({
        baseCatalog,
        dataRoot,
        owner,
        expectedRevision: selectA1.revision,
        entryId: 'issue-tracker',
        kind: 'stage',
        declaration: declB,
      })
    );
    // Serving version stays at A until B is explicitly selected.
    expect(readServerCatalog().connectors?.entries[0]?.currentDigest).toBe(digestA);

    const selectB = publishServerConnector((baseCatalog) =>
      connectorCatalog.publishConnector({
        baseCatalog,
        dataRoot,
        owner,
        expectedRevision: stageB.revision,
        entryId: 'issue-tracker',
        kind: 'select',
        versionDigest: digestB,
        connection: conn,
        authorize: () => true,
        confirmedVersionHeaders: [{ name: 'X-Api-Version', value: '2026-02' }],
      })
    );
    expect(readServerCatalog().connectors?.entries[0]?.binding?.revision).toBe(2);

    publishServerConnector((baseCatalog) =>
      connectorCatalog.publishConnector({
        baseCatalog,
        dataRoot,
        owner,
        expectedRevision: selectB.revision,
        entryId: 'issue-tracker',
        kind: 'select',
        versionDigest: digestA,
        connection: conn,
        authorize: () => true,
        confirmedVersionHeaders: [{ name: 'X-Api-Version', value: '2026-01' }],
      })
    );
    expect(readServerCatalog().connectors?.entries[0]?.binding?.revision).toBe(3);
  });

  it('enforces Worker audience on zero-secret tools, mid-pagination revocation, unknown write after reopening storage, recovery without resend on identical or changed input, disclosure recheck, 412 precondition, and 302 redirect refusal', async () => {
    const dataRoot = await copyRoot(team.dataRoot);
    const decl = makeDeclaration({ authKind: 'none', versionHeader: '2026-01' });
    const digest = compileConnectorDeclaration(decl).digest;

    // Stage and select connector via real SQLite publication proof (workers=false first).
    const admin = await supplyAdministrator(dataRoot, team.administrator.userId);
    const initialSet = (await readServerCatalogOffMain(dataRoot, CORE_CALLER)).readSet;
    const stageRequestId = randomUUID();
    const staged = await stageConnectorOffMain(dataRoot, {
      ...admin,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'public-tracker',
        expectedReadSet: initialSet,
        requestId: stageRequestId,
        declaration: decl,
      },
    });
    expect(staged.value.versionDigest).toBe(digest);
    // Lost-reply replay with same requestId returns exact result without duplicate mutation!
    const stagedReplay = await stageConnectorOffMain(dataRoot, {
      ...admin,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'public-tracker',
        expectedReadSet: initialSet,
        requestId: stageRequestId,
        declaration: decl,
      },
    });
    expect(stagedReplay.replayed).toBe(true);
    expect(stagedReplay.value).toEqual(staged.value);

    // The same earlier set under a new request ID is stale.
    await expect(
      stageConnectorOffMain(dataRoot, {
        ...admin,
        command: {
          catalogScope: { kind: 'server' },
          entryId: 'public-tracker',
          expectedReadSet: initialSet,
          requestId: randomUUID(),
          declaration: decl,
        },
      })
    ).rejects.toThrow();

    const peopleOnlyConn: ConnectorConnection = {
      kind: 'http-openapi',
      connectionId: 'conn-public-acct',
      endpoint: 'https://api.example.test',
      accountId: 'public-acct',
      connectionValues: {},
      workspaceIds: [team.workspaceId],
      audiences: { people: true, workers: false },
      grants: {},
    };
    await selectConnectorOffMain(dataRoot, {
      reviewPolicy: readSupplyPolicy,
      ...admin,
      authorized: true,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'public-tracker',
        expectedReadSet: staged.value.readSet,
        requestId: randomUUID(),
        versionDigest: digest,
        connection: peopleOnlyConn,
      },
    });

    const vault: VaultUnlockState = createVaultUnlockState({ dataRoot });
    const runtime: ExternalActionRuntime = {
      dataRoot,
      vault,
      connectorExchange: loopbackExchange,
    };
    const actionKey = {
      origin: 'connector' as const,
      scope: { kind: 'server' as const },
      entryId: 'public-tracker',
      actionId: 'list_tickets',
    };
    const writeKey = {
      origin: 'connector' as const,
      scope: { kind: 'server' as const },
      entryId: 'public-tracker',
      actionId: 'create_ticket',
    };

    const makeWorkerCtx = (
      pins: readonly WorkerConnectorBindingPin[],
      recheckAdmission?: () => Promise<void> | void
    ): AdmittedOperationContext =>
      ({
        kind: 'worker',
        actor: { kind: 'worker', userId: team.member.userId },
        actorRef: { kind: 'agent', id: 'worker-agent', responsibleUserId: team.member.userId },
        caller: CORE_CALLER,
        delivery: 'model',
        ingress: 'worker-mcp',
        lineage: {
          workspaceId: team.workspaceId,
          threadId: allocateEntityId('th'),
          turnId: allocateEntityId('tu'),
          launchId: allocateEntityId('launch'),
          packageSnapshotId: null,
        },
        workerConnectorPins: pins,
        ...(recheckAdmission ? { recheckAdmission } : {}),
      }) as unknown as AdmittedOperationContext;

    const makePersonCtx = (
      recheckAdmission?: () => Promise<void> | void
    ): AdmittedOperationContext =>
      ({
        kind: 'public',
        actor: { kind: 'session', userId: team.member.userId, sessionId: 'ses_demo' },
        actorRef: { kind: 'user', id: team.member.userId },
        caller: CORE_CALLER,
        delivery: 'model',
        ingress: 'http',
        ...(recheckAdmission ? { recheckAdmission } : {}),
      }) as unknown as AdmittedOperationContext;

    serverState.mode = 'ok';
    serverState.calls.length = 0;

    // 1) Zero-secret public tool MUST still be refused for Workers when audiences.workers === false!
    await expect(
      executeConnectorActionRead(
        runtime,
        {
          workspaceId: team.workspaceId,
          key: actionKey,
          version: digest,
          bindingRevision: 1,
          arguments: { projectId: 'proj-1' },
        },
        makeWorkerCtx([
          {
            scope: { kind: 'server' },
            entryId: 'public-tracker',
            version: digest,
            bindingRevision: 1,
          },
        ])
      )
    ).rejects.toMatchObject({ status: 404 });
    expect(serverState.calls.length).toBe(0);

    // 2) Enable workers=true (bindingRevision becomes 2). Verify page 1 succeeds, then mid-pagination
    //    revocation of starter rights stops page 2 with ZERO page-2 server calls!
    const bothAudiencesConn: ConnectorConnection = {
      ...peopleOnlyConn,
      audiences: { people: true, workers: true },
    };
    await selectConnectorOffMain(dataRoot, {
      reviewPolicy: readSupplyPolicy,
      ...admin,
      authorized: true,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'public-tracker',
        expectedReadSet: (await readServerCatalogOffMain(dataRoot, CORE_CALLER)).readSet,
        requestId: randomUUID(),
        versionDigest: digest,
        connection: bothAudiencesConn,
      },
    });

    const pinRev2: WorkerConnectorBindingPin = {
      scope: { kind: 'server' },
      entryId: 'public-tracker',
      version: digest,
      bindingRevision: 2,
    };
    let starterRevoked = false;
    const workerRecheck = () => {
      if (starterRevoked) {
        throw new OperationError('forbidden', 'Starter rights were revoked.', 403);
      }
    };

    const page1 = await executeConnectorActionRead(
      runtime,
      {
        workspaceId: team.workspaceId,
        key: actionKey,
        version: digest,
        bindingRevision: 2,
        arguments: { projectId: 'proj-1' },
      },
      makeWorkerCtx([pinRev2], workerRecheck)
    );
    expect(page1.result).toEqual({ items: ['tk_1', 'tk_2'], nextCursor: 'p2' });
    expect(serverState.calls.length).toBe(1);

    // Revoke starter before page 2 -> page 2 fails closed with ZERO extra server calls.
    starterRevoked = true;
    await expect(
      executeConnectorActionRead(
        runtime,
        {
          workspaceId: team.workspaceId,
          key: actionKey,
          version: digest,
          bindingRevision: 2,
          arguments: { projectId: 'proj-1', cursor: 'p2' },
        },
        makeWorkerCtx([pinRev2], workerRecheck)
      )
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(serverState.calls.length).toBe(1);

    // 3) Redirect refusal (302) never follows redirect.
    serverState.mode = 'redirect-302';
    await expect(
      executeConnectorActionRead(
        runtime,
        {
          workspaceId: team.workspaceId,
          key: actionKey,
          version: digest,
          bindingRevision: 2,
          arguments: { projectId: 'proj-1' },
        },
        makePersonCtx()
      )
    ).rejects.toThrow();
    expect(serverState.calls.length).toBe(2);

    // 4) Destination-enforced conditional write (412 -> precondition_failed).
    serverState.mode = 'precondition-412';
    const activeWrites = new Set<string>();
    await expect(
      executeConnectorActionWrite(
        runtime,
        {
          workspaceId: team.workspaceId,
          key: writeKey,
          version: digest,
          bindingRevision: 2,
          requestId: randomUUID(),
          arguments: { projectId: 'proj-1', title: 'Stale update', ifMatch: '"v1"' },
        },
        makePersonCtx(),
        activeWrites
      )
    ).rejects.toMatchObject({ code: 'precondition_failed', status: 409 });
    expect(serverState.calls[serverState.calls.length - 1]?.ifMatch).toBe('"v1"');

    // 5) The original write loses its reply. Its execution outcome is unknown.
    serverState.mode = 'drop-write';
    const lostRequestId = randomUUID();
    const callsBeforeLostWrite = serverState.calls.length;
    await expect(
      executeConnectorActionWrite(
        runtime,
        {
          workspaceId: team.workspaceId,
          key: writeKey,
          version: digest,
          bindingRevision: 2,
          requestId: lostRequestId,
          arguments: { projectId: 'proj-1', title: 'Once only write', ifMatch: '"v1"' },
        },
        makePersonCtx(),
        activeWrites
      )
    ).rejects.toMatchObject({ code: 'outcome_unknown', status: 409 });
    expect(serverState.calls.length).toBe(callsBeforeLostWrite + 1);

    // Reopen the storage client and verify the retained disposition.
    await shutdownCoreStorageClient(dataRoot);
    const receiptAfterRestart = await findActionReceiptOffMain(
      { scope: 'workspace', dataRoot, workspaceId: team.workspaceId },
      lostRequestId
    );
    expect(receiptAfterRestart?.status).toBe('unknown');

    // A-PRT-106: an identical repeat requires recovery, not another attempt.
    const callsBeforeReplay = serverState.calls.length;
    const freshActionCalls = createActionCalls({ dataRoot } as never, {
      vault,
      connectorExchange: loopbackExchange,
    });
    await expect(
      freshActionCalls.call(
        {
          workspaceId: team.workspaceId,
          key: writeKey,
          version: digest,
          bindingRevision: 2,
          requestId: lostRequestId,
          arguments: { projectId: 'proj-1', title: 'Once only write', ifMatch: '"v1"' },
        },
        {
          ...makePersonCtx(),
          actionWriteExceptionVerified: true,
        } as unknown as AdmittedOperationContext
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(serverState.calls.length).toBe(callsBeforeReplay);

    // Changing the arguments does not resolve the original outcome.
    await expect(
      freshActionCalls.call(
        {
          workspaceId: team.workspaceId,
          key: writeKey,
          version: digest,
          bindingRevision: 2,
          requestId: lostRequestId,
          arguments: { projectId: 'proj-1', title: 'DIFFERENT TITLE', ifMatch: '"v1"' },
        },
        {
          ...makePersonCtx(),
          actionWriteExceptionVerified: true,
        } as unknown as AdmittedOperationContext
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(serverState.calls.length).toBe(callsBeforeReplay);

    // Changing the binding revision does not resolve it either.
    await expect(
      freshActionCalls.call(
        {
          workspaceId: team.workspaceId,
          key: writeKey,
          version: digest,
          bindingRevision: 3,
          requestId: lostRequestId,
          arguments: { projectId: 'proj-1', title: 'Once only write', ifMatch: '"v1"' },
        },
        {
          ...makePersonCtx(),
          actionWriteExceptionVerified: true,
        } as unknown as AdmittedOperationContext
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(serverState.calls.length).toBe(callsBeforeReplay);

    // 6) Independent post-record disclosure recheck: caller loses rights while write is in flight.
    //    Write completes on server & is durably recorded as succeeded, but revoked caller is refused
    //    disclosure without receiving the response body!
    serverState.mode = 'ok';
    const disclosureRequestId = randomUUID();
    let recheckCount = 0;
    await expect(
      executeConnectorActionWrite(
        runtime,
        {
          workspaceId: team.workspaceId,
          key: writeKey,
          version: digest,
          bindingRevision: 2,
          requestId: disclosureRequestId,
          arguments: { projectId: 'proj-1', title: 'Revoked mid-flight', ifMatch: '"v1"' },
        },
        makePersonCtx(() => {
          recheckCount += 1;
          // Passes pre-send checks (1 = before receipt, 2 = before exchange), fails post-record disclosure (3)!
          if (recheckCount >= 3) {
            throw new OperationError('forbidden', 'Access revoked during call.', 403);
          }
        }),
        activeWrites
      )
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });

    // Confirm the durable receipt recorded 'succeeded' (never rolled back or resent!).
    const recordedReceipt = await findActionReceiptOffMain(
      { scope: 'workspace', dataRoot, workspaceId: team.workspaceId },
      disclosureRequestId
    );
    expect(recordedReceipt?.status).toBe('succeeded');

    // 7) Verify M3 -> M1 projectCatalogToolResetInTx fails closed without SQLite proof and confirms
    //    the active general connector with exact audiences through the storage owner off Main.
    const unverifiedProjection = projectCatalogToolResetInTx(
      {} as never,
      resourceCatalogDocumentPath(dataRoot, { kind: 'server' }),
      { kind: 'server' }
    );
    expect(unverifiedProjection).toMatchObject({ available: false, reason: 'proof-unverified' });

    const projection = await projectServerCatalogToolResetOffMain(dataRoot, CORE_CALLER);
    expect(projection.available).toBe(true);
    expect(projection.reason).toBe('confirmed');
    expect(projection.disabledTargets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          targetKind: 'connector',
          targetId: 'public-tracker',
          audiences: { workers: true, people: true },
          action: 'disable',
        }),
      ])
    );

    await shutdownCoreStorageClient(dataRoot);
  });

  it('cancels before send with zero external calls and invalidates pending consent on A -> B -> A version switch with zero stale sends', async () => {
    const dataRoot = await copyRoot(team.dataRoot);
    const declA = makeDeclaration({ authKind: 'none', versionHeader: '2026-01' });
    const declB = makeDeclaration({ authKind: 'none', versionHeader: '2026-02' });
    const digestA = compileConnectorDeclaration(declA).digest;
    const digestB = compileConnectorDeclaration(declB).digest;
    const admin = await supplyAdministrator(dataRoot, team.administrator.userId);
    const conn: ConnectorConnection = {
      kind: 'http-openapi',
      connectionId: 'conn-consent',
      endpoint: 'https://api.example.test',
      accountId: 'team-acct',
      connectionValues: {},
      workspaceIds: [team.workspaceId],
      audiences: { people: true, workers: true },
      grants: {},
    };

    const stA = await stageConnectorOffMain(dataRoot, {
      ...admin,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'consent-tracker',
        expectedReadSet: (await readServerCatalogOffMain(dataRoot, CORE_CALLER)).readSet,
        requestId: randomUUID(),
        declaration: declA,
      },
    });
    await selectConnectorOffMain(dataRoot, {
      reviewPolicy: readSupplyPolicy,
      ...admin,
      authorized: true,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'consent-tracker',
        expectedReadSet: stA.value.readSet,
        requestId: randomUUID(),
        versionDigest: digestA,
        connection: conn,
      },
    });

    const vault = createVaultUnlockState({ dataRoot });
    const runtime: ExternalActionRuntime = {
      dataRoot,
      vault,
      connectorExchange: loopbackExchange,
    };
    const writeKey = {
      origin: 'connector' as const,
      scope: { kind: 'server' as const },
      entryId: 'consent-tracker',
      actionId: 'create_ticket',
    };

    serverState.mode = 'ok';
    const callsAtStart = serverState.calls.length;

    // 1) Cancel before send -> ZERO external calls.
    const aborted = new AbortController();
    aborted.abort(new Error('Cancelled before dispatch'));
    await expect(
      executeConnectorActionWrite(
        runtime,
        {
          workspaceId: team.workspaceId,
          key: writeKey,
          version: digestA,
          bindingRevision: 1,
          requestId: randomUUID(),
          arguments: { projectId: 'proj-1', title: 'Cancelled write', ifMatch: '"v1"' },
        },
        {
          kind: 'public',
          actor: { kind: 'session', userId: team.member.userId, sessionId: 'ses_cancel' },
          actorRef: { kind: 'user', id: team.member.userId },
          caller: CORE_CALLER,
          delivery: 'model',
          ingress: 'http',
          signal: aborted.signal,
        } as unknown as AdmittedOperationContext,
        new Set<string>()
      )
    ).rejects.toThrow();
    expect(serverState.calls.length).toBe(callsAtStart);

    // 2) Create a pending write approval bound to version A, bindingRevision 1 (zero external calls).
    const runtimeConfig = await openRuntimeConfig({ dataRoot });
    const admissionOwner: OperationAdmissionOwner = {
      dataRoot,
      runtimeConfig,
      readers: {} as OperationAdmissionOwner['readers'],
    };
    const actionCalls = createActionCalls(admissionOwner, {
      vault,
      connectorExchange: loopbackExchange,
    });
    const pendingRequestId = randomUUID();
    const invoke = createOperationEngine({ 'action.call': actionCalls.call }, admissionOwner);
    await expect(
      invoke(
        'action.call',
        {
          workspaceId: team.workspaceId,
          key: writeKey,
          version: digestA,
          bindingRevision: 1,
          requestId: pendingRequestId,
          arguments: { projectId: 'proj-1', title: 'Needs consent', ifMatch: '"v1"' },
        },
        {
          ...team.requester(team.member.userId),
          delivery: 'model',
        }
      )
    ).rejects.toMatchObject({ code: 'approval_required' });
    expect(serverState.calls.length).toBe(callsAtStart);

    // Read the stored pending Gate from workspace SQLite.
    const { approvalId } = actionApprovalIds({
      workspaceId: team.workspaceId,
      appId: ACTION_APPROVAL_NAMESPACES.connector,
      requestId: pendingRequestId,
    });
    const wsTarget = await workspaceTarget(dataRoot, team.workspaceId, { access: 'read' });
    const pendingGate = await getCoreStorageClient(dataRoot).read(
      wsTarget,
      actionApprovalOperations.ops.find,
      {
        owner: { kind: 'workspace', workspaceId: team.workspaceId },
        caller: CORE_CALLER,
        approvalId,
      }
    );
    expect(pendingGate).not.toBeNull();

    // 3) Switch A (rev 1) -> B (rev 2) -> A (rev 3) while approval is pending!
    const stB = await stageConnectorOffMain(dataRoot, {
      ...admin,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'consent-tracker',
        expectedReadSet: (await readServerCatalogOffMain(dataRoot, CORE_CALLER)).readSet,
        requestId: randomUUID(),
        declaration: declB,
      },
    });
    await selectConnectorOffMain(dataRoot, {
      reviewPolicy: readSupplyPolicy,
      ...admin,
      authorized: true,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'consent-tracker',
        expectedReadSet: stB.value.readSet,
        requestId: randomUUID(),
        versionDigest: digestB,
        connection: conn,
      },
    });
    await selectConnectorOffMain(dataRoot, {
      reviewPolicy: readSupplyPolicy,
      ...admin,
      authorized: true,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'consent-tracker',
        expectedReadSet: (await readServerCatalogOffMain(dataRoot, CORE_CALLER)).readSet,
        requestId: randomUUID(),
        versionDigest: digestA,
        connection: conn,
      },
    });

    // Running the stale approval after A -> B -> A MUST NOT execute and MUST send ZERO requests!
    const outcome = await actionCalls.runApproved(pendingGate!);
    expect(outcome.disposition).not.toBe('approved-executed');
    expect(serverState.calls.length).toBe(callsAtStart);

    await shutdownCoreStorageClient(dataRoot);
  });

  it('produces real Worker connector pins through readWorkerConnectorSupply -> AEP -> workerEntry and denies unpinned or stale pins', async () => {
    const dataRoot = await copyRoot(team.dataRoot);
    const decl = makeDeclaration({ authKind: 'none', versionHeader: '2026-01' });
    const digest = compileConnectorDeclaration(decl).digest;
    const admin = await supplyAdministrator(dataRoot, team.administrator.userId);

    // Install one Worker-enabled connector and one people-only connector in the Server catalog.
    const stWorker = await stageConnectorOffMain(dataRoot, {
      ...admin,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'worker-pinned-tracker',
        expectedReadSet: (await readServerCatalogOffMain(dataRoot, CORE_CALLER)).readSet,
        requestId: randomUUID(),
        declaration: decl,
      },
    });
    await selectConnectorOffMain(dataRoot, {
      reviewPolicy: readSupplyPolicy,
      ...admin,
      authorized: true,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'worker-pinned-tracker',
        expectedReadSet: stWorker.value.readSet,
        requestId: randomUUID(),
        versionDigest: digest,
        connection: {
          kind: 'http-openapi',
          connectionId: 'conn-worker-yes',
          endpoint: 'https://api.example.test',
          accountId: 'worker-acct',
          connectionValues: {},
          workspaceIds: [team.workspaceId],
          audiences: { people: true, workers: true },
          grants: {},
        },
      },
    });
    const stPeople = await stageConnectorOffMain(dataRoot, {
      ...admin,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'people-only-tracker',
        expectedReadSet: (await readServerCatalogOffMain(dataRoot, CORE_CALLER)).readSet,
        requestId: randomUUID(),
        declaration: decl,
      },
    });
    await selectConnectorOffMain(dataRoot, {
      reviewPolicy: readSupplyPolicy,
      ...admin,
      authorized: true,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'people-only-tracker',
        expectedReadSet: stPeople.value.readSet,
        requestId: randomUUID(),
        versionDigest: digest,
        connection: {
          kind: 'http-openapi',
          connectionId: 'conn-people-only',
          endpoint: 'https://api.example.test',
          accountId: 'people-acct',
          connectionValues: {},
          workspaceIds: [team.workspaceId],
          audiences: { people: true, workers: false },
          grants: {},
        },
      },
    });

    // A selected but ineligible entry refuses the entire setup, even after an eligible one.
    for (const selected of [
      ['people-only-tracker'],
      ['worker-pinned-tracker', 'people-only-tracker'],
      ['worker-pinned-tracker', 'missing-tracker'],
      ['worker-pinned-tracker', 'worker-pinned-tracker'],
    ]) {
      await expect(
        readWorkerConnectorSupply(dataRoot, team.workspaceId, selected, undefined)
      ).rejects.toMatchObject({ code: 'worker_connector_unavailable', status: 409 });
    }
    expect(await readWorkerConnectorSupply(dataRoot, team.workspaceId, [], undefined)).toEqual([]);

    // Real production supply producer selects ONLY the Worker-enabled connector with exact version & bindingRevision.
    const producedPins = await readWorkerConnectorSupply(
      dataRoot,
      team.workspaceId,
      ['worker-pinned-tracker'],
      undefined
    );
    expect(producedPins).toEqual([
      {
        scope: 'server',
        entryId: 'worker-pinned-tracker',
        version: digest,
        bindingRevision: 1,
      },
    ]);

    const baseEnv = (
      connectors: AgentEnvironmentPackage['supply']['connectors']
    ): AgentEnvironmentPackage =>
      ({
        snapshotId: 'snap_m3_worker_pins',
        scope: {
          workspaceId: team.workspaceId,
          threadId: allocateEntityId('th'),
          turnId: allocateEntityId('tu'),
          launchId: allocateEntityId('launch'),
          triggerActor: { kind: 'user', id: team.member.userId },
        },
        supply: {
          skills: [],
          mcpServers: [],
          services: [],
          ...(connectors ? { connectors } : {}),
        },
      }) as unknown as AgentEnvironmentPackage;

    const toolUse = {
      authorize: async () => ({}) as never,
      approvedBy: null,
      signal: new AbortController().signal,
      turnMayBeOver: false,
    };

    // Real workerEntry projects AEP supply.connectors onto OperationInvocationContext.workerConnectorPins.
    const pinnedInvocation = workerEntry(
      baseEnv(producedPins),
      OPERATION_DEFINITIONS['action.read'],
      randomUUID(),
      toolUse
    );
    expect(pinnedInvocation.kind).toBe('worker');
    if (pinnedInvocation.kind !== 'worker') throw new Error('Expected worker context');
    expect(pinnedInvocation.workerConnectorPins).toEqual([
      {
        scope: { kind: 'server' },
        entryId: 'worker-pinned-tracker',
        version: digest,
        bindingRevision: 1,
      },
    ]);

    const admittedPinned: AdmittedOperationContext = {
      ...pinnedInvocation,
      actorRef: { kind: 'agent', id: 'worker-agent', responsibleUserId: team.member.userId },
      caller: CORE_CALLER,
      modelRole: 'worker',
      scope: { kind: 'workspace', workspaceId: team.workspaceId },
    };

    const vault = createVaultUnlockState({ dataRoot });
    const runtime: ExternalActionRuntime = {
      dataRoot,
      vault,
      connectorExchange: loopbackExchange,
    };
    const key = {
      origin: 'connector' as const,
      scope: { kind: 'server' as const },
      entryId: 'worker-pinned-tracker',
      actionId: 'list_tickets',
    };

    serverState.mode = 'ok';
    const callsBefore = serverState.calls.length;
    const readOk = await executeConnectorActionRead(
      runtime,
      {
        workspaceId: team.workspaceId,
        key,
        version: digest,
        bindingRevision: 1,
        arguments: { projectId: 'proj-1' },
      },
      admittedPinned
    );
    expect(readOk.result).toEqual({ items: ['tk_1', 'tk_2'], nextCursor: 'p2' });
    expect(serverState.calls.length).toBe(callsBefore + 1);

    // Negative 1: AEP without supply.connectors produces empty workerConnectorPins -> denied with 0 calls.
    const unpinnedInvocation = workerEntry(
      baseEnv(undefined),
      OPERATION_DEFINITIONS['action.read'],
      randomUUID(),
      toolUse
    );
    const admittedUnpinned: AdmittedOperationContext = {
      ...(unpinnedInvocation as Extract<typeof unpinnedInvocation, { kind: 'worker' }>),
      actorRef: { kind: 'agent', id: 'worker-agent', responsibleUserId: team.member.userId },
      caller: CORE_CALLER,
      modelRole: 'worker',
      scope: { kind: 'workspace', workspaceId: team.workspaceId },
    };
    expect(
      await findPinnedConnectorAction(
        runtime,
        { workspaceId: team.workspaceId, key, version: digest, bindingRevision: 1 },
        admittedUnpinned
      )
    ).toBeNull();
    expect(serverState.calls.length).toBe(callsBefore + 1);

    // Negative 2: Catalog advances bindingRevision (1 -> 2) while Turn's frozen pin stays at 1 -> stale denied!
    await selectConnectorOffMain(dataRoot, {
      reviewPolicy: readSupplyPolicy,
      ...admin,
      authorized: true,
      command: {
        catalogScope: { kind: 'server' },
        entryId: 'worker-pinned-tracker',
        expectedReadSet: (await readServerCatalogOffMain(dataRoot, CORE_CALLER)).readSet,
        requestId: randomUUID(),
        versionDigest: digest,
        connection: {
          kind: 'http-openapi',
          connectionId: 'conn-worker-yes-v2',
          endpoint: 'https://api.example.test',
          accountId: 'worker-acct-v2',
          connectionValues: {},
          workspaceIds: [team.workspaceId],
          audiences: { people: true, workers: true },
          grants: {},
        },
      },
    });
    await expect(
      executeConnectorActionRead(
        runtime,
        {
          workspaceId: team.workspaceId,
          key,
          version: digest,
          bindingRevision: 1,
          arguments: { projectId: 'proj-1' },
        },
        admittedPinned
      )
    ).rejects.toMatchObject({ status: 404 });
    expect(serverState.calls.length).toBe(callsBefore + 1);

    await shutdownCoreStorageClient(dataRoot);
  });

  it('enforces Open rules 1 and 5 through the actual running-Turn termination path (endTurn/cancelTurn -> endPendingGatesOfTurn)', async () => {
    const dataRoot = await copyRoot(team.dataRoot);
    const coreHistory = workspaceHistory(dataRoot, team.workspaceId, CORE_CALLER);
    const memberHistory = workspaceHistory(dataRoot, team.workspaceId, {
      kind: 'user',
      userId: team.member.userId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    });
    const wsTarget = await workspaceTarget(dataRoot, team.workspaceId, { access: 'write' });
    const gateReader = {
      actorId: team.member.userId,
      actorAuthority: {
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'pol_v1',
      },
    };

    const startTurnWithBothApprovals = async (label: string) => {
      const threadId = allocateEntityId('th');
      const now = new Date().toISOString();
      await createThread(memberHistory, {
        id: threadId,
        owner: { kind: 'workspace', workspaceId: team.workspaceId },
        name: `Turn end ${label}`,
        preview: label,
        status: 'active',
        entryPath: 'conversation',
        visibility: 'workspace',
        createdAt: now,
        updatedAt: now,
      } as never);
      const turnId = allocateEntityId('tu');
      await createTurn(memberHistory, {
        turn: {
          id: turnId,
          owner: { kind: 'workspace', workspaceId: team.workspaceId },
          threadId,
          triggerActor: { kind: 'user', id: team.member.userId },
          error: null,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: label,
        start: true,
      });
      const readGateId = allocateEntityId('ar');
      const writeGateId = allocateEntityId('ar');
      await createGate(dataRoot, wsTarget, {
        requestId: readGateId,
        workspaceId: team.workspaceId,
        threadId,
        raisingTurnId: turnId,
        requestItemId: allocateEntityId('it'),
        kind: 'approval',
        requesterKind: 'worker',
        responsibleUserId: team.member.userId,
        expectedGeneration: 1,
        expectedTurnRevision: 2,
        blocking: false,
        call: {
          serverId: OPENKIT_GENERATIVE_MCP_ID,
          toolName: 'action_read',
          canonicalArgumentsJson: '{}',
          argumentsDigest: sha256CanonicalJson({}),
        },
        approval: {
          kind: 'permission',
          title: 'Read external tickets?',
          description: 'Policy requires approval before reading.',
        },
      });
      await createGate(dataRoot, wsTarget, {
        requestId: writeGateId,
        workspaceId: team.workspaceId,
        threadId,
        raisingTurnId: turnId,
        requestItemId: allocateEntityId('it'),
        kind: 'approval',
        requesterKind: 'worker',
        responsibleUserId: team.member.userId,
        expectedGeneration: 1,
        expectedTurnRevision: 2,
        blocking: false,
        call: {
          serverId: OPENKIT_GENERATIVE_MCP_ID,
          toolName: 'action_call',
          canonicalArgumentsJson: '{}',
          argumentsDigest: sha256CanonicalJson({}),
        },
        approval: {
          kind: 'permission',
          title: 'Create external ticket?',
          description: 'OpenKit cannot undo this change.',
        },
      });
      return { turnId, readGateId, writeGateId };
    };

    // 1) Normal Turn completion (T9): unanswered Worker read ENDS (Open rule 1);
    //    pending Worker write STAYS PENDING (Open rule 5)!
    const completedRun = await startTurnWithBothApprovals('completed');
    await endTurn(coreHistory, completedRun.turnId, { outcome: 'completed' });
    expect(await getGate(dataRoot, wsTarget, completedRun.readGateId, gateReader)).toMatchObject({
      state: 'ended',
      ending: 'invalidated',
      disposition: 'denied-not-executed',
    });
    expect(await getGate(dataRoot, wsTarget, completedRun.writeGateId, gateReader)).toMatchObject({
      state: 'pending',
    });

    // 2) Turn failure (T10): BOTH read and write pending approvals END!
    const failedRun = await startTurnWithBothApprovals('failed');
    await endTurn(coreHistory, failedRun.turnId, { outcome: 'failed' });
    expect(await getGate(dataRoot, wsTarget, failedRun.readGateId, gateReader)).toMatchObject({
      state: 'ended',
      ending: 'invalidated',
      disposition: 'denied-not-executed',
    });
    expect(await getGate(dataRoot, wsTarget, failedRun.writeGateId, gateReader)).toMatchObject({
      state: 'ended',
      ending: 'invalidated',
      disposition: 'denied-not-executed',
    });

    // 3) Turn cancellation (T11): BOTH read and write pending approvals END!
    const cancelledRun = await startTurnWithBothApprovals('cancelled');
    await cancelTurn(memberHistory, cancelledRun.turnId, { outcome: 'cancelled' });
    expect(await getGate(dataRoot, wsTarget, cancelledRun.readGateId, gateReader)).toMatchObject({
      state: 'ended',
      ending: 'invalidated',
      disposition: 'denied-not-executed',
    });
    expect(await getGate(dataRoot, wsTarget, cancelledRun.writeGateId, gateReader)).toMatchObject({
      state: 'ended',
      ending: 'invalidated',
      disposition: 'denied-not-executed',
    });

    await shutdownCoreStorageClient(dataRoot);
  });
});
