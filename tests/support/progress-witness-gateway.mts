/** Runs only inside the disposable NanoHost fixture's Epoch. The stock Gateway owns every provider operation. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { listenWitnessProxy } from './progress-witness-proxy.mts';

const createPath = '/openshell.v1.OpenShell/CreateSandbox';
const gateWatchdogMs = 15_000;

type Field = [tag: number, value: Buffer];

/** Read only the length-delimited values needed from the pinned OpenShell wire messages. */
function fields(message: Buffer): Field[] {
  let offset = 0;
  const result: Field[] = [];
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift <= 63n && offset < message.length; shift += 7n) {
      const byte = message[offset++]!;
      value |= BigInt(byte & 127) << shift;
      if ((byte & 128) === 0) return value;
    }
    throw Error('Invalid OpenShell protobuf varint');
  };
  while (offset < message.length) {
    const key = varint();
    const type = Number(key & 7n);
    if (type === 2) {
      const size = Number(varint());
      assert.ok(size <= message.length - offset, 'Truncated OpenShell protobuf field');
      result.push([Number(key >> 3n), message.subarray(offset, offset + size)]);
      offset += size;
    } else if (type === 0) varint();
    else if (type === 1 || type === 5) {
      offset += type === 1 ? 8 : 4;
      assert.ok(offset <= message.length, 'Truncated OpenShell protobuf scalar');
    } else throw Error('Unsupported OpenShell protobuf wire type');
  }
  return result;
}

/** Project one required string or nested message without decoding the rest of the request. */
function required(values: Field[], tag: number): Buffer {
  const matches = values.filter(([field]) => field === tag);
  assert.equal(matches.length, 1, `OpenShell witness field ${tag} must appear once`);
  return matches[0]![1];
}

/** The selected SDK methods send one uncompressed gRPC message. */
function unary(body: Buffer): Field[] {
  assert.ok(body.length >= 5 && body[0] === 0, 'Expected an uncompressed OpenShell unary frame');
  assert.equal(body.readUInt32BE(1), body.length - 5);
  return fields(body.subarray(5));
}

/** Read the admission address and original lineage from the actual CreateSandboxRequest. */
export function createRequestLineage(body: Buffer) {
  const request = unary(body);
  const labels = new Map(
    request
      .filter(([tag]) => tag === 3)
      .map(([, value]) => {
        const entry = fields(value);
        return [required(entry, 1).toString(), required(entry, 2).toString()];
      })
  );
  const providerAddress = required(request, 2).toString();
  const incarnation = labels.get('openkit.dev/sbxi');
  const physicalEpoch = labels.get('openkit.dev/hepoch');
  assert.match(providerAddress, /^nh-[a-z2-7]+$/);
  assert.ok(incarnation?.startsWith('sbxi_'));
  assert.ok(physicalEpoch?.startsWith('hepoch_'));
  return { providerAddress, incarnation, physicalEpoch };
}

/** Read the provider-issued native ID before the Host receives the accepted reply. */
function acceptedNativeId(body: Buffer, expectedAddress: string) {
  const sandbox = fields(required(unary(body), 1));
  const meta = fields(required(sandbox, 1));
  assert.equal(required(meta, 2).toString(), expectedAddress);
  const nativeId = required(meta, 1).toString();
  assert.ok(nativeId.length > 0);
  return nativeId;
}

/** Wait for the stock listener without consuming a gRPC request or replacing its readiness check. */
async function waitForStockGateway(port: number) {
  const deadline = Date.now() + 120_000; // The owning NanoHost startup bound still applies.
  while (Date.now() < deadline) {
    const connected = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ port, host: '127.0.0.1' });
      const finish = (ready: boolean) => {
        socket.destroy();
        resolve(ready);
      };
      socket.on('error', () => finish(false));
      socket.once('connect', () => finish(true));
      socket.setTimeout(100, () => finish(false));
    });
    if (connected) return;
    await delay(50);
  }
  throw Error('Stock OpenShell Gateway listener did not open');
}

/** Count every submitted Create, then hold the first armed successful provider reply until released. */
async function runGateway(stock: string, control: string, args: string[]) {
  const portIndex = args.indexOf('--port') + 1;
  assert.ok(portIndex > 0);
  const port = Number(args[portIndex]);
  assert.equal(port, 17670, 'Expected the exact private NanoHost Gateway port');
  const backendPort = port + 1;
  args[portIndex] = String(backendPort);

  const auth = process.env.OPENSHELL_LOCAL_TLS_DIR;
  assert.ok(auth, 'The Epoch must supply its own TLS material');
  const read = (file: string) => readFileSync(join(auth, file));
  const ca = read('ca.crt');
  const child = spawn(stock, args, { stdio: 'inherit' });
  child.once('error', () => process.exit(1));
  child.once('exit', (status) => process.exit(status || 1));
  try {
    await waitForStockGateway(backendPort);
    let sequence = 0;
    let held = false;
    const log = (event: object) =>
      appendFileSync(join(control, 'provider.ndjson'), `${JSON.stringify(event)}\n`, {
        mode: 0o600,
      });
    await listenWitnessProxy({
      port,
      destination: `https://127.0.0.1:${backendPort}`,
      tls: {
        inbound: {
          ca,
          cert: read('server/tls.crt'),
          key: read('server/tls.key'),
          requestCert: true,
          rejectUnauthorized: true,
        },
        outbound: { ca, cert: read('client/tls.crt'), key: read('client/tls.key') },
      },
      observedPaths: [createPath],
      onError: (error) => log({ stage: 'provider-observation-error', error }),
      async observe({ body, forward }) {
        const identity = { sequence: ++sequence, ...createRequestLineage(body) };
        log({ stage: 'provider-create', ...identity });
        const reply = await forward();
        const grpcStatus = reply.trailers?.['grpc-status'] ?? reply.headers['grpc-status'];
        if (reply.headers[':status'] !== 200 || grpcStatus !== '0') {
          log({ stage: 'provider-create-refused', ...identity, grpcStatus });
          return reply;
        }
        const providerNativeId = acceptedNativeId(reply.body, identity.providerAddress);
        log({ stage: 'provider-accepted', ...identity, providerNativeId });
        if (!held && existsSync(join(control, 'arm-provider'))) {
          held = true;
          log({ stage: 'provider-gate-entry', ...identity, providerNativeId });
          const expires = Date.now() + gateWatchdogMs;
          while (!existsSync(join(control, 'release-provider'))) {
            if (Date.now() >= expires) {
              log({ stage: 'provider-gate-watchdog', ...identity });
              return reply;
            }
            await delay(25);
          }
          log({ stage: 'provider-gate-release', ...identity });
        }
        return reply;
      },
    });
  } catch (error) {
    child.kill('SIGTERM');
    throw error;
  }
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const [, , stock, control, ...args] = process.argv;
  assert.ok(stock && control);
  await runGateway(stock, control, args);
}
