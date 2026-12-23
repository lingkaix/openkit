import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { canonicalJsonText, deriveEntityId, type Item, type Turn } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  WorkerTranscriptEventRecordSchema,
  WorkerTranscriptItemRecordSchema,
} from '@openkit/worker-protocol';
import { createSecretCheck } from './worker-file-secrets.js';

/*
 * Reads the transcript of a Worker. This runs in the file worker, because a transcript can have
 * hundreds of megabytes. It holds one line at a time.
 */

/** What Core knows about the Worker whose transcript this is. */
export interface TranscriptSubject {
  readonly turn: Pick<Turn, 'id' | 'owner' | 'threadId'>;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly requestId: string;
  readonly finalStatus: {
    readonly sequence: number;
    readonly status: string;
    readonly acceptedAt: string;
    /** The Worker said that it stopped reporting live before its transcript ended. */
    readonly isLiveIncomplete: boolean;
  };
  /** One line for each accepted live event: its sequence, a space and the SHA-256 of its record. */
  readonly liveEvents: string;
}

export interface ReadTranscriptInput {
  /** The private copies, or null for a file that did not arrive. */
  readonly eventsPath: string | null;
  readonly itemsPath: string | null;
  readonly secrets: readonly string[];
  readonly subject: TranscriptSubject;
}

/** What one file is, whatever its content says. */
export interface TranscriptFileFacts {
  readonly contentDigest: string;
  readonly byteLength: number;
  readonly hasCredential: boolean;
  readonly isText: boolean;
}

interface Problem {
  readonly code: string;
  readonly message: string;
}

export interface ReadTranscriptResult {
  readonly events: TranscriptFileFacts | null;
  readonly items: TranscriptFileFacts | null;
  /** The answers that the Worker wrote, up to the first line that is not valid. */
  readonly messages: readonly Item[];
  readonly problem: Problem | null;
}

/** Looks at one line that is not blank. It gets no further line after its first problem. */
type LineReader = (line: string, number: number) => Problem | null;

export async function readWorkerTranscript({
  eventsPath,
  itemsPath,
  secrets,
  subject,
}: ReadTranscriptInput): Promise<ReadTranscriptResult> {
  const messages: Item[] = [];
  const itemsFile = await readLines(itemsPath, secrets, itemReader(subject, messages));
  if (itemsFile && !itemsFile.facts.isText) messages.length = 0;
  const events = eventReader(subject);
  const eventsFile = await readLines(eventsPath, secrets, events.read);
  return {
    events: eventsFile?.facts ?? null,
    items: itemsFile?.facts ?? null,
    messages,
    problem:
      notText('events.jsonl', eventsFile) ??
      notText('items.jsonl', itemsFile) ??
      eventsFile?.problem ??
      events.missing(eventsFile?.lineCount ?? null) ??
      itemsFile?.problem ??
      null,
  };
}

const notText = (
  name: string,
  file: { readonly facts: TranscriptFileFacts } | null
): Problem | null =>
  file && !file.facts.isText
    ? {
        code: 'worker_transcript_invalid',
        message: `The Worker transcript ${name} is not UTF-8 text.`,
      }
    : null;

async function readLines(
  path: string | null,
  secrets: readonly string[],
  read: LineReader
): Promise<{
  readonly facts: TranscriptFileFacts;
  readonly lineCount: number;
  readonly problem: Problem | null;
} | null> {
  if (path === null) return null;
  const hash = createHash('sha256');
  const checkSecrets = createSecretCheck(secrets);
  // Bytes that are no text are never replaced by others.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let byteLength = 0;
  let hasCredential = false;
  let isText = true;
  let lineCount = 0;
  let problem: Problem | null = null;
  let open: string[] = [];
  const take = (line: string) => {
    if (problem || line.trim().length === 0) return;
    lineCount += 1;
    const clean = secrets.reduce(
      (text, secret) => (secret ? text.replaceAll(secret, '[credential]') : text),
      line
    );
    problem = read(clean, lineCount);
  };
  const takeText = (text: string) => {
    const parts = text.split('\n');
    const last = parts.pop()!;
    if (parts.length > 0) {
      open.push(parts[0]!);
      take(open.join(''));
      open = [];
      for (const line of parts.slice(1)) take(line);
    }
    open.push(last);
  };
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    byteLength += chunk.byteLength;
    hash.update(chunk);
    try {
      if (!hasCredential) checkSecrets(chunk);
    } catch {
      hasCredential = true;
    }
    try {
      if (isText) takeText(decoder.decode(chunk, { stream: true }));
    } catch {
      isText = false;
    }
  }
  try {
    if (isText) takeText(`${decoder.decode()}\n`);
  } catch {
    isText = false;
  }
  return {
    facts: { contentDigest: `sha256:${hash.digest('hex')}`, byteLength, hasCredential, isText },
    lineCount,
    problem,
  };
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function isOf(
  { turn, launchId, packageSnapshotId, requestId }: TranscriptSubject,
  lineage: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly requestId?: string | null | undefined;
  }
): boolean {
  return (
    lineage.workspaceId === (turn.owner.kind === 'workspace' ? turn.owner.workspaceId : '') &&
    lineage.threadId === turn.threadId &&
    lineage.turnId === turn.id &&
    lineage.launchId === launchId &&
    lineage.packageSnapshotId === packageSnapshotId &&
    (lineage.requestId ?? null) === requestId
  );
}

