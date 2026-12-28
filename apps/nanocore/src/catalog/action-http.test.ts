import { createHash, randomUUID } from 'node:crypto';
import type {
  ActionField,
  ActionObject,
  LegacyConnectorAction,
  LegacyConnectorDeclaration,
} from '@openkit/config-schema/action-declaration';
import { expect, it, vi } from 'vitest';
import { testEntityId } from '../test-support/entity-ids.js';
import { prepareConnectorRead } from './action-http.js';
import { actionRegistry } from './action-registry.js';

const workspaceId = testEntityId('ws', 'merchant');
const text = { type: 'string', dataClass: 'workspace', maxLength: 64 } as const;
const count = { type: 'integer', dataClass: 'workspace', minimum: 0, maximum: 100 } as const;
function schema(properties: Record<string, ActionField>): ActionObject {
  return { type: 'object', properties, required: Object.keys(properties) };
}
function array(items: ActionField): ActionField {
  return { type: 'array', maxItems: 5, items };
}

const paths = {
  shops: '/api/v1/bo/shop/queryShopList',
  sales: '/api/v1/report/sale/salesSummary',
  dishes: '/api/v1/report/item/dishSummary',
  menu: '/api/v1/bo/menu/getShopMenuInfoV2',
  stock: '/api/v1/local/pos/queryStock',
} as const;

function pin(
  kind: keyof typeof paths,
  region: LegacyConnectorAction['connection']['region'] = 'SEA',
  shopFields = schema({ shopId: text })
) {
  const report = kind === 'sales' || kind === 'dishes';
  const page = schema({ pageNo: count, pageSize: count, total: count });
  const input = report
    ? schema({
        shopIds: array(text),
        businessDate: text,
        currency: text,
        page,
        ...(kind === 'dishes' && { itemTypes: array(count) }),
      })
    : kind === 'shops'
      ? schema({})
      : schema({
          shopId: text,
          ...(kind === 'stock' && { sizeUIDs: array(text) }),
        });
  const output = report
    ? schema({ rows: array(schema({ amount: schema({ value: text }) })), page })
    : kind === 'shops'
      ? schema({ list: array(shopFields) })
      : kind === 'menu'
        ? schema({ menuList: array(schema({ name: text })) })
        : schema({ stockItems: array(schema({ sizeUid: text })) });
  const body: LegacyConnectorAction['action']['http']['body'] = {
    corporationId: { from: 'connection', field: 'corporationId' },
  };
  for (const field of input.required) body[field] = { from: 'input', field };
  if (kind === 'menu') body.channelType = { from: 'constant', value: 'POS' };
  const declaration: LegacyConnectorDeclaration = {
    kind: 'http',
    authentication: 'restosuite-signature',
    actions: [
      {
        id: kind,
        purpose: 'Read shop data',
        effect: 'read',
        objectType: 'Shop',
        input,
        output,
        targets: [report ? 'shopIds' : kind === 'shops' ? 'corporationId' : 'shopId'],
        http: { method: 'POST', path: paths[kind], response: report ? 'report' : 'biz-data', body },
      },
    ],
  };
  const { digest, declaration: compiled } = actionRegistry.compileConnector(declaration);
  if (compiled.kind !== 'http') throw new Error('Expected legacy HTTP connector.');
  return {
    kind: 'http' as const,
    key: { origin: 'connector', scope: { kind: 'server' }, entryId: 'vendor', actionId: kind },
    workspaceId,
    version: digest,
    bindingRevision: 1,
    dataClass: 'workspace',
    authentication: compiled.authentication,
    action: compiled.actions[0]!,
    connection: {
      connectionId: 'merchant',
      corporationId: 'co1',
      region,
      workspaceIds: [workspaceId],
      grants: {
        appKey: testEntityId('grant', 'application'),
        secretKey: testEntityId('grant', 'signing'),
      },
    },
  } satisfies LegacyConnectorAction;
}

function fixture() {
  const controller = new AbortController();
  return {
    appKey: randomUUID(),
    secretKey: `${randomUUID()}/private`,
    signal: controller.signal,
    currentShopIds: () => new Set(['s1', 's2']),
    exchange: vi.fn(async (_request: Request): Promise<Response> => {
      throw new Error('Unexpected send');
    }),
  };
}
function reply(request: Request, data: unknown, code: unknown = '000') {
  return Response.json({
    traceId: request.headers.get('RS-OpenAPI-TraceId'),
    'openapi-code': code,
    'biz-data': data,
  });
}
const page = { pageNo: 1, pageSize: 20, total: 0 };
const reportInput = { shopIds: ['s1', 's2'], businessDate: '2026-12-19', currency: 'EUR', page };

