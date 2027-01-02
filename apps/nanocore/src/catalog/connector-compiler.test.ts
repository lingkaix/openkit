import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EMPTY_RESOURCE_CATALOG } from '@openkit/config-schema';
import type {
  ConnectorAction,
  ConnectorConnection,
  ConnectorDeclaration,
} from '@openkit/config-schema/action-declaration';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it, vi } from 'vitest';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  ConnectorCallError,
  checkConnectorProposal,
  compileConnectorDeclaration,
  prepareConnectorCall,
  retainedConnectorDigest,
  validateConnectorConnection,
} from './connector-compiler.js';
import { connectorCatalog } from './resource-catalog.js';
import { evaluateSupplyRestrictionHold } from './restriction-hold.js';
import { readSupplyCatalogDocumentInTx } from './supply-catalog-sql.js';

function baseDeclaration(overrides: Partial<ConnectorDeclaration> = {}): ConnectorDeclaration {
  return {
    kind: 'http-openapi',
    authentication: { kind: 'header', headerName: 'Authorization', scheme: 'bearer' },
    connectionFields: [{ name: 'accountSlug', required: true, maxLength: 64 }],
    actions: [
      {
        id: 'list_issues',
        purpose: 'List issues for one project page',
        effect: 'read',
        objectType: 'Issue',
        targets: ['accountSlug', 'projectId'],
        dataClass: 'workspace',
        openapi: {
          method: 'GET',
          path: '/orgs/{org}/projects/{projectId}/issues',
          parameters: [
            { name: 'org', in: 'path', required: true, schema: { connectionField: 'accountSlug' } },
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
              schema: { type: 'string', maxLength: 128 },
            },
            {
              name: 'X-Vendor-Api-Version',
              in: 'header',
              required: true,
              schema: { const: '2026-01-01' },
            },
          ],
          response: {
            successStatus: [200],
            schema: {
              type: 'object',
              properties: {
                items: {
                  type: 'array',
                  maxItems: 50,
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string', maxLength: 64 },
                      title: { type: 'string', maxLength: 256 },
                    },
                    required: ['id', 'title'],
                  },
                },
                nextCursor: { type: 'string', maxLength: 128 },
              },
              required: ['items'],
            },
          },
        },
      },
      {
        id: 'send_notice',
        purpose: 'Send one notice to a channel',
        effect: 'write',
        objectType: 'Notice',
        targets: ['channelId', 'mode'],
        dataClass: 'workspace',
        openapi: {
          method: 'POST',
          path: '/notices',
          requestBody: {
            contentType: 'application/json',
            schema: {
              type: 'object',
              properties: {
                account: { connectionField: 'accountSlug' },
                channelId: { type: 'string', maxLength: 64 },
                body: { type: 'string', maxLength: 1024 },
                mode: { const: 'send' },
              },
              required: ['channelId', 'body'],
              additionalProperties: false,
            },
          },
          response: {
            successStatus: [200],
            successRule: { kind: 'absent-or-empty-array', field: 'errors' },
            schema: {
              type: 'object',
              properties: {
                data: {
                  type: 'object',
                  properties: {
                    noticeId: { type: 'string', maxLength: 64 },
                  },
                  required: ['noticeId'],
                },
              },
              required: ['data'],
            },
          },
          conditionalWrite: { kind: 'header', name: 'If-Match', inputField: 'expectedEtag' },
        },
      },
    ],
    ...overrides,
  };
}

function makePin(
  declaration: ConnectorDeclaration,
  actionIndex: number,
  connectionOverrides: Partial<ConnectorConnection> = {}
): ConnectorAction {
  const compiled = compileConnectorDeclaration(declaration);
  const wsId = testEntityId('ws', 'general');
  return {
    kind: 'http-openapi',
    key: {
      origin: 'connector',
      scope: { kind: 'server' },
      entryId: 'issue-tracker',
      actionId: compiled.declaration.actions[actionIndex]!.id,
    },
    workspaceId: wsId,
    version: compiled.digest,
    bindingRevision: 1,
    dataClass: compiled.declaration.actions[actionIndex]!.dataClass,
    authentication: compiled.declaration.authentication,
    connectionFields: compiled.declaration.connectionFields ?? [],
    action: compiled.declaration.actions[actionIndex]!,
    connection: {
      kind: 'http-openapi',
      connectionId: 'team-tracker',
      endpoint: 'https://api.example.com/v1',
      accountId: 'acct-1',
      connectionValues: { accountSlug: 'acme-team' },
      workspaceIds: [wsId],
      audiences: { people: true, workers: true },
      grants: {
        people: { secret: testEntityId('grant', 'people-sec') },
        workers: { secret: testEntityId('grant', 'worker-sec') },
      },
      ...connectionOverrides,
    },
  };
}

