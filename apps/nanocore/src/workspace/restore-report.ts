import type {
  WorkspaceRestoreAttemptSelection,
  WorkspaceRestoreCanonicalChoice,
  WorkspaceRestoreLookupSelection,
  WorkspaceRestoreNamedChange,
  WorkspaceRestorePreview,
  WorkspaceRestoreResult,
} from '@openkit/app-api-schemas';
import { type Actor, lookupCanonicalUserOffMain } from '../auth/identity-port.js';
import type { FileStorageAdmission } from '../files/file-admission.js';
import { OperationError } from '../operation-error.js';
import type { UserStorageCaller } from '../storage/storage-caller.js';
import { inspectWorkspaceRecovery } from './workspace-recovery-service.js';
import {
  abandonWorkspaceRestoreAttempt,
  finishWorkspaceRestoreAttempt,
  inspectWorkspaceCurrentHolds,
  inspectWorkspaceRestoreAttempt,
  inspectWorkspaceRestoreAttemptInventories,
  inspectWorkspaceRestoreComparison,
  listWorkspaceRestoreCandidates,
  restoreWorkspaceWithChoice,
  type WorkspaceCurrentHoldsEvidence,
  type WorkspaceRestoreAccessProjection,
  type WorkspaceRestoreAttemptEvidence,
  type WorkspaceRestoreAttemptInventories,
  type WorkspaceRestoreAttemptSelector,
  type WorkspaceRestoreComparisonEvidence,
} from './workspace-restore-evidence.js';
import type { ReloadRestoredWorkspace } from './workspace-restore-steps.js';
import { requireAdministratorCaller } from './workspace-snapshot-service.js';

type Comparison = NonNullable<WorkspaceRestorePreview['selected']>;
type Inventory = WorkspaceRestoreComparisonEvidence['backup']['inventory'];
type RestoreWorkspaceName = string | (() => string | undefined);
type RestoreRequest = {
  caller: UserStorageCaller;
  workspaceId: string;
  workspaceName?: RestoreWorkspaceName | undefined;
  signal?: AbortSignal | undefined;
  actor: Actor;
  recheck: () => Promise<void>;
};
type RestoreWrite = RestoreRequest & {
  requestId: string;
  fileAdmission?: FileStorageAdmission | undefined;
  channelsBlocked?: (() => boolean) | undefined;
  publishActiveWorkspace?: ((workspaceId: string) => Promise<void>) | undefined;
  reloadRecoveredWorkspace?: ReloadRestoredWorkspace | undefined;
};

/** Resolve the displayed Workspace identity from the single admitted owner at format time. */
function resolveWorkspaceName(
  input: Pick<RestoreRequest, 'workspaceId' | 'workspaceName'>,
  admittedCurrentName?: string | null
): string {
  const raw =
    typeof input.workspaceName === 'function' ? input.workspaceName() : input.workspaceName;
  return raw?.trim() || admittedCurrentName?.trim() || input.workspaceId;
}

const damagePrompt = 'I understand that nobody can open, download or restore the damaged original.';
const conversationNotice =
  'Conversations you may not see are not listed here. They are also replaced.';

/** Recheck after the last await, even if what would be disclosed is a detailed refusal. */
async function authorized<T>(request: RestoreRequest, run: () => Promise<T>): Promise<T> {
  requireAdministratorCaller(request.caller);
  await request.recheck();
  try {
    return await run();
  } finally {
    await request.recheck();
  }
}

function timestamp(iso: string, includeYear = true): string {
  const date = new Date(iso);
  const month = date.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  const year = includeYear ? ` ${date.getUTCFullYear()}` : '';
  return `${date.getUTCDate()} ${month}${year} ${date.toISOString().slice(11, 16)} UTC`;
}

function age(capturedAt: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(capturedAt)) / 60_000);
  if (minutes < 1) return 'just now';
  const [count, unit] =
    minutes < 60
      ? [minutes, 'minute']
      : minutes < 1440
        ? [Math.floor(minutes / 60), 'hour']
        : [Math.floor(minutes / 1440), 'day'];
  return `${count} ${unit}${count === 1 ? '' : 's'} old`;
}

const list = new Intl.ListFormat('en-GB', { type: 'conjunction' });
const plainFamilyNames: Readonly<Record<string, string>> = {
  'Restore slot contents': 'files kept for this restore',
  'Knowledge notebook': 'Knowledge pages',
  'Knowledge masks': 'hidden pages',
  catalog: 'tools and connectors',
  'Vault history': 'saved secrets',
  'in-flight work': 'unfinished work',
};
const plainFamily = (family: string) => plainFamilyNames[family] ?? family;
// The file worker checks payloads independently of the closed Workspace database.
const readable = (inventory: Inventory, family: string) =>
  (inventory.readable || family === 'files') && !inventory.unreadableFamilies.includes(family);

