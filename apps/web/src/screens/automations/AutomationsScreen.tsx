import { type Ref, useLayoutEffect, useRef, useState } from 'react';
import { TextField as AriaTextField, Label, TextArea } from 'react-aria-components';
import { Link } from 'react-router-dom';
import { useConnection } from '../../app/core-client';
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
  TextField,
} from '../../primitives';
import {
  threadPath,
  useCurrentWorkspaceId,
  useThreads,
  useWorkspaceAcceptsChanges,
  useWorkspaces,
} from '../chat/data';
import {
  type Automation,
  automationError,
  automationOutcomeUnknown,
  type HistoryItem,
  useAutomationCommand,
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

/** A Workspace switch unmounts drafts, action outcomes, and history observers together. */
function WorkspaceAutomations({ workspaceId }: { workspaceId: string }) {
  const acceptsChanges = useWorkspaceAcceptsChanges(workspaceId);
  const listed = useAutomations(workspaceId);
  const threads = useThreads(workspaceId);
  const connection = useConnection();
  const create = useAutomationCommand(workspaceId);
  const [fields, setFields] = useState(emptyFields);
  const [message, setMessage] = useState('');
  const targets = (threads.data ?? []).filter(
    (thread) => thread.status === 'active' && thread.entryPath === 'conversation'
  );
  const createdId = create.data && 'id' in create.data ? create.data.id : null;
  const createdHeading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (createdId) createdHeading.current?.focus();
  }, [createdId]);
  const unknown = create.isError && automationOutcomeUnknown(create.error);
  const blocked =
    !acceptsChanges ||
    create.isPending ||
    unknown ||
    connection.failed ||
    listed.isError ||
    !listed.isSuccess;
  const refresh = async () => {
    const result = await listed.refetch();
    await threads.refetch();
    if (!result.error) {
      create.reset();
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
            isDisabled={listed.isFetching || create.isPending}
            onPress={() => void refresh()}
          >
            Refresh automations
          </Button>
          {listed.isFetching && !listed.isPending ? (
            <p role="status" className="text-sm text-fg-muted">
              Refreshing definitions…
            </p>
          ) : null}
        </div>
        {connection.failed ? (
          <InlineAlert message="Couldn't reach NanoCore. Changes are disabled until the connection returns." />
        ) : null}
        {listed.isPending ? (
          <Skeleton lines={4} />
        ) : listed.isError ? (
          <InlineAlert message={automationError(listed.error)} />
        ) : listed.data.length === 0 ? (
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
          listed.data.map((record) => (
            <AutomationRow
              key={`${record.id}:${record.detailsHidden === true}`}
              record={record}
              headingRef={record.id === createdId ? createdHeading : null}
              disconnected={connection.failed}
              readOnly={!acceptsChanges}
              onRefresh={async () => !(await listed.refetch()).error}
              targets={targets.map((t) => ({ id: t.id, label: t.name || t.preview }))}
            />
          ))
        )}
        {message ? (
          <p role="status" className="text-sm text-fg-muted">
            {message}
          </p>
        ) : null}
        {create.isError ? <InlineAlert message={automationError(create.error, true)} /> : null}
      </div>
      {acceptsChanges && listed.isSuccess && !listed.isError ? (
        <aside className="w-full shrink-0 lg:max-w-sm">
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
                blocked || !validFields(fields) || !targets.some((t) => t.id === fields.threadId)
              }
              onPress={() => {
                if (blocked || !validFields(fields)) return;
                setMessage('');
                create.submit(
                  {
                    kind: 'create',
                    input: { workspaceId, ...authoredFields(fields) },
                  },
                  () => setFields(emptyFields)
                );
              }}
            >
              {create.isPending ? 'Creating…' : 'Create paused automation'}
            </Button>
            {create.isSuccess ? (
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
  onRefresh,
}: {
  record: Automation;
  headingRef: Ref<HTMLHeadingElement>;
  disconnected: boolean;
  readOnly?: boolean;
  onRefresh: () => Promise<boolean>;
  targets: { id: string; label: string }[];
}) {
  const command = useAutomationCommand(record.workspaceId);
  const [mode, setMode] = useState<'edit' | 'resume' | null>(null);
  // A refreshed definition must not rebase a human draft onto an unseen revision.
  const [formRevision, setFormRevision] = useState(record.revision);
  const [fields, setFields] = useState<Fields>(() => fieldsFor(record));
  const [scheduledAt, setScheduledAt] = useState('');
  const isHidden = record.detailsHidden === true;
  const label = isHidden ? `Schedule ${record.id}` : record.name;
  const [showHistory, setShowHistory] = useState(false);
  const [result, setResult] = useState('');
  const blocked =
    readOnly || disconnected || command.isPending || command.isError || record.status === 'deleted';
  const submit = (input: Parameters<typeof command.submit>[0], outcome: string) => {
    if (blocked) return;
    setResult(outcome);
    command.submit(input);
  };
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
            isDisabled={blocked}
            onPress={() =>
              submit(
                {
                  kind: 'update',
                  input: {
                    automationId: record.id,
                    expectedRevision: record.revision,
                    status: 'paused',
                  },
                },
                'Automation paused.'
              )
            }
          >
            Pause
          </Button>
        ) : !readOnly && record.status === 'paused' ? (
          <>
            {!isHidden ? (
              <Button
                size="sm"
                variant="secondary"
                aria-label={`Resume ${label}`}
                isDisabled={blocked}
                onPress={() => {
                  setFormRevision(record.revision);
                  setFields(fieldsFor(record));
                  setScheduledAt('');
                  setMode('resume');
                }}
              >
                Resume
              </Button>
            ) : null}
            <ActionButton
              size="sm"
              isQuiet
              aria-label={`Edit ${label}`}
              isDisabled={blocked}
              onPress={() => {
                setFormRevision(record.revision);
                setFields(fieldsFor(record));
                setMode('edit');
              }}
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
            trigger={
              <Button
                size="sm"
                variant="negative"
                fillStyle="outline"
                aria-label={`Delete ${label}`}
                isDisabled={blocked}
              >
                Delete
              </Button>
            }
          >
            <Dialog title="Delete automation">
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
                  isDisabled={blocked}
                  onPress={() =>
                    submit(
                      { kind: 'delete', input: { automationId: record.id } },
                      'Automation deleted; accepted work continues.'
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
      {!readOnly && mode === 'edit' && record.status === 'paused' ? (
        <div className="flex flex-col gap-3">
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
          <div className="flex gap-2">
            <Button
              variant="secondary"
              isDisabled={
                blocked ||
                (isHidden
                  ? !validTiming(fields)
                  : !validFields(fields) || !targets.some((t) => t.id === fields.threadId))
              }
              onPress={() =>
                submit(
                  {
                    kind: 'update',
                    input: isHidden
                      ? {
                          automationId: record.id,
                          expectedRevision: formRevision,
                          ...cadenceInput(fields),
                        }
                      : {
                          automationId: record.id,
                          expectedRevision: formRevision,
                          ...authoredFields(fields),
                          agentId: fields.agentId.trim() || null,
                          profileId: fields.profileId.trim() || null,
                          modelId: fields.modelId.trim() || null,
                        },
                  },
                  'Automation updated.'
                )
              }
            >
              Save changes
            </Button>
            <ActionButton isQuiet isDisabled={command.isPending} onPress={() => setMode(null)}>
              Close edit
            </ActionButton>
          </div>
        </div>
      ) : null}
      {!readOnly && mode === 'resume' && record.status === 'paused' && !isHidden ? (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-fg-muted">
            Starting this schedule makes you the person it runs for. Its runs use your ordinary
            Workspace rights. Changing who a schedule runs for doesn’t change a run that already
            started.
          </p>
          <TextField
            label="Next nominal instant (UTC)"
            value={scheduledAt}
            onChange={setScheduledAt}
            isDisabled={blocked}
            description={`Use an explicit UTC instant, for example 2026-10-16T12:00:00.000Z. It must be current or future and later than all accounted instants.${fields.cadence === 'monthly' ? ` Match day ${fields.monthlyDay} at ${fields.monthlyTime} UTC with zero milliseconds.` : ''}`}
          />
          <div className="flex gap-2">
            <Button
              isDisabled={blocked || !validResume(scheduledAt, fields)}
              onPress={() =>
                submit(
                  {
                    kind: 'update',
                    input: {
                      automationId: record.id,
                      expectedRevision: formRevision,
                      status: 'active',
                      scheduledAt,
                    },
                  },
                  'Automation resumed.'
                )
              }
            >
              Confirm resume
            </Button>
            <ActionButton isQuiet isDisabled={command.isPending} onPress={() => setMode(null)}>
              Cancel resume
            </ActionButton>
          </div>
        </div>
      ) : null}
      {command.isPending ? (
        <p role="status" className="text-sm text-fg-muted">
          Saving definition…
        </p>
      ) : command.isError ? (
        <InlineAlert message={automationError(command.error, true)} />
      ) : command.isSuccess ? (
        <p role="status" className="text-sm text-fg-muted">
          {result}
        </p>
      ) : null}
      {command.isError ? (
        <Button
          variant="secondary"
          onPress={async () => {
            // A read is safe after an unknown write; the original write is never replayed.
            if (await onRefresh()) {
              setMode(null);
              command.reset();
            }
          }}
        >
          Refresh definition before another action
        </Button>
      ) : null}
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
  setFields: (value: Fields) => void;
  targets: { id: string; label: string }[];
  disabled: boolean;
  editing?: boolean;
}) {
  const change = <K extends keyof Fields>(key: K, value: Fields[K]) =>
    setFields({ ...fields, [key]: value });
  return (
    <>
      <TextField
        label={editing ? 'Edit name' : 'Name'}
        value={fields.name}
        onChange={(v) => change('name', v)}
        isDisabled={disabled}
      />
      <AriaTextField
        value={fields.prompt}
        onChange={(v) => change('prompt', v)}
        isDisabled={disabled}
        className="flex flex-col gap-1"
      >
        <Label className="ok-field-label text-fg-muted">
          {editing ? 'Edit worker input' : 'Worker input'}
        </Label>
        <TextArea className="min-h-24 rounded-ok border border-border bg-card px-3 py-2 text-sm text-fg outline-none focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg" />
      </AriaTextField>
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
  setFields: (value: Fields) => void;
  disabled: boolean;
  editing?: boolean;
}) {
  const change = <K extends keyof Fields>(key: K, value: Fields[K]) =>
    setFields({ ...fields, [key]: value });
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
  const cancellation = useAutomationCommand(record.workspaceId);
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
              isDisabled={
                connection.failed ||
                connection.checking ||
                cancellation.isPending ||
                cancellation.isError
              }
              onPress={() =>
                cancellation.submit({
                  kind: 'cancel',
                  input: { workspaceId: record.workspaceId, queueEntryId: record.queueEntryId! },
                })
              }
            >
              {cancellation.isPending ? 'Cancelling queued start…' : 'Cancel queued start'}
            </Button>
          ) : null}
        </>
      ) : null}
      {cancellation.isError ? (
        <>
          <InlineAlert message={automationError(cancellation.error, true)} />
          <Button
            variant="secondary"
            onPress={async () => {
              if (await onRefresh()) cancellation.reset();
            }}
          >
            Refresh history before another cancellation
          </Button>
        </>
      ) : cancellation.isSuccess ? (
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
/** Creates an ephemeral draft from the current server definition only when editing opens. */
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
/** Matches the rule captured when resume opened; newer revisions remain a server conflict. */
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
