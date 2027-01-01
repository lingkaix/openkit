import type { QueryClient } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { type Ref, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm, readProjection } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { DraftConflictNotice } from '../../app/DraftConflictNotice';
import { changeKey, currentList, held, missingItem, useSentChanges } from '../../app/sent-change';
import {
  ActionButton,
  Button,
  Card,
  Dialog,
  DialogFooter,
  EmptyState,
  Eyebrow,
  InlineAlert,
  Modal,
  Page,
  PageHeader,
  Picker,
  Skeleton,
  StatusLight,
  TextAreaField,
  TextField,
} from '../../primitives';
import {
  threadPath,
  useCurrentWorkspaceId,
  useThreads,
  useWorkspaceAcceptsChanges,
  useWorkspaces,
} from '../chat/data';
import { cancelScheduledWork, scheduledState } from '../operations/data';
import { compareFields, useRecipient } from '../settings/setting-forms';
import {
  type Automation,
  automationError,
  automationKeys,
  type HistoryItem,
  useAutomationHistory,
  useAutomations,
} from './data';

type Fields = {
  name: string;
  prompt: string;
  threadId: string;
  interval: string;
  cadence: 'fixed' | 'monthly';
  monthlyDay: string;
  monthlyTime: string;
  agentId: string;
  profileId: string;
  modelId: string;
};
const emptyFields: Fields = {
  name: '',
  prompt: '',
  threadId: '',
  interval: '60',
  cadence: 'fixed',
  monthlyDay: '1',
  monthlyTime: '00:00:00',
  agentId: '',
  profileId: '',
  modelId: '',
};

type Schedule = Pick<Automation, 'workspaceId' | 'id'>;
const labels = {
  name: 'Name',
  prompt: 'Worker input',
  threadId: 'Target Thread',
  interval: 'Interval',
  cadence: 'Cadence',
  monthlyDay: 'Day',
  monthlyTime: 'UTC time',
  agentId: 'Agent',
  profileId: 'Profile',
  modelId: 'Model',
};
const dependsOn = {
  monthlyDay: ['cadence'],
  monthlyTime: ['cadence'],
  interval: ['cadence'],
} as const;
const home = (w: string) => changeKey('automations', w);
const list = (cache: QueryClient, workspaceId: string) =>
  readProjection(cache, automationKeys.list(workspaceId));
const newSchedule = (w: string) => ['new-automation', w];
const createAutomation = defineForm<string, Fields, null>()({
  id: 'automation.create',
  creates: true,
  operation: 'automation.create',
  labels,
  dependsOn,
  words: 'the automation was created',
  identity: newSchedule,
  things: (w) => [newSchedule(w)],
  home,
  input: (workspaceId, v) => ({ workspaceId, ...authoredFields(v) }),
  refresh: list,
});
const schedule = (s: Schedule) => ['automation', s.workspaceId, s.id];
const scheduleAction = {
  identity: schedule,
  home: (s: Schedule) => home(s.workspaceId),
  reference: (s: Schedule) => s.id,
  things: (s: Schedule) => [schedule(s)],
  refresh: (cache: QueryClient, s: Schedule) => {
    void cache.invalidateQueries({ queryKey: automationKeys.history(s.workspaceId, s.id) });
    return list(cache, s.workspaceId);
  },
};
// A reply can precede the next list read. Apply it only to a still visible row,
// without reversing a newer revision, a removal or a loss of access.
const updateSchedule = {
  ...scheduleAction,
  observes: schedule,
  install(cache: QueryClient, target: Schedule, result: Automation) {
    if (result.id !== target.id || result.workspaceId !== target.workspaceId) return;
    const queryKey = automationKeys.list(target.workspaceId);
    const list = cache.getQueryState<Automation[]>(queryKey);
    if (list?.status !== 'success') return;
    const row = list.data?.find((item) => item.id === result.id);
    if (
      !row ||
      row.status === 'deleted' ||
      row.revision >= result.revision ||
      (row.detailsHidden && !result.detailsHidden)
    )
      return;
    void cache.cancelQueries({ queryKey, exact: true }, { revert: false });
    cache.setQueryData<Automation[]>(queryKey, (rows) =>
      rows?.map((item) => (item.id === result.id ? result : item))
    );
  },
};
const editAutomation = defineForm<Schedule & { hidden: boolean }, Fields, number>()({
  ...updateSchedule,
  id: 'automation.edit',
  operation: 'automation.update',
  labels,
  dependsOn,
  overwrites: true,
  words: (s) => `automation ${s.id} was updated`,
  input: ({ id, hidden }, v, base) => ({
    automationId: id,
    expectedRevision: base.revision,
    ...(hidden
      ? cadenceInput(v)
      : {
          ...authoredFields(v),
          agentId: v.agentId.trim() || null,
          profileId: v.profileId.trim() || null,
          modelId: v.modelId.trim() || null,
        }),
  }),
});
const resumeAutomation = defineForm<Schedule, { scheduledAt: string }, number>()({
  ...updateSchedule,
  id: 'automation.resume',
  operation: 'automation.update',
  labels: { scheduledAt: 'Next nominal instant' },
  words: (s) => `automation ${s.id} was resumed`,
  input: ({ id }, { scheduledAt }, base) => ({
    automationId: id,
    expectedRevision: base.revision,
    status: 'active',
    scheduledAt,
  }),
});
const stopAction = { ...scheduleAction, labels: {}, alsoBlocks: scheduleAction.things };
const pauseAutomation = defineForm<Schedule, Record<string, never>, number>()({
  ...stopAction,
  ...updateSchedule,
  id: 'automation.pause',
  operation: 'automation.update',
  things: (s) => [['pause', ...schedule(s)]],
  words: (s) => `automation ${s.id} was paused`,
  input: ({ id }, _, base) => ({
    automationId: id,
    expectedRevision: base.revision,
    status: 'paused',
  }),
});
const deleteAutomation = defineForm<Schedule, Record<string, never>, null>()({
  ...stopAction,
  id: 'automation.delete',
  operation: 'automation.delete',
  things: (s) => [['delete', ...schedule(s)]],
  words: (s) => `automation ${s.id} was deleted`,
  input: ({ id }) => ({ automationId: id }),
});

