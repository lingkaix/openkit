import { createHash, randomUUID } from 'node:crypto';
import type { ActionField, ConnectorAction } from '@openkit/config-schema/action-declaration';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';

type Path = ConnectorAction['action']['http']['path'];

const origins = {
  CN: 'https://openapi.restosuite.cn',
  SEA: 'https://openapi.sea.restosuite.ai',
  US: 'https://openapi.us.restosuite.ai',
  EU: 'https://openapi.eu.restosuite.ai',
} as const;

const endpoints = {
  '/api/v1/bo/shop/queryShopList': {
    kind: 'shops',
    collection: 'list',
    parameters: [],
    target: 'corporationId',
    response: 'biz-data',
  },
  '/api/v1/report/sale/salesSummary': {
    kind: 'sales',
    collection: 'rows',
    parameters: ['businessDate', 'currency', 'languageCode', 'page'],
    target: 'shopIds',
    response: 'report',
  },
  '/api/v1/report/item/dishSummary': {
    kind: 'dishes',
    collection: 'rows',
    parameters: ['businessDate', 'currency', 'languageCode', 'page', 'itemTypes'],
    target: 'shopIds',
    response: 'report',
  },
  '/api/v1/bo/menu/getShopMenuInfoV2': {
    kind: 'menu',
    collection: 'menuList',
    parameters: ['channelType'],
    target: 'shopId',
    response: 'biz-data',
  },
  '/api/v1/local/pos/queryStock': {
    kind: 'stock',
    collection: 'stockItems',
    parameters: ['sizeUIDs'],
    target: 'shopId',
    response: 'biz-data',
  },
} as const satisfies Record<
  Path,
  {
    kind: string;
    target: string;
    response: string;
    collection: string;
    parameters: readonly string[];
  }
>;

/** Staging and execution derive the business envelope and target from the same closed set. */
export function connectorEndpoint(path: Path) {
  if (!Object.hasOwn(endpoints, path)) throw new Error('Unsupported connector endpoint.');
  return endpoints[path];
}

const wireLimit = 512 * 1024;

function invalid(): never {
  throw new Error('Invalid connector data.');
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

/** Arguments are closed. Results drop unselected fields at every nesting level. */
function project(field: ActionField, value: unknown, input: boolean): unknown {
  switch (field.type) {
    case 'object': {
      const source = object(value);
      const selected: Record<string, unknown> = Object.create(null);
      if (input && Object.keys(source).some((name) => !Object.hasOwn(field.properties, name)))
        invalid();
      for (const name of field.required) if (!Object.hasOwn(source, name)) invalid();
      for (const [name, child] of Object.entries(field.properties)) {
        if (Object.hasOwn(source, name)) selected[name] = project(child, source[name], input);
      }
      return Object.freeze(selected);
    }
    case 'array':
      if (!Array.isArray(value) || value.length > field.maxItems) invalid();
      return Object.freeze(Array.from(value, (item) => project(field.items, item, input)));
    case 'string':
      if (
        typeof value !== 'string' ||
        value.length > field.maxLength ||
        (field.enum && !field.enum.includes(value))
      )
        invalid();
      break;
    case 'number':
    case 'integer':
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        (field.type === 'integer' && !Number.isSafeInteger(value)) ||
        value < field.minimum ||
        value > field.maximum
      )
        invalid();
      break;
    case 'boolean':
      if (typeof value !== 'boolean') invalid();
      break;
  }
  return value;
}

/** The trace links the safe result to operator evidence. Never retain the raw request on the thrown error. */
class ConnectorReadFailure extends Error {
  constructor(
    readonly traceId: string,
    { cause }: ErrorOptions
  ) {
    super(`Connector read failed (${traceId}).`);
    try {
      logRedactedErrorCause('gateway.connector.read-failed', cause, { traceId });
    } catch {
      // A diagnostic sink failure cannot change the refusal.
    }
  }
}

interface GatewaySink {
  /** Only the approved Gateway sink supplies material and a destination-checked transport. */
  readonly appKey: string;
  readonly secretKey: string;
  readonly signal: AbortSignal;
  /** Null means the pin, audience, grant or account is no longer current. */
  readonly currentShopIds: (pin: ConnectorAction) => ReadonlySet<string> | null;
  readonly exchange: (request: Request) => Promise<Response>;
}

function shopId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) invalid();
  return value;
}