// ACTION-REGISTRY-DESIGN-V2-1219 §§4,9. Synthetic exchange only.
it.each(['sales', 'dishes'] as const)(
  'signs the exact %s bytes and projects report rows without converting decimals',
  async (kind) => {
    const sink = fixture();
    const input = { ...reportInput, ...(kind === 'dishes' && { itemTypes: [0, 2] }) };
    const plan = prepareConnectorRead(pin(kind, 'EU'), input);
    expect(plan.targets).toEqual({ shopIds: ['s1', 's2'] });
    const rows = [{ amount: { value: '12.30', internal: true }, contact: 'hidden' }];
    sink.exchange.mockImplementation(async (request) =>
      reply(request, { code: 0, data: { rows, page } }, 0)
    );
    const { result, traceId } = await plan.dispatch(sink);
    expect(result).toEqual({ rows: [{ amount: { value: '12.30' } }], page });
    const request = sink.exchange.mock.calls[0]![0];
    expect(request.url).toBe(`https://openapi.eu.restosuite.ai${paths[kind]}`);
    expect(request.redirect).toBe('error');
    expect(request.method).toBe('POST');
    const header = (name: string) => request.headers.get(name);
    expect(header('Corporation-Id')).toBe('co1');
    expect(header('Shop-Id')).toBeNull();
    expect(header('Content-Type')).toBe('application/json');
    expect(header('RS-OpenAPI-GrantType')).toBe('signature');
    expect(header('RS-OpenAPI-AppKey') === sink.appKey).toBe(true);
    expect(header('RS-OpenAPI-TraceId')).toBe(traceId);
    expect(traceId).toMatch(/^[a-f0-9-]{36}$/);
    const stamp = header('RS-OpenAPI-Timestamp');
    expect(stamp).toMatch(/^\d{13}$/);
    const bytes = await request.text();
    expect(bytes).toBe(JSON.stringify(input));
    const expected = createHash('md5')
      .update([sink.appKey, sink.secretKey, stamp, bytes].join(''), 'utf8')
      .digest('hex');
    expect(header('RS-OpenAPI-Signature') === expected).toBe(true);
    await expect(plan.dispatch(sink)).rejects.toThrow('already attempted');
    expect(sink.exchange).toHaveBeenCalledTimes(1);
  }
);

it('uses the bound group for shop discovery and sends only the fixed POS channel to the selected shop', async () => {
  const sink = fixture();
  sink.exchange
    .mockImplementationOnce(async (request) =>
      reply(request, { list: [{ shopId: 's1', contact: 'hidden' }] })
    )
    .mockImplementationOnce(async (request) =>
      reply(request, { menuList: [{ name: '香茶', contact: 'hidden' }] })
    );
  const group = await prepareConnectorRead(pin('shops', 'CN'), {}).dispatch(sink);
  expect(group.result).toEqual({ list: [{ shopId: 's1' }] });
  const menu = await prepareConnectorRead(pin('menu', 'US'), { shopId: 's1' }).dispatch(sink);
  expect(menu.result).toEqual({ menuList: [{ name: '香茶' }] });
  expect(menu.traceId).not.toBe(group.traceId);
  const first = sink.exchange.mock.calls[0]![0];
  const second = sink.exchange.mock.calls[1]![0];
  expect(first.url).toBe('https://openapi.restosuite.cn/api/v1/bo/shop/queryShopList');
  expect(await first.json()).toEqual({ corporationId: 'co1' });
  expect(second.url).toBe('https://openapi.us.restosuite.ai/api/v1/bo/menu/getShopMenuInfoV2');
  expect(second.headers.get('Shop-Id')).toBe('s1');
  expect(await second.json()).toEqual({ corporationId: 'co1', shopId: 's1', channelType: 'POS' });
});

it('keeps stock bound to the requested account and shop and preserves absent amounts', async () => {
  const sink = fixture();
  const stockItems = [{ sizeUid: 'large' }];
  const read = () =>
    prepareConnectorRead(pin('stock'), { shopId: 's1', sizeUIDs: ['large'] }).dispatch(sink);
  for (const [groupID, shopID] of [
    ['other', 's1'],
    ['co1', 's2'],
  ]) {
    sink.exchange.mockImplementationOnce(async (request) =>
      reply(request, { groupID, shopID, stockItems })
    );
    await expect(read()).rejects.toThrow('Connector read failed');
  }
  sink.exchange.mockImplementationOnce(async (request) =>
    reply(request, { groupID: 'co1', shopID: 's1', stockItems })
  );
  expect((await read()).result).toEqual({ stockItems });
  expect(sink.exchange.mock.calls[2]![0].url).toBe(
    'https://openapi.sea.restosuite.ai/api/v1/local/pos/queryStock'
  );
});

