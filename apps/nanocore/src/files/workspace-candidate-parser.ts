import { isUtf8 } from 'node:buffer';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  type WorkspaceChangedPath,
  WorkspaceChangedPathSchema,
  WorkspaceRelativePathSchema,
  type WorkspaceSyncReviewPatchPayload,
  WorkspaceSyncReviewPatchPayloadSchema,
} from '@openkit/protocol/retained';

const MODE_DELTA_HEADER = Buffer.from('openkit-full-mode-delta\n');
const TEXT_PATCH_BYTE_LIMIT = 1024 * 1024;

export interface CandidatePathFingerprint {
  readonly path: string;
  readonly status: WorkspaceChangedPath['status'];
  readonly binary: boolean;
  readonly postBlobId: string | null;
  readonly oldPermissions?: string | undefined;
  readonly newPermissions?: string | undefined;
}

export interface ParsedCandidateDiff {
  readonly changedPaths: readonly WorkspaceChangedPath[];
  readonly pathFingerprints: ReadonlyMap<string, CandidatePathFingerprint>;
  /** The permissions of each new directory. The Host lists them, but a directory is not a changed file. */
  readonly newDirectories: ReadonlyMap<string, string>;
  readonly additions: number;
  readonly deletions: number;
  readonly patchBytes: Buffer;
  readonly patchPayload: WorkspaceSyncReviewPatchPayload | null;
}

interface MutablePathEntry {
  path: string;
  status: WorkspaceChangedPath['status'];
  binary: boolean;
  postBlobId: string | null;
  diffLines: string[];
  oldPermissions?: string | undefined;
  newPermissions?: string | undefined;
  hasContentChange: boolean;
}

function normalizeGitMode(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (/^[0-7]{6}$/.test(trimmed)) return `0${trimmed.slice(-3)}`;
  if (/^[0-7]{4}$/.test(trimmed)) return trimmed;
  return undefined;
}