/** Bind the approved mapping before any credential is supplied. Reports use only the account header. */
export function prepareConnectorRead(pin: ConnectorAction, args: unknown) {
  const { action, connection, workspaceId, key } = pin;
  const { path, method, response } = action.http;
  const endpoint = connectorEndpoint(path);
  if (
    action.effect !== 'read' ||
    method !== 'POST' ||
    response !== endpoint.response ||
    pin.authentication !== 'restosuite-signature' ||
    !Object.hasOwn(origins, connection.region) ||
    key.actionId !== action.id ||
    (key.scope.kind === 'workspace' && key.scope.workspaceId !== workspaceId) ||
    !connection.workspaceIds.includes(workspaceId) ||
    !action.targets.includes(endpoint.target)
  )
    invalid();
  const values = object(project(action.input, args, true));
  const mapped: Record<string, unknown> = Object.create(null);
  for (const [name, source] of Object.entries(action.http.body)) {
    if (source.from === 'input') {
      if (Object.hasOwn(values, source.field)) mapped[name] = values[source.field];
    } else {
      mapped[name] = source.from === 'connection' ? connection.corporationId : source.value;
    }
  }
  if (
    mapped.corporationId !== connection.corporationId ||
    action.http.body.corporationId?.from !== 'connection'
  )
    invalid();
  const report = endpoint.response === 'report';
  if (report) {
    const page = object(mapped.page);
    if (
      !Number.isSafeInteger(page.pageNo) ||
      Number(page.pageNo) < 1 ||
      !Number.isSafeInteger(page.pageSize) ||
      Number(page.pageSize) < 1 ||
      !Array.isArray(mapped.shopIds) ||
      !mapped.shopIds.length ||
      !mapped.businessDate ||
      !mapped.currency ||
      (endpoint.kind === 'dishes' && (!Array.isArray(mapped.itemTypes) || !mapped.itemTypes.length))
    )
      invalid();
  }
  if (endpoint.kind === 'menu' && mapped.channelType !== 'POS') invalid();
  if (endpoint.kind === 'stock' && (!Array.isArray(mapped.sizeUIDs) || !mapped.sizeUIDs.length))
    invalid();
  const parameters = new Set<string>(['corporationId', endpoint.target, ...endpoint.parameters]);
  if (Object.keys(mapped).some((name) => !parameters.has(name))) invalid();
  const shops =
    endpoint.target === 'shopId'
      ? [shopId(mapped.shopId)]
      : endpoint.target === 'shopIds'
        ? (mapped.shopIds as unknown[]).map(shopId)
        : [];
  if (new Set(shops).size !== shops.length) invalid();
  const targets = Object.fromEntries(
    action.targets.map((name) => {
      if (!Object.hasOwn(mapped, name)) invalid();
      return [name, mapped[name]];
    })
  );
  if (report) delete mapped.corporationId;
  const bytes = Buffer.from(JSON.stringify(mapped), 'utf8');
  if (bytes.length > wireLimit) invalid();
  let sent = false;
  return {
    targets: Object.freeze(targets),
    async dispatch(sink: GatewaySink) {
      if (sent) throw new Error('Connector read already attempted.');
      sent = true;
      const traceId = randomUUID();
      const signal = AbortSignal.any([sink.signal, AbortSignal.timeout(15_000)]);
      function recheck() {
        signal.throwIfAborted();
        const allowed = sink.currentShopIds(pin);
        if (!allowed || shops.some((id) => !allowed.has(id))) invalid();
      }
      try {
        recheck();
        if (!/^[!-~]+$/.test(sink.appKey) || !sink.secretKey) invalid();
        const timestamp = String(Date.now());
        const signature = createHash('md5')
          .update(sink.appKey)
          .update(sink.secretKey)
          .update(timestamp)
          .update(bytes)
          .digest('hex');
        const request = new Request(origins[connection.region] + path, {
          method,
          redirect: 'error',
          signal,
          body: bytes,
          headers: {
            'Content-Type': 'application/json',
            'Corporation-Id': connection.corporationId,
            ...(endpoint.target === 'shopId' && { 'Shop-Id': shops[0]! }),
            'RS-OpenAPI-TraceId': traceId,
            'RS-OpenAPI-Timestamp': timestamp,
            'RS-OpenAPI-AppKey': sink.appKey,
            'RS-OpenAPI-GrantType': 'signature',
            'RS-OpenAPI-Signature': signature,
          },
        });
        const response = await exchange(sink, request);
        const raw = await readResponse(response, request.url, signal);
        const envelope = object(JSON.parse(raw));
        rejectEchoes(raw, envelope, sink, signature);
        const code = envelope['openapi-code'];
        if (envelope.traceId !== traceId || (code !== 0 && code !== '000')) invalid();
        const business = object(envelope['biz-data']);
        if ((report || Object.hasOwn(business, 'code')) && business.code !== 0) invalid();
        const data = report ? object(business.data) : business;
        const rows = data[endpoint.collection];
        if (!Array.isArray(rows)) invalid();
        if (report) {
          object(data.page);
          for (const row of rows) {
            const id = object(row).shopId;
            if (
              id !== undefined &&
              !shops.includes(shopId(typeof id === 'string' ? id : object(id).value))
            )
              invalid();
          }
        }
        if (
          endpoint.kind === 'stock' &&
          (data.shopID !== shops[0] || data.groupID !== connection.corporationId)
        )
          invalid();
        if (endpoint.kind === 'menu' && data.shopId !== undefined && data.shopId !== shops[0])
          invalid();
        const result = object(project(action.output, data, false));
        recheck();
        return { traceId, result };
      } catch (cause) {
        throw new ConnectorReadFailure(traceId, { cause });
      }
    },
  };
}

// Scan the whole envelope before projection. Parsing also resolves JSON escapes.
function rejectEchoes(raw: string, envelope: unknown, sink: GatewaySink, signature: string) {
  const decoded = JSON.stringify(envelope);
  for (const value of [sink.appKey, sink.secretKey, signature, signature.toUpperCase()]) {
    const material = Buffer.from(value);
    const hex = material.toString('hex');
    const uri = encodeURIComponent(value);
    for (const variant of new Set([
      value,
      uri,
      uri.replace(/%[0-9A-F]{2}/g, (part) => part.toLowerCase()),
      new URLSearchParams([['v', value]]).toString().slice(2),
      material.toString('base64').replace(/=+$/, ''),
      material.toString('base64url'),
      hex,
      hex.toUpperCase(),
    ])) {
      if (raw.includes(variant) || decoded.includes(JSON.stringify(variant).slice(1, -1)))
        invalid();
    }
  }
}

/** Bound even a transport that ignores cancellation. A late result cannot be released. */
async function exchange(sink: GatewaySink, request: Request) {
  const { signal } = request;
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([sink.exchange(request), promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function readResponse(response: Response, url: string, signal: AbortSignal) {
  if (
    response.status !== 200 ||
    response.redirected ||
    (response.url && response.url !== url) ||
    !response.body ||
    Number(response.headers.get('content-length')) > wireLimit
  ) {
    void response.body?.cancel().catch(() => {});
    invalid();
  }
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > wireLimit) invalid();
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
