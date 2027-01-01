import type { CoreClient } from '@openkit/core-client';
import { editedKnowledgeText, type KnowledgeRead } from '@openkit/knowledge-ui';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import type { fetchProjection } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { BlockedBy, DraftConflictNotice } from '../../app/DraftConflictNotice';
import {
  type ChangeSnapshot,
  currentList,
  useChangeResult,
  useSentChanges,
} from '../../app/sent-change';
import {
  ActionButton,
  Button,
  DiffView,
  InlineAlert,
  Picker,
  TextAreaField,
  TextField,
} from '../../primitives';
import {
  type DocumentEdit,
  type PageFields,
  pageFields,
  saveBrowserPage,
  saveDocument,
} from './data';
import {
  isKnowledgePageState,
  KNOWLEDGE_PAGE_STATES,
  type KnowledgePageState,
  patchKnowledgePageTitleBody,
  readPageHeader,
} from './knowledge-okf';

/** Human-facing label for one selectable OKF 0.3 page status. */
const PAGE_STATE_LABEL = {
  stable: 'Stable — default retrieval includes it',
  draft: 'Draft — not retrieved by default',
  deprecated: 'Deprecated — kept, not retrieved by default',
} satisfies Record<KnowledgePageState, string>;

const PAGE_STATE_OPTIONS = KNOWLEDGE_PAGE_STATES.map((state) => ({
  id: state,
  label: PAGE_STATE_LABEL[state],
}));

/** Exact current page selected from a complete currently authorized history diff. */
interface NotebookPageEditorProps {
  workspaceId: string;
  baseRevision: string;
  path: string;
  content: string;
  onClose: () => void;
  onInspect: () => void;
  onDenied: () => void;
  onPublished: () => void;
}

// Each surface displays a peer's pending bytes without adopting them as its own draft.
function submitted(change?: ChangeSnapshot) {
  if (change?.operation === saveDocument.operation && change.context)
    return change.context as DocumentEdit;
}

export function displayedPage(form: { by?: ChangeSnapshot; values: PageFields }) {
  const peer = submitted(form.by);
  return peer && form.by?.reference ? pageFields(form.by.reference, peer.content) : form.values;
}

/** One volatile human edit; the server owns OKF validation, source authority and publication. */
export function NotebookPageEditor(props: NotebookPageEditorProps) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const connection = useConnection();
  const changes = useSentChanges(client);
  const target = { workspaceId: props.workspaceId, path: props.path };
  const current = { revision: props.baseRevision, values: { content: props.content, summary: '' } };
  const form = changes.forms.bind(saveDocument, target, current, queryClient);
  const { content, summary } = submitted(form.by) ?? form.values;
  const base = { path: props.path, content: form.base?.values.content ?? props.content };
  // Logs and nested indexes have no page metadata. The saved document,
  // never the in-progress text, determines whether a header is required.
  const requiresHeader = base.content.startsWith('---\n');
  const header = requiresHeader ? readPageHeader(content) : undefined;
  const unfinished = requiresHeader && !header;
  useChangeResult(changes, form.key, saveDocument.operation, (answer) => {
    if (answer.phase === 'confirmed') props.onPublished();
  });
  useEffect(() => {
    if (form.state?.phase === 'refused' && form.state.status === 403) {
      form.discard();
      props.onDenied();
    }
  }, [form, props]);
  const stalePreview = form.phase === 'check' && !form.differs;
  const pageTooLarge = new TextEncoder().encode(content).length > 2 * 1024 * 1024;
  const summaryTooLarge = new TextEncoder().encode(summary).length > 4096;
  const blocked = connection.checking || connection.failed;
  const frozen = stalePreview || !form.editable || form.phase === 'sent';
  const unchanged = content === base.content;
  return (
    <section
      data-held={form.locked || undefined}
      aria-label={`Edit ${base.path}`}
      className="flex flex-col gap-3"
    >
      <p className="font-bold text-fg-strong">Edit {base.path}</p>
      <p className="text-sm text-fg-muted">
        Edit the complete page text and choose its state. Publication checks the current schema and
        Source access and keeps the earlier revision. Archive keeps the page available without
        retrieval.
      </p>
      <TextAreaField
        label="Page text/Markdown"
        value={content}
        onChange={(content) => form.edit({ content })}
        isDisabled={blocked || frozen}
        isInvalid={pageTooLarge}
        rows={12}
        monospace
      />
      {requiresHeader && (
        <Picker
          label="Page state"
          items={PAGE_STATE_OPTIONS}
          selectedKey={header?.state ?? null}
          isDisabled={blocked || frozen || !header}
          placeholder="Unsupported state in current bytes"
          onSelectionChange={(key) => {
            if (header && isKnowledgePageState(key) && key !== header.state)
              form.edit({
                content: patchKnowledgePageTitleBody({ path: props.path, content, state: key }),
              });
          }}
        />
      )}
      {unfinished && (
        <p role="status">Finish the page header before choosing a state or applying the edit.</p>
      )}
      <TextField
        label="Edit summary"
        value={summary}
        onChange={(summary) => form.edit({ summary })}
        isDisabled={blocked || frozen}
        isInvalid={summaryTooLarge}
      />
      {pageTooLarge ? (
        <InlineAlert message="Page text exceeds the 2 MiB limit. Reduce the text before applying the edit." />
      ) : null}
      {summaryTooLarge ? (
        <InlineAlert message="Edit summary exceeds the 4 KiB limit. Shorten the summary before applying the edit." />
      ) : null}
      {!pageTooLarge ? (
        <DiffView
          before={base.content}
          after={content}
          beforeLabel="Current page text"
          afterLabel="Edited page text"
        />
      ) : null}
      <div className="flex gap-2">
        {!frozen ? (
          <>
            <ActionButton
              size="sm"
              isQuiet
              isDisabled={blocked}
              onPress={() => {
                form.discard();
                props.onClose();
              }}
            >
              Cancel edit
            </ActionButton>
            <Button
              size="sm"
              isDisabled={
                blocked ||
                unfinished ||
                !form.send ||
                pageTooLarge ||
                summaryTooLarge ||
                !summary.trim() ||
                unchanged
              }
              onPress={() => void form.send?.()}
            >
              Apply page edit
            </Button>
          </>
        ) : null}
      </div>
      <BlockedBy change={form.by} />
      {stalePreview ? (
        <InlineAlert message="The Notebook changed. This edit was refused. Inspect current history and start a new edit." />
      ) : (
        <>
          <DraftConflictNotice
            form={form}
            label="Page changed"
            currentText={props.content}
            draftText={content}
          />
          <PageStatus
            changes={changes}
            state={form.state}
            refresh={form.refresh}
            blocked={blocked}
          />
        </>
      )}
      {form.state?.phase === 'sending' ? <p role="status">Publishing page edit…</p> : null}
      {form.state?.phase === 'refused' || form.state?.phase === 'unknown' ? (
        <ActionButton size="sm" isQuiet isDisabled={blocked} onPress={props.onInspect}>
          Close edit and inspect current history
        </ActionButton>
      ) : null}
    </section>
  );
}

