import {
  type ProgramChannel as Channel,
  type Configuration,
  type InboxItem,
  isProgramChannel,
} from './records.js';

export type { InboxItem } from './records.js';
export interface InboxReader {
  workspaces(channel: Channel, signal: AbortSignal): Promise<string[]>;
  attention(channel: Channel, workspace: string, signal: AbortSignal): Promise<InboxItem[]>;
  release(
    channel: Channel,
    item: InboxItem,
    signal: AbortSignal
  ): Promise<{ link: string | null } | null>;
}

type Read = { channel: Channel; workspace?: string };

/** One worker-wide limit. No Workspace waits for a batch to finish before offering its items. */
export class Inbox {
  private readonly waiting = new Map<string, Map<string, InboxItem[]>>();
  private running = false;
  private all = false;
  private readonly requested = new Set<string>();

  constructor(
    private readonly configuration: () => Configuration,
    private readonly reader: Omit<InboxReader, 'release'>,
    private readonly offer: (connection: string) => void
  ) {}

  *items(channel: Channel) {
    for (const batch of this.waiting.get(channel.binding)?.values() ?? []) yield* batch;
  }

  /** A successful read of this source can disprove a repeat. Otherwise Core checks the original. */
  superseded(channel: Channel, source: InboxItem) {
    const batch = this.waiting.get(channel.binding)?.get(source.workspace);
    return (
      batch !== undefined &&
      !batch.some((item) => item.id === source.id && item.generation === source.generation)
    );
  }

  async wake(connection?: string) {
    if (connection === undefined) this.all = true;
    else this.requested.add(connection);
    if (this.running) return;
    this.running = true;
    try {
      do {
        const requests = this.all ? null : new Set(this.requested);
        this.all = false;
        this.requested.clear();
        await this.scan(requests);
      } while (this.all || this.requested.size);
    } finally {
      this.running = false;
    }
  }

  private async scan(requests: ReadonlySet<string> | null) {
    const { channels, connections } = this.configuration();
    const live = new Set(connections.filter((c) => c.enabled && c.held === null).map((c) => c.id));
    const queue: Read[] = [];
    const bindings = new Set<string>();
    for (const channel of channels) {
      if (
        !isProgramChannel(channel) ||
        !live.has(channel.ends[0].connection) ||
        channel.state !== 'open' ||
        channel.ends[1].kind !== 'inbox'
      )
        continue;
      bindings.add(channel.binding);
      this.waiting.set(channel.binding, this.waiting.get(channel.binding) ?? new Map());
      if (requests && !requests.has(channel.ends[0].connection)) continue;
      if (!channel.ends[1].workspaces) queue.push({ channel });
      else for (const workspace of channel.ends[1].workspaces) queue.push({ channel, workspace });
    }
    for (const binding of this.waiting.keys())
      if (!bindings.has(binding)) {
        this.waiting.delete(binding);
      }
    let cursor = 0;
    const read = async ({ channel, workspace }: Read) => {
      const current = this.waiting.get(channel.binding)!;
      const signal = AbortSignal.timeout(5000);
      try {
        if (workspace === undefined) {
          const candidates = new Set(await this.reader.workspaces(channel, signal));
          for (const previous of current.keys())
            if (!candidates.has(previous)) current.delete(previous);
          for (const id of candidates) queue.push({ channel, workspace: id });
        } else {
          const items = await this.reader.attention(channel, workspace, signal);
          current.set(workspace, items);
          if (items.length) this.offer(channel.ends[0].connection);
        }
      } catch {
        // No answer is not an empty answer. Keep the last identities, never their authority.
      }
    };
    const active = new Set<Promise<void>>();
    while (cursor < queue.length || active.size) {
      while (cursor < queue.length && active.size < 4) {
        const pending = read(queue[cursor++]!).finally(() => active.delete(pending));
        active.add(pending);
      }
      await Promise.race(active);
    }
  }
}