function itemReader(subject: TranscriptSubject, messages: Item[]): LineReader {
  const { turn, finalStatus } = subject;
  return (line, number) => {
    const raw = parseJson(line);
    if (raw === undefined)
      return {
        code: 'worker_transcript_invalid',
        message: `Worker items transcript line ${number} is not valid JSON.`,
      };
    const parsed = WorkerTranscriptItemRecordSchema.safeParse(raw);
    if (!parsed.success)
      return {
        code: 'worker_transcript_invalid',
        message: `Worker items transcript line ${number} is invalid.`,
      };
    const { lineage, sequence, item } = parsed.data;
    if (!isOf(subject, lineage))
      return {
        code: 'worker_transcript_lineage_mismatch',
        message: 'Worker items transcript lineage does not match this Turn.',
      };
    if (item.type === 'assistant-message' && typeof item.text === 'string')
      messages.push({
        id: deriveEntityId('it', ['worker-item', turn.id, String(sequence)]),
        owner: turn.owner,
        threadId: turn.threadId,
        turnId: turn.id,
        type: 'assistant-message',
        ingress: 'provider',
        status: 'completed',
        text: item.text,
        createdAt: finalStatus.acceptedAt,
        completedAt: finalStatus.acceptedAt,
      } as Item);
    return null;
  };
}

function eventReader(subject: TranscriptSubject): {
  readonly read: LineReader;
  /** Tells what the whole file does not have. The count is null when no file arrived. */
  readonly missing: (lineCount: number | null) => Problem | null;
} {
  const { finalStatus } = subject;
  const liveEvents = new Map(
    subject.liveEvents
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sequence, fingerprint] = line.split(' ');
        return [Number(sequence), fingerprint];
      })
  );
  // The shim stops its queued live reports when a Turn is interrupted, and says so.
  const canMissLive =
    finalStatus.isLiveIncomplete &&
    (finalStatus.status === 'interrupted' || finalStatus.status === 'cancelled');
  const terminalType = finalStatus.status === 'completed' ? 'turn.completed' : 'turn.failed';
  let hasTerminal = false;
  return {
    read: (line, number) => {
      const raw = parseJson(line);
      if (raw === undefined)
        return {
          code: 'worker_transcript_invalid',
          message: `Worker events transcript line ${number} is not valid JSON.`,
        };
      const parsed = WorkerTranscriptEventRecordSchema.safeParse(raw);
      if (!parsed.success)
        return {
          code: 'worker_transcript_invalid',
          message: `Worker events transcript line ${number} is invalid.`,
        };
      const { lineage, sequence, event } = parsed.data;
      if (!isOf(subject, lineage))
        return {
          code: 'worker_transcript_lineage_mismatch',
          message: 'Worker events transcript lineage does not match this Turn.',
        };
      const isFinal = sequence === finalStatus.sequence;
      const live = liveEvents.get(sequence);
      if (live !== undefined && live === sha256Hex(canonicalJsonText(parsed.data))) {
        if (isFinal) hasTerminal = true;
        return null;
      }
      if (isFinal && (event.type === 'turn.completed' || event.type === 'turn.failed')) {
        if (event.type === terminalType) hasTerminal = true;
        return null;
      }
      if (live !== undefined)
        return {
          code: 'worker_transcript_conflict',
          message: 'Worker transcript event conflicts with accepted live worker control.',
        };
      if (canMissLive && !isFinal) return null;
      return {
        code: 'worker_transcript_live_event_missing',
        message: 'Worker transcript event was not accepted through live worker control.',
      };
    },
    missing: (lineCount) => {
      if (lineCount === null)
        return {
          code: 'worker_transcript_missing',
          message: 'Required Worker events transcript did not arrive.',
        };
      if (lineCount === 0)
        return {
          code: 'worker_transcript_missing',
          message: 'Worker events transcript is empty.',
        };
      return hasTerminal
        ? null
        : {
            code: 'worker_transcript_incomplete',
            message: 'Worker events transcript is missing its accepted terminal event.',
          };
    },
  };
}