/** Unescapes a Git C-quoted path token (without outer quotes). */
function unquoteGitPath(quoted: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < quoted.length; i += 1) {
    const ch = quoted[i]!;
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = quoted[i + 1];
    if (next === undefined) break;
    if (next >= '0' && next <= '7' && i + 3 < quoted.length) {
      const oct = quoted.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8));
        i += 3;
        continue;
      }
    }
    i += 1;
    switch (next) {
      case 'n':
        bytes.push(0x0a);
        break;
      case 'r':
        bytes.push(0x0d);
        break;
      case 't':
        bytes.push(0x09);
        break;
      case 'b':
        bytes.push(0x08);
        break;
      case 'f':
        bytes.push(0x0c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      case '\\':
        bytes.push(0x5c);
        break;
      default:
        bytes.push(...Buffer.from(next, 'utf8'));
        break;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseDiffGitHeader(line: string): string | null {
  const rest = line.slice('diff --git '.length);
  if (!rest) return null;
  let aPath: string;
  let bPath: string;
  if (rest.startsWith('"')) {
    let i = 1;
    let escaped = false;
    for (; i < rest.length; i += 1) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (rest[i] === '\\') {
        escaped = true;
        continue;
      }
      if (rest[i] === '"') break;
    }
    aPath = unquoteGitPath(rest.slice(1, i));
    const tail = rest.slice(i + 1).trimStart();
    if (tail.startsWith('"') && tail.endsWith('"') && tail.length >= 2) {
      bPath = unquoteGitPath(tail.slice(1, -1));
    } else {
      bPath = tail;
    }
  } else {
    const marker = ' b/';
    const splitAt = rest.indexOf(marker);
    if (splitAt === -1) return null;
    aPath = rest.slice(0, splitAt);
    bPath = rest.slice(splitAt + 1);
  }
  const normalized = bPath.startsWith('b/')
    ? bPath.slice(2)
    : aPath.startsWith('a/')
      ? aPath.slice(2)
      : bPath;
  const parsed = WorkspaceRelativePathSchema.safeParse(normalized);
  return parsed.success ? parsed.data : null;
}

/** Splits optional trailing `openkit-full-mode-delta` block from unified git diff bytes. */
function splitModeDelta(candidate: Buffer): {
  readonly diffBytes: Buffer;
  readonly modeRecords: readonly {
    readonly oldPermissions?: string | undefined;
    readonly newPermissions: string;
    readonly path: string;
  }[];
} {
  let start = -1;
  if (candidate.subarray(0, MODE_DELTA_HEADER.length).equals(MODE_DELTA_HEADER)) {
    start = 0;
  } else {
    const marker = Buffer.concat([Buffer.from('\n'), MODE_DELTA_HEADER]);
    const idx = candidate.lastIndexOf(marker);
    if (idx !== -1) start = idx + 1;
  }
  if (start === -1) return { diffBytes: candidate, modeRecords: [] };

  const records: {
    oldPermissions?: string | undefined;
    newPermissions: string;
    path: string;
  }[] = [];
  let cursor = start + MODE_DELTA_HEADER.length;
  while (cursor < candidate.length) {
    const lineEnd = candidate.indexOf(0x0a, cursor);
    if (lineEnd === -1) return { diffBytes: candidate, modeRecords: [] };
    // Format: `<prev:4> <mode:4> <len> <path bytes>\n` (path itself may contain 0x0a).
    const firstSpace = candidate.indexOf(0x20, cursor);
    const secondSpace = firstSpace === -1 ? -1 : candidate.indexOf(0x20, firstSpace + 1);
    const thirdSpace = secondSpace === -1 ? -1 : candidate.indexOf(0x20, secondSpace + 1);
    if (firstSpace === -1 || secondSpace === -1 || thirdSpace === -1) {
      return { diffBytes: candidate, modeRecords: [] };
    }
    const prevRaw = candidate.subarray(cursor, firstSpace).toString('ascii');
    const nextRaw = candidate.subarray(firstSpace + 1, secondSpace).toString('ascii');
    const lenRaw = candidate.subarray(secondSpace + 1, thirdSpace).toString('ascii');
    if (
      !(prevRaw === '----' || /^[0-7]{4}$/.test(prevRaw)) ||
      !/^[0-7]{4}$/.test(nextRaw) ||
      !/^\d+$/.test(lenRaw)
    ) {
      return { diffBytes: candidate, modeRecords: [] };
    }
    const byteLen = Number.parseInt(lenRaw, 10);
    const pathStart = thirdSpace + 1;
    const pathEnd = pathStart + byteLen;
    if (pathEnd >= candidate.length || candidate[pathEnd] !== 0x0a) {
      return { diffBytes: candidate, modeRecords: [] };
    }
    const rawPath = candidate.subarray(pathStart, pathEnd).toString('utf8');
    const checkedPath = WorkspaceRelativePathSchema.safeParse(rawPath);
    if (checkedPath.success) {
      records.push({
        ...(prevRaw !== '----' ? { oldPermissions: prevRaw } : {}),
        newPermissions: nextRaw,
        path: checkedPath.data,
      });
    }
    cursor = pathEnd + 1;
  }

  return { diffBytes: candidate.subarray(0, start), modeRecords: records };
}

/**
 * Parses NanoHost's collected unified git diff (plus optional `openkit-full-mode-delta` trailer)
 * into product-safe changed paths, line counts, and patch payload.
 */
export function parseWorkspaceCandidateDiff(candidate: Buffer): ParsedCandidateDiff {
  const { diffBytes, modeRecords } = splitModeDelta(candidate);
  const byPath = new Map<string, MutablePathEntry>();
  let additions = 0;
  let deletions = 0;

  if (diffBytes.length > 0) {
    const text = diffBytes.toString('utf8');
    const lines = text.split('\n');
    let current: MutablePathEntry | null = null;
    let inHunk = false;

    for (const rawLine of lines) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith('diff --git ')) {
        const path = parseDiffGitHeader(line);
        inHunk = false;
        if (!path) {
          current = null;
          continue;
        }
        current = byPath.get(path) ?? {
          path,
          status: 'modified',
          binary: false,
          postBlobId: null,
          diffLines: [],
          hasContentChange: false,
        };
        byPath.set(path, current);
        continue;
      }
      if (!current) continue;
      current.diffLines.push(line);
      if (!inHunk) {
        if (line.startsWith('index ')) {
          const token = line.slice('index '.length).trim().split(' ')[0] ?? '';
          const dotDot = token.indexOf('..');
          if (dotDot > 0) {
            const post = token.slice(dotDot + 2);
            if (post.length > 0) current.postBlobId = post;
          }
          continue;
        }
        if (line.startsWith('new file mode ')) {
          current.status = 'added';
          current.newPermissions = normalizeGitMode(line.slice('new file mode '.length));
          continue;
        }
        if (line.startsWith('deleted file mode ')) {
          current.status = 'deleted';
          current.oldPermissions = normalizeGitMode(line.slice('deleted file mode '.length));
          continue;
        }
        if (line.startsWith('old mode ')) {
          current.oldPermissions = normalizeGitMode(line.slice('old mode '.length));
          continue;
        }
        if (line.startsWith('new mode ')) {
          current.newPermissions = normalizeGitMode(line.slice('new mode '.length));
          continue;
        }
        if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
          current.binary = true;
          current.hasContentChange = true;
          continue;
        }
        if (line.startsWith('@@ ')) {
          inHunk = true;
          current.hasContentChange = true;
          continue;
        }
        continue;
      }
      if (line.startsWith('@@ ')) continue;
      if (line.startsWith('+') && !line.startsWith('+++ ')) {
        additions += 1;
      } else if (line.startsWith('-') && !line.startsWith('--- ')) {
        deletions += 1;
      }
    }
  }

  const newDirectories = new Map<string, string>();
  for (const record of modeRecords) {
    const existing = byPath.get(record.path);
    // A new file always has its own part of the difference, also when it is empty.
    if (!existing && !record.oldPermissions) {
      newDirectories.set(record.path, record.newPermissions);
      continue;
    }
    if (existing) {
      if (record.oldPermissions) existing.oldPermissions = record.oldPermissions;
      existing.newPermissions = record.newPermissions;
    } else {
      byPath.set(record.path, {
        path: record.path,
        status: 'mode_changed',
        binary: false,
        postBlobId: null,
        diffLines: [],
        oldPermissions: record.oldPermissions,
        newPermissions: record.newPermissions,
        hasContentChange: false,
      });
    }
  }

  const pathFingerprints = new Map<string, CandidatePathFingerprint>();
  const changedPaths: WorkspaceChangedPath[] = [...byPath.values()]
    .sort((left, right) => compareCodeUnits(left.path, right.path))
    .map((entry) => {
      const status =
        entry.status === 'modified' &&
        !entry.hasContentChange &&
        entry.oldPermissions &&
        entry.newPermissions &&
        entry.oldPermissions !== entry.newPermissions
          ? 'mode_changed'
          : entry.status;
      const postBlobId =
        status === 'deleted' || status === 'mode_changed'
          ? null
          : (entry.postBlobId ??
            (entry.diffLines.length > 0
              ? sha256Hex(Buffer.from(entry.diffLines.join('\n')))
              : null));
      pathFingerprints.set(entry.path, {
        path: entry.path,
        status,
        binary: entry.binary,
        postBlobId,
        ...(entry.oldPermissions ? { oldPermissions: entry.oldPermissions } : {}),
        ...(entry.newPermissions ? { newPermissions: entry.newPermissions } : {}),
      });
      return WorkspaceChangedPathSchema.parse({
        path: entry.path,
        status,
        binary: entry.binary,
        ...(entry.oldPermissions ? { oldPermissions: entry.oldPermissions } : {}),
        ...(entry.newPermissions ? { newPermissions: entry.newPermissions } : {}),
      });
    });

  const patchBytes = diffBytes.length > 0 ? diffBytes : candidate;
  const patchPayload = changedPaths.length > 0 ? patchPayloadOf(patchBytes) : null;

  return {
    changedPaths,
    pathFingerprints,
    newDirectories,
    additions,
    deletions,
    patchBytes,
    patchPayload,
  };
}

