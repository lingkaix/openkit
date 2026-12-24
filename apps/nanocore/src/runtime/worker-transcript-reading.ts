import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { canonicalJsonText, deriveEntityId, type Item, type Turn } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  WorkerTranscriptEventRecordSchema,
  WorkerTranscriptItemRecordSchema,
} from '@openkit/worker-protocol';
import { createSecretCheck, withoutSecrets } from './worker-file-secrets.js';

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
  readonly credentials: TranscriptCredentials;
  readonly subject: TranscriptSubject;
}

/** The credentials that nobody may read in what a Worker wrote. */
export interface TranscriptCredentials {
  readonly secrets: readonly string[];
  /** The ones that Core made for the Worker, when only their digests are left. */
  readonly digests?: readonly string[] | undefined;
}

/** What one file is, whatever its content says. */
export interface TranscriptFileFacts {
  readonly contentDigest: string;
  readonly byteLength: number;
  readonly hasCredential: boolean;
  readonly isText: boolean;
}

/** A file that arrived and could not be read to its end, with the code of the system. */
interface UnreadFile {
  readonly readFailure: string;
}

interface Problem {
  readonly code: string;
  readonly message: string;
}

export interface ReadTranscriptResult {
  readonly events: TranscriptFileFacts | UnreadFile | null;
  readonly items: TranscriptFileFacts | UnreadFile | null;
  /** The answers that the Worker wrote, up to the first line that is not valid. */
  readonly messages: readonly Item[];
  readonly problem: Problem | null;
}

/** Looks at one line that is not blank. It gets no further line after its first problem. */
type LineReader = (line: string, number: number) => Problem | null;

export async function readWorkerTranscript({
  eventsPath,
  itemsPath,
  credentials,
  subject,
}: ReadTranscriptInput): Promise<ReadTranscriptResult> {
  const messages: Item[] = [];
  const itemsFile = await readLines(itemsPath, credentials, itemReader(subject, messages));
  // Core takes no answer from a file that it does not have whole.
  if (itemsFile && !isWholeText(itemsFile)) messages.length = 0;
  const events = eventReader(subject);
  const eventsFile = await readLines(eventsPath, credentials, events.read);
  return {
    events: factsOf(eventsFile),
    items: factsOf(itemsFile),
    messages,
    problem:
      notText('events.jsonl', eventsFile) ??
      notText('items.jsonl', itemsFile) ??
      problemOf(eventsFile) ??
      events.missing(eventsFile && 'facts' in eventsFile ? eventsFile.lineCount : null) ??
      problemOf(itemsFile),
  };
}

interface ReadFile {
  readonly facts: TranscriptFileFacts;
  readonly lineCount: number;
  readonly problem: Problem | null;
}
type FileReading = ReadFile | UnreadFile | null;

const factsOf = (file: FileReading) => (file && 'facts' in file ? file.facts : file);
const problemOf = (file: FileReading) => (file && 'facts' in file ? file.problem : null);
const isWholeText = (file: FileReading) => !!file && 'facts' in file && file.facts.isText;

const notText = (name: string, file: FileReading): Problem | null =>
  file && 'facts' in file && !file.facts.isText
    ? {
        code: 'worker_transcript_invalid',
        message: `The Worker transcript ${name} is not UTF-8 text.`,
      }
    : null;

/** Reads one file. What happens to it says nothing about the other file. */
async function readLines(
  path: string | null,
  credentials: TranscriptCredentials,
  read: LineReader
): Promise<FileReading> {
  if (path === null) return null;
  try {
    return await readWholeFile(path, credentials, read);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // Only the system can fail here. Any other error is a defect.
    if (typeof code !== 'string') throw error;
    return { readFailure: code };
  }
}

async function readWholeFile(
  path: string,
  { secrets, digests = [] }: TranscriptCredentials,
  read: LineReader
): Promise<ReadFile> {
  const hash = createHash('sha256');
  const checkSecrets = createSecretCheck(secrets, digests);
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
    problem = read(withoutSecrets(line, secrets, digests), lineCount);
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