/** Compare identities and content only within families that the inventory owner could read. */
function differences(
  backup: Inventory,
  live: Inventory,
  masks?: WorkspaceRestoreAccessProjection['knowledgeMaskChange']
) {
  const comesBack: WorkspaceRestoreNamedChange[] = [];
  const willBeLost: WorkspaceRestoreNamedChange[] = [];
  function items<T>(
    family: string,
    kind: WorkspaceRestoreNamedChange['kind'],
    saved: readonly T[],
    present: readonly T[],
    id: (value: T) => string,
    digest: (value: T) => string,
    label: (value: T) => string,
    bytes?: (value: T) => number
  ) {
    if (!readable(backup, family) || (family === 'files' && !readable(live, family))) return;
    const current = readable(live, family)
      ? new Map(present.map((value) => [id(value), value]))
      : null;
    const savedIds = kind === 'conversation' ? new Set(backup.permittedThreadIds) : null;
    const presentIds = kind === 'conversation' ? new Set(live.permittedThreadIds) : null;
    for (const item of saved) {
      const itemId = id(item);
      const other = current?.get(itemId);
      current?.delete(itemId);
      if (other === undefined) {
        if (!savedIds || savedIds.has(itemId))
          comesBack.push({ kind, itemId, change: 'returns', label: label(item) });
      } else if (digest(item) !== digest(other)) {
        if (!savedIds || savedIds.has(itemId))
          comesBack.push({
            kind,
            itemId,
            change: 'reverts',
            label: `the earlier version of ${label(item)}`,
          });
        if (presentIds && !presentIds.has(itemId)) continue;
        willBeLost.push({
          kind,
          itemId,
          change: bytes && bytes(item) === bytes(other) ? 'equal-length-edit-lost' : 'lost',
          label: `edits to ${label(other)}`,
        });
      }
    }
    if (current) {
      for (const [itemId, item] of current) {
        if (presentIds && !presentIds.has(itemId)) continue;
        willBeLost.push({ kind, itemId, change: 'lost', label: `newer ${label(item)}` });
      }
    }
  }
  // A-POL-75: compare by identity, but disclose each side only with that side's permission.
  items(
    'conversations',
    'conversation',
    backup.conversations,
    live.conversations,
    (thread) => thread.threadId,
    (thread) => thread.contentDigest,
    (thread) => `conversation “${thread.name?.trim() || thread.threadId}”`
  );
  items(
    'data sources',
    'settings',
    backup.externalLinks,
    live.externalLinks,
    (link) => link.id,
    (link) => `${link.kind}:${link.locationDigest}`,
    (link) => `link “${link.id}”`
  );
  items(
    'Knowledge notebook',
    'knowledge-page',
    backup.knowledge.pages,
    live.knowledge.pages,
    (page) => page.pageId,
    (page) => page.contentDigest,
    (page) => `the ${page.pageId.replaceAll('-', ' ')} page`,
    (page) => page.bytes
  );
  items(
    'files',
    'file',
    backup.files,
    live.files,
    (file) => file.path,
    (file) => file.sha256,
    (file) => `file ${file.path}`,
    (file) => file.bytes
  );
  items(
    'materials',
    'material',
    backup.materials,
    live.materials,
    (material) => material.materialId,
    (material) => material.contentDigest,
    (material) => `material “${material.title.trim() || material.materialId}”`
  );
  items(
    'light apps',
    'app-data',
    backup.appData,
    live.appData,
    (app) => app.appId,
    (app) => app.dbDigest,
    (app) => `app data for ${app.appId}`,
    (app) => app.dbBytes
  );
  items(
    'schedules',
    'schedule',
    backup.schedules,
    live.schedules,
    (schedule) => schedule.scheduleId,
    (schedule) => schedule.contentDigest,
    (schedule) => `schedule ${schedule.scheduleId}`
  );

  const both = (family: string) => readable(backup, family) && readable(live, family);
  if (masks && both('Knowledge masks')) {
    for (const itemId of masks.lostLaterMaskPageIds ?? []) {
      willBeLost.push({
        kind: 'knowledge-mask',
        change: 'mask-lost',
        itemId,
        label: `the decision to hide page “${itemId}”`,
      });
    }
    for (const itemId of masks.restoredMaskPageIds ?? []) {
      comesBack.push({
        kind: 'knowledge-mask',
        change: 'mask-restored',
        itemId,
        label: `the decision to hide page “${itemId}”`,
      });
    }
  } else if (masks && readable(backup, 'Knowledge masks')) {
    willBeLost.push({
      kind: 'knowledge-mask',
      change: 'mask-lost',
      label: 'any later decision to hide or forget a page',
    });
  }
  if (
    both('Knowledge notebook') &&
    (backup.knowledge.scopeSchemaDigest !== live.knowledge.scopeSchemaDigest ||
      backup.knowledge.scopeSchemaVersion !== live.knowledge.scopeSchemaVersion)
  ) {
    willBeLost.push({
      kind: 'settings',
      change: 'lost',
      label: 'later changes to the Knowledge schema',
    });
  }
  if (
    both('settings') &&
    backup.settings.workspaceName !== null &&
    live.settings.workspaceName !== null &&
    backup.settings.workspaceName !== live.settings.workspaceName
  ) {
    comesBack.push({
      kind: 'settings',
      change: 'reverts',
      label: `Workspace name “${backup.settings.workspaceName}”`,
    });
    willBeLost.push({
      kind: 'settings',
      change: 'lost',
      label: `Workspace name “${live.settings.workspaceName}”`,
    });
  }
  if (
    (both('settings') &&
      (backup.settings.workspaceConfigDigest !== live.settings.workspaceConfigDigest ||
        backup.settings.policyStatementsDigest !== live.settings.policyStatementsDigest)) ||
    (both('data sources') &&
      backup.settings.dataSourcesDigest !== live.settings.dataSourcesDigest) ||
    (both('catalog') && backup.settings.catalogDigest !== live.settings.catalogDigest)
  ) {
    comesBack.push({ kind: 'settings', change: 'reverts', label: 'saved Workspace settings' });
    willBeLost.push({
      kind: 'settings',
      change: 'lost',
      label: 'later changes to Workspace settings',
    });
  }
  return { comesBack, willBeLost };
}

type SecretText = { kept: string | null; returns?: string; missing?: string };