/** Takes the parts of a difference that belong to the named files, byte for byte. */
export function selectPatch(patchBytes: Buffer, paths: ReadonlySet<string>): Buffer {
  const parts: Buffer[] = [];
  // Each line of a file's content begins with a sign, so this text at a line start is a new part.
  const header = Buffer.from('diff --git ');
  let start = patchBytes.subarray(0, header.length).equals(header) ? 0 : -1;
  while (start !== -1) {
    const next = patchBytes.indexOf('\ndiff --git ', start);
    const part = patchBytes.subarray(start, next === -1 ? patchBytes.length : next + 1);
    const lineEnd = part.indexOf(0x0a);
    const path = parseDiffGitHeader(
      part.subarray(0, lineEnd === -1 ? part.length : lineEnd).toString('utf8')
    );
    if (path !== null && paths.has(path)) parts.push(part);
    start = next === -1 ? -1 : next + 1;
  }
  return Buffer.concat(parts);
}

/** The text of a difference for a person, or null when it is empty or too large to show. */
export function patchPayloadOf(patchBytes: Buffer): WorkspaceSyncReviewPatchPayload | null {
  return patchBytes.length > 0 && patchBytes.length <= TEXT_PATCH_BYTE_LIMIT
    ? buildPatchPayload(patchBytes)
    : null;
}

function buildPatchPayload(patchBytes: Buffer): WorkspaceSyncReviewPatchPayload {
  const digest = `sha256:${sha256Hex(patchBytes)}`;
  if (isUtf8(patchBytes)) {
    return WorkspaceSyncReviewPatchPayloadSchema.parse({
      mediaType: 'text/x-diff',
      text: patchBytes.toString('utf8'),
      digest,
      bytes: patchBytes.length,
    });
  }
  return WorkspaceSyncReviewPatchPayloadSchema.parse({
    mediaType: 'text/x-diff',
    text: patchBytes.toString('base64'),
    encoding: 'base64',
    digest,
    bytes: patchBytes.length,
  });
}