describe('general HTTP-OpenAPI connector compiler and preview', () => {
  it('compiles strict OpenAPI subset, sorts writes first in preview, and catches constant-only and address-only diffs', () => {
    const v1 = baseDeclaration();
    const preview1 = checkConnectorProposal({
      entryId: 'issue-tracker',
      endpoint: 'https://api.example.com/v1',
      declaration: v1,
    });
    // Writes come first in preview (Design §4.5).
    expect(preview1.actions.map((a) => a.id)).toEqual(['send_notice', 'list_issues']);
    expect(preview1.actions[0]!.purposeUntrusted).toBe(true);
    expect(preview1.actions[0]!.objectTypeAuthorStated).toBe(true);
    expect(preview1.versionHeadersToConfirm).toEqual([
      {
        actionId: 'list_issues',
        name: 'X-Vendor-Api-Version',
        value: '2026-01-01',
        endpoint: 'https://api.example.com/v1',
      },
    ]);

    // Address-only substitution changes proposalDigest even though declarationDigest is identical (Case 3).
    const previewOtherHost = checkConnectorProposal({
      entryId: 'issue-tracker',
      endpoint: 'https://other.example.com/v1',
      declaration: v1,
    });
    expect(previewOtherHost.declarationDigest).toBe(preview1.declarationDigest);
    expect(previewOtherHost.proposalDigest).not.toBe(preview1.proposalDigest);

    // Constant-only change ("preview" vs "send") with identical author purpose is surfaced in diff (Case 11).
    const vPreviewMode = structuredClone(v1);
    (
      vPreviewMode.actions[1]!.openapi.requestBody!.schema.properties as Record<string, unknown>
    ).mode = { const: 'preview' };
    const previewDiff = checkConnectorProposal({
      entryId: 'issue-tracker',
      endpoint: 'https://api.example.com/v1',
      declaration: v1,
      currentSelection: {
        versionDigest: compileConnectorDeclaration(vPreviewMode).digest,
        bindingRevision: 1,
        endpoint: 'https://api.example.com/v1',
        accountId: 'acct-1',
        audiences: { people: true, workers: false },
        declaration: vPreviewMode,
      },
    });
    const noticeDiff = previewDiff.diff.find((d) => d.actionId === 'send_notice')!;
    expect(noticeDiff.change).toBe('changed');
    expect(noticeDiff.changedFields).toContain('constants');
    expect(noticeDiff.constantDiffs).toEqual([
      { place: 'body', name: 'mode', before: 'preview', after: 'send' },
    ]);
  });

  it('refuses non-version constant headers, raw secrets, non-public endpoints, unknown schema words, and nested form bodies', () => {
    // Non-version constant header (Idempotency-Key) refused (Answer §9).
    const badHeader = baseDeclaration();
    badHeader.actions[0]!.openapi.parameters!.push({
      name: 'Idempotency-Key',
      in: 'header',
      required: true,
      schema: { const: 'fixed-key' },
    });
    expect(() => compileConnectorDeclaration(badHeader)).toThrow(/version/i);

    // Recognizable secret in constant refused (Design §6).
    const leakedSecret = baseDeclaration();
    (
      leakedSecret.actions[1]!.openapi.requestBody!.schema.properties as Record<string, unknown>
    ).mode = { const: ['sk', 'FAKE_canary12345678'].join('-') };
    expect(() => compileConnectorDeclaration(leakedSecret)).toThrow(/secret/i);

    // Non-public endpoint refused (Design §4.3).
    expect(() =>
      checkConnectorProposal({
        entryId: 'issue-tracker',
        endpoint: 'https://100.64.0.1/v1',
        declaration: baseDeclaration(),
      })
    ).toThrow(/public/i);
    expect(() =>
      checkConnectorProposal({
        entryId: 'issue-tracker',
        endpoint: 'https://host.openshell.internal/v1',
        declaration: baseDeclaration(),
      })
    ).toThrow(/public/i);

    // Unknown OpenAPI/JSON Schema keyword ($ref, oneOf, default) refused (Answer §3).
    const withRef = structuredClone(baseDeclaration()) as Record<string, unknown>;
    (
      (withRef.actions as Array<Record<string, unknown>>)[0]!.openapi as Record<string, unknown>
    ).callbacks = {};
    expect(() => compileConnectorDeclaration(withRef)).toThrow();

    // Form body rejects nested objects (Answer §9).
    const nestedForm: ConnectorDeclaration = {
      kind: 'http-openapi',
      authentication: { kind: 'none' },
      actions: [
        {
          id: 'submit_form',
          purpose: 'Submit flat form',
          effect: 'write',
          objectType: 'Form',
          targets: ['title'],
          dataClass: 'workspace',
          openapi: {
            method: 'POST',
            path: '/forms',
            requestBody: {
              contentType: 'application/x-www-form-urlencoded',
              schema: {
                type: 'object',
                properties: {
                  title: { type: 'string', maxLength: 64 },
                  nested: {
                    type: 'object',
                    properties: { a: { type: 'string', maxLength: 16 } },
                  },
                },
                required: ['title'],
              },
            },
            response: { successStatus: [202], emptyBody: true },
          },
        },
      ],
    };
    expect(() => compileConnectorDeclaration(nestedForm)).toThrow(/flat/i);
  });

  it('enforces single-segment path encoding, optional query omission, caller override refusal, and strict output projection', async () => {
    const readPin = makePin(baseDeclaration(), 0);

    // Path traversal / slash / encoded slash refused before send (Case 5).
    for (const badId of ['../admin', 'a/b', 'a%2fb', '.', '..']) {
      expect(() => prepareConnectorCall(readPin, { projectId: badId })).toThrow();
    }

    // Caller cannot override connectionField ("org").
    expect(() => prepareConnectorCall(readPin, { projectId: 'proj-1', org: 'other-org' })).toThrow(
      /override|Unexpected/i
    );

    // Missing optional query parameter ("cursor") is omitted completely (Answer §9).
    const prepared = prepareConnectorCall(readPin, { projectId: 'proj 1' });
    expect(prepared.url).toBe('https://api.example.com/v1/orgs/acme-team/projects/proj%201/issues');

    const exchange = vi.fn(async (req: Request) => {
      expect(req.headers.get('Authorization')).toBe('Bearer super-secret-token-xyz');
      expect(req.headers.get('X-Vendor-Api-Version')).toBe('2026-01-01');
      return Response.json({
        items: [{ id: 'iss_1', title: 'Fix bug', secretInternalField: 'must-be-dropped' }],
        extraEnvelopeField: 'must-be-dropped',
      });
    });

    const out = await prepared.dispatch({
      secret: 'super-secret-token-xyz',
      signal: new AbortController().signal,
      recheckAdmission: async () => {},
      exchange,
    });
    expect(out.result).toEqual({ items: [{ id: 'iss_1', title: 'Fix bug' }] });
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('refuses encoded secret echo, handles GraphQL partial write as unknown and partial read as incomplete, and enforces conditional write precondition', async () => {
    const secret = 'tok_secret_value_999';
    const writePin = makePin(baseDeclaration(), 1);

    // Base64-encoded secret echo in response is refused with zero secret leak (Case 6).
    const encoded = Buffer.from(secret, 'utf8').toString('base64').replace(/=+$/, '');
    const pEcho = prepareConnectorCall(writePin, {
      channelId: 'ch-1',
      body: 'hello',
      expectedEtag: '"v1"',
    });
    await expect(
      pEcho.dispatch({
        secret,
        signal: new AbortController().signal,
        recheckAdmission: async () => {},
        exchange: async () => Response.json({ data: { noticeId: encoded } }),
      })
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ConnectorCallError &&
        !err.message.includes(secret) &&
        !err.message.includes(encoded)
      );
    });

    // GraphQL write with data AND non-empty errors -> outcome: 'unknown' (Case 16!).
    const pPartialWrite = prepareConnectorCall(writePin, {
      channelId: 'ch-1',
      body: 'hello',
      expectedEtag: '"v1"',
    });
    await expect(
      pPartialWrite.dispatch({
        secret,
        signal: new AbortController().signal,
        recheckAdmission: async () => {},
        exchange: async () =>
          Response.json({
            data: { noticeId: 'n_1' },
            errors: [{ message: 'partial downstream failure' }],
          }),
      })
    ).rejects.toMatchObject({ outcome: 'unknown' });

    // Conditional write 412 Precondition Failed -> outcome: 'precondition_failed' (Open rule 3).
    const pPrecond = prepareConnectorCall(writePin, {
      channelId: 'ch-1',
      body: 'hello',
      expectedEtag: '"stale"',
    });
    await expect(
      pPrecond.dispatch({
        secret,
        signal: new AbortController().signal,
        recheckAdmission: async () => {},
        exchange: async (req) => {
          expect(req.headers.get('If-Match')).toBe('"stale"');
          return new Response('etag mismatch', { status: 412 });
        },
      })
    ).rejects.toMatchObject({ outcome: 'precondition_failed' });

    // GraphQL read with data + errors -> returns projected result marked incomplete: true.
    const graphqlReadDecl = baseDeclaration({
      actions: [
        {
          id: 'query_items',
          purpose: 'Read items with partial error rule',
          effect: 'read',
          objectType: 'Item',
          targets: ['accountSlug'],
          dataClass: 'workspace',
          openapi: {
            method: 'POST',
            path: '/graphql',
            requestBody: {
              contentType: 'application/json',
              schema: {
                type: 'object',
                properties: {
                  query: { const: 'query { items { id } }' },
                  account: { connectionField: 'accountSlug' },
                },
              },
            },
            response: {
              successStatus: [200],
              successRule: { kind: 'absent-or-empty-array', field: 'errors' },
              schema: {
                type: 'object',
                properties: {
                  data: {
                    type: 'object',
                    properties: { count: { type: 'integer', minimum: 0, maximum: 1000 } },
                    required: ['count'],
                  },
                },
                required: ['data'],
              },
            },
          },
        },
      ],
    });
    const gqlPin = makePin(graphqlReadDecl, 0);
    const gqlPrepared = prepareConnectorCall(gqlPin, {});
    const gqlResult = await gqlPrepared.dispatch({
      secret,
      signal: new AbortController().signal,
      recheckAdmission: async () => {},
      exchange: async () =>
        Response.json({
          data: { count: 2 },
          errors: [{ message: 'partial page timeout' }],
        }),
    });
    expect(gqlResult.result).toEqual({ data: { count: 2 } });
    expect(gqlResult.incomplete).toBe(true);
  });

  const notice = (pin = makePin(baseDeclaration(), 1)) =>
    prepareConnectorCall(pin, { channelId: 'ch-1', body: 'hello', expectedEtag: '"v1"' });

  it('describes required fixed response fields without offering fixed inputs', async () => {
    const action = baseDeclaration().actions[1]!;
    const declaration = baseDeclaration({
      actions: [
        {
          ...action,
          openapi: {
            ...action.openapi,
            response: {
              successStatus: [200],
              schema: {
                type: 'object',
                properties: {
                  ok: { const: true },
                  count: { type: 'integer', minimum: 0, maximum: 10 },
                },
                required: ['ok', 'count'],
              },
            },
          },
        },
      ],
    });
    const { callerInputSchema, outputSchema } =
      compileConnectorDeclaration(declaration).actions[0]!;
    expect(callerInputSchema.properties).not.toHaveProperty('mode');
    expect(callerInputSchema.properties).not.toHaveProperty('account');
    const validate = new Ajv2020().compile(outputSchema!);
    const exchange = vi.fn(async () => Response.json({ ok: true, count: 2 }));
    const { result } = await notice(makePin(declaration, 0)).dispatch({
      secret: 'synthetic-token',
      signal: new AbortController().signal,
      recheckAdmission: () => {},
      exchange,
    });
    expect(exchange).toHaveBeenCalledOnce();
    expect(result).toEqual({ ok: true, count: 2 });
    expect(validate(result)).toBe(true);
    expect(validate({ count: 2 })).toBe(false);
    expect(validate({ ok: false, count: 2 })).toBe(false);
  });

  it('counts Unicode code points in connector arguments and successful write replies', async () => {
    const action = baseDeclaration().actions[1]!;
    const body = action.openapi.requestBody!;
    const label = { type: 'string', maxLength: 1 } as const;
    const declaration = baseDeclaration({
      actions: [
        {
          ...action,
          openapi: {
            ...action.openapi,
            requestBody: {
              ...body,
              schema: { ...body.schema, properties: { ...body.schema.properties, body: label } },
            },
            response: {
              successStatus: [200],
              schema: {
                type: 'object',
                properties: {
                  label,
                  marks: {
                    type: 'array',
                    maxItems: 1,
                    items: { ...label, enum: ['🍇'], const: '🍇' },
                  },
                },
                required: ['label', 'marks'],
              },
            },
          },
        },
      ],
    });
    const pin = makePin(declaration, 0);
    const args = { channelId: 'ch-1', body: '🍇', expectedEtag: '"v1"' };
    expect(() => prepareConnectorCall(pin, { ...args, body: '🍇🍇' })).toThrow(/string argument/i);
    const reply = { label: '🍇', marks: ['🍇'] };
    const exchange = vi.fn(async () => Response.json(reply));
    const { result } = await prepareConnectorCall(pin, args).dispatch({
      secret: 'synthetic-token',
      signal: new AbortController().signal,
      recheckAdmission: () => {},
      exchange,
    });
    expect(exchange).toHaveBeenCalledOnce();
    expect(result).toEqual(reply);
    const { outputSchema } = compileConnectorDeclaration(declaration).actions[0]!;
    expect(new Ajv2020().validate(outputSchema!, result)).toBe(true);
  });

  it.each(['Z', 'ZX', 'ZXQ'])(
    'withholds a short credential echoed in a declared field (%#)',
    async (secret) => {
      let caught: unknown;
      try {
        await notice().dispatch({
          secret,
          signal: new AbortController().signal,
          recheckAdmission: async () => {},
          exchange: async () => Response.json({ data: { noticeId: secret } }),
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConnectorCallError);
      expect(caught).toMatchObject({ stage: 'exchange', outcome: 'unknown' });
    }
  );

  it.each(['null errors', 'generic conflict'])('keeps a write with %s uncertain', async (kind) => {
    await expect(
      notice().dispatch({
        secret: 'synthetic-token',
        signal: new AbortController().signal,
        recheckAdmission: async () => {},
        exchange: async () =>
          kind === 'generic conflict'
            ? new Response(null, { status: 409 })
            : Response.json({ data: { noticeId: 'sent' }, errors: null }),
      })
    ).rejects.toMatchObject({ outcome: 'unknown' });
  });

  it('never enters the exchange when cancelled during final admission', async () => {
    const controller = new AbortController();
    const exchange = vi.fn(async () => Response.json({ data: { noticeId: 'sent' } }));
    await expect(
      notice().dispatch({
        secret: 'synthetic-token',
        signal: controller.signal,
        recheckAdmission: async () => controller.abort(),
        exchange,
      })
    ).rejects.toMatchObject({ stage: 'admission', outcome: 'denied' });
    expect(exchange).not.toHaveBeenCalled();
  });

  it('does not mistake a cancelled pending body read for an empty acknowledgment', async () => {
    const action = baseDeclaration().actions[1]!;
    const pin = makePin(
      baseDeclaration({
        actions: [
          {
            ...action,
            openapi: {
              ...action.openapi,
              response: { successStatus: [202, 204], emptyBody: true },
            },
          },
        ],
      }),
      0
    );
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          controller.abort();
        },
      },
      { highWaterMark: 0 }
    );
    await expect(
      notice(pin).dispatch({
        secret: 'synthetic-token',
        signal: controller.signal,
        recheckAdmission: () => {},
        exchange: async () => new Response(body, { status: 202 }),
      })
    ).rejects.toMatchObject({ outcome: 'unknown' });
    for (const status of [202, 204]) {
      const result = await notice(pin).dispatch({
        secret: 'synthetic-token',
        signal: new AbortController().signal,
        recheckAdmission: () => {},
        exchange: async () => new Response(null, { status }),
      });
      expect(result.result).toBeNull();
      expect(result).not.toHaveProperty('destinationObservation');
    }
  });

  it('returns an observed empty success to the receipt owner before deferred disclosure', async () => {
    const action = baseDeclaration().actions[1]!;
    const pin = makePin(
      baseDeclaration({
        actions: [
          {
            ...action,
            openapi: {
              ...action.openapi,
              response: { successStatus: [204], emptyBody: true },
            },
          },
        ],
      }),
      0
    );
    let withdrawn = false;
    await expect(
      notice(pin).dispatch({
        secret: 'synthetic-token',
        signal: new AbortController().signal,
        deferReleaseCheck: true,
        recheckAdmission: async () => {
          if (withdrawn) throw new Error('withdrawn');
        },
        exchange: async () => {
          withdrawn = true;
          return new Response(null, { status: 204 });
        },
      })
    ).resolves.toMatchObject({ result: null });
    expect(withdrawn).toBe(true);
  });

  it.each(['optional', 'query', 'required'])(
    'keeps a historical %s field readable but refuses it as proof of outside enforcement',
    (place) => {
      const action = baseDeclaration().actions[1]!;
      const body = action.openapi.requestBody!;
      const revision = { type: 'string' as const, maxLength: 64 };
      const declaration = baseDeclaration({
        actions: [
          {
            ...action,
            openapi: {
              ...action.openapi,
              ...(place === 'query'
                ? {
                    parameters: [
                      { name: 'revision', in: 'query' as const, required: true, schema: revision },
                    ],
                  }
                : {
                    requestBody: {
                      ...body,
                      schema: {
                        ...body.schema,
                        properties: { ...body.schema.properties, revision },
                        required: [
                          ...(body.schema.required ?? []),
                          ...(place === 'required' ? ['revision'] : []),
                        ],
                      },
                    },
                  }),
              conditionalWrite: { kind: 'body-field', field: 'revision' },
            },
          },
        ],
      });
      expect(retainedConnectorDigest(declaration)).toMatch(/^sha256:/);
      expect(() => compileConnectorDeclaration(declaration)).toThrow(/body-field/);
    }
  );

  it('enforces Answer §6.3 restriction holds across renames, remove-then-add, cross-catalog, class changes after gaps, and whole-source coverage', () => {
    const wsId = testEntityId('ws', 'hold');
    const serverScope = { kind: 'server' as const };

    // 1. Rename: restricted Action removed and replacement Action added -> HELD.
    const rename = evaluateSupplyRestrictionHold({
      sourceKind: 'connector',
      sourceScope: serverScope,
      sourceId: 'crm',
      affectedWorkspaceIds: [wsId],
      previousActions: [{ id: 'delete_contact', effect: 'write' }],
      keptHistoricalActions: [{ id: 'delete_contact', effect: 'write' }],
      nextActions: [{ id: 'remove_contact', effect: 'write' }],
      restrictions: [
        {
          statementId: 'st_forbid_delete',
          workspaceId: wsId,
          effect: 'prohibit',
          resourceKind: 'action',
          sourceKind: 'connector',
          sourceScope: serverScope,
          sourceId: 'crm',
          memberName: 'delete_contact',
        },
      ],
    });
    expect(rename.held).toBe(true);
    expect(rename.affectedRestrictions[0]!.reason).toBe(
      'added-action-beside-missing-restricted-action'
    );

    // 2. Three versions A -> B (plain removal: allowed) -> C (adds another while rule still names removed Action: HELD).
    const plainRemoval = evaluateSupplyRestrictionHold({
      sourceKind: 'connector',
      sourceScope: serverScope,
      sourceId: 'crm',
      affectedWorkspaceIds: [wsId],
      previousActions: [{ id: 'delete_contact', effect: 'write' }],
      keptHistoricalActions: [{ id: 'delete_contact', effect: 'write' }],
      nextActions: [],
      restrictions: [
        {
          statementId: 'st_forbid_delete',
          workspaceId: wsId,
          effect: 'prohibit',
          resourceKind: 'action',
          sourceKind: 'connector',
          sourceScope: serverScope,
          sourceId: 'crm',
          memberName: 'delete_contact',
        },
      ],
    });
    expect(plainRemoval.held).toBe(false);

    const addAfterGap = evaluateSupplyRestrictionHold({
      sourceKind: 'connector',
      sourceScope: serverScope,
      sourceId: 'crm',
      affectedWorkspaceIds: [wsId],
      previousActions: [],
      keptHistoricalActions: [{ id: 'delete_contact', effect: 'write' }],
      nextActions: [{ id: 'purge_contact', effect: 'write' }],
      restrictions: [
        {
          statementId: 'st_forbid_delete',
          workspaceId: wsId,
          effect: 'prohibit',
          resourceKind: 'action',
          sourceKind: 'connector',
          sourceScope: serverScope,
          sourceId: 'crm',
          memberName: 'delete_contact',
        },
      ],
    });
    expect(addAfterGap.held).toBe(true);

    // 3. Another catalog supplies a prohibited tool name -> HELD.
    const otherCatalog = evaluateSupplyRestrictionHold({
      sourceKind: 'mcp',
      sourceScope: { kind: 'workspace', workspaceId: wsId },
      sourceId: 'shadow-mcp',
      affectedWorkspaceIds: [wsId],
      previousActions: [],
      keptHistoricalActions: [],
      nextActions: [{ id: 'drop_table', effect: 'write' }],
      restrictions: [
        {
          statementId: 'st_forbid_drop',
          workspaceId: wsId,
          effect: 'prohibit',
          resourceKind: 'action',
          sourceKind: 'mcp',
          sourceScope: serverScope,
          sourceId: 'shared-mcp',
          memberName: 'drop_table',
        },
      ],
    });
    expect(otherCatalog.held).toBe(true);
    expect(otherCatalog.affectedRestrictions[0]!.reason).toBe(
      'another-catalog-supplies-prohibited-name'
    );

    // 4. Write -> Read class change after an intermediate version without the Action -> HELD!
    const classChangeAfterGap = evaluateSupplyRestrictionHold({
      sourceKind: 'connector',
      sourceScope: serverScope,
      sourceId: 'crm',
      affectedWorkspaceIds: [wsId],
      previousActions: [],
      keptHistoricalActions: [{ id: 'export_data', effect: 'write' }],
      nextActions: [{ id: 'export_data', effect: 'read' }],
      restrictions: [
        {
          statementId: 'st_no_writes',
          workspaceId: wsId,
          effect: 'prohibit',
          resourceKind: 'workspace',
          workspaceOperation: 'action.execute',
        },
      ],
    });
    expect(classChangeAfterGap.held).toBe(true);
    expect(classChangeAfterGap.affectedRestrictions[0]!.reason).toBe(
      'workspace-rule-lifted-by-class-change'
    );

    // 5. Whole-source rule catches added Action without holding.
    const wholeSource = evaluateSupplyRestrictionHold({
      sourceKind: 'connector',
      sourceScope: serverScope,
      sourceId: 'crm',
      affectedWorkspaceIds: [wsId],
      previousActions: [],
      keptHistoricalActions: [],
      nextActions: [{ id: 'new_action', effect: 'write' }],
      restrictions: [
        {
          statementId: 'st_forbid_crm',
          workspaceId: wsId,
          effect: 'prohibit',
          resourceKind: 'source',
          sourceKind: 'connector',
          sourceScope: serverScope,
          sourceId: 'crm',
        },
      ],
    });
    expect(wholeSource.held).toBe(false);
    expect(wholeSource.affectedRestrictions[0]!.reason).toBe('covered-by-whole-source-rule');
  });

  it('refuses staging with mismatched proposalDigest, validates connection auth/audience grants, and projects missing catalog reset safely', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-general-stage-'));
    try {
      const decl = baseDeclaration();
      const preview = checkConnectorProposal({
        entryId: 'issue-tracker',
        endpoint: 'https://api.example.com/v1',
        declaration: decl,
      });

      // Mismatched endpoint / proposalDigest is refused before staging (Case 3).
      expect(() =>
        connectorCatalog.publishConnector({
          dataRoot,
          owner: { kind: 'server' },
          baseCatalog: { ...EMPTY_RESOURCE_CATALOG, scope: 'server' },
          expectedRevision: 0,
          entryId: 'issue-tracker',
          kind: 'stage',
          declaration: decl,
          proposedEndpoint: 'https://evil.example.com/v1',
          expectedProposalDigest: preview.proposalDigest,
        })
      ).toThrow(/proposal digest/i);

      // Exact matching proposalDigest stages cleanly.
      const staged = connectorCatalog.publishConnector({
        dataRoot,
        owner: { kind: 'server' },
        baseCatalog: { ...EMPTY_RESOURCE_CATALOG, scope: 'server' },
        expectedRevision: 0,
        entryId: 'issue-tracker',
        kind: 'stage',
        declaration: decl,
        proposedEndpoint: 'https://api.example.com/v1',
        expectedProposalDigest: preview.proposalDigest,
      });
      expect(staged.versionDigest).toBe(preview.declarationDigest);

      // Connection validation refuses missing grant for enabled workers audience.
      expect(() =>
        validateConnectorConnection(decl, {
          kind: 'http-openapi',
          connectionId: 'conn-1',
          endpoint: 'https://api.example.com/v1',
          accountId: 'acct-1',
          connectionValues: { accountSlug: 'acme' },
          workspaceIds: [testEntityId('ws', 'v')],
          audiences: { people: true, workers: true },
          grants: { people: { secret: testEntityId('grant', 'only-people') } },
        })
      ).toThrow(/workers Vault grant/i);

      // An absent Supply head in SQLite projects an empty catalog safely instead of failing.
      const emptyReadTx = {
        get: <T = Record<string, unknown>>(): T | undefined => undefined,
        all: <T = Record<string, unknown>>(): T[] => [],
      };
      const missing = readSupplyCatalogDocumentInTx(emptyReadTx, { kind: 'server' });
      expect(missing).toMatchObject({
        scope: 'server',
        revision: 0,
        skills: { entries: [], versions: [], pins: [], candidates: [] },
        mcp: { entries: [], versions: [], bindings: [], disabledServerIds: [] },
        plugins: { entries: [], versions: [], installations: [] },
        lightApps: { entries: [], versions: [], pins: [] },
      });
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('enforces single-attempt dispatch, redirect refusal, 512 KiB limit, malformed/broken responses, and undeclared value shapes', async () => {
    const readPin = makePin(baseDeclaration(), 0);
    const exchange = vi.fn(async (req: Request) => {
      expect(req.redirect).toBe('error');
      return Response.json({ items: [{ id: 'i1', title: 'One' }] });
    });
    const plan = prepareConnectorCall(readPin, { projectId: 'proj-1' });
    const first = await plan.dispatch({
      secret: 'synthetic-token',
      signal: new AbortController().signal,
      recheckAdmission: async () => {},
      exchange,
    });
    expect(first.result).toEqual({ items: [{ id: 'i1', title: 'One' }] });
    await expect(
      plan.dispatch({
        secret: 'synthetic-token',
        signal: new AbortController().signal,
        recheckAdmission: async () => {},
        exchange,
      })
    ).rejects.toThrow('already attempted');
    expect(exchange).toHaveBeenCalledTimes(1);

    for (const [outcome, response] of [
      ['unknown', () => Response.redirect('https://invalid.example/')],
      [
        'unknown',
        () =>
          Response.json({
            items: [],
            extra: 'x'.repeat(512 * 1024),
          }),
      ],
      [
        'unknown',
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error('Body lost'));
              },
            })
          ),
      ],
      ['failed', () => new Response('not JSON')],
      ['failed', () => new Response(JSON.stringify({ message: 'rejected' }), { status: 422 })],
      ['denied', () => Response.json({ items: [{ id: 123, title: 'bad type' }] })],
      ['denied', () => Response.json({ items: [{}] })],
    ] as const) {
      await expect(
        prepareConnectorCall(readPin, { projectId: 'proj-1' }).dispatch({
          secret: 'synthetic-token',
          signal: new AbortController().signal,
          recheckAdmission: async () => {},
          exchange: async () => response(),
        })
      ).rejects.toMatchObject({ outcome });
    }
  });

  it('refuses raw, URL-encoded, and thrown-exception secret echoes and correlates redacted operator diagnostics', async () => {
    const readPin = makePin(baseDeclaration(), 0);
    const secret = 'tok_secret_value/private+999';
    for (const echoed of [secret, encodeURIComponent(secret), 'exception'] as const) {
      await expect(
        prepareConnectorCall(readPin, { projectId: 'proj-1' }).dispatch({
          secret,
          signal: new AbortController().signal,
          recheckAdmission: async () => {},
          exchange: async () => {
            if (echoed === 'exception') throw new Error(secret);
            return Response.json({ items: [{ id: 'i1', title: 'ok' }], leaked: echoed });
          },
        })
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ConnectorCallError &&
          err.outcome === 'unknown' &&
          !err.message.includes(secret) &&
          !err.message.includes(encodeURIComponent(secret))
      );
    }

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const plan = prepareConnectorCall(readPin, { projectId: 'proj-1' });
      const attempt = plan.dispatch({
        secret,
        signal: new AbortController().signal,
        recheckAdmission: async () => {},
        exchange: async () => {
          throw new Error(secret, { cause: new Error(secret) });
        },
      });
      await expect(attempt).rejects.toMatchObject({
        outcome: 'unknown',
        stage: 'exchange',
      });
      await expect(
        plan.dispatch({
          secret,
          signal: new AbortController().signal,
          recheckAdmission: async () => {},
          exchange: async () => Response.json({ items: [] }),
        })
      ).rejects.toThrow('already attempted');
      await attempt.catch((failure) => {
        expect(failure.cause === undefined).toBe(true);
        expect(log).toHaveBeenCalledWith(
          'gateway.connector.unknown',
          expect.objectContaining({
            traceId: failure.traceId,
            outcome: 'unknown',
            stage: 'exchange',
          })
        );
        const recorded = JSON.stringify([log.mock.calls, failure]);
        expect(recorded.includes(secret)).toBe(false);
      });
    } finally {
      log.mockRestore();
    }
  });

  it('distinguishes pre-send admission refusal from upstream failure, withholds on mid-flight withdrawal, and keeps aborts/timeouts unknown', async () => {
    const readPin = makePin(baseDeclaration(), 0);

    // Foreign workspace rejected before send.
    expect(() =>
      prepareConnectorCall(
        { ...readPin, workspaceId: testEntityId('ws', 'foreign') },
        { projectId: 'proj-1' }
      )
    ).toThrow(/Workspace/i);

    // Pre-send admission refusal sends nothing and consumes the plan.
    const exchangeRefused = vi.fn(async () => Response.json({ items: [] }));
    const refusedPlan = prepareConnectorCall(readPin, { projectId: 'proj-1' });
    await expect(
      refusedPlan.dispatch({
        secret: 'synthetic-token',
        signal: new AbortController().signal,
        recheckAdmission: async () => {
          throw new Error('withdrawn before send');
        },
        exchange: exchangeRefused,
      })
    ).rejects.toMatchObject({ outcome: 'denied', stage: 'admission' });
    await expect(
      refusedPlan.dispatch({
        secret: 'synthetic-token',
        signal: new AbortController().signal,
        recheckAdmission: async () => {},
        exchange: exchangeRefused,
      })
    ).rejects.toThrow('already attempted');
    expect(exchangeRefused).not.toHaveBeenCalled();

    // Mid-flight withdrawal after response is withheld at release.
    let active = true;
    const exchangeMidFlight = vi.fn(async () => {
      active = false;
      return Response.json({ items: [{ id: 'i1', title: 'hidden' }] });
    });
    await expect(
      prepareConnectorCall(readPin, { projectId: 'proj-1' }).dispatch({
        secret: 'synthetic-token',
        signal: new AbortController().signal,
        recheckAdmission: async () => {
          if (!active) throw new Error('withdrawn mid-flight');
        },
        exchange: exchangeMidFlight,
      })
    ).rejects.toMatchObject({ outcome: 'denied', stage: 'release' });
    expect(exchangeMidFlight).toHaveBeenCalledTimes(1);

    // Hanging exchange aborted by caller ends unknown without waiting or resending.
    const controller = new AbortController();
    const exchangeAbort = vi.fn(() => {
      controller.abort();
      return new Promise<Response>(() => {});
    });
    const abortPlan = prepareConnectorCall(readPin, { projectId: 'proj-1' });
    await expect(
      abortPlan.dispatch({
        secret: 'synthetic-token',
        signal: controller.signal,
        recheckAdmission: async () => {},
        exchange: exchangeAbort,
      })
    ).rejects.toMatchObject({ outcome: 'unknown', stage: 'exchange' });
    await expect(
      abortPlan.dispatch({
        secret: 'synthetic-token',
        signal: new AbortController().signal,
        recheckAdmission: async () => {},
        exchange: exchangeAbort,
      })
    ).rejects.toThrow('already attempted');
    expect(exchangeAbort).toHaveBeenCalledTimes(1);

    // Timeout after handoff stays unknown and consumes the plan.
    const exchangeTimeout = vi.fn(() => new Promise<Response>(() => {}));
    const timeoutPlan = prepareConnectorCall(readPin, { projectId: 'proj-1' });
    await expect(
      timeoutPlan.dispatch({
        secret: 'synthetic-token',
        signal: AbortSignal.timeout(0),
        recheckAdmission: async () => {},
        exchange: exchangeTimeout,
      })
    ).rejects.toMatchObject({ outcome: 'unknown', stage: 'exchange' });
    await expect(
      timeoutPlan.dispatch({
        secret: 'synthetic-token',
        signal: new AbortController().signal,
        recheckAdmission: async () => {},
        exchange: exchangeTimeout,
      })
    ).rejects.toThrow('already attempted');
    expect(exchangeTimeout).toHaveBeenCalledTimes(1);
  });
});
