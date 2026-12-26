import { createHash } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  parseWorkspaceExportManifest,
  type RequiredFeatureId,
  WORKSPACE_EXPORT_FORMAT_VERSION,
  type WorkspaceExportManifest,
  WorkspaceExportManifestSchema,
} from '@openkit/config-schema';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  assertCanonicalDirectory,
  measureCanonicalFile,
  readCanonicalTextFile,
  syncCanonicalDirectory,
} from '@openkit/storage';
import { GIVEN_TURN_FILES_FEATURE } from '../history/retained-work-metadata-v1.js';
import {
  countsAsObservation,
  type ObservationTruncation,
  ObservationTruncationSchema,
  WORK_OBSERVATION_TRUNCATION_FEATURE,
} from '../history/work-observation-collection.js';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import type {
  FileWorkerExportPlace,
  FileWorkerWorkspaceExportVerifyResult,
  FileWorkerWriteExportInput,
} from '../storage/file-worker-protocol.js';
import { readDataRootLayoutMarker, resolveDataRootPath } from '../storage/fs-layout.js';
import { PORTABLE_WORKSPACE_DB_RELATIVE_PATH } from '../storage/migrate.js';
import {
  ensureDirectoriesTrackingCreated,
  listRegularExportFilesSync,
  removeTree,
  syncTreeBottomUpSync,
} from '../storage/stored-trees.js';
import {
  exportWorkspaceRecords,
  type WorkspaceCopy,
  type WorkspaceExportWriter,
} from '../storage/workspace-copy.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import {
  assertWorkspaceArchiveFilePath,
  SUPPORTED_WORKSPACE_EXPORT_FEATURES,
  UNSUPPORTED_WORKSPACE_EXPORT_RECORD_PATHS,
  WORKSPACE_EXPORT_MANIFEST_FILE,
} from './workspace-archive.js';
import {
  copyWorkspaceTree,
  readClosedCopy,
  requireReadableCopy,
  walkClosedWorkspace,
} from './workspace-backup-files.js';

/**
 * Exports of a Workspace, for work outside OpenKit.
 *
 * An export starts as a closed copy of the Workspace, as a backup does, so it shows one moment and
 * the Workspace goes on. The owners check that copy and write what an export holds of it. All of this
 * is private, below `.staging`, until Core records the export for the person who asked. Only then does
 * the export get its place. What is left below `.staging` after a crash is therefore either an export
 * with a record, which still gets its place, or nothing that anybody was told about.
 */

const CHUNK_BYTES = 65_536;
/** Other work of this process runs after so many bytes. */
const BYTES_IN_ONE_GO = 1024 * 1024;
/** Stands for a digest while Core only counts, because a description has the same length with it. */
const NO_DIGEST = `sha256:${'0'.repeat(64)}`;

const exportsRoot = (dataRoot: string) => resolveDataRootPath(dataRoot, 'server', 'exports');
const placeOf = ({ dataRoot, workspaceId, exportId }: FileWorkerExportPlace) =>
  join(exportsRoot(dataRoot), 'workspaces', workspaceId, exportId);

/** Makes a directory below the exports, so that a power loss does not take it away again. */
function makeDirectory(dataRoot: string, ...segments: readonly string[]): void {
  for (const created of ensureDirectoriesTrackingCreated(dataRoot, [
    'server',
    'exports',
    ...segments,
  ]))
    syncCanonicalDirectory(dirname(created));
}

function stagedPlaces({ dataRoot, workspaceId, exportId }: FileWorkerExportPlace) {
  const root = join(exportsRoot(dataRoot), '.staging', 'workspaces', workspaceId, exportId);
  return { root, source: join(root, 'source'), tree: join(root, 'export') };
}