// The Vault owner decides what stays. Changes alone prove neither preservation nor a grant.
function describeSavedSecrets(
  facts: WorkspaceRestoreComparisonEvidence | WorkspaceRestoreAttemptInventories
): SecretText {
  const {
    savedSecrets,
    usableCopyOnlySecretCount: extra,
    regainedSecretContentCount: regained,
    replacedByCopySecretCount: replaced,
    withdrawnByCopySecretCount: ended,
    missingCurrentSecretContentCount: empty,
    missingCopySecretContentCount: missing,
  } = facts;
  const count = (n: number) => `${n} saved secret${n === 1 ? '' : 's'}`;
  if (savedSecrets === 'unknown') return { kept: 'Not known.' };
  const text: SecretText = { kept: null };
  if (missing)
    text.missing = `${count(missing)} ${missing === 1 ? 'has' : 'have'} no content in the copy. Enter ${missing === 1 ? 'it' : 'them'} again.`;
  if (savedSecrets === 'copy') {
    if (facts.hasCopiedSecretContent) text.returns = 'encrypted secrets';
    return text;
  }
  if (extra)
    text.returns = `${count(extra)} that ${extra === 1 ? 'is' : 'are'} no longer here today`;
  const lines: string[] = [];
  if (regained)
    lines.push(
      `${count(regained)} that ${regained === 1 ? 'has' : 'have'} no content today ${regained === 1 ? 'gets its' : 'get their'} content from the copy. Permission to use ${regained === 1 ? 'it' : 'them'} must be given again.`
    );
  if (replaced)
    lines.push(
      `${count(replaced)} ${replaced === 1 ? 'changes to a newer version' : 'change to newer versions'} from the copy. Permission to use ${replaced === 1 ? 'it' : 'them'} must be given again.`
    );
  if (ended)
    lines.push(
      `${count(ended)} ${ended === 1 ? 'ends, because it was' : 'end, because they were'} withdrawn in the copy.`
    );
  if (empty)
    lines.push(
      `${count(empty)} ${empty === 1 ? 'has' : 'have'} no content today and the copy does not fill ${empty === 1 ? 'it' : 'them'}. Enter ${empty === 1 ? 'it' : 'them'} again.`
    );
  if ([extra, regained, replaced, ended, empty, missing].includes(null)) {
    text.kept = 'Not known.';
    return text;
  }
  lines.push(
    lines.length || extra || missing
      ? 'The other saved secrets stay as they are now.'
      : 'Saved secrets stay as they are now.'
  );
  const added = facts.vaultChanges?.addedAfterCaptureReferenceIds;
  const rotated = facts.vaultChanges?.rotatedAfterCaptureReferenceIds;
  const withdrawn = facts.vaultChanges?.withdrawnAfterCaptureReferenceIds;
  if (!added || !rotated || !withdrawn) lines.push('What changed since the copy is not known.');
  else {
    const details: string[] = [];
    if (added.length) details.push(`${added.length} added`);
    if (rotated.length) details.push(`${rotated.length} replaced`);
    if (withdrawn.length) details.push(`${withdrawn.length} withdrawn`);
    if (details.length) lines.push(`Since the copy: ${details.join(', ')}.`);
  }
  text.kept = lines.join(' ');
  return text;
}

async function displayNames(dataRoot: string, ids: readonly string[]) {
  const names = new Map<string, string>();
  for (const userId of new Set(ids)) {
    const user = await lookupCanonicalUserOffMain(dataRoot, { targetUserId: userId });
    const name = user?.displayName?.trim();
    if (name) names.set(userId, name);
  }
  return names;
}

async function describeAccess(
  dataRoot: string,
  access: WorkspaceRestoreAccessProjection
): Promise<Comparison['access']> {
  const names = await displayNames(dataRoot, [
    ...(access.ownerUserId ? [access.ownerUserId] : []),
    ...access.resultingActiveMemberIds,
    ...(access.gainedMemberIds ?? []),
    ...(access.lostMemberIds ?? []),
    ...access.droppedInactiveServerUserIds,
  ]);
  const label = (userId: string) => ({ userId, displayName: names.get(userId) ?? userId });
  return {
    valid: access.valid,
    ownerUserId: access.ownerUserId,
    ownerDisplayName: access.ownerUserId ? (names.get(access.ownerUserId) ?? null) : null,
    ownerActiveInCapturedMembership: access.ownerActiveInCapturedMembership,
    ownerActiveOnServer: access.ownerActiveOnServer,
    resultingMembers: access.resultingActiveMemberIds.map(label),
    gainedMembers: access.gainedMemberIds?.map(label) ?? null,
    lostMembers: access.lostMemberIds?.map(label) ?? null,
    droppedInactiveServerUsers: access.droppedInactiveServerUserIds.map(label),
    pendingInvitationCount: access.pendingInvitationCount,
    policyChanged: access.policyChanged,
    lostLaterMaskPageIds: access.knowledgeMaskChange.lostLaterMaskPageIds?.slice() ?? null,
    restoredMaskPageIds: access.knowledgeMaskChange.restoredMaskPageIds?.slice() ?? null,
  };
}