it('refuses foreign scope, overrides, missing targets, invalid bounds and withdrawn access before sending', async () => {
  const sink = fixture();
  const sales = pin('sales');
  expect(() =>
    prepareConnectorRead({ ...sales, workspaceId: testEntityId('ws', 'other') }, reportInput)
  ).toThrow();
  for (const change of [
    { shopIds: [] },
    { shopIds: ['s1', 's1'] },
    { shopIds: [1] },
    { shopIds: ['a', 'b', 'c', 'd', 'e', 'f'] },
    { corporationId: 'other' },
    { headers: {} },
    { page: { ...page, pageNo: 1.1 } },
    { page: { ...page, pageSize: 101 } },
    { page: { ...page, extra: true } },
    { page: {} },
  ]) {
    expect(() => prepareConnectorRead(sales, { ...reportInput, ...change })).toThrow();
  }
  await expect(
    prepareConnectorRead(sales, { ...reportInput, shopIds: ['s1', 'foreign'] }).dispatch(sink)
  ).rejects.toThrow();
  await expect(
    prepareConnectorRead(sales, reportInput).dispatch({ ...sink, currentShopIds: () => null })
  ).rejects.toThrow();
  expect(sink.exchange).not.toHaveBeenCalled();
});

it('withholds a completed read after the account is revoked while awaiting the response', async () => {
  const sink = fixture();
  const allowed = new Set(['s1']);
  sink.exchange.mockImplementationOnce(async (request) => {
    allowed.clear();
    return reply(request, { menuList: [] });
  });
  await expect(
    prepareConnectorRead(pin('menu'), { shopId: 's1' }).dispatch({
      ...sink,
      currentShopIds: () => allowed,
    })
  ).rejects.toThrow();
  expect(sink.exchange).toHaveBeenCalledTimes(1);
});

it('refuses redirects, large bodies, malformed envelopes, errors and undeclared value shapes', async () => {
  const sink = fixture();
  for (const [outcome, response] of [
    ['failed', (r: Request) => reply(r, { list: [] }, 1)],
    ['failed', (r: Request) => reply(r, { code: 5, list: [] })],
    ['denied', (r: Request) => reply(r, { list: [{ shopId: false }] })],
    ['denied', (r: Request) => reply(r, { list: [{}] })],
    ['unknown', (r: Request) => reply(r, { list: [], extra: 'x'.repeat(512 * 1024) })],
    ['unknown', () => Response.redirect('https://invalid.example/')],
    ['unknown', () => Response.json({ 'openapi-code': '000', 'biz-data': { list: [] } })],
    ['unknown', () => new Response('not JSON')],
    ['unknown', (r: Request) => reply(r, { list: [] }, null)],
    ['unknown', (r: Request) => reply(r, { code: null, list: [] })],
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
  ] as const) {
    sink.exchange.mockImplementationOnce(async (request) => response(request));
    await expect(prepareConnectorRead(pin('shops'), {}).dispatch(sink)).rejects.toMatchObject({
      outcome,
    });
  }
  sink.exchange.mockImplementationOnce(async (request) =>
    reply(request, { code: 1, data: { rows: [], page } })
  );
  await expect(prepareConnectorRead(pin('sales'), reportInput).dispatch(sink)).rejects.toThrow();
});

it('drops the whole response on credential echoes and never exposes upstream diagnostics', async () => {
  const sink = fixture();
  for (const echoed of [
    sink.appKey,
    sink.secretKey,
    encodeURIComponent(sink.secretKey),
    Buffer.from(sink.secretKey).toString('base64'),
    'signature',
    'exception',
  ]) {
    sink.exchange.mockImplementationOnce(async (request) => {
      if (echoed === 'exception') throw new Error(sink.secretKey);
      return reply(request, {
        list: [],
        private: echoed === 'signature' ? request.headers.get('RS-OpenAPI-Signature') : echoed,
      });
    });
    await expect(prepareConnectorRead(pin('shops'), {}).dispatch(sink)).rejects.toThrow(
      /^Connector read outcome unknown \([a-f0-9-]{36}\)\.$/
    );
  }
});

it('ends an aborted exchange without waiting for the transport or resending', async () => {
  const sink = fixture();
  const controller = new AbortController();
  const never = new Promise<Response>(() => {});
  sink.exchange.mockImplementationOnce(() => {
    controller.abort();
    return never;
  });
  const plan = prepareConnectorRead(pin('shops'), {});
  const attempt = plan.dispatch({ ...sink, signal: controller.signal });
  await expect(attempt).rejects.toMatchObject({
    outcome: 'unknown',
    stage: 'exchange',
    traceId: sink.exchange.mock.calls[0]![0].headers.get('RS-OpenAPI-TraceId'),
  });
  await expect(plan.dispatch(sink)).rejects.toThrow('already attempted');
  expect(sink.exchange).toHaveBeenCalledTimes(1);
});