/** Copies a Workspace that nobody writes to. The caller holds its freeze. */
export async function copyWorkspaceForExport(
  input: FileWorkerExportPlace & {
    readonly sourceGeneration: number;
    readonly maxAllowedBytes: number;
  }
): Promise<{ readonly bytes: number }> {
  const { dataRoot, workspaceId, exportId } = input;
  const walked = await walkClosedWorkspace(input);
  makeDirectory(dataRoot, '.staging', 'workspaces', workspaceId, exportId, 'source');
  const { files } = await copyWorkspaceTree(walked, stagedPlaces(input).source);
  const bytes = files.reduce((total, file) => total + file.bytes, 0);
  if (bytes > input.maxAllowedBytes) throw new WorkerTaskError(...NO_ROOM);
  return { bytes };
}

const NO_ROOM = ['storage_capacity_unavailable', 'There is no room for the export.'] as const;

/** Takes the files of an export, or only counts what they will need. */
class ExportFiles implements WorkspaceExportWriter {
  readonly inventory: { path: string; digest: string; bytes: number }[] = [];
  readonly features = new Set<RequiredFeatureId>();
  knowledgeNotebookRevision?: string | undefined;
  bytes = 0;
  #sinceOthers = 0;

  constructor(
    readonly workspace: WorkspaceExportWriter['workspace'],
    private readonly source: string,
    /** Where the files go, or null to count them. */
    private readonly target: string | null,
    private readonly maxBytes: number
  ) {}

  requires(...features: readonly RequiredFeatureId[]): void {
    for (const feature of features) this.features.add(feature);
  }

  json(path: string, value: unknown): Promise<void> {
    return this.text(path, `${JSON.stringify(value)}\n`);
  }

  text(path: string, text: string): Promise<void> {
    return this.#put(path, [Buffer.from(text)]);
  }

  async lines(path: string, records: Iterable<unknown>, expected = false): Promise<void> {
    const chunks = inChunks(records);
    const first = chunks.next();
    if (first.done && !expected) return;
    await this.#put(
      path,
      (function* () {
        if (first.done) return;
        yield first.value;
        yield* chunks;
      })()
    );
  }

  async file(path: string, source: string): Promise<void> {
    const file = join(this.source, ...source.split('/'));
    if (this.target) await this.#put(path, bytesOf(file));
    else this.#add(path, NO_DIGEST, statSync(file).size);
  }

  async #put(path: string, chunks: Iterable<Buffer>): Promise<void> {
    const hash = createHash('sha256');
    const target = this.target && join(this.target, ...path.split('/'));
    if (target) ensureDirectoriesTrackingCreated(this.target!, path.split('/').slice(0, -1));
    let bytes = 0;
    const file = target ? openSync(target, 'wx', 0o600) : null;
    try {
      for (const chunk of chunks) {
        bytes += chunk.byteLength;
        if (this.bytes + bytes > this.maxBytes) throw new WorkerTaskError(...NO_ROOM);
        if (file !== null) {
          hash.update(chunk);
          for (let done = 0; done < chunk.byteLength; ) done += writeSync(file, chunk, done);
        }
        this.#sinceOthers += chunk.byteLength;
        if (this.#sinceOthers < BYTES_IN_ONE_GO) continue;
        this.#sinceOthers = 0;
        await nextTurn();
      }
      if (file !== null) fsyncSync(file);
    } finally {
      if (file !== null) closeSync(file);
    }
    this.#add(path, `sha256:${hash.digest('hex')}`, bytes);
  }

  #add(path: string, digest: string, bytes: number): void {
    assertWorkspaceArchiveFilePath(path);
    this.inventory.push({ path, digest, bytes });
    this.bytes += bytes;
    if (this.bytes > this.maxBytes) throw new WorkerTaskError(...NO_ROOM);
  }
}

/** One record in each line, in pieces that are never much larger than one record. */
function* inChunks(records: Iterable<unknown>): Generator<Buffer> {
  let text = '';
  for (const record of records) {
    text += `${JSON.stringify(record)}\n`;
    if (text.length < CHUNK_BYTES) continue;
    yield Buffer.from(text);
    text = '';
  }
  if (text) yield Buffer.from(text);
}

function* bytesOf(path: string): Generator<Buffer> {
  const file = openSync(path, 'r');
  try {
    for (;;) {
      const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
      const count = readSync(file, chunk);
      if (count === 0) return;
      yield chunk.subarray(0, count);
    }
  } finally {
    closeSync(file);
  }
}