/** Live admitted recurrence controls, isolated by the current Workspace. */
export function AutomationsScreen() {
  const workspaces = useWorkspaces();
  const workspaceId = useCurrentWorkspaceId();
  return workspaceId ? (
    <WorkspaceAutomations key={workspaceId} workspaceId={workspaceId} />
  ) : (
    <Page>
      <PageHeader title="Automations" />
      {workspaces.isError ? (
        <InlineAlert
          message={automationError(workspaces.error)}
          onRetry={() => void workspaces.refetch()}
        />
      ) : workspaces.isPending ? (
        <Skeleton lines={4} />
      ) : (
        <EmptyState title="Choose an authorized Workspace" />
      )}
    </Page>
  );
}

/** A Workspace switch replaces the view, including the history observers. */
function WorkspaceAutomations({ workspaceId }: { workspaceId: string }) {
  const acceptsChanges = useWorkspaceAcceptsChanges(workspaceId);
  const listed = useAutomations(workspaceId);
  const rows = listed.kind === 'observed' ? listed.data : undefined;
  const listError =
    listed.kind === 'observed'
      ? listed.refreshError
      : listed.kind === 'loading'
        ? null
        : listed.error;
  const current = listed.kind === 'observed' && !listed.retained;
  const threads = useThreads(workspaceId);
  const connection = useConnection();
  const [message, setMessage] = useState('');
  const targets = (threads.data ?? []).filter(
    (thread) => thread.status === 'active' && thread.entryPath === 'conversation'
  );
  const cache = useQueryClient();
  const changes = useSentChanges(useCoreClient());
  const create = changes.forms.bind(
    createAutomation,
    workspaceId,
    { revision: null, values: emptyFields },
    cache
  );
  const { values: fields, edit: setFields } = create;
  const recipient = useRecipient(workspaceId);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const creating = create.state?.phase === 'sending';
  const createdHeading = useRef<HTMLHeadingElement>(null);
  const createdVisible = createdId && rows?.some((r) => r.id === createdId);
  useLayoutEffect(() => {
    if (createdVisible) {
      createdHeading.current?.focus();
      setCreatedId(null);
    }
  }, [createdVisible]);
  const blocked =
    !acceptsChanges || create.locked || connection.failed || connection.checking || !current;
  const refresh = async () => {
    const result = await listed.refetch();
    await threads.refetch();
    if (!result.error) {
      setMessage('Definitions refreshed. Inspect history before another action.');
    }
  };
  return (
    <Page className="max-w-none lg:flex-row lg:items-start">
      <div className="flex min-w-0 flex-1 flex-col gap-5">
        <PageHeader
          title="Automations"
          subtitle="Fixed intervals and monthly UTC schedules in this Workspace. Starting, waiting in the queue and running are shown separately."
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="secondary"
            isDisabled={listed.isFetching || creating}
            onPress={() => void refresh()}
          >
            Refresh automations
          </Button>
          {listed.isFetching && listed.kind !== 'loading' ? (
            <p role="status" className="text-sm text-fg-muted">
              Refreshing definitions…
            </p>
          ) : null}
        </div>
        {connection.failed ? (
          <InlineAlert message="Couldn't reach NanoCore. Changes are disabled until the connection returns." />
        ) : null}
        {listError ? <InlineAlert message={automationError(listError)} /> : null}
        {listed.kind === 'loading' ? (
          <Skeleton lines={4} />
        ) : !rows ? null : rows.length === 0 ? (
          <EmptyState
            icon="automations"
            title="No automations"
            hint={
              acceptsChanges
                ? 'Create a paused schedule for an existing Thread.'
                : 'This Workspace is archived, read only.'
            }
          />
        ) : (
          rows.map((record) => (
            <AutomationRow
              key={record.id}
              record={record}
              headingRef={record.id === createdId ? createdHeading : null}
              disconnected={connection.failed || connection.checking}
              readOnly={!acceptsChanges}
              targets={targets.map((t) => ({ id: t.id, label: t.name || t.preview }))}
            />
          ))
        )}
        {message ? (
          <p role="status" className="text-sm text-fg-muted">
            {message}
          </p>
        ) : null}
        {changes
          .read()
          .filter(
            (s) =>
              s.home === home(workspaceId) ||
              (s.home === changeKey('scheduler', workspaceId) && s.phase === 'confirmed')
          )
          .map((state) => (
            <ChangeStatus
              key={state.requestId}
              state={state}
              changes={changes}
              refresh={listed.refetch}
              refused={
                <InlineAlert
                  message={
                    state.status === 409
                      ? 'The automation changed or the requested transition is unavailable. Refresh before continuing.'
                      : state.status === 403 || state.status === 401
                        ? 'Access denied.'
                        : 'The change was refused. Check the input and refresh before continuing.'
                  }
                />
              }
              current={
                state.looked &&
                current &&
                (state.reference && !rows?.some((r) => r.id === state.reference)
                  ? missingItem
                  : currentList)
              }
            />
          ))}
      </div>
      {acceptsChanges && current ? (
        <aside data-held={held(create.state)} className="w-full shrink-0 lg:max-w-sm">
          <Card className="flex flex-col gap-3.5">
            <Eyebrow>New automation</Eyebrow>
            <p className="text-sm text-fg-muted">
              Starts paused. Resume with an explicit UTC instant after you inspect the saved
              definition.
            </p>
            {threads.isPending ? (
              <Skeleton lines={2} />
            ) : threads.isError ? (
              <InlineAlert
                message="Couldn't load target Threads."
                onRetry={() => void threads.refetch()}
              />
            ) : targets.length === 0 ? (
              <p className="text-sm text-fg-muted">
                Create a conversation Thread before adding an automation.
              </p>
            ) : null}
            <DefinitionFields
              fields={fields}
              setFields={setFields}
              targets={targets.map((t) => ({ id: t.id, label: t.name || t.preview }))}
              disabled={blocked || !threads.isSuccess}
            />
            <Button
              className="self-start"
              isDisabled={
                blocked ||
                !create.send ||
                !threads.isSuccess ||
                !validFields(fields) ||
                !targets.some((t) => t.id === fields.threadId)
              }
              onPress={() => {
                if (blocked || !threads.isSuccess || !validFields(fields)) return;
                setMessage('');
                void create.send?.(undefined, {
                  signal: recipient(),
                  confirmed: (result) => setCreatedId(result.id),
                });
              }}
            >
              {creating ? 'Creating…' : 'Create paused automation'}
            </Button>
            {create.state?.phase === 'confirmed' ? (
              <p role="status" className="text-sm text-fg-muted">
                Automation created paused.
              </p>
            ) : null}
          </Card>
        </aside>
      ) : null}
    </Page>
  );
}

