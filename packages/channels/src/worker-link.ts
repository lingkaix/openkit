import { MessageChannel, type MessagePort, type Worker } from 'node:worker_threads';
import type { InboxItem } from './inbox.js';
import type { ManagementCalls } from './management.js';
import type { ProgramChannel as Channel, Connection } from './records.js';

export type Command =
  | { op: 'authenticate'; key: string }
  | { op: 'request'; id: number; key: string; frame: Uint8Array }
  | {
      op: 'manage';
      name: keyof ManagementCalls;
      input: ManagementCalls[keyof ManagementCalls]['input'];
    };

export type Cancel = { op: 'cancel'; id: number };
export type ConnectionIdentity = Omit<Connection, 'keyHash'>;
export type CoreCall =
  | { op: 'allowed'; connection: ConnectionIdentity }
  | { op: 'reconcile' }
  | { op: 'workspaces'; channel: Channel }
  | { op: 'attention'; channel: Channel; workspace: string }
  | { op: 'release'; channel: Channel; item: InboxItem };
export type Call<T> = T & { reply: MessagePort };

/** A separate reply port lets a management call complete while a program waits for Core. */
export function ask<T>(
  target: Worker | MessagePort,
  message: Command | CoreCall,
  timeout: number,
  signal?: AbortSignal
) {
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted();
    const { port1, port2 } = new MessageChannel();
    const finish = (result: { value: T } | null) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', fail);
      port1.off('close', fail);
      port1.close();
      if (result) resolve(result.value);
      else reject(new Error('Channel worker could not confirm the operation.'));
    };
    const fail = () => {
      // Order cancellation before the caller's next command. The reply port can close later.
      if (message.op === 'request')
        target.postMessage({ op: 'cancel', id: message.id } satisfies Cancel, []);
      finish(null);
    };
    const timer = setTimeout(fail, timeout);
    signal?.addEventListener('abort', fail, { once: true });
    port1.once('close', fail);
    port1.once('message', finish);
    try {
      target.postMessage({ ...message, reply: port2 }, [port2]);
    } catch {
      port2.close();
      fail();
    }
  });
}

/** Never send an exception or a diagnostic containing part of a request across the boundary. */
export async function answer(reply: MessagePort, run: () => Promise<unknown>) {
  try {
    reply.postMessage({ value: await run() });
  } catch {
    reply.postMessage(null);
  } finally {
    reply.close();
  }
}