/** Describes an export. Everything that a reader needs to know before the records is here. */
function manifestOf(input: FileWorkerWriteExportInput, files: ExportFiles): string {
  const { exportId, workspaceId, createdAt } = input;
  const contentInventory = files.inventory.sort((a, b) => compareCodeUnits(a.path, b.path));
  const manifest = WorkspaceExportManifestSchema.parse({
    schemaVersion: 1,
    recordType: 'workspace-export',
    id: exportId,
    ownerScope: 'workspace',
    lineage: { workspaceId },
    createdAt,
    updatedAt: createdAt,
    contentDigest: `sha256:${sha256Hex(JSON.stringify(contentInventory))}`,
    redactionLevel: 'metadata',
    sensitivity: 'internal',
    requiredFeatures: [...files.features],
    extensions: {},
    sourceDeploymentId: readDataRootLayoutMarker(input.dataRoot).deploymentId,
    ...(files.knowledgeNotebookRevision
      ? { knowledgeNotebookRevision: files.knowledgeNotebookRevision }
      : {}),
    workspaceId,
    exportCreatedAt: createdAt,
    exportFormatVersion: WORKSPACE_EXPORT_FORMAT_VERSION,
    contentInventory,
  });
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

const copyFor = (input: FileWorkerExportPlace) => {
  const { source: root } = stagedPlaces(input);
  return {
    workspaceId: input.workspaceId,
    root,
    databasePath: join(root, PORTABLE_WORKSPACE_DB_RELATIVE_PATH),
    files: listRegularExportFilesSync(root),
  };
};

interface InjectionPlanLine {
  readonly planId: string;
  readonly grantId: string;
  readonly createdAt: string;
}

interface InjectionReceiptLine {
  readonly planId: string;
  readonly injectedAt: string;
}

function isPlanLine(value: unknown): value is InjectionPlanLine {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.planId === 'string' &&
    typeof row.grantId === 'string' &&
    typeof row.createdAt === 'string'
  );
}

function isReceiptLine(value: unknown): value is InjectionReceiptLine {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.planId === 'string' && typeof row.injectedAt === 'string';
}

/**
 * Plans and receipts from the moment the copy was taken. A later row, or a plan whose grant is
 * not in the copy, belongs to the next export.
 */
interface InjectionMark {
  readonly planId: string;
  readonly status: string;
  readonly createdAt: string;
}

interface ReceiptMark {
  readonly receiptId: string;
  readonly planId: string;
  readonly revocationStatus: string;
  readonly injectedAt: string;
}

/**
 * Whether two reads describe the same plans and receipts. A withdrawal changes the plan status and
 * the receipt together and leaves the times as they were, so the times alone cannot see it.
 */
export function sameInjectionExport(
  left: { readonly plans: readonly InjectionMark[]; readonly receipts: readonly ReceiptMark[] },
  right: { readonly plans: readonly InjectionMark[]; readonly receipts: readonly ReceiptMark[] }
): boolean {
  const mark = (
    plans: readonly InjectionMark[],
    receipts: readonly ReceiptMark[]
  ): { readonly plans: string[][]; readonly receipts: string[][] } => ({
    plans: [...plans]
      .map((plan) => [plan.planId, plan.status, plan.createdAt])
      .sort((a, b) => compareCodeUnits(a[0] ?? '', b[0] ?? '')),
    receipts: [...receipts]
      .map((receipt) => [
        receipt.receiptId,
        receipt.planId,
        receipt.revocationStatus,
        receipt.injectedAt,
      ])
      .sort((a, b) => compareCodeUnits(a[0] ?? '', b[0] ?? '')),
  });
  const leftMark = mark(left.plans, left.receipts);
  const rightMark = mark(right.plans, right.receipts);
  return JSON.stringify(leftMark) === JSON.stringify(rightMark);
}

export function injectionRowsAtCopy<
  TPlan extends InjectionPlanLine,
  TReceipt extends InjectionReceiptLine,
