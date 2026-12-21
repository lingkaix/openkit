import { type AuditEvent, allocateEntityId } from '@openkit/protocol';
import {
  type CreateAutomationRequest,
  CreateAutomationRequestSchema,
  type UpdateAutomationRequest,
  UpdateAutomationRequestSchema,
} from '@openkit/protocol/retained';
import type { Actor } from '../auth/identity.js';
import type {
  ControlAutomationScanner,
  ControlAutomationScannerResult,
} from '../storage/automation-scanner-codecs.js';
import {
  type AutomationDefinitionMutation,
  AutomationMutationError,
  AutomationRecordNotFoundError,
} from '../storage/control-store-admission-codecs.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import { ControlStoreWorkerError } from '../storage/lifecycle-commit-p03.js';
import type { RecurringOccurrence } from '../storage/recurring-records.js';
import { enterWorkspaceMutationGate } from '../storage/server-owner-bindings.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';

export { AutomationMutationError, AutomationRecordNotFoundError };

/** A fenced schedule read cannot run until capture releases the Workspace. */
export class AutomationScheduleUnavailableError extends Error {
  constructor() {
    super('Workspace schedules are temporarily unavailable.');
    this.name = 'AutomationScheduleUnavailableError';
  }
}

type Auth = {
  readonly actor: Actor;
  readonly authentication: AuditEvent['authentication'];
  readonly revalidate?: () => Promise<void>;
};

/** The registry selects the owner. Only the selected Workspace reads or writes a schedule. */
export class AutomationStore {
  // A hint selects a database only. Every hit re-reads membership-independent lineage there.
  private readonly homes = new Map<string, string>();
  private readonly cursors = new Map<
    string,
    { generation: number; after: { at: number; id: string } }
  >();
  private readonly wakes = new Map<string, { generation: number; at: number | null }>();
  constructor(
    public readonly coreDb: CoreDb,
    private readonly now: () => string = () => new Date().toISOString()
  ) {}

  private active() {
    return this.coreDb.db.query.workspaceRegistry
      .findMany({
        columns: { workspaceId: true, activeDbGeneration: true },
        where: (w, { and, eq }) => and(eq(w.status, 'active'), eq(w.lifecycleState, 'active')),
      })
      .sync()
      .map(({ workspaceId, activeDbGeneration: generation }) => ({ workspaceId, generation }));
  }
  private async request<K extends ControlAutomationScannerResult['kind']>(
    workspaceId: string,
    command: ControlAutomationScanner,
    kind: K,
    revalidate?: () => Promise<void>
  ): Promise<Extract<ControlAutomationScannerResult, { kind: K }>> {
    const { dataRoot } = this.coreDb;
    const client = getControlStoreWorkerClient();
    const release = enterWorkspaceMutationGate(client, dataRoot, workspaceId);
    if (!release) {
      // Final lease check. The fence stays closed, so this read never opens the Workspace.
      // Lineage and mutations keep their existing refusal.
      if (command.action === 'list' || command.action === 'history')
        throw new AutomationScheduleUnavailableError();
      throw new AutomationMutationError('Workspace mutations are fenced.');
    }
    try {
      const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
      const database = `workspace:${scope.path}`;
      await client.open({
        database,
        path: scope.path,
        dataRoot,
        create: false,
        initialize: 'workspace',
        productOwner: scope.owner,
        contentMount: scope.contentMount,
      });
      await revalidate?.();
      const result = await client.automationScanner(
        database,
        command.action === 'definition' ? { ...command, timestamp: this.now() } : command
      );
      if (result.kind === 'conflict') throw new AutomationMutationError(result.message);
      if (result.kind === 'missing') throw new AutomationRecordNotFoundError(result.message);
      if (result.kind !== kind) throw new Error('Unexpected Workspace schedule result.');
      if (result.kind === 'schedule' && result.record)
        this.homes.set(result.record.id, workspaceId);
      if (result.kind === 'list')
        for (const item of result.items) this.homes.set(item.id, workspaceId);
      if (result.kind === 'scan')
        for (const r of result.occurrences) this.homes.set(r.scheduleId, workspaceId);
      return result as Extract<ControlAutomationScannerResult, { kind: K }>;
    } finally {
      if (['definition', 'event', 'scan', 'outcome'].includes(command.action))
        this.wakes.delete(workspaceId);
      release();
    }
  }