function audience(workspaceName: string, access: Comparison['access']): string {
  const names = (members: Comparison['access']['resultingMembers']) =>
    list.format(members.map((member) => member.displayName));
  const { gainedMembers, lostMembers, resultingMembers } = access;
  if (!access.ownerUserId) return 'Owner: Not known.';
  const owner = access.ownerDisplayName
    ? ''
    : ` Owner: ${access.ownerUserId}. The name is not known.`;
  const result =
    (access.valid && resultingMembers.length
      ? `${names(resultingMembers)} can open ${workspaceName} when it reopens.`
      : 'The resulting access list is not known.') + owner;
  if (!gainedMembers || !lostMembers)
    return `${result} We cannot compare this with the present access list.`;
  const changes: string[] = [];
  if (gainedMembers.length)
    changes.push(
      `${names(gainedMembers)} ${gainedMembers.length === 1 ? 'regains' : 'regain'} access`
    );
  if (lostMembers.length)
    changes.push(
      `${names(lostMembers)} ${lostMembers.length === 1 ? 'loses' : 'lose'} ${gainedMembers.length ? 'it' : 'access'}`
    );
  return changes.length
    ? `when ${workspaceName} reopens, ${list.format(changes)}. ${result}`
    : result;
}

function savedWork(saved: Inventory, comesBack: WorkspaceRestoreNamedChange[]) {
  const returns = comesBack.map((item) => item.label);
  if (
    readable(saved, 'files') &&
    saved.files.length &&
    !comesBack.some((item) => item.kind === 'file')
  )
    returns.push('collected files');
  const links = readable(saved, 'data sources') ? saved.externalLinks : [];
  for (const link of links) {
    if (!comesBack.some((item) => item.kind === 'settings' && item.itemId === link.id))
      returns.push(`link “${link.id}”`);
  }
  return { returns, links };
}

function previewText(
  name: string,
  facts: Omit<Comparison, 'presentation'>,
  comparison: WorkspaceRestoreComparisonEvidence,
  savedSecrets: string | null
): Comparison['presentation'] {
  const saved = comparison.backup.inventory;
  const { backup, access, comesBack, willBeLost, notInCopy, unknowns, resets, kept } = facts;
  const { returns, links } = savedWork(saved, comesBack);
  returns.unshift(`${name}'s work`);
  const needsKey = comparison.savedSecrets === 'copy' && comparison.hasCopiedSecretContent;
  const omitted: string[] = [];
  const drives = notInCopy.omittedVolumes.length;
  if (drives) omitted.push(drives === 1 ? 'one work drive' : `${drives} work drives`);
  if (links.length)
    omitted.push(links.length === 1 ? 'the file behind the link' : 'the files behind the links');
  for (const file of notInCopy.lostWorkerFiles) omitted.push(`${file.state} file ${file.path}`);
  const losses = willBeLost.length
    ? `${list.format(willBeLost.map((item) => item.label))}.`
    : 'Later changes outside the copy will be lost.';
  const reset: string[] = [];
  if (resets.channelRefusal.status !== 'unknown' && resets.channelRefusal.effectiveRefused)
    reset.push('Messaging with outside services stays blocked.');
  if (resets.schedules.status === 'planned') reset.push('Schedules pause.');
  // A-VLT-30 ends all grants even when the original cannot tell us how many.
  reset.push('Permissions to use saved secrets end.');
  if (resets.toolsAndConnectors.targetsToDisable.length)
    reset.push('Tool and connector permissions end.');
  if (resets.inFlightWork.interruptedTurnIds.length)
    reset.push('Unfinished work stops without replay.');
  const narrowing = comparison.resets.authorityNarrowing;
  if (narrowing?.status === 'planned') {
    if (narrowing.closedWorkAllowGrantIds.length > 0) {
      reset.push(
        'Captured work-scoped permissions end because later permission history could not be read.'
      );
    }
    if (narrowing.removedServerPolicyStatements.length > 0) {
      reset.push(
        `Server Policy allowances limited to this Workspace end because later continuity could not be read (${narrowing.removedServerPolicyStatements.map((s) => s.id).join(', ')}).`
      );
    }
  }
  return {
    header: `${name} · copy from ${timestamp(backup.capturedAt)} · ${backup.ageLabel} · ${backup.verified ? 'checked' : 'not verified'}`,
    comesBack: `${list.format(returns)}.${needsKey ? ' The secrets need their separate key.' : ''} ${conversationNotice}`,
    willBeLost:
      kept.kind === 'sealed_damaged_original'
        ? `${losses} Note what matters now. This list cannot be shown again after the damaged original is sealed.`
        : losses,
    whoCanSeeIt: audience(name, access),
    notInThisCopy: omitted.length ? `${list.format(omitted)}.` : null,
    notKnown: unknowns.length ? unknowns.join(' ') : null,
    willBeReset: reset.join(' ') || 'Not known.',
    kept:
      kept.kind === 'unknown'
        ? 'Not known.'
        : kept.kind === 'sealed_damaged_original'
          ? 'the damaged original is sealed.'
          : `today's ${name} is saved as a backup.`,
    savedSecrets,
    damageConfirmationPrompt: kept.damageAcceptanceLabel,
    cancelButtonLabel: 'Cancel',
    confirmButtonLabel: `Replace ${name} and ${kept.requiresDamageAcceptance || !facts.live.readable ? 'accept unknown losses' : 'lose later changes'}`,
  };
}