>(
  grantIds: ReadonlySet<string>,
  plans: readonly TPlan[],
  receipts: readonly TReceipt[],
  copiedAt: string
): { readonly plans: readonly TPlan[]; readonly receipts: readonly TReceipt[] } {
  const keptPlans = plans.filter(
    (plan) => grantIds.has(plan.grantId) && plan.createdAt <= copiedAt
  );
  const planIds = new Set(keptPlans.map((plan) => plan.planId));
  const keptReceipts = receipts.filter(
    (receipt) => planIds.has(receipt.planId) && receipt.injectedAt <= copiedAt
  );
  return { plans: keptPlans, receipts: keptReceipts };
}

/**
 * The two injection files rc.4 carried. Both stay in the inventory when they are empty: the export
 * contract requires the files, and the lines authorize nothing.
 */
async function addVaultInjection(
  input: FileWorkerWriteExportInput,
  files: ExportFiles,
  copy: WorkspaceCopy
): Promise<void> {
  const grantIds = new Set(
    [...copy.rows<{ readonly grant_id: string }>('vault_grants', 'grant_id')].map(
      (row) => row.grant_id
    )
  );
  const plans = (input.vaultInjectionPlans ?? []).filter(isPlanLine);
  const receipts = (input.vaultInjectionReceipts ?? []).filter(isReceiptLine);
  const kept = injectionRowsAtCopy(grantIds, plans, receipts, input.copiedAt);
  // The third argument keeps an empty file. Measure and write both come through here.
  await files.lines('records/vault-injection-plans.jsonl', kept.plans, true);
  await files.lines('records/vault-injection-receipts.jsonl', kept.receipts, true);
}

/** Checks the copy with the owners of its records, and says how many bytes its export needs. */
export async function measureWorkspaceExport(
  input: FileWorkerWriteExportInput
): Promise<{ readonly bytes: number }> {
  await requireReadableCopy(copyFor(input));
  const files = new ExportFiles(input.workspace, stagedPlaces(input).source, null, Infinity);
  await readClosedCopy(copyFor(input), async (copy) => {
    await exportWorkspaceRecords(WORKSPACE_RECORDS, copy, files);
    await addVaultInjection(input, files, copy);
  });
  return { bytes: files.bytes + Buffer.byteLength(manifestOf(input, files)) };
}

/** Writes the export of a copy that was checked, and then removes the copy. */
export async function writeWorkspaceExport(
  input: FileWorkerWriteExportInput & { readonly maxAllowedBytes: number }
): Promise<{ readonly fileCount: number; readonly totalBytes: number }> {
  const { root, source, tree } = stagedPlaces(input);
  ensureDirectoriesTrackingCreated(root, ['export']);
  try {
    const files = new ExportFiles(input.workspace, source, tree, input.maxAllowedBytes);
    await readClosedCopy(copyFor(input), async (copy) => {
      await exportWorkspaceRecords(WORKSPACE_RECORDS, copy, files);
      await addVaultInjection(input, files, copy);
    });
    const { bytes: totalBytes } = files;
    const fileCount = files.inventory.length;
    await files.text(WORKSPACE_EXPORT_MANIFEST_FILE, manifestOf(input, files));
    verifyExport(tree, input);
    syncTreeBottomUpSync(tree);
    removeTree(source);
    syncCanonicalDirectory(root);
    return { fileCount, totalBytes };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC')
      throw new WorkerTaskError(...NO_ROOM, { cause: error });
    throw error;
  }
}

/** Every export that did not get its place yet, of one Workspace or of all. */
export function listStagedWorkspaceExports(input: {
  readonly dataRoot: string;
  readonly workspaceId?: string | undefined;
}): { readonly workspaceId: string; readonly exportId: string }[] {
  const root = join(exportsRoot(input.dataRoot), '.staging', 'workspaces');
  const namesIn = (path: string) =>
    lstatSync(path, { throwIfNoEntry: false }) ? readdirSync(path) : [];
  const workspaceIds = input.workspaceId ? [input.workspaceId] : namesIn(root);
  return workspaceIds.flatMap((workspaceId) =>
    namesIn(join(root, workspaceId)).map((exportId) => ({ workspaceId, exportId }))
  );
}