  async getAutomationLineage(id: string) {
    const hint = this.homes.get(id);
    let skipped = false;
    const lookup = async (workspaceId: string) => {
      try {
        const { ownerUserId } = await this.request(
          workspaceId,
          { action: 'lineage', id },
          'lineage'
        );
        return ownerUserId ? { workspaceId, ownerUserId } : null;
      } catch {
        skipped = true;
        return null;
      }
    };
    if (hint) {
      const found = await lookup(hint);
      if (found) return found;
      this.homes.delete(id);
    }
    let lineage = null;
    for (const { workspaceId } of this.active()) {
      if (workspaceId === hint) continue;
      const found = await lookup(workspaceId);
      if (!found) continue;
      if (lineage) return null;
      lineage = found;
    }
    if (lineage) this.homes.set(id, lineage.workspaceId);
    else if (skipped) throw new ControlStoreWorkerError('busy', 'not-committed');
    return lineage;
  }
  private async owner(id: string) {
    const lineage = await this.getAutomationLineage(id);
    if (!lineage) throw new AutomationRecordNotFoundError(`Automation not found: ${id}`);
    return lineage.workspaceId;
  }
  /** Refuses a held capture before any Workspace metadata read. Does not take the lease. */
  refuseFencedScheduleRead(workspaceIds: readonly string[]): void {
    const client = getControlStoreWorkerClient();
    if (
      workspaceIds.some((workspaceId) =>
        client.isWorkspaceMutationClosed(this.coreDb.dataRoot, workspaceId)
      )
    )
      throw new AutomationScheduleUnavailableError();
  }
  async listAuthorizedAutomations(workspaceIds: readonly string[]) {
    const ids = new Set(workspaceIds);
    const result = [];
    for (const { workspaceId } of this.active())
      if (ids.has(workspaceId))
        result.push(...(await this.request(workspaceId, { action: 'list' }, 'list')).items);
    return result.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  async getAutomation(id: string, workspaceId?: string) {
    const { record } = await this.request(
      workspaceId ?? (await this.owner(id)),
      { action: 'get', id },
      'schedule'
    );
    if (!record) throw new AutomationRecordNotFoundError(`Automation not found: ${id}`);
    return record;
  }
  private async publish(
    userId: string,
    workspaceId: string,
    mutation: AutomationDefinitionMutation,
    auth?: Auth
  ) {
    return (
      await this.request(
        workspaceId,
        {
          action: 'definition',
          timestamp: this.now(),
          userId,
          mutation,
          ...(auth ? { actor: auth.actor, authentication: auth.authentication } : {}),
        },
        'schedule',
        auth?.revalidate
      )
    ).record;
  }
  async createAutomation(userId: string, value: CreateAutomationRequest, auth?: Auth) {
    const input = CreateAutomationRequestSchema.strict().parse(value);
    return (await this.publish(
      userId,
      input.workspaceId,
      { action: 'create', id: allocateEntityId('auto'), input },
      auth
    ))!;
  }
  async updateAutomation(userId: string, id: string, value: UpdateAutomationRequest, auth?: Auth) {
    return (await this.publish(
      userId,
      await this.owner(id),
      { action: 'update', id, input: UpdateAutomationRequestSchema.strict().parse(value) },
      auth
    ))!;
  }
  async deleteAutomation(userId: string, id: string, auth?: Auth) {
    await this.publish(userId, await this.owner(id), { action: 'delete', id }, auth);
  }
  async listHistory(id: string, limit = 50, before?: string, workspaceId?: string) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 128)
      throw new AutomationMutationError('History limit must be between 1 and 128.');
    const { items, nextBefore } = await this.request(
      workspaceId ?? (await this.owner(id)),
      { action: 'history', id, limit, before },
      'history'
    );
    return { items, nextBefore };
  }
  async collectScanCandidates(timestamp: string, onError?: (error: unknown) => void) {
    const candidates: RecurringOccurrence[] = [];
    const active = this.active();
    const ids = new Set(active.map((w) => w.workspaceId));
    for (const [id, home] of this.homes) if (!ids.has(home)) this.homes.delete(id);
    for (const id of this.cursors.keys()) if (!ids.has(id)) this.cursors.delete(id);
    for (const id of this.wakes.keys()) if (!ids.has(id)) this.wakes.delete(id);
    for (const { workspaceId, generation } of active) {
      if (!generation) continue;
      try {
        let wake = this.wakes.get(workspaceId);
        if (wake?.generation !== generation) {
          const current = { generation, at: 0 as number | null };
          this.wakes.set(workspaceId, current);
          current.at = (await this.request(workspaceId, { action: 'wake' }, 'wake')).at;
          wake = current;
        }
        if (wake.at === null || wake.at > Date.parse(timestamp)) continue;
        const cursor = this.cursors.get(workspaceId);
        const { occurrences, next } = await this.request(
          workspaceId,
          {
            action: 'scan',
            timestamp,
            ...(cursor?.generation === generation ? { after: cursor.after } : {}),
          },
          'scan'
        );
        if (next) this.cursors.set(workspaceId, { generation, after: next });
        else this.cursors.delete(workspaceId);
        candidates.push(...occurrences);
      } catch (error) {
        this.wakes.delete(workspaceId);
        if (!onError) throw error;
        onError(error);
      }
    }
    return candidates;
  }
  async occurrence(
    workspaceId: string,
    key: { queueEntryId: string } | { scheduleId: string; eventKey: string }
  ) {
    return (
      await this.request(
        workspaceId,
        'queueEntryId' in key ? { action: 'find', ...key } : { action: 'duplicate', ...key },
        'occurrence'
      )
    ).record;
  }
  async event(
    workspaceId: string,
    input: Omit<Extract<ControlAutomationScanner, { action: 'event' }>, 'timestamp' | 'action'>
  ) {
    return (
      await this.request(
        workspaceId,
        { ...input, action: 'event', timestamp: this.now() },
        'occurrence'
      )
    ).record!;
  }
  async settle(r: RecurringOccurrence, outcome: NonNullable<RecurringOccurrence['outcome']>) {
    return (
      await this.request(
        r.workspaceId,
        { action: 'outcome', queueEntryId: r.queueEntryId, outcome },
        'occurrence'
      )
    ).record!;
  }
}