it('does not release a report row for an unrequested shop even if the output projection omits shopId', async () => {
  const sink = fixture();
  sink.exchange.mockImplementationOnce(async (request) =>
    reply(request, {
      code: 0,
      data: { page, rows: [{ shopId: { value: 'outside' }, amount: { value: '1.00' } }] },
    })
  );
  await expect(prepareConnectorRead(pin('sales'), reportInput).dispatch(sink)).rejects.toThrow(
    'Connector read failed'
  );
});

it('correlates an operator diagnostic without retaining the request or upstream message', async () => {
  const sink = fixture();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    sink.exchange.mockRejectedValueOnce(
      new Error(sink.secretKey, { cause: new Error(sink.appKey) })
    );
    const plan = prepareConnectorRead(pin('shops'), {});
    const attempt = plan.dispatch(sink);
    await expect(attempt).rejects.toMatchObject({
      outcome: 'unknown',
      stage: 'exchange',
      traceId: sink.exchange.mock.calls[0]![0].headers.get('RS-OpenAPI-TraceId'),
    });
    await expect(plan.dispatch(sink)).rejects.toThrow('already attempted');
    expect(sink.exchange).toHaveBeenCalledTimes(1);
    await attempt.catch((failure) => {
      expect(failure.cause === undefined).toBe(true);
      expect(log).toHaveBeenCalledWith(
        'gateway.connector.read-unknown',
        expect.objectContaining({ traceId: failure.traceId, outcome: 'unknown', stage: 'exchange' })
      );
      const recorded = JSON.stringify([log.mock.calls, failure]);
      expect(recorded.includes(sink.appKey) || recorded.includes(sink.secretKey)).toBe(false);
    });
  } finally {
    log.mockRestore();
  }
});

// Mediation, Capability Call. A refusal and a correlated rejection establish different outcomes.
it('distinguishes pre-send refusal from a confirmed business rejection', async () => {
  const sink = fixture();
  const refused = prepareConnectorRead(pin('shops'), {});
  await expect(refused.dispatch({ ...sink, currentShopIds: () => null })).rejects.toMatchObject({
    outcome: 'denied',
    stage: 'admission',
  });
  await expect(refused.dispatch(sink)).rejects.toThrow('already attempted');
  expect(sink.exchange).not.toHaveBeenCalled();
  sink.exchange.mockImplementationOnce(async (request) => reply(request, { code: 5 }));
  await expect(prepareConnectorRead(pin('shops'), {}).dispatch(sink)).rejects.toMatchObject({
    outcome: 'failed',
    stage: 'response',
  });
  expect(sink.exchange).toHaveBeenCalledTimes(1);
});

it('keeps a timeout after handoff unknown and consumes the plan', async () => {
  const sink = fixture();
  sink.exchange.mockImplementationOnce(() => new Promise<Response>(() => {}));
  const plan = prepareConnectorRead(pin('shops'), {});
  await expect(plan.dispatch({ ...sink, signal: AbortSignal.timeout(0) })).rejects.toMatchObject({
    outcome: 'unknown',
    stage: 'exchange',
  });
  await expect(plan.dispatch(sink)).rejects.toThrow('already attempted');
  expect(sink.exchange).toHaveBeenCalledTimes(1);
});

// ACTION-REGISTRY-DESIGN-V2-1219 §9. A group request does not authorize each returned shop.
it('refuses the entire shop list if a returned shop leaves the merchant account in flight', async () => {
  const sink = fixture();
  let allowed = new Set(['s1', 's2']);
  sink.exchange.mockImplementationOnce(async (request) => {
    allowed = new Set(['s1']);
    return reply(request, { list: [{ shopId: 's1' }, { shopId: 's2' }] });
  });
  await expect(
    prepareConnectorRead(pin('shops'), {}).dispatch({
      ...sink,
      currentShopIds: () => allowed,
    })
  ).rejects.toMatchObject({ outcome: 'denied', stage: 'release' });
  expect(sink.exchange).toHaveBeenCalledTimes(1);
});

it('checks each raw shop identity before a name-only projection', async () => {
  const sink = fixture();
  const listing = pin('shops', 'SEA', schema({ name: text }));
  const list = (row: Record<string, string>) => {
    sink.exchange.mockImplementationOnce(async (request) => reply(request, { list: [row] }));
    return prepareConnectorRead(listing, {}).dispatch(sink);
  };
  expect((await list({ shopId: 's1', name: 'visible' })).result).toEqual({
    list: [{ name: 'visible' }],
  });
  await expect(list({ name: 'missing' })).rejects.toMatchObject({
    outcome: 'denied',
    stage: 'release',
  });
  await expect(list({ shopId: 'other', name: 'outside' })).rejects.toMatchObject({
    outcome: 'denied',
    stage: 'release',
  });
});