/** Removes what an export left behind before anybody was told about it. */
export function removeStagedWorkspaceExport(input: FileWorkerExportPlace): void {
  const { root } = stagedPlaces(input);
  if (!lstatSync(root, { throwIfNoEntry: false })) return;
  removeTree(root);
  syncCanonicalDirectory(dirname(root));
}

/** Gives an export its place if it does not have it yet, and proves that it is whole. */
export function openWorkspaceExport(
  input: FileWorkerExportPlace
): FileWorkerWorkspaceExportVerifyResult {
  const place = placeOf(input);
  const { tree } = stagedPlaces(input);
  const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  if (exists(tree) && !exists(place)) {
    makeDirectory(input.dataRoot, 'workspaces', input.workspaceId);
    renameSync(tree, place);
    syncCanonicalDirectory(dirname(place));
  }
  if (exists(place)) removeStagedWorkspaceExport(input);
  const { deploymentId, predecessorDeploymentId } = readDataRootLayoutMarker(input.dataRoot);
  return {
    ...verifyExport(place, input),
    deploymentId,
    ...(predecessorDeploymentId ? { predecessorDeploymentId } : {}),
  };
}

/** Observations stood beside their Turn until 0.2.0-rc.4. An export of that time stays readable. */
const HOLDS_OBSERVATIONS =
  /^(?:records\/turn-observations|workspace-files\/threads\/[^/]+\/turns\/[^/]+\/observations)\.jsonl$/;

const refuse = (message: string, cause?: unknown): never => {
  throw new WorkerTaskError('recovery_required', message, { cause });
};

/**
 * Proves that an export holds exactly the files that it describes, and that this Core understands it.
 * It does not judge which records an export should have, because an earlier release wrote others.
 */
function verifyExport(root: string, { workspaceId, exportId }: FileWorkerExportPlace) {
  const manifestPath = join(root, WORKSPACE_EXPORT_MANIFEST_FILE);
  if (!lstatSync(manifestPath, { throwIfNoEntry: false }))
    throw new WorkerTaskError('not_found', 'Workspace export not found.');
  assertCanonicalDirectory(root);
  const measured = measureCanonicalFile(manifestPath);
  let original: { readonly contentInventory?: unknown };
  let manifest: WorkspaceExportManifest;
  try {
    original = JSON.parse(readCanonicalTextFile(manifestPath));
    manifest = parseWorkspaceExportManifest(original, {
      supportedFeatures: [...SUPPORTED_WORKSPACE_EXPORT_FEATURES],
    });
  } catch (cause) {
    return refuse(
      cause instanceof Error ? cause.message : 'Workspace export manifest is invalid.',
      cause
    );
  }
  if (manifest.workspaceId !== workspaceId || manifest.id !== exportId)
    refuse('Workspace export manifest identity mismatch.');
  if (manifest.contentDigest !== `sha256:${sha256Hex(JSON.stringify(original.contentInventory))}`)
    refuse('Workspace export manifest content digest does not match its inventory.');

  const checkedFiles = listRegularExportFilesSync(root).filter(
    (path) => path !== WORKSPACE_EXPORT_MANIFEST_FILE
  );
  const found = new Set(checkedFiles);
  let totalBytes = 0;
  for (const { path, bytes, digest } of manifest.contentInventory) {
    assertWorkspaceArchiveFilePath(path);
    if (UNSUPPORTED_WORKSPACE_EXPORT_RECORD_PATHS.some((name) => name === path))
      refuse(`Unsupported Workspace export record path: ${path}`);
    if (!found.delete(path)) refuse(`Workspace export is missing inventoried file: ${path}`);
    const { byteLength, contentDigest } = measureCanonicalFile(join(root, ...path.split('/')));
    if (byteLength !== bytes || contentDigest !== digest)
      refuse(`Workspace export file integrity mismatch: ${path}`);
    totalBytes += bytes;
  }
  const [unknown] = found;
  if (unknown) refuse(`Workspace export contains an undeclared file: ${unknown}`);
  if (
    manifest.requiredFeatures.includes(WORK_OBSERVATION_TRUNCATION_FEATURE) !==
    omitsObservations(root, checkedFiles)
  )
    refuse('The export and its Turns disagree about openkit.work-observations.truncation.v1.');
  if (
    manifest.requiredFeatures.includes(GIVEN_TURN_FILES_FEATURE) !==
    namesFilesOfAnotherTurn(root, checkedFiles)
  )
    refuse(`The export and its Turns disagree about ${GIVEN_TURN_FILES_FEATURE}.`);
  return {
    manifest,
    manifestByteLength: measured.byteLength,
    manifestDigest: measured.contentDigest,
    fileCount: checkedFiles.length,
    totalBytes,
    checkedFiles,
  };
}