export function compare(
  dataRoot: string,
  input: RestoreRequest & { backupId?: string | undefined; acceptDamagedState?: string | undefined }
): Promise<WorkspaceRestorePreview> {
  return authorized(input, async () => {
    const { workspaceId, backupId, acceptDamagedState } = input;
    if (acceptDamagedState !== undefined && !backupId)
      throw new OperationError('invalid_request', 'Select a backup before accepting damage.', 400);
    const listed = await listWorkspaceRestoreCandidates(dataRoot, input);
    const now = Date.now();
    const candidates = {
      restorable: listed.candidates.map((candidate) => ({
        ...candidate,
        ageLabel: age(candidate.capturedAt, now),
        verified: true as const,
      })),
      nonRestorableBackupIds: [...listed.nonRestorableBackupIds],
      unreadableBackupIds: [...listed.unreadableBackupIds],
    };
    if (!backupId) {
      return {
        workspaceId,
        workspaceName: resolveWorkspaceName(input),
        candidates,
        selected: null,
      };
    }
    const comparison = await inspectWorkspaceRestoreComparison(dataRoot, { ...input, backupId });
    const { backup, live, coverage, resets, canonicalChoice, canRestore } = comparison;
    const candidate = candidates.restorable.find(
      (copy) => copy.backupId === backupId && copy.manifestDigest === backup.manifestDigest
    );
    if (!candidate)
      throw new OperationError(
        'conflict',
        'This copy is not available for restore. Check the backup list again.',
        409
      );
    const { status, damageDigest, failedChecks } = coverage.liveDamage;
    const damaged = status === 'damaged';
    const unknowns = [...coverage.unknowns];
    if (comparison.savedSecrets === 'copy') {
      unknowns.push('The history of secrets cannot be read, so there may be other losses.');
    } else if (!live.inventory.readable || coverage.liveUnreadableFamilies.length) {
      unknowns.push('The present state cannot be fully read, so there may be other losses.');
    }
    if (coverage.backupUnreadableFamilies.length)
      unknowns.push(
        `Not known in the copy: ${list.format(coverage.backupUnreadableFamilies.map(plainFamily))}.`
      );
    const changes = differences(
      backup.inventory,
      live.inventory,
      comparison.access.knowledgeMaskChange
    );
    const secrets = describeSavedSecrets(comparison);
    if (secrets.returns)
      changes.comesBack.push({ kind: 'vault-secrets', change: 'returns', label: secrets.returns });
    if (secrets.missing) unknowns.push(secrets.missing);
    const facts: Omit<Comparison, 'presentation'> = {
      backup: {
        backupId,
        kind: candidate.kind,
        purpose: backup.purpose,
        capturedAt: backup.capturedAt,
        capturedRevision: backup.capturedRevision,
        sourceDeploymentId: backup.sourceDeploymentId,
        manifestDigest: backup.manifestDigest,
        ageLabel: candidate.ageLabel,
        verified: backup.inventory.readable && !backup.asFound,
        asFound: backup.asFound,
      },
      live: {
        lifecycleState: live.lifecycleState,
        status: live.status,
        ownerUserId: live.ownerUserId,
        generation: live.generation,
        registryRevision: live.registryRevision,
        readable: live.inventory.readable,
      },
      ...changes,
      access: await describeAccess(dataRoot, comparison.access),
      notInCopy: {
        omittedVolumes: [...coverage.omittedVolumes],
        omittedProjections: [...coverage.omittedProjections],
        lostWorkerFiles: [...coverage.lostWorkerFiles],
        externalDependencies: [...coverage.externalDependencies],
      },
      unknowns,
      resets: {
        stage: resets.stage,
        schedules: {
          ...resets.schedules,
          activeScheduleIdsToPause: [...resets.schedules.activeScheduleIdsToPause],
        },
        inFlightWork: {
          ...resets.inFlightWork,
          interruptedTurnIds: [...resets.inFlightWork.interruptedTurnIds],
          unknownEffectTurnIds: [...resets.inFlightWork.unknownEffectTurnIds],
        },
        toolsAndConnectors: {
          ...resets.toolsAndConnectors,
          targetsToDisable: [...resets.toolsAndConnectors.targetsToDisable],
        },
        vaultGrants: { ...resets.vaultGrants },
        channelRefusal: { ...resets.channelRefusal },
      },
      kept: {
        kind:
          status === 'inspection_failed'
            ? 'unknown'
            : damaged
              ? 'sealed_damaged_original'
              : 'backup',
        damageDigest,
        failedChecks: [...failedChecks],
        requiresDamageAcceptance: damaged,
        damageAcceptanceLabel: damaged ? damagePrompt : null,
      },
      blockers: comparison.blockers.map(({ code, message }) =>
        code === 'live_damage_inspection_failed'
          ? {
              code: 'damage_inspection_failed',
              message:
                'The present Workspace could not be inspected. Nothing was changed. Try again.',
            }
          : { code, message }
      ),
      canRestore,
      canonicalChoice,
    };
    if (facts.access.ownerUserId === null && (canRestore || !facts.blockers.length)) {
      throw new OperationError(
        'recovery_required',
        'OpenKit could not determine the owner. Nothing was changed.',
        409
      );
    }
    const admittedCurrentName = readable(live.inventory, 'settings')
      ? live.inventory.settings.workspaceName
      : null;
    const workspaceName = resolveWorkspaceName(input, admittedCurrentName);
    return {
      workspaceId,
      workspaceName,
      candidates,
      selected: {
        ...facts,
        presentation: previewText(workspaceName, facts, comparison, secrets.kept),
      },
    };
  });
}