/** One durable definition and its own revision-bound action form. */
function AutomationRow({
  record,
  headingRef,
  disconnected,
  readOnly = false,
  targets,
}: {
  record: Automation;
  headingRef: Ref<HTMLHeadingElement>;
  disconnected: boolean;
  readOnly?: boolean;

  targets: { id: string; label: string }[];
}) {
  const [mode, setMode] = useState<'edit' | { resumeRevision: number } | null>(null);
  const isHidden = record.detailsHidden === true;
  const label = isHidden ? `Schedule ${record.id}` : record.name;
  const [deleteRevision, setDeleteRevision] = useState<number | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  useLayoutEffect(() => {
    if (isHidden) setShowHistory(false);
  }, [isHidden]);
  const cache = useQueryClient();
  const changes = useSentChanges(useCoreClient());
  const { workspaceId, id, revision } = record;
  const target = { workspaceId, id };
  const current = fieldsFor(record);
  const edit = changes.forms.bind(
    editAutomation,
    { ...target, hidden: isHidden },
    { revision, values: current },
    cache
  );
  const resume = changes.forms.bind(
    resumeAutomation,
    target,
    { revision, values: { scheduledAt: '' } },
    cache
  );
  const pause = changes.forms.bind(pauseAutomation, target, { revision, values: {} }, cache);
  const remove = changes.forms.bind(
    deleteAutomation,
    target,
    { revision: null, values: {} },
    cache
  );
  const { values: fields, edit: setFields } = edit;
  const { scheduledAt } = resume.values;
  const hiddenEdits =
    isHidden &&
    edit.written.some((k) => !['interval', 'cadence', 'monthlyTime', 'monthlyDay'].includes(k));
  const blocked = disconnected || edit.locked;
  const [result, setResult] = useState('');
  const recipient = useRecipient(id);
  function saved(text: string) {
    setResult('');
    return {
      signal: recipient(),
      confirmed: () => {
        setResult(text);
      },
    };
  }
  const editing = mode === 'edit' || held(edit.state);
  const review = mode && mode !== 'edit' ? mode : null;
  const resumeChanged = !!review && review.resumeRevision !== revision;
  const resuming = !!review || held(resume.state);
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="break-words text-sm font-bold text-fg-strong"
          >
            {label}
          </h2>
          <p className="text-xs text-fg-muted">
            {cadenceLabel(record)} · revision {record.revision}
          </p>
          <p className="break-words text-xs text-fg-muted">
            Responsible user: {record.responsibleUserId}
            {record.runsForUserId ? ` · Runs for: ${record.runsForUserId}` : null}
          </p>
          <p className="text-xs text-fg-muted">
            Changing who a schedule runs for doesn’t change a run that already started.
          </p>
        </div>
        <StatusLight tone={record.status === 'active' ? 'positive' : 'neutral'}>
          {record.status}
        </StatusLight>
      </div>
      {isHidden ? (
        <p className="text-sm text-fg-muted">
          Schedule name, instruction, and Thread details are hidden because you cannot read its
          Thread.
        </p>
      ) : (
        <>
          <p className="whitespace-pre-wrap break-words text-sm text-fg">{record.prompt}</p>
          <p className="break-words text-xs text-fg-muted">
            Target Thread:{' '}
            {targets.find((thread) => thread.id === record.threadId)?.label || record.threadId}
          </p>
        </>
      )}
      {record.status === 'deleted' ? (
        <p className="text-xs text-fg-muted">
          Deleted definition. Retained history remains; accepted work continues.
        </p>
      ) : null}
      {!isHidden ? (
        <Link
          className="text-xs text-accent-content underline"
          to={threadPath(record.workspaceId, record.threadId)}
        >
          View target Thread
        </Link>
      ) : null}
      {record.nextScheduledAt ? (
        <p className="text-xs text-fg-muted">Next nominal instant: {record.nextScheduledAt}</p>
      ) : null}
      {!isHidden ? (
        <p className="break-words text-xs text-fg-muted">
          Requested Agent: {record.agentId ?? 'Not specified'} · profile:{' '}
          {record.profileId ?? 'Not specified'} · model: {record.modelId ?? 'Not specified'}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {!readOnly && record.status === 'active' ? (
          <Button
            size="sm"
            variant="secondary"
            aria-label={`Pause ${label}`}
            isDisabled={disconnected || !pause.send}
            onPress={() => void pause.send?.(undefined, saved('Automation paused.'))}
          >
            Pause
          </Button>
        ) : !readOnly && record.status === 'paused' ? (
          <>
            {!isHidden && (
              <Button
                size="sm"
                variant="secondary"
                aria-label={`Resume ${label}`}
                isDisabled={disconnected || resume.locked}
                onPress={() => setMode({ resumeRevision: revision })}
              >
                Resume
              </Button>
            )}
            <ActionButton
              size="sm"
              isQuiet
              aria-label={`Edit ${label}`}
              isDisabled={blocked}
              onPress={() => setMode('edit')}
            >
              {isHidden ? 'Edit times' : 'Edit'}
            </ActionButton>
          </>
        ) : null}
        {!isHidden ? (
          <ActionButton
            size="sm"
            isQuiet
            aria-label={`History ${label}`}
            aria-expanded={showHistory}
            onPress={() => setShowHistory(!showHistory)}
          >
            {showHistory ? 'Hide history' : 'History'}
          </ActionButton>
        ) : null}
        {!readOnly && record.status !== 'deleted' ? (
          <Modal
            isOpen={deleteRevision !== null}
            onOpenChange={(open) => setDeleteRevision(open ? revision : null)}
            trigger={
              <Button
                size="sm"
                variant="negative"
                fillStyle="outline"
                aria-label={`Delete ${label}`}
                isDisabled={disconnected || !remove.send}
              >
                Delete
              </Button>
            }
          >
            <Dialog title="Delete automation">
              {deleteRevision !== revision ? (
                <p role="alert">
                  This automation changed. Cancel and review it again before deleting it.
                </p>
              ) : (
                <p>{label}</p>
              )}
              <p>
                Future triggers stop and retained history remains. Accepted work continues; deletion
                does not cancel it.
              </p>
              <DialogFooter>
                <Button slot="close" variant="secondary">
                  Cancel
                </Button>
                <Button
                  slot="close"
                  variant="negative"
                  isDisabled={disconnected || !remove.send || deleteRevision !== revision}
                  onPress={() =>
                    void remove.send?.(
                      undefined,
                      saved('Automation deleted; accepted work continues.')
                    )
                  }
                >
                  Delete automation
                </Button>
              </DialogFooter>
            </Dialog>
          </Modal>
        ) : null}
      </div>
      {!readOnly && editing && (record.status === 'paused' || held(edit.state)) ? (
        <div data-held={held(edit.state)} className="flex flex-col gap-3">
          {hiddenEdits && (
            <>
              <p>Wait for access to the Thread before saving these edits.</p>
              {edit.written
                .filter((k) => !['interval', 'cadence', 'monthlyTime', 'monthlyDay'].includes(k))
                .map((k) => (
                  <TextField
                    key={k}
                    label={labels[k as keyof Fields]}
                    value={fields[k as keyof Fields]}
                    isReadOnly
                  />
                ))}
            </>
          )}
          {isHidden ? (
            <CadenceFields fields={fields} setFields={setFields} disabled={blocked} editing />
          ) : (
            <DefinitionFields
              fields={fields}
              setFields={setFields}
              targets={targets}
              disabled={blocked}
              editing
            />
          )}
          <DraftConflictNotice
            form={edit}
            label="Review automation"
            {...compareFields(edit.written, labels, current, fields)}
          />
          <div className="flex gap-2">
            <Button
              variant="secondary"
              onPress={() => void edit.send?.(undefined, saved('Automation updated.'))}
              isDisabled={
                blocked ||
                !edit.send ||
                hiddenEdits ||
                (isHidden
                  ? !validTiming(fields)
                  : !validFields(fields) || !targets.some((t) => t.id === fields.threadId))
              }
            >
              Save changes
            </Button>
            <ActionButton isQuiet isDisabled={edit.locked} onPress={() => setMode(null)}>
              Close edit
            </ActionButton>
          </div>
        </div>
      ) : null}
      {!readOnly && resuming && record.status === 'paused' && !isHidden ? (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-fg-muted">
            Starting this schedule makes you the person it runs for. Its runs use your ordinary
            Workspace rights. Changing who a schedule runs for doesn’t change a run that already
            started.
          </p>
          {resumeChanged && (
            <p role="alert">
              The schedule changed. Review it and choose Resume again or edit the next instant.
            </p>
          )}
          <TextField
            label="Next nominal instant (UTC)"
            value={scheduledAt}
            onChange={(scheduledAt) => {
              resume.edit({ scheduledAt });
              setMode({ resumeRevision: revision });
            }}
            isDisabled={disconnected || resume.locked}
            description={`Use an explicit UTC instant, for example 2026-10-16T12:00:00.000Z. It must be current or future and later than all accounted instants.${current.cadence === 'monthly' ? ` Match day ${current.monthlyDay} at ${current.monthlyTime} UTC with zero milliseconds.` : ''}`}
          />
          <div className="flex gap-2">
            <Button
              isDisabled={
                disconnected || resumeChanged || !resume.send || !validResume(scheduledAt, current)
              }
              onPress={() => void resume.send?.(undefined, saved('Automation resumed.'))}
            >
              Confirm resume
            </Button>
            <ActionButton isQuiet isDisabled={resume.locked} onPress={() => setMode(null)}>
              Cancel resume
            </ActionButton>
          </div>
        </div>
      ) : null}
      {result && (
        <p role="status" className="text-sm text-fg-muted">
          {result}
        </p>
      )}
      {!isHidden && showHistory ? (
        <History workspaceId={record.workspaceId} automationId={record.id} />
      ) : null}
    </Card>
  );
}

/** Shared create/edit fields expose only the two admitted cadence shapes. */
function DefinitionFields({
  fields,
  setFields,
  targets,
  disabled,
  editing = false,
}: {
  fields: Fields;
  setFields: (value: Partial<Fields>) => void;
  targets: { id: string; label: string }[];
  disabled: boolean;
  editing?: boolean;
}) {
  const change = <K extends keyof Fields>(key: K, value: Fields[K]) => setFields({ [key]: value });
  return (
    <>
      <TextField
        label={editing ? 'Edit name' : 'Name'}
        value={fields.name}
        onChange={(v) => change('name', v)}
        isDisabled={disabled}
      />
      <TextAreaField
        label={editing ? 'Edit worker input' : 'Worker input'}
        rows={4}
        value={fields.prompt}
        onChange={(v) => change('prompt', v)}
        isDisabled={disabled}
      />
      <CadenceFields fields={fields} setFields={setFields} disabled={disabled} editing={editing} />
      <Picker
        label={editing ? 'Edit target Thread' : 'Target Thread'}
        items={targets}
        selectedKey={fields.threadId || null}
        onSelectionChange={(key) => change('threadId', key === null ? '' : String(key))}
        isDisabled={disabled}
      />
      <TextField
        label={editing ? 'Edit Agent ID (optional)' : 'Agent ID (optional)'}
        value={fields.agentId}
        onChange={(v) => change('agentId', v)}
        isDisabled={disabled}
      />
      <TextField
        label={editing ? 'Edit profile ID (optional)' : 'Profile ID (optional)'}
        value={fields.profileId}
        onChange={(v) => change('profileId', v)}
        isDisabled={disabled}
      />
      <TextField
        label={editing ? 'Edit model ID (optional)' : 'Model ID (optional)'}
        value={fields.modelId}
        onChange={(v) => change('modelId', v)}
        isDisabled={disabled}
      />
    </>
  );
}

/** Cadence controls shared between full edits and timing-only edits of hidden-Thread schedules. */
function CadenceFields({
  fields,
  setFields,
  disabled,
  editing = false,
}: {
  fields: Fields;
  setFields: (value: Partial<Fields>) => void;
  disabled: boolean;
  editing?: boolean;
}) {
  const change = <K extends keyof Fields>(key: K, value: Fields[K]) => setFields({ [key]: value });
  return (
    <>
      <Picker
        label={editing ? 'Edit cadence' : 'Cadence'}
        items={[
          { id: 'fixed', label: 'Fixed interval' },
          { id: 'monthly', label: 'Monthly UTC' },
        ]}
        selectedKey={fields.cadence}
        onSelectionChange={(key) => {
          if (key === 'fixed' || key === 'monthly') change('cadence', key);
        }}
        isDisabled={disabled}
      />
      {fields.cadence === 'monthly' ? (
        <>
          <TextField
            label={editing ? 'Edit day of month (UTC)' : 'Day of month (UTC)'}
            value={fields.monthlyDay}
            onChange={(v) => change('monthlyDay', v)}
            inputMode="numeric"
            description="A whole day from 1 to 28."
            isDisabled={disabled}
          />
          <TextField
            label={editing ? 'Edit time (UTC)' : 'Time (UTC)'}
            value={fields.monthlyTime}
            onChange={(v) => change('monthlyTime', v)}
            description="UTC time as HH:MM:SS, from 00:00:00 to 23:59:59."
            isDisabled={disabled}
          />
        </>
      ) : (
        <TextField
          label={editing ? 'Edit interval (seconds)' : 'Interval (seconds)'}
          value={fields.interval}
          onChange={(v) => change('interval', v)}
          inputMode="numeric"
          description="A whole number of at least 5 seconds."
          isDisabled={disabled}
        />
      )}
    </>
  );
}

/** Bounded history preserves raw nominal range boundaries and never infers completion. */
function History({ workspaceId, automationId }: { workspaceId: string; automationId: string }) {
  const query = useAutomationHistory(workspaceId, automationId);
  return (
    <section className="flex flex-col gap-3" aria-label="Occurrence history">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="text-sm font-bold text-fg-strong">Occurrence history</h3>
        <ActionButton
          size="sm"
          isQuiet
          isDisabled={query.isFetching}
          onPress={() => void query.refetch()}
        >
          Refresh history
        </ActionButton>
      </div>
      {query.isPending ? (
        <Skeleton lines={3} />
      ) : query.isError ? (
        <InlineAlert message={automationError(query.error)} />
      ) : (
        <>
          {query.data.pages.every((page) => page.items.length === 0) ? (
            <p className="text-sm text-fg-muted">No occurrences recorded.</p>
          ) : (
            query.data.pages
              .flatMap((page) => page.items)
              .map((item) => (
                <HistoryRow
                  key={item.record.id}
                  item={item}
                  onRefresh={async () => !(await query.refetch()).error}
                />
              ))
          )}
          {query.hasNextPage ? (
            <Button
              variant="secondary"
              isDisabled={query.isFetching}
              onPress={() => void query.fetchNextPage()}
            >
              {query.isFetchingNextPage ? 'Loading older history…' : 'Load older history'}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}

/** Shows exact nominal bounds and typed outcomes, with a Turn link only when Core retained one. */
function HistoryRow({ item, onRefresh }: { item: HistoryItem; onRefresh: () => Promise<boolean> }) {
  const record = item.record;
  if (item.kind === 'expired-range')
    return (
      <div className="border-t border-border pt-3 text-xs text-fg-muted">
        <p>
          {item.record.count} expired instants · {cadenceLabel(item.record)}
        </p>
        <p className="break-words">
          {item.record.firstScheduledAt} through {item.record.lastScheduledAt}
        </p>
        <p>Reason: deadline_elapsed · definition revision {record.definitionRevision}</p>
      </div>
    );
  return <OccurrenceHistoryRow record={item.record} onRefresh={onRefresh} />;
}

/** Cancels only the existing damaged queued admission; the occurrence never reopens. */
function OccurrenceHistoryRow({
  record,
  onRefresh,
}: {
  record: Extract<HistoryItem, { kind: 'occurrence' }>['record'];
  onRefresh: () => Promise<boolean>;
}) {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const press = record.queueEntryId
    ? changes.forms.bind(
        cancelScheduledWork,
        {
          workspaceId: record.workspaceId,
          queueEntryId: record.queueEntryId,
          scheduleId: record.scheduleId,
        },
        { revision: null, values: {} },
        cache
      )
    : null;
  const state = press?.state;
  const refresh = async () => {
    if (!(await onRefresh())) throw new Error();
  };
  const connection = useConnection();
  return (
    <div className="flex flex-col gap-1 border-t border-border pt-3 text-xs text-fg-muted">
      <p className="font-bold text-fg-strong">{stateLabel(record.state)}</p>
      <p className="break-words">
        Nominal: {record.scheduledAt} · deadline: {record.deadline}
      </p>
      <p>Definition revision {record.definitionRevision}</p>
      <p>Trigger: {record.source === 'event' ? 'Event' : 'Scheduled time'}</p>
      <p>Scheduler: {record.schedulerStatus ?? 'No accepted queue entry'}</p>
      {record.resolvedSelection ? (
        <p className="break-words">
          Resolved Agent: {record.resolvedSelection.agentId} · profile:{' '}
          {record.resolvedSelection.profileId ?? 'None'} · model: {record.resolvedSelection.modelId}
        </p>
      ) : null}
      {record.attempts.map((attempt) => (
        <p key={attempt.number}>
          Attempt {attempt.number} · {attempt.at} · {attempt.code}
        </p>
      ))}
      {record.publicationIssue ? (
        <>
          <p className="font-bold text-negative-fg">
            Inspection required (recovery_required):{' '}
            {record.publicationIssue === 'turn_missing'
              ? 'accepted Turn is missing'
              : 'accepted Turn does not match its start record'}
            .
          </p>
          <p>
            {record.schedulerStatus === 'queued'
              ? 'This start cannot run. Cancel the queued start to release the waiting slot.'
              : 'This retained publication issue requires inspection.'}
          </p>
          {record.schedulerStatus === 'queued' && record.queueEntryId ? (
            <Button
              size="sm"
              variant="negative"
              fillStyle="outline"
              isDisabled={connection.failed || connection.checking || !press?.send}
              onPress={() => {
                void press?.send?.();
              }}
            >
              {state?.phase === 'sending' ? 'Cancelling queued start…' : 'Cancel queued start'}
            </Button>
          ) : null}
        </>
      ) : null}
      <ChangeStatus
        changes={changes}
        state={state?.phase === 'confirmed' ? undefined : state}
        refresh={refresh}
        current={
          state?.looked &&
          (record.schedulerStatus ? scheduledState(record.schedulerStatus) : missingItem)
        }
      />
      {state?.phase === 'confirmed' ? (
        <p role="status">Cancellation processed. Inspect the current scheduler status above.</p>
      ) : null}
      {record.turnId && record.publicationIssue === null ? (
        <Link
          className="text-accent-content underline"
          to={`${threadPath(record.workspaceId, record.snapshot.threadId)}?turnId=${encodeURIComponent(record.turnId)}`}
        >
          View Turn {record.turnId}
        </Link>
      ) : null}
    </div>
  );
}

function cadenceInput(fields: Fields) {
  return fields.cadence === 'monthly'
    ? {
        monthlyUtc: {
          zone: 'UTC' as const,
          dayOfMonth: Number(fields.monthlyDay),
          hour: Number(fields.monthlyTime.slice(0, 2)),
          minute: Number(fields.monthlyTime.slice(3, 5)),
          second: Number(fields.monthlyTime.slice(6, 8)),
        },
      }
    : { intervalSeconds: Number(fields.interval) };
}
/** Preserve optional selection intent; empty edit values are explicitly cleared by the caller. */
function authoredFields(fields: Fields) {
  return {
    name: fields.name.trim(),
    prompt: fields.prompt,
    threadId: fields.threadId,
    ...cadenceInput(fields),
    ...(fields.agentId.trim() ? { agentId: fields.agentId.trim() } : {}),
    ...(fields.profileId.trim() ? { profileId: fields.profileId.trim() } : {}),
    ...(fields.modelId.trim() ? { modelId: fields.modelId.trim() } : {}),
  };
}
/** Only include details the current account may read. */
function fieldsFor(record: Automation): Fields {
  const hidden = record.detailsHidden === true;
  return {
    name: hidden ? '' : record.name,
    prompt: hidden ? '' : record.prompt,
    threadId: hidden ? '' : record.threadId,
    interval: String(record.intervalSeconds ?? 60),
    cadence: record.monthlyUtc ? 'monthly' : 'fixed',
    monthlyDay: String(record.monthlyUtc?.dayOfMonth ?? 1),
    monthlyTime: record.monthlyUtc ? monthlyTime(record.monthlyUtc) : '00:00:00',
    agentId: hidden ? '' : (record.agentId ?? ''),
    profileId: hidden ? '' : (record.profileId ?? ''),
    modelId: hidden ? '' : (record.modelId ?? ''),
  };
}
function validTiming(fields: Fields) {
  return fields.cadence === 'monthly'
    ? /^\d{1,2}$/.test(fields.monthlyDay) &&
        Number(fields.monthlyDay) >= 1 &&
        Number(fields.monthlyDay) <= 28 &&
        /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(fields.monthlyTime)
    : Number.isSafeInteger(Number(fields.interval)) && Number(fields.interval) >= 5;
}
/** Rejects incomplete cadence inputs before the server validates the exact rule. */
function validFields(fields: Fields) {
  return Boolean(
    fields.name.trim() && fields.prompt.trim() && fields.threadId && validTiming(fields)
  );
}
/** Displays the recorded UTC fields without local timezone conversion. */
function monthlyTime(rule: NonNullable<Automation['monthlyUtc']>) {
  return [rule.hour, rule.minute, rule.second]
    .map((value) => String(value).padStart(2, '0'))
    .join(':');
}
/** Uses the retained cadence for both definitions and exact missed ranges. */
function cadenceLabel(record: Pick<Automation, 'intervalSeconds' | 'monthlyUtc'>) {
  return record.monthlyUtc
    ? `Monthly UTC · day ${record.monthlyUtc.dayOfMonth} at ${monthlyTime(record.monthlyUtc)}`
    : `Every ${record.intervalSeconds} seconds`;
}
/** Resuming accepts only a parseable explicit UTC instant; Core owns the clock and cursor checks. */
function validInstant(value: string) {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}
/** Checks the instant against the cadence currently shown. */
function validResume(value: string, fields: Fields) {
  if (!validInstant(value)) return false;
  if (fields.cadence === 'fixed') return true;
  const instant = new Date(value);
  return (
    instant.getUTCDate() === Number(fields.monthlyDay) &&
    instant.toISOString().slice(11, 19) === fields.monthlyTime &&
    instant.getUTCMilliseconds() === 0
  );
}
/** Admission outcomes are distinct from scheduler and execution outcomes. */
function stateLabel(state: Extract<HistoryItem, { kind: 'occurrence' }>['record']['state']) {
  return {
    pending: 'Waiting to start',
    'admission-accepted': 'Accepted',
    'admission-failed': 'Not accepted',
    expired: 'Expired',
    cancelled: 'Trigger cancelled',
    recovery_required: 'Inspection required',
  }[state];
}
