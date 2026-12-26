import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  assertCanonicalDirectory,
  assertCanonicalRegularFile,
  ensureCanonicalDirectory,
  readCanonicalFile,
  writeCanonicalFileAtomic,
} from '@openkit/storage';
import { History } from './history.js';
import {
  type Configuration,
  ConfigurationSchema,
  type HistoryEntry,
  HistoryEntrySchema,
  type HistoryHeader,
  HistoryHeaderSchema,
} from './records.js';

const decoder = new TextDecoder('utf-8', { fatal: true });

function replace(path: string, text: string) {
  writeCanonicalFileAtomic(path, text, Buffer.byteLength(text), undefined, 0o600, 'replace');
}

function readHistory(bytes: Buffer, set: string) {
  // Only a newline-terminated fact could have preceded an effect. Do not decode a torn UTF-8 tail.
  const end = bytes.lastIndexOf(10) + 1;
  const lines = decoder.decode(bytes.subarray(0, end)).split('\n');
  const first: unknown = JSON.parse(lines[0] ?? '');
  if (first && typeof first === 'object' && 'version' in first && first.version !== 1) return null;
  const header = HistoryHeaderSchema.parse(first);
  if (header.set !== set) throw new Error('Channel history belongs to another configuration');
  const history = new History();
  for (let i = 1; i < lines.length - 1; i++)
    history.apply(HistoryEntrySchema.parse(JSON.parse(lines[i] ?? '')));
  return { history, header, end };
}

/** Synchronous by design: only the extension worker owns these files. */
export class ChannelFiles {
  private readonly configPath: string;
  private readonly historyPath: string;
  private failed = false;
  private header: HistoryHeader;
  private config: Configuration;
  private index = new History();

  constructor(
    private readonly directory: string,
    now: number
  ) {
    this.configPath = join(directory, 'channels.json');
    this.historyPath = join(directory, 'messages.jsonl');
    const set = randomUUID();
    this.header = { version: 1, set, workAfter: null };
    this.config = { version: 1, set, connections: [], channels: [] };
    if (!lstatSync(directory, { throwIfNoEntry: false })) return;
    assertCanonicalDirectory(directory);
    const configExists = lstatSync(this.configPath, { throwIfNoEntry: false });
    const historyExists = lstatSync(this.historyPath, { throwIfNoEntry: false });
    if (!configExists && !historyExists) return;
    try {
      this.config = ConfigurationSchema.parse(
        JSON.parse(decoder.decode(readCanonicalFile(this.configPath)))
      );
    } catch {
      // Never treat an unreadable owner as an empty set when reconciling Core authority.
      throw new Error('Channel configuration unavailable');
    }
    const bytes = historyExists ? readCanonicalFile(this.historyPath) : Buffer.alloc(0);
    let loaded: ReturnType<typeof readHistory>;
    try {
      loaded = readHistory(bytes, this.config.set);
    } catch {
      for (const channel of this.config.channels)
        if (channel.state === 'open') channel.state = 'paused';
      this.header = {
        version: 1,
        set: this.config.set,
        workAfter: new Date(now + 5 * 60_000).toISOString(),
      };
      replace(this.configPath, JSON.stringify(this.config));
      replace(this.historyPath, `${JSON.stringify(this.header)}\n`);
      return;
    }
    // A newer reader may need every byte. Unsupported is not evidence of lost history.
    if (!loaded) throw new Error('Unsupported Channel history version');
    this.index = loaded.history;
    this.header = loaded.header;
    if (loaded.end !== bytes.length)
      replace(this.historyPath, decoder.decode(bytes.subarray(0, loaded.end)));
  }

  get configuration() {
    this.check();
    return this.config;
  }

  get history() {
    this.check();
    return this.index;
  }

  get workAfter() {
    return this.header.workAfter;
  }

  private check() {
    if (this.failed) throw new Error('Channel storage requires inspection');
  }

  /** A failed sync may already have published the bytes. No later caller can rely on the old copy. */
  private commit(write: () => void) {
    this.check();
    try {
      write();
    } catch {
      this.failed = true;
      throw new Error('Channel storage could not confirm the write');
    }
  }

  /** The worker's process owner must see a hold even when a program has gone silent. */
  onConfigured?: () => void;

  /**
   * @param otherAccount The connection of which a person says that it speaks through another account.
   *   Its program may never have named one, so the records alone cannot show this change.
   */
  configure(next: Configuration, now = Date.now(), otherAccount?: string) {
    const config = ConfigurationSchema.parse(next);
    if (config.set !== this.header.set) throw new Error('Channel configuration set changed');
    const accounts = new Map(config.connections.map((c) => [c.id, c.account]));
    const changed = new Set(
      this.config.connections
        .filter((c) => c.id === otherAccount || accounts.get(c.id) !== c.account)
        .map((c) => c.id)
    );
    // Close before publishing: a repeat after restart must not recreate a reply for a different account.
    if (changed.size) {
      const at = new Date(now).toISOString();
      for (const { receipt, settlement } of this.history.inputs.values()) {
        if (settlement || receipt.do !== 'fixed' || now - Date.parse(receipt.at) > 300_000)
          continue;
        if (changed.has(receipt.in.slice(0, receipt.in.indexOf('/'))))
          this.append({ in: receipt.in, state: 'refused', at });
      }
    }
    this.commit(() => {
      ensureCanonicalDirectory(this.directory);
      const first = !lstatSync(this.configPath, { throwIfNoEntry: false });
      replace(this.configPath, JSON.stringify(config));
      if (first) replace(this.historyPath, `${JSON.stringify(this.header)}\n`);
      this.config = config;
    });
    this.onConfigured?.();
  }

  append(entry: HistoryEntry) {
    const fact = HistoryEntrySchema.parse(entry);
    this.commit(() => {
      this.index.apply(fact);
      const expected = assertCanonicalRegularFile(this.historyPath);
      const fd = openSync(
        this.historyPath,
        constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      try {
        const actual = fstatSync(fd);
        if (
          !actual.isFile() ||
          actual.nlink !== 1 ||
          actual.ino !== expected.ino ||
          actual.dev !== expected.dev
        ) {
          throw new Error('Channel history changed before append');
        }
        writeFileSync(fd, `${JSON.stringify(fact)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    });
  }

  compact(now: number, waiting: ReadonlySet<string>) {
    const connections = new Set(this.configuration.connections.map((c) => c.id));
    const history = new History();
    const lines = [JSON.stringify(this.header)];
    for (const fact of this.index.retained(now, connections, waiting)) {
      history.apply(fact);
      lines.push(JSON.stringify(fact));
    }
    this.commit(() => {
      replace(this.historyPath, `${lines.join('\n')}\n`);
      this.index = history;
    });
  }
}