export function checkChoice(
  dataRoot: string,
  input: RestoreWrite & {
    backupId: string;
    confirmedChoice: WorkspaceRestoreCanonicalChoice;
    acceptDamagedState?: string | undefined;
  }
): Promise<WorkspaceRestoreResult> {
  return authorized(input, async () => {
    const { confirmedChoice, acceptDamagedState } = input;
    if (
      confirmedChoice.workspaceId !== input.workspaceId ||
      confirmedChoice.backupId !== input.backupId
    ) {
      throw new OperationError(
        'conflict',
        'Review the comparison for this Workspace and backup again.',
        409,
        { details: { reason: 'restore_choice_changed' } }
      );
    }
    if (confirmedChoice.predecessorStatus === 'damaged' && !acceptDamagedState)
      throw new OperationError(
        'workspace_damaged',
        'Accept the damage separately before replacing this Workspace.',
        409
      );
    if (confirmedChoice.predecessorStatus === 'sound' && acceptDamagedState !== undefined)
      throw new OperationError('invalid_request', 'Damage acceptance requires proved damage.', 400);
    const { attempt, report } = await restoreWorkspaceWithChoice(dataRoot, input);
    return renderResult(dataRoot, input, 'restore', attempt, report.capture);
  });
}

function selectionOf(selection: WorkspaceRestoreLookupSelection): WorkspaceRestoreAttemptSelector {
  switch (selection.kind) {
    case 'attempt':
      return { restoreOriginalKey: selection.restoreOriginalKey, w7Revision: selection.w7Revision };
    case 'admission':
      return { requestId: selection.requestId };
    case 'capture':
      return { backupId: selection.backupId };
  }
}

type Guidance = Pick<WorkspaceRestoreResult, 'nextAction' | 'nextStep'>;
function advice(
  nextAction: Guidance['nextAction'],
  summary: string,
  actions: string[] = []
): Guidance {
  return {
    nextAction,
    nextStep: {
      actor: nextAction === 'review-secrets' ? 'owner-or-administrator' : 'administrator',
      summary,
      actions,
    },
  };
}

type Diagnosis = Awaited<ReturnType<typeof inspectWorkspaceRecovery>>;

function currentAdvice(
  attempt: WorkspaceRestoreAttemptEvidence,
  current: WorkspaceCurrentHoldsEvidence,
  diagnosis?: Diagnosis
): Guidance {
  const { outcome } = attempt;
  if (
    diagnosis?.disposition === 'quarantined' ||
    ('hasCandidateStage' in outcome &&
      (outcome.hasCandidateStage === null || outcome.hasPredecessorStage === null)) ||
    current.leftoverRestoreSlots.some(
      (slot) => slot.hasCandidate === null || slot.hasPredecessor === null
    )
  )
    return advice(
      'inspect',
      'Administrator: Keep both copies, repair the storage, and inspect this restore again.'
    );
  if ('needsNewReview' in attempt.outcome && attempt.outcome.needsNewReview.required) {
    if (
      attempt.outcome.kind === 'stopped' &&
      attempt.outcome.needsNewReview.reason === 'legacy_choice_less' &&
      diagnosis?.disposition === 'pending' &&
      (diagnosis.nextAction === 'abandon' || diagnosis.nextAction === 'finish')
    ) {
      const effect = attempt.outcome.hasPredecessorStage
        ? 'Abandoning it puts the original Workspace back.'
        : 'Abandoning it leaves the Workspace as it was before this restore.';
      return advice(
        'abandon',
        `Administrator: This restore was started before its effects were reviewed. Abandon it, then review the backup again. ${effect}`
      );
    }
    return advice(
      'inspect',
      'Administrator: Keep both copies, repair the storage, and inspect this restore again.'
    );
  }
  if (diagnosis?.nextAction === 'abandon')
    return advice(
      'abandon',
      'Administrator: Abandon this exact restore to keep the original Workspace.'
    );
  if (diagnosis?.nextAction === 'finish')
    return advice(
      'finish',
      attempt.state === 'completed'
        ? 'Administrator: Check the remaining files, then try to finish this restore.'
        : 'Administrator: Finish this restore after checking the copy, or abandon it to keep the original.'
    );
  if (
    attempt.state === 'uncertain' ||
    !current.workspaceExists ||
    current.unreadableState.length ||
    current.supersededByLaterGeneration ||
    current.lifecycleState === 'restoring'
  ) {
    return advice(
      'inspect',
      'Administrator: Keep both copies and inspect the current Workspace before taking action.'
    );
  }
  if (!current.scopeAdmitted)
    return advice('inspect', 'Administrator: Check the storage and inspect this restore again.');
  if (attempt.state === 'abandoned' || current.lifecycleState !== 'active')
    return advice('inspect', 'Administrator: Check the current Workspace before reopening it.');
  const [pending] = current.pendingVaultConfirmations;
  if (pending) {
    return advice(
      'review-secrets',
      `Owner or administrator: Review the secrets. We cannot tell which permissions were withdrawn since ${timestamp(pending.backupStartedAt, false)}. The review itself gives nobody access.`,
      current.pendingVaultConfirmations.map(
        ({ restoreId }) =>
          `Review secrets with workspace.restore-confirm (restoreId: ${restoreId}).`
      )
    );
  }
  return advice(
    'check-and-reopen',
    'Administrator: Check the page and the schedules before restarting work.'
  );
}

