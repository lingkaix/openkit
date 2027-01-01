import { Button, InlineAlert, RadioGroup, TextField } from '../../primitives';
import { type PermissionChoice, permissionProposal, type useGoalChanges } from './data';
import {
  activeCoordinatorPermission,
  COORDINATOR_PERMISSION_ACTIONS,
  cardTitle,
  formatGoalTimestamp,
  type GoalAgentChoice,
  type GoalCard,
  type GoalPermissionAction,
  type GoalRecord,
  parseOptionalFutureTimestamp,
  summarizeCoordinatorPermission,
} from './goal-authority';

/** Plain-English explanation of what a permission allows and what still needs a person. */
function PermissionPlainSummary({
  rootCardId,
  agentIds,
  actions,
  resources,
  notAfter,
  cards,
  agents,
  boardChangesMode,
  heading,
}: {
  readonly rootCardId: string | null;
  readonly agentIds: readonly string[];
  readonly actions: readonly string[];
  readonly resources?: readonly NonNullable<
    GoalRecord['intentHistory'][number]['delegation']
  >['scope']['resources'][number][];
  readonly notAfter?: string | null;
  readonly cards: readonly GoalCard[];
  readonly agents: readonly GoalAgentChoice[];
  readonly boardChangesMode?: GoalRecord['settings']['approvalPolicy']['boardChanges'];
  readonly heading?: string;
}) {
  const summary = summarizeCoordinatorPermission({
    rootCardId,
    agentIds,
    actions,
    resources,
    notAfter,
    cards,
    agents,
    boardChangesMode,
  });

  return (
    <div className="space-y-2 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted">
      {heading ? <p className="font-bold text-fg-strong">{heading}</p> : null}
      <p className="text-fg-strong">
        {summary.scopeText}
        {summary.scopeCardId ? (
          <span className="ml-1.5 font-mono text-[11px] text-fg-muted">
            ({summary.scopeCardId})
          </span>
        ) : null}
      </p>
      {summary.workers.length > 0 ? (
        <div>
          <p className="font-bold text-fg-strong">Allowed Workers</p>
          <ul className="list-disc pl-5">
            {summary.workers.map((worker) => (
              <li key={worker.id}>
                <span>{worker.label}</span>
                {worker.label !== worker.id ? (
                  <span className="ml-1.5 font-mono text-[11px] text-fg-muted">({worker.id})</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {summary.allowedBySelf.length > 0 ? (
        <div>
          <p className="font-bold text-fg-strong">What the Coordinator may do on its own</p>
          <ul className="list-disc pl-5">
            {summary.allowedBySelf.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {summary.resources.length > 0 ? (
        <p>
          <span className="font-bold text-fg-strong">Applies to: </span>
          {summary.resources.join(', ')}.
        </p>
      ) : null}
      {summary.notAfterText ? (
        <p>
          <span className="font-bold text-fg-strong">Valid until: </span>
          {summary.notAfterText}
        </p>
      ) : null}
      <div>
        <p className="font-bold text-fg-strong">What still needs a person</p>
        <ul className="list-disc pl-5">
          {summary.stillNeedsPerson.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** Shared explicit Worker + action selector (nothing preselected on fresh grant). */
function PermissionGrantControls({
  agents,
  agentsLoading,
  agentsError,
  onRetryAgents,
  selectedAgents,
  onToggleAgent,
  selectedActions,
  onToggleAction,
  notAfterRaw,
  onNotAfterChange,
  notAfterError,
  disabled,
}: {
  readonly agents: readonly GoalAgentChoice[];
  readonly agentsLoading: boolean;
  readonly agentsError: boolean;
  readonly onRetryAgents?: () => void;
  readonly selectedAgents: readonly string[];
  readonly onToggleAgent: (id: string) => void;
  readonly selectedActions: readonly GoalPermissionAction[];
  readonly onToggleAction: (action: GoalPermissionAction) => void;
  readonly notAfterRaw: string;
  readonly onNotAfterChange: (value: string) => void;
  readonly notAfterError: string | null;
  readonly disabled: boolean;
}) {
  return (
    <div className="space-y-3">
      <fieldset className="space-y-1.5">
        <legend className="text-sm font-bold text-fg-strong">Workers allowed to run</legend>
        {agentsLoading ? (
          <p className="text-xs text-fg-muted">Loading available Workers…</p>
        ) : agentsError ? (
          <InlineAlert
            variant="notice"
            message="Couldn't load the Workspace's Workers."
            onRetry={onRetryAgents}
          />
        ) : agents.length === 0 ? (
          <InlineAlert
            variant="notice"
            message="No enabled Worker is available in this Workspace yet."
          />
        ) : (
          <div className="space-y-1.5">
            {agents.map((agent) => {
              const checked = selectedAgents.includes(agent.id);
              const showId = agent.name.trim() !== '' && agent.name.trim() !== agent.id;
              return (
                <label key={agent.id} className="flex items-start gap-2 text-sm text-fg">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    onChange={() => onToggleAgent(agent.id)}
                  />
                  <span>
                    <span>{showId ? agent.name : agent.id}</span>
                    {showId ? (
                      <span className="ml-1.5 font-mono text-xs text-fg-muted">({agent.id})</span>
                    ) : null}
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </fieldset>

      <fieldset className="space-y-1.5">
        <legend className="text-sm font-bold text-fg-strong">
          Actions the Coordinator may take on its own
        </legend>
        <div className="space-y-1.5">
          {COORDINATOR_PERMISSION_ACTIONS.map((option) => {
            const checked = selectedActions.includes(option.action);
            return (
              <label key={option.action} className="flex items-start gap-2 text-sm text-fg">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={() => onToggleAction(option.action)}
                />
                <span className="flex flex-col">
                  <span>{option.label}</span>
                  <span className="text-xs text-fg-muted">{option.detail}</span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>

      <TextField
        label="End time (optional, ISO date and time)"
        description="Leave blank for no end time. Example: 2026-12-31T23:59:00Z"
        value={notAfterRaw}
        onChange={onNotAfterChange}
        isInvalid={notAfterError !== null}
        isDisabled={disabled}
      />
      {notAfterError ? <InlineAlert variant="notice" message={notAfterError} /> : null}
    </div>
  );
}

const emptyChoice: PermissionChoice = { selectedAgents: [], selectedActions: [], notAfterRaw: '' };
function toggle<T>(items: readonly T[], item: T) {
  return items.includes(item) ? items.filter((value) => value !== item) : [...items, item];
}

/**
 * Explicit opt-in Coordinator permission picker for Goal creation (NewGoalDialog and empty GoalScreen).
 * Nothing is preselected by default; without permission the person is told no work starts yet.
 */
export function GoalCreatePermissionPicker({
  value,
  agents,
  agentsLoading,
  agentsError,
  onRetryAgents,
  disabled,
  onChange,
}: {
  readonly agents: readonly GoalAgentChoice[];
  readonly agentsLoading: boolean;
  readonly agentsError: boolean;
  readonly onRetryAgents?: () => void;
  readonly disabled: boolean;
  readonly value?: PermissionChoice;
  readonly onChange: (choice: PermissionChoice | undefined) => void;
}) {
  const { selectedAgents, selectedActions, notAfterRaw } = value ?? emptyChoice;
  const timeCheck = parseOptionalFutureTimestamp(notAfterRaw);
  return (
    <section
      aria-label="Coordinator permission"
      className="space-y-3 rounded-ok border border-separator bg-sunken/30 p-3"
    >
      <label className="flex items-start gap-2 text-sm font-bold text-fg-strong">
        <input
          type="checkbox"
          checked={!!value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked ? emptyChoice : undefined)}
        />
        <span>Give the Coordinator permission to start Workers now</span>
      </label>

      {!value ? (
        <p className="text-xs text-fg-muted">
          Without permission, no Worker work starts yet. You can grant permission on the Goal page
          at any time.
        </p>
      ) : (
        <div className="space-y-3">
          <p className="text-xs text-fg-muted">
            Choose which Workers may run and what the Coordinator may do on its own. Nothing is
            preselected.
          </p>
          <PermissionGrantControls
            agents={agents}
            agentsLoading={agentsLoading}
            agentsError={agentsError}
            onRetryAgents={onRetryAgents}
            selectedAgents={selectedAgents}
            onToggleAgent={(id) =>
              onChange({ ...value, selectedAgents: toggle(selectedAgents, id) })
            }
            selectedActions={selectedActions}
            onToggleAction={(action) =>
              onChange({ ...value, selectedActions: toggle(selectedActions, action) })
            }
            notAfterRaw={notAfterRaw}
            onNotAfterChange={(notAfterRaw) => onChange({ ...value, notAfterRaw })}
            notAfterError={timeCheck.ok ? null : timeCheck.message}
            disabled={disabled}
          />
          {selectedAgents.length > 0 && selectedActions.length > 0 ? (
            <PermissionPlainSummary
              heading="Summary of this permission"
              rootCardId={null}
              agentIds={selectedAgents}
              actions={selectedActions}
              notAfter={timeCheck.ok ? (timeCheck.value ?? null) : null}
              cards={[]}
              agents={agents}
            />
          ) : (
            <p className="text-xs text-notice-fg">
              Select at least one Worker and at least one action to grant permission, or uncheck to
              create the Goal without permission.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * Full Goal-page Coordinator permission section:
 * - Shows exact plain-English state to every reader.
 * - Shows Grant, Change, and one-step Take back controls only to the responsible person on an open Goal.
 * - Detects concurrent intentRevision changes and requires refresh instead of overwriting.
 */
export function GoalPermissionSection({
  goal,
  cards,
  agents,
  agentsLoading,
  agentsError,
  onRetryAgents,
  canManage,
  disabled,
  form,
  onSubmitDelegation,
  onRefresh,
  feedback,
  initialNotice,
  conflictNotice,
  onClearFeedback,
}: {
  readonly goal: GoalRecord;
  readonly cards: readonly GoalCard[];
  readonly agents: readonly GoalAgentChoice[];
  readonly agentsLoading: boolean;
  readonly agentsError: boolean;
  readonly onRetryAgents?: () => void;
  readonly canManage: boolean;
  readonly disabled: boolean;
  readonly form: NonNullable<ReturnType<typeof useGoalChanges>['editor']>;
  readonly onSubmitDelegation: (mode: 'grant' | 'change' | 'withdraw') => void;
  readonly onRefresh: () => void;
  readonly feedback: string | null;
  readonly initialNotice?: string | null;
  readonly conflictNotice: string | null;
  readonly onClearFeedback: () => void;
}) {
  const active = activeCoordinatorPermission(goal);
  const { editor } = form.values;
  const { selectedAgents, selectedActions, notAfterRaw } = editor ?? emptyChoice;
  const scopeKind = editor?.scopeKind ?? '';
  const selectedCardId = editor?.selectedCardId ?? '';
  const eligibleCards = cards.filter(
    (card) => card.archived === null && card.disposition !== 'cut' && card.replacedBy.length === 0
  );
  const stale = form.phase === 'check';
  const knownActionSet = new Set<string>(
    COORDINATOR_PERMISSION_ACTIONS.map((option) => option.action)
  );
  const activeAgentIds = active
    ? active.delegation.scope.subjects
        .filter((subject): subject is { kind: 'agent'; id: string } => subject.kind === 'agent')
        .map((subject) => subject.id)
    : [];
  const activeActions = active ? active.delegation.scope.actions : [];

  // Combine workspace agents with any agent already named in the active permission so narrowing works.
  const selectableAgents: GoalAgentChoice[] = [...agents];
  for (const existingId of activeAgentIds) {
    if (!selectableAgents.some((agent) => agent.id === existingId)) {
      selectableAgents.push({ id: existingId, name: existingId });
    }
  }

  function changeFields() {
    const rootCardId = active?.delegation.source.rootCardId;
    return {
      mode: 'change' as const,
      scopeKind: rootCardId == null ? ('whole' as const) : ('card' as const),
      selectedCardId: rootCardId ?? '',
      selectedAgents: activeAgentIds,
      selectedActions: activeActions.filter((action): action is GoalPermissionAction =>
        knownActionSet.has(action)
      ),
      notAfterRaw: active?.notAfter ?? '',
    };
  }
  function openGrant() {
    onClearFeedback();
    form.edit({ editor: { ...emptyChoice, mode: 'grant', scopeKind: '', selectedCardId: '' } });
  }
  function openChange() {
    if (!active) return;
    onClearFeedback();
    form.edit({ editor: changeFields() });
  }
  function reviewCurrentState() {
    onClearFeedback();
    onRefresh();
    if (!form.differs) return;
    if (editor?.mode === 'change' && active) form.takeCurrent({ editor: changeFields() });
    else form.continueFromCurrent();
  }
  const timeCheck = parseOptionalFutureTimestamp(notAfterRaw);
  const chosenRootCardId = scopeKind === 'whole' ? null : selectedCardId || undefined;
  const draftProposal = editor && permissionProposal(goal, editor);
  return (
    <section
      aria-label="Coordinator permission"
      className="space-y-3 rounded-ok border border-border p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2>Coordinator permission</h2>
        {canManage && !editor ? (
          <div className="flex flex-wrap gap-2">
            {active && !active.expired ? (
              <>
                <Button variant="secondary" isDisabled={disabled} onPress={openChange}>
                  Change permission
                </Button>
                <Button
                  variant="negative"
                  fillStyle="outline"
                  isDisabled={disabled}
                  onPress={() => {
                    onClearFeedback();
                    onSubmitDelegation('withdraw');
                  }}
                >
                  Take back permission
                </Button>
              </>
            ) : (
              <>
                <Button variant="primary" isDisabled={disabled} onPress={openGrant}>
                  Grant permission
                </Button>
                {active?.expired ? (
                  <Button
                    variant="secondary"
                    isDisabled={disabled}
                    onPress={() => {
                      onClearFeedback();
                      onSubmitDelegation('withdraw');
                    }}
                  >
                    Take back permission
                  </Button>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </div>

      {feedback ? <InlineAlert variant="positive" message={feedback} /> : null}
      {initialNotice ? <InlineAlert variant="notice" message={initialNotice} /> : null}
      {conflictNotice ? (
        <InlineAlert variant="notice" message={conflictNotice} onRetry={onRefresh} />
      ) : null}

      {!active ? (
        <p className="text-sm text-fg-muted">
          No active permission. No Worker work starts yet until the responsible person grants
          permission.
        </p>
      ) : active.expired ? (
        <div className="space-y-2">
          <InlineAlert
            variant="notice"
            message={`Permission expired on ${formatGoalTimestamp(active.notAfter!)}. No new Worker work can start until permission is granted again.`}
          />
          <PermissionPlainSummary
            heading="Expired permission"
            rootCardId={active.delegation.source.rootCardId}
            agentIds={activeAgentIds}
            actions={activeActions}
            resources={active.delegation.scope.resources}
            notAfter={active.notAfter}
            cards={cards}
            agents={selectableAgents}
            boardChangesMode={goal.settings.approvalPolicy.boardChanges}
          />
        </div>
      ) : (
        <PermissionPlainSummary
          heading="Current permission"
          rootCardId={active.delegation.source.rootCardId}
          agentIds={activeAgentIds}
          actions={activeActions}
          resources={active.delegation.scope.resources}
          notAfter={active.notAfter}
          cards={cards}
          agents={selectableAgents}
          boardChangesMode={goal.settings.approvalPolicy.boardChanges}
        />
      )}

      {!canManage ? (
        <p className="text-xs text-fg-muted">
          Only the person responsible for this Goal can grant, change, or take back Coordinator
          permission.
        </p>
      ) : null}

      {canManage && editor ? (
        <div className="space-y-4 border-t border-separator pt-3">
          <h3>
            {editor.mode === 'grant'
              ? 'Grant Coordinator permission'
              : 'Change Coordinator permission'}
          </h3>
          {stale ? (
            <InlineAlert
              variant="notice"
              message="This Goal changed while you were editing permission. Review the current state before saving."
              action={
                <Button variant="secondary" size="sm" onPress={reviewCurrentState}>
                  Review current state
                </Button>
              }
            />
          ) : null}

          <RadioGroup
            label="Where the Coordinator may act"
            value={scopeKind}
            onChange={(value) => {
              form.edit({
                editor: {
                  ...editor,
                  scopeKind: value as 'whole' | 'card',
                  selectedCardId: value === 'whole' ? '' : selectedCardId,
                },
              });
            }}
            isDisabled={disabled || stale}
            items={[
              { id: 'whole', label: 'Whole Goal' },
              { id: 'card', label: 'One card and all cards below it' },
            ]}
          />

          {scopeKind === 'card' ? (
            eligibleCards.length === 0 ? (
              <InlineAlert
                variant="notice"
                message="Add an active card to the board first, or choose Whole Goal."
              />
            ) : (
              <label className="block space-y-1 text-sm">
                <span className="font-bold text-fg-strong">
                  Card to cover (and all cards below it)
                </span>
                <select
                  className="block w-full rounded-ok border border-border bg-field px-2 py-1.5"
                  value={selectedCardId}
                  disabled={disabled || stale}
                  onChange={(event) =>
                    form.edit({ editor: { ...editor, selectedCardId: event.target.value } })
                  }
                >
                  <option value="">Choose a card…</option>
                  {eligibleCards.map((card) => (
                    <option key={card.cardId} value={card.cardId}>
                      {cardTitle(card)} ({card.cardId})
                    </option>
                  ))}
                </select>
              </label>
            )
          ) : null}

          <PermissionGrantControls
            agents={selectableAgents}
            agentsLoading={agentsLoading}
            agentsError={agentsError}
            onRetryAgents={onRetryAgents}
            selectedAgents={selectedAgents}
            onToggleAgent={(id) =>
              form.edit({ editor: { ...editor, selectedAgents: toggle(selectedAgents, id) } })
            }
            selectedActions={selectedActions}
            onToggleAction={(action) =>
              form.edit({ editor: { ...editor, selectedActions: toggle(selectedActions, action) } })
            }
            notAfterRaw={notAfterRaw}
            onNotAfterChange={(notAfterRaw) => form.edit({ editor: { ...editor, notAfterRaw } })}
            notAfterError={timeCheck.ok ? null : timeCheck.message}
            disabled={disabled || stale}
          />

          {chosenRootCardId !== undefined &&
          selectedAgents.length > 0 &&
          selectedActions.length > 0 ? (
            <PermissionPlainSummary
              heading="Summary before saving"
              rootCardId={chosenRootCardId}
              agentIds={selectedAgents}
              actions={selectedActions}
              notAfter={timeCheck.ok ? (timeCheck.value ?? null) : null}
              cards={cards}
              agents={selectableAgents}
              boardChangesMode={goal.settings.approvalPolicy.boardChanges}
            />
          ) : null}

          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              isDisabled={disabled || !form.send || !draftProposal}
              onPress={() => onSubmitDelegation(editor.mode)}
            >
              Save permission
            </Button>
            <Button variant="secondary" isDisabled={disabled} onPress={form.discard}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
