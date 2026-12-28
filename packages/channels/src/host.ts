import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { CHANNEL_FRAME_BYTES, type ChannelResponse } from '@openkit/protocol/channel';
import type { InboxReader } from './inbox.js';
import type { Manage, ManagementCalls } from './management.js';
import { answer, ask, type Call, type ConnectionIdentity, type CoreCall } from './worker-link.js';

interface Core {
  readonly inbox: InboxReader;
  allowed(connection: ConnectionIdentity): Promise<boolean>;
  reconcile(): Promise<void>;
}

/** One Core composition owns one worker. A failed worker is not an empty configuration. */
export function createChannelHost(dataRoot: string, core: Core) {
  const directory = join(dataRoot, 'server', 'extensions', 'channels');
  let worker: Worker | undefined;
  let requestId = 0;
  let closed = false;
  function start() {
    if (closed) throw new Error('Channel worker unavailable.');
    if (worker) return worker;
    const child = new Worker(new URL('./worker.js', import.meta.url), { workerData: directory });
    child.on('message', (call: Call<CoreCall>) => {
      void answer(call.reply, async () => {
        if (closed) throw new Error('Channel host closed.');
        if (call.op === 'allowed') return core.allowed(call.connection);
        if (call.op === 'reconcile') return core.reconcile();
        const read = new AbortController();
        call.reply.once('close', () => read.abort());
        if (call.op === 'release') return core.inbox.release(call.channel, call.item, read.signal);
        return call.op === 'workspaces'
          ? core.inbox.workspaces(call.channel, read.signal)
          : core.inbox.attention(call.channel, call.workspace, read.signal);
      });
    });
    child.once('error', () => {
      closed = true;
    });
    child.once('exit', () => {
      closed = true;
    });
    worker = child;
    return child;
  }
  // Look for the directory once, off Main. A missing directory does not need a thread yet.
  const ready = lstat(directory).then(
    () => {
      if (!closed) start();
    },
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') closed = true;
    }
  );
  async function current() {
    await ready;
    if (closed) throw new Error('Channel worker unavailable.');
    return worker;
  }
  const manage: Manage = async <K extends keyof ManagementCalls>(
    op: K,
    input: ManagementCalls[K]['input']
  ) => {
    const live = await current();
    if (!live && (op === 'configuration' || op === 'list'))
      return { channels: [], connections: [] } as ManagementCalls[K]['output'];
    if (!live && (op === 'pair-offer-list' || op === 'message-retained'))
      return [] as ManagementCalls[K]['output'];
    return ask<ManagementCalls[K]['output']>(
      live ?? start(),
      { op: 'manage', name: op, input },
      30_000
    );
  };
  return {
    manage,
    wake() {
      if (!closed) worker?.postMessage({ op: 'wake' }, []);
    },
    async authenticate(key: string) {
      const live = await current();
      return live ? ask<boolean>(live, { op: 'authenticate', key }, 5000) : false;
    },
    async request(key: string, frame: Uint8Array, signal?: AbortSignal) {
      const live = await current();
      if (!live) return null;
      // A one-byte overflow is enough for the parser to reject an oversized frame.
      const bytes = Uint8Array.from(frame.subarray(0, CHANNEL_FRAME_BYTES + 1));
      return ask<ChannelResponse | null>(
        live,
        { op: 'request', id: ++requestId, key, frame: bytes },
        30_000,
        signal
      );
    },
    async close() {
      closed = true;
      await ready;
      if (worker) await worker.terminate();
    },
  };
}