function stateText(
  name: string,
  attempt: WorkspaceRestoreAttemptEvidence,
  current: WorkspaceCurrentHoldsEvidence
): string {
  const { outcome } = attempt;
  const lines: string[] = [];
  if (outcome.kind === 'completed') {
    if (
      current.scopeAdmitted &&
      current.lifecycleState === 'active' &&
      current.supersededByLaterGeneration === false &&
      !current.unreadableState.length
    ) {
      lines.push(`${name} is ready.`);
    } else {
      lines.push('The backup was installed.');
    }
    if (attempt.predecessor.kind === 'as_found') lines.push('The damaged original is sealed.');
  } else if (outcome.kind === 'abandoned') lines.push('The restore was abandoned.');
  else if (outcome.kind === 'stopped')
    lines.push('The restore stopped before the copy was in use.');
  else lines.push('The outcome of this restore is unknown.');
  if (current.supersededByLaterGeneration) lines.push(`${name} has changed since this restore.`);
  if (!current.workspaceExists || !current.lifecycleState)
    lines.push('The present state is not known.');
  else if (current.lifecycleState !== 'active') lines.push(`${name} is ${current.lifecycleState}.`);
  if (!current.scopeAdmitted) lines.push(`${name} is closed.`);
  if (current.unreadableState.length)
    lines.push(`Not known: ${list.format(current.unreadableState.map(plainFamily))}.`);
  if (current.runningWorkCount === 'unknown') lines.push('Running work is not known.');
  else if (current.runningWorkCount) lines.push(`Running work: ${current.runningWorkCount}.`);
  if (current.legalHoldRecordIds === 'unknown') lines.push('Legal holds are not known.');
  else if (current.legalHoldRecordIds.length)
    lines.push(`Legal holds: ${current.legalHoldRecordIds.length}.`);
  if (current.leftoverRestoreSlots.some((slot) => slot.hasCandidate || slot.hasPredecessor))
    lines.push('Restore files remain.');
  return lines.join(' ');
}

// Only the exact activation proves access. Current user records supply labels, never membership.
async function historicalAudience(dataRoot: string, history?: WorkspaceRestoreAttemptInventories) {
  if (!history?.effectiveAccess) return 'Access after this restore is not known.';
  const {
    resultingActiveMemberIds: members,
    gainedMemberIds: gained,
    lostMemberIds: lost,
  } = history.effectiveAccess;
  const names = await displayNames(dataRoot, [...members, ...(gained ?? []), ...(lost ?? [])]);
  const labels = (ids: readonly string[]) => list.format(ids.map((id) => names.get(id) ?? id));
  const lines: string[] = [];
  if (gained?.length)
    lines.push(`${labels(gained)} ${gained.length === 1 ? 'has' : 'have'} access again`);
  if (lost?.length)
    lines.push(
      `${labels(lost)} ${lost.length === 1 ? 'does' : 'do'} not${gained?.length ? '' : ' have access'}`
    );
  return lines.length
    ? `${lines.join(', ')}.`
    : `${labels(members)} had access after this restore.`;
}

async function outcomeText(
  dataRoot: string,
  attempt: WorkspaceRestoreAttemptEvidence,
  history: WorkspaceRestoreAttemptInventories | undefined,
  capture?: NonNullable<WorkspaceRestoreResult['capture']>['coverage']
): Promise<
  Pick<
    WorkspaceRestoreResult['presentation'],
    'cameBack' | 'notRestored' | 'reset' | 'savedSecrets'
  >
> {
  const { outcome } = attempt;
  if (outcome.kind === 'abandoned')
    return {
      cameBack: 'The backup was not installed.',
      notRestored: 'The original was kept.',
      reset: 'The restore was abandoned.',
      savedSecrets: null,
    };
  if (outcome.kind !== 'completed')
    return {
      cameBack: 'Not known.',
      notRestored: 'Not known.',
      reset: 'Not known.',
      savedSecrets: null,
    };
  const source = history?.source.status === 'verified' ? history.source : undefined;
  const predecessor = history?.predecessor.status === 'verified' ? history.predecessor : undefined;
  const changes =
    source && predecessor ? differences(source.inventory, predecessor.inventory) : undefined;
  const { returns, links } = source
    ? savedWork(source.inventory, changes?.comesBack ?? [])
    : { returns: [], links: [] };
  const secrets: SecretText = history
    ? describeSavedSecrets(history)
    : { kept: attempt.savedSecrets === 'copy' ? null : 'Not known.' };
  if (secrets.returns) returns.push(secrets.returns);
  const sealed = attempt.predecessor.kind === 'as_found';
  const cameBack = [returns.length ? `${list.format(returns)}.` : 'The saved work was installed.'];
  if (attempt.savedSecrets === 'copy' && secrets.returns)
    cameBack.push('The secrets need their separate key.');
  if (!source || (!sealed && !changes))
    cameBack.push('Comparison details are no longer available.');
  else if (
    source?.inventory.unreadableFamilies.length ||
    predecessor?.inventory.unreadableFamilies.length
  )
    cameBack.push('Some comparison details are not known.');
  cameBack.push(await historicalAudience(dataRoot, history));
  const missing = sealed
    ? []
    : ['later work', ...(changes?.willBeLost.map((item) => item.label) ?? [])];
  const coverage = source ?? capture;
  const drives = coverage?.omittedVolumes.length ?? 0;
  if (drives) missing.push(drives === 1 ? 'the work drive' : `${drives} work drives`);
  if (links.length) missing.push(links.length === 1 ? 'the linked file' : 'the linked files');
  for (const file of coverage?.lostWorkerFiles ?? [])
    missing.push(`${file.state} file ${file.path}`);
  const notRestored: string[] = [];
  if (sealed)
    notRestored.push(
      'Anything newer than the copy. The damaged original is sealed, so later files can no longer be listed.'
    );
  if (missing.length) notRestored.push(`${list.format(missing)}.`);
  if (secrets.missing) notRestored.push(secrets.missing);
  if (drives || links.length) notRestored.push('The files may still exist elsewhere.');
  // A-STO-22 and A-VLT-30 are postconditions of completed publication, not present holds.
  const reset = ['schedules are paused.', 'Permissions to use saved secrets ended.'];
  if (outcome.interruptedTurnIds.length)
    reset.push('Unfinished work was interrupted without replay.');
  return {
    cameBack: cameBack.join(' '),
    notRestored: notRestored.join(' '),
    savedSecrets: secrets.kept,
    reset: reset.join(' '),
  };
}