export function PageStatus({
  changes,
  state,
  refresh,
  blocked,
}: {
  changes: ReturnType<typeof useSentChanges>;
  state?: ChangeSnapshot;
  refresh: () => unknown;
  blocked: boolean;
}) {
  const sent = state?.context as
    | {
        content?: string;
        title?: string;
        summary?: string;
        sourceReference?: string;
        state?: string;
      }
    | undefined;
  return (
    <ChangeStatus
      changes={changes}
      state={state}
      refresh={refresh}
      allowRepeat={!blocked}
      current={
        <>
          {sent && (
            <details>
              <summary>What you sent</summary>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap">
                {[sent.title, sent.content, sent.state, sent.sourceReference, sent.summary]
                  .filter(Boolean)
                  .join('\n')}
              </pre>
            </details>
          )}
          {state?.looked ? <p>{currentList}</p> : null}
        </>
      }
    />
  );
}

export function BrowserPageEditor({
  core,
  cache,
  workspaceId,
  path,
  raw,
  revision,
  opened,
  saved,
  refresh,
  disabled,
}: {
  core: CoreClient;
  cache: QueryClient;
  workspaceId: string;
  path: string;
  raw: string;
  revision: string;
  opened: KnowledgeRead;
  saved: (read: KnowledgeRead) => void;
  refresh: () => ReturnType<typeof fetchProjection>;
  disabled: boolean;
}) {
  const changes = useSentChanges(core);
  const current = { revision, values: pageFields(path, raw) };
  const form = changes.forms.bind(
    { ...saveBrowserPage, refresh },
    { workspaceId, path, original: raw },
    current,
    cache
  );
  const [previous] = useState(form.state?.phase === 'confirmed' ? form.state.requestId : undefined);
  const answer = form.state;
  useEffect(() => {
    if (
      answer?.phase === 'confirmed' &&
      previous !== answer.requestId &&
      !form.dirty &&
      !form.behind
    )
      saved({ ...opened, version: revision, body: current.values.content });
  }, [answer, previous, form.dirty, form.behind, opened, saved, revision, current.values.content]);
  return (
    <div data-held={form.locked || undefined}>
      <TextAreaField
        label="Page body"
        rows={10}
        value={displayedPage(form).content.replace(/\r\n?/g, '\n')}
        onChange={(text) =>
          form.edit({ content: editedKnowledgeText(form.base?.values.content ?? '', text) })
        }
        isDisabled={disabled || !form.editable}
      />
      <BlockedBy change={form.by} />
      <DraftConflictNotice
        form={form}
        label="Page changed"
        currentText={current.values.content}
        draftText={form.values.content}
      />
      <PageStatus changes={changes} state={answer} refresh={refresh} blocked={disabled} />
      <Button isDisabled={disabled || !form.send || !form.dirty} onPress={() => void form.send?.()}>
        Save
      </Button>
    </div>
  );
}
