import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { realpath } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { isRecord } from '@openkit/protocol';
import { openCredentialAgent } from './credential-helper-agent.js';

const tools = new Map([
  ['list', 'action_search'],
  ['describe', 'action_describe'],
  ['read', 'action_read'],
  ['call', 'action_call'],
]);

/** The Turn runner already verified the selected Skill trees and the enabled capability routes. */
export function selectActionClient(
  skills: readonly { id: string; materialization: { targetPath: string } }[],
  servers: unknown,
  signal: AbortSignal
) {
  if (
    !Array.isArray(servers) ||
    !servers.some((server) => isRecord(server) && server.id === 'openkit-generative')
  )
    return;
  const skill = skills.find((item) => item.id === 'openkit-actions');
  if (skill) return { root: skill.materialization.targetPath, signal };
}

/** Core validates the pinned target and inner arguments. Only the shim constructs the MCP envelope. */
function parseRequest(bytes: Buffer) {
  const request: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (
    !isRecord(request) ||
    Object.keys(request).length !== 2 ||
    typeof request.command !== 'string' ||
    !isRecord(request.input)
  )
    return;
  const name = tools.get(request.command);
  if (!name) return;
  const fields =
    name === 'action_search' ? ['query', 'limit'] : ['key', 'version', 'bindingRevision'];
  if (name === 'action_call' || name === 'action_read') fields.push('arguments');
  if (Object.keys(request.input).some((field) => !fields.includes(field))) return;
  return { name, arguments: request.input };
}

type Relay = (
  params: NonNullable<ReturnType<typeof parseRequest>>,
  signal: AbortSignal
) => Promise<
  | { outcome: 'success'; result: Record<string, unknown> }
  | { status: 'login-required'; outcome: 'failed' | 'unknown'; renewer: string | null }
  | { outcome: 'pending-approval'; requestId: string; nextStep: string }
>;

/** Accept a single bounded JSON request terminated by EOF. Forward only decoded replies and never retry a lost reply. */
async function serve(socket: Socket, maxBytes: number, relay: Relay, signal: AbortSignal) {
  let sent = false;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    // A completed stream iterator can destroy a duplex socket before its reply is written.
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) socket.destroy();
      else chunks.push(chunk);
    });
    await once(socket, 'end', { signal });
    if (socket.destroyed || size > maxBytes) return;
    const params = parseRequest(Buffer.concat(chunks, size));
    if (!params) throw new Error();
    signal.throwIfAborted();
    sent = true;
    const result = await relay(params, signal);
    signal.throwIfAborted();
    const reply = JSON.stringify(result);
    if (Buffer.byteLength(reply) > maxBytes) throw new Error();
    socket.end(reply);
  } catch {
    if (!socket.destroyed)
      socket.end(JSON.stringify({ outcome: sent ? 'unknown' : 'unavailable' }));
  }
}

/** A selected Skill has a launch-specific root. Only its current Turn owns this private socket. */
export async function openActionClient(
  { root, signal }: NonNullable<ReturnType<typeof selectActionClient>>,
  maxBytes: number,
  relay: Relay
) {
  signal.throwIfAborted();
  const key = createHash('sha256')
    .update(await realpath(root))
    .digest('hex')
    .slice(0, 32);
  const listener = await openCredentialAgent({
    kind: 'actions',
    key,
    accept(socket) {
      const request = new AbortController();
      const timeout = setTimeout(() => socket.destroy(), 30_000);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => {
        clearTimeout(timeout);
        request.abort();
      });
      void serve(socket, maxBytes, relay, request.signal).catch(() => socket.destroy());
    },
  });
  const stop = () => {
    void listener.close().catch(() => undefined);
  };
  if (signal.aborted) {
    await listener.close();
    signal.throwIfAborted();
  }
  signal.addEventListener('abort', stop, { once: true });
  return {
    close() {
      signal.removeEventListener('abort', stop);
      return listener.close();
    },
  };
}