export function result(
  dataRoot: string,
  input: RestoreRequest & { command: 'inspect'; selector: WorkspaceRestoreLookupSelection }
): Promise<WorkspaceRestoreResult> {
  return authorized(input, async () => {
    const { workspaceId, caller, actor, recheck, signal } = input;
    const request = { workspaceId, caller, actor, recheck, signal };
    const evidence = await inspectWorkspaceRestoreAttempt(dataRoot, {
      ...request,
      selector: selectionOf(input.selector),
    });
    return renderResult(dataRoot, input, input.command, evidence);
  });
}

async function renderResult(
  dataRoot: string,
  input: RestoreRequest,
  command: WorkspaceRestoreResult['command'],
  evidence: WorkspaceRestoreAttemptEvidence,
  capture?: WorkspaceRestoreResult['capture']
): Promise<WorkspaceRestoreResult> {
  const { workspaceId, caller, actor, recheck, signal } = input;
  const request = { workspaceId, caller, actor, recheck, signal };
  const { attempt, state, source, predecessor, outcome } = evidence;
  // A completed retry needs no copy. Only verified historical sides can add comparison detail.
  const history =
    outcome.kind === 'completed' && source.currentlyAvailable
      ? await inspectWorkspaceRestoreAttemptInventories(dataRoot, {
          ...request,
          restoreOriginalKey: attempt.restoreOriginalKey,
          w7Revision: attempt.w7Revision,
        })
      : undefined;
  const current = await inspectWorkspaceCurrentHolds(dataRoot, {
    ...request,
    compareToGeneration: outcome.kind === 'completed' ? outcome.toGeneration : undefined,
  });
  // A later generation or an unrelated restore cannot change this attempt's outcome.
  let diagnosis: Diagnosis | undefined;
  if (
    attempt.requestId &&
    (state === 'stopped' ||
      (!current.scopeAdmitted &&
        current.lifecycleState !== 'restoring' &&
        !current.supersededByLaterGeneration &&
        current.currentRegistryRevision === ('toRevision' in outcome ? outcome.toRevision : null)))
  ) {
    const exact = {
      ...request,
      restoreOriginalKey: attempt.restoreOriginalKey,
      w7Revision: attempt.w7Revision,
      actorUserId: attempt.requestedBy ?? undefined,
      selection: { kind: 'admission' as const, requestId: attempt.requestId },
    };
    diagnosis = await inspectWorkspaceRecovery(dataRoot, exact);
  }
  const disposition =
    diagnosis?.disposition === 'quarantined' || diagnosis?.disposition === 'pending'
      ? diagnosis.disposition
      : state === 'completed'
        ? 'restored'
        : state === 'stopped'
          ? 'pending'
          : state;
  const guidance = currentAdvice(evidence, current, diagnosis);
  const outcomePresentation = await outcomeText(dataRoot, evidence, history, capture?.coverage);
  const workspaceName = resolveWorkspaceName(input);
  return {
    command,
    disposition,
    workspaceId,
    workspaceName,
    attempt,
    state,
    source,
    predecessor,
    ...(current.currentRegistryRevision !== null
      ? { currentRevision: current.currentRegistryRevision }
      : {}),
    outcome:
      outcome.kind === 'completed'
        ? {
            ...outcome,
            interruptedTurnIds: [...outcome.interruptedTurnIds],
          }
        : outcome.kind === 'abandoned'
          ? outcome
          : {
              kind: outcome.kind,
              reason: guidance.nextStep.summary,
              hasCandidateStage: outcome.hasCandidateStage,
              hasPredecessorStage: outcome.hasPredecessorStage,
            },
    currentState: {
      ...current,
      legalHoldRecordIds:
        current.legalHoldRecordIds === 'unknown' ? 'unknown' : [...current.legalHoldRecordIds],
      pendingVaultConfirmations: [...current.pendingVaultConfirmations],
      leftoverRestoreSlots: [...current.leftoverRestoreSlots],
      unreadableState: [...current.unreadableState],
    },
    ...(capture ? { capture } : {}),
    ...(diagnosis?.reason
      ? {
          reason:
            'needsNewReview' in outcome && outcome.needsNewReview.required
              ? guidance.nextStep.summary
              : diagnosis.reason,
        }
      : {}),
    ...guidance,
    presentation: {
      header: `${workspaceName} · ${source.capturedAt ? `copy from ${timestamp(source.capturedAt)}` : 'copy date not known'}`,
      state: stateText(workspaceName, evidence, current),
      ...outcomePresentation,
      nextStep: guidance.nextStep.summary,
    },
  };
}

// The acting request is independent of the original admission. Only the exact ports may write.
export function recover(
  dataRoot: string,
  input: RestoreWrite & {
    command: 'finish' | 'abandon';
    selection: WorkspaceRestoreAttemptSelection;
  }
): Promise<WorkspaceRestoreResult> {
  return authorized(input, async () => {
    const {
      command,
      selection: { restoreOriginalKey, w7Revision },
      ...request
    } = input;
    const execute =
      command === 'finish' ? finishWorkspaceRestoreAttempt : abandonWorkspaceRestoreAttempt;
    const { attempt, report } = await execute(dataRoot, {
      ...request,
      restoreOriginalKey,
      w7Revision,
    });
    return renderResult(dataRoot, input, command, attempt, report.capture);
  });
}