const turnsIn = (root: string, files: readonly string[]) =>
  files.includes('records/turns.jsonl') ? recordsIn(join(root, 'records', 'turns.jsonl')) : [];

/** Whether a Turn of an export names the files of another one. It holds one Turn at a time. */
function namesFilesOfAnotherTurn(root: string, files: readonly string[]): boolean {
  for (const { fileInputsTurn } of turnsIn(root, files))
    if (fileInputsTurn !== undefined) return true;
  return false;
}

/** Whether a Turn of an export says that its record of observations is incomplete. Checks each Turn. */
function omitsObservations(root: string, files: readonly string[]): boolean {
  const contradicts = () => refuse('A Turn contradicts itself about its omitted observations.');
  const summaries = new Map<unknown, ObservationTruncation>();
  for (const turn of turnsIn(root, files)) {
    const summary = ObservationTruncationSchema.optional().safeParse(turn.observationTruncation);
    const { requiredFeatures } = turn;
    const isDeclared =
      Array.isArray(requiredFeatures) &&
      requiredFeatures.includes(WORK_OBSERVATION_TRUNCATION_FEATURE);
    if (!summary.success || isDeclared !== (summary.data !== undefined)) contradicts();
    if (summary.data) summaries.set(turn.id, summary.data);
  }
  const observations = files.filter((path) => HOLDS_OBSERVATIONS.test(path));
  if (summaries.size > 0 && observations.length === 0) contradicts();
  const counts = new Map<unknown, number>();
  for (const path of observations)
    for (const row of recordsIn(join(root, ...path.split('/')))) {
      const { turnId, type, payload } = row;
      if (countsAsObservation(row)) counts.set(turnId, (counts.get(turnId) ?? 0) + 1);
      // Until 0.2.0-rc.4, the last observation of a Turn repeated the summary.
      if (type === 'turn.reap' && !isDeepStrictEqual(payload?.truncation, summaries.get(turnId)))
        contradicts();
    }
  for (const [turnId, { firstOmittedSequence, lastOmittedSequence }] of summaries) {
    const kept = counts.get(turnId) ?? 0;
    // A Turn that was over the limit before the limit existed also kept what its summary omits.
    if (kept !== firstOmittedSequence - 1 && kept !== lastOmittedSequence) contradicts();
  }
  return summaries.size > 0;
}

/** Reads one record of each line. It holds no more than one record and one piece of the file. */
// biome-ignore lint/suspicious/noExplicitAny: each reader checks the members that it uses.
function* recordsIn(path: string): Generator<any> {
  const parts: Buffer[] = [];
  const record = () => {
    const line = Buffer.concat(parts).toString('utf8');
    parts.length = 0;
    return line.trim() ? [JSON.parse(line)] : [];
  };
  for (const chunk of bytesOf(path)) {
    let start = 0;
    for (let end = chunk.indexOf(0x0a); end >= 0; end = chunk.indexOf(0x0a, start)) {
      parts.push(chunk.subarray(start, end));
      yield* record();
      start = end + 1;
    }
    parts.push(chunk.subarray(start));
  }
  yield* record();
}
