import { ApiCallError } from '@openkit/core-client';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { sha256DigestOfUtf8 } from '../../app/content-digest';
import { useConnection } from '../../app/core-client';
import { useSurfaceParams } from '../../app/route-params';
import {
  ActionButton,
  Button,
  Card,
  DiffView,
  EmptyState,
  Eyebrow,
  InlineAlert,
  MaterialEditor,
  Page,
  PageHeader,
  Skeleton,
  ToggleButton,
} from '../../primitives';
import { capInlineOutput, utf8ByteLength } from '../../primitives/inline-output';
import { useCurrentWorkspaceId, useWorkspaces } from '../chat/data';
import {
  type MaterialKind,
  type MaterialSensitivity,
  useCreateWorkspaceMaterial,
  useSaveWorkspaceMaterialRevision,
  useWorkspaceMaterial,
  useWorkspaceMaterialRevision,
  useWorkspaceMaterialRevisions,
  useWorkspaceMaterials,
  type WorkspaceMaterial,
} from './data';
import { MaterialJudgements } from './MaterialJudgements';
import { RevisionHistory } from './RevisionHistory';
import { ThreadMaterialPanel } from './ThreadMaterialPanel';

/** Input accepted by the explicit New Material flow. */
interface NewMaterialInput {
  /** Required user-visible Material title. */
  title: string;
  /** One of the two server-admitted content kinds. */
  kind: MaterialKind;
  /** One of the three server-admitted sensitivity classes. */
  sensitivity: MaterialSensitivity;
}

/** Renders the local creation form without starting any work command. */
function NewMaterialForm({
  onCancel,
  onCreate,
  isPending,
  disconnected,
  createError,
}: {
  onCancel: () => void;
  onCreate: (input: NewMaterialInput) => void;
  isPending: boolean;
  disconnected: boolean;
  createError: boolean;
}) {
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<MaterialKind>('markdown');
  const [sensitivity, setSensitivity] = useState<MaterialSensitivity>('internal');

  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div>
          <Eyebrow>New Material</Eyebrow>
          <p className="mt-1 text-sm text-fg-muted">Create a workspace-owned text resource.</p>
        </div>
        <ActionButton size="sm" isQuiet onPress={onCancel}>
          Cancel
        </ActionButton>
      </div>
      <div className="mt-4 flex flex-col gap-4">
        {createError ? (
          <InlineAlert
            message="Couldn't create this Material."
            onRetry={
              !disconnected && !isPending
                ? () => onCreate({ title: title.trim(), kind, sensitivity })
                : undefined
            }
          />
        ) : null}
        <label
          className="flex flex-col gap-1 ok-field-label text-fg-muted"
          htmlFor="material-title"
        >
          Title
          <input
            id="material-title"
            value={title}
            onChange={(event) => setTitle(event.currentTarget.value)}
            className="h-control-md rounded-ok border border-border bg-card px-3 text-sm font-normal text-fg outline-none transition-colors placeholder:text-fg-muted hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
            required
          />
        </label>
        <fieldset className="flex flex-col gap-2">
          <legend className="ok-field-label text-fg-muted">Kind</legend>
          <label className="flex items-center gap-2 text-sm text-fg">
            <input
              type="radio"
              name="material-kind"
              value="markdown"
              checked={kind === 'markdown'}
              onChange={() => setKind('markdown')}
            />
            Markdown
          </label>
          <label className="flex items-center gap-2 text-sm text-fg">
            <input
              type="radio"
              name="material-kind"
              value="text"
              checked={kind === 'text'}
              onChange={() => setKind('text')}
            />
            Plain text
          </label>
        </fieldset>
        <fieldset className="flex flex-col gap-2">
          <legend className="ok-field-label text-fg-muted">Sensitivity</legend>
          {(['public', 'internal', 'restricted'] as const).map((value) => (
            <label key={value} className="flex items-center gap-2 text-sm capitalize text-fg">
              <input
                type="radio"
                name="material-sensitivity"
                value={value}
                checked={sensitivity === value}
                onChange={() => setSensitivity(value)}
              />
              {value}
            </label>
          ))}
        </fieldset>
        <Button
          isDisabled={!title.trim() || isPending || disconnected}
          onPress={() => onCreate({ title: title.trim(), kind, sensitivity })}
        >
          Create Material
        </Button>
      </div>
    </Card>
  );
}

/** Revisions this editor has saved since the detail read last matched its latest accept. */
interface OwnRevisionRecord {
  revisionIds: Array<string | null>;
  latestAcceptedRevisionId: string;
}

/**
 * Classifies a detail read against revisions this editor has saved.
 * An older saved id, including a null base this editor saved from, is a stale read.
 * The latest id has caught up. A null head this editor did not save from stays unread.
 * Any other id is foreign.
 */
function classifyOwnDetailRead(
  record: OwnRevisionRecord | null,
  currentRevisionId: string | null
): 'none' | 'latest' | 'older' | 'foreign' {
  if (!record) return 'none';
  if (currentRevisionId === record.latestAcceptedRevisionId) return 'latest';
  if (record.revisionIds.includes(currentRevisionId)) return 'older';
  if (currentRevisionId === null) return 'none';
  return 'foreign';
}

/**
 * Renders one Material's authoritative identity, editor baseline, and revision views.
 *
 * @param props Material and registered route context.
 * @param props.threadId Exact Thread from the registered Material route.
 * @returns The authoritative Material detail surface.
 */
function MaterialDetail({
  workspaceId,
  materialId,
  threadId,
  disconnected,
}: {
  workspaceId: string;
  materialId: string;
  threadId: string;
  disconnected: boolean;
}) {
  const material = useWorkspaceMaterial(workspaceId, materialId);
  const revisions = useWorkspaceMaterialRevisions(workspaceId, materialId);
  const [openedRevisionId, setOpenedRevisionId] = useState<string | null>(null);
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [rangeApplyBusy, setRangeApplyBusy] = useState(false);
  const [saveInFlight, setSaveInFlight] = useState(false);
  const [ownRevisions, setOwnRevisions] = useState<OwnRevisionRecord | null>(null);
  const heldRevisionId = useRef<string | null>(null);
  const heldContent = useRef<string | undefined>(undefined);
  const saveBaseRevisionId = useRef<string | null>(null);
  const record = material.data?.material;
  const currentRevisionId = record?.currentRevisionId ?? null;
  const selectedRevisionId = openedRevisionId ?? currentRevisionId;
  const revision = useWorkspaceMaterialRevision(workspaceId, materialId, selectedRevisionId);
  const currentRevision = useWorkspaceMaterialRevision(workspaceId, materialId, currentRevisionId);
  const selectedRevision = openedRevisionId ? revision.data?.revision : undefined;
  const currentContent = currentRevision.data?.revision.content;
  // A dirty editor keeps the revision it started from. A clean editor follows the server head.
  if (!editorDirty) {
    heldRevisionId.current = currentRevisionId;
    heldContent.current = currentContent;
  }
  // A detail read still showing an older revision this editor saved is stale. Keep the
  // latest accept until the read shows that revision, or adopt a foreign head when clean.
  const detailRead = classifyOwnDetailRead(ownRevisions, currentRevisionId);
  if (ownRevisions) saveBaseRevisionId.current = ownRevisions.latestAcceptedRevisionId;
  if (detailRead === 'latest' || (detailRead === 'foreign' && !editorDirty)) {
    if (detailRead === 'foreign') saveBaseRevisionId.current = currentRevisionId;
    setOwnRevisions(null);
  } else if (!editorDirty && !ownRevisions) {
    saveBaseRevisionId.current = currentRevisionId;
  }
  const draftBaseRevisionId = ownRevisions
    ? ownRevisions.latestAcceptedRevisionId
    : editorDirty
      ? saveBaseRevisionId.current
      : currentRevisionId;
  saveBaseRevisionId.current = draftBaseRevisionId;
  const revisionHeld =
    editorDirty &&
    !saveInFlight &&
    detailRead !== 'older' &&
    currentRevisionId !== draftBaseRevisionId;
  const editorRevisionId = editorDirty ? heldRevisionId.current : currentRevisionId;
  const editorContent = editorDirty ? heldContent.current : currentContent;
  const revisionItems = revisions.data?.revisions ?? [];
  const compareBeforeId =
    selectedRevisionId === currentRevisionId
      ? (revisionItems.find((item) => item.revisionId !== currentRevisionId)?.revisionId ?? null)
      : (selectedRevisionId ?? revisionItems[0]?.revisionId ?? null);
  const compareAfterId = currentRevisionId;
  const compareBefore = useWorkspaceMaterialRevision(workspaceId, materialId, compareBeforeId);
  const compareAfter = useWorkspaceMaterialRevision(workspaceId, materialId, compareAfterId);
  const save = useSaveWorkspaceMaterialRevision(workspaceId, materialId, threadId);

  if (!record && material.isLoading) return <Skeleton lines={7} />;
  if (!record) {
    return (
      <InlineAlert message="Couldn't load this material." onRetry={() => void material.refetch()} />
    );
  }

  /** Saves the exact editor draft only while the live connection permits mutation. */
  const saveDraft = async (content: string) => {
    if (disconnected) throw new Error('Material save is unavailable while disconnected.');
    const baseRevisionId = saveBaseRevisionId.current;
    setConflict(false);
    setSaveInFlight(true);
    try {
      const saved = await save.mutateAsync({
        expectedRevisionId: baseRevisionId,
        contentDigest: (await sha256DigestOfUtf8(content)).digest,
        content,
      });
      setOwnRevisions((existing) => {
        const revisionIds = [...(existing?.revisionIds ?? [])];
        const remember = (revisionId: string | null) => {
          if (!revisionIds.includes(revisionId)) revisionIds.push(revisionId);
        };
        remember(baseRevisionId);
        remember(saved.revisionId);
        return { revisionIds, latestAcceptedRevisionId: saved.revisionId };
      });
    } catch (error) {
      if (error instanceof ApiCallError && error.status === 409 && error.code === 'conflict') {
        setConflict(true);
      }
      throw error;
    } finally {
      setSaveInFlight(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <Eyebrow>{record.kind === 'markdown' ? 'Markdown Material' : 'Text Material'}</Eyebrow>
            <h2 className="mt-1 truncate text-lg font-heading text-fg-strong">{record.title}</h2>
            <p className="mt-1 font-mono text-xs text-fg-muted">{record.materialId}</p>
          </div>
          <span className="rounded-full bg-sunken px-2 py-1 text-xs capitalize text-fg-muted">
            {record.sensitivity}
          </span>
        </div>
        {conflict || revisionHeld ? (
          <div className="mt-4">
            <InlineAlert message="This material changed since you opened it. Keep the draft and save again after reviewing the current revision." />
          </div>
        ) : null}
        {material.isError ? (
          <div className="mt-4">
            <InlineAlert
              message="The latest Material details could not be refreshed."
              onRetry={() => void material.refetch()}
            />
          </div>
        ) : null}
        {currentRevision.isError ? (
          <div className="mt-4">
            <InlineAlert
              message="The current saved revision could not be refreshed."
              onRetry={() => void currentRevision.refetch()}
            />
          </div>
        ) : null}
        <div className="mt-5">
          {editorContent !== undefined || editorRevisionId === null ? (
            <fieldset
              disabled={
                disconnected ||
                rangeApplyBusy ||
                material.isError ||
                (currentRevision.isError && !revisionHeld)
              }
            >
              <MaterialEditor
                key={editorRevisionId ?? 'empty'}
                label={record.title}
                kind={record.kind}
                initialValue={editorContent ?? ''}
                onSave={saveDraft}
                onDirtyChange={setEditorDirty}
              />
            </fieldset>
          ) : currentRevision.isError ? null : (
            <Skeleton lines={4} />
          )}
        </div>
      </Card>

      {revisions.isLoading && !revisions.data ? (
        <Card>
          <Skeleton lines={4} />
        </Card>
      ) : revisions.isError && !revisions.data ? (
        <InlineAlert
          message="Couldn't load revision history."
          onRetry={() => void revisions.refetch()}
        />
      ) : (
        <>
          {revisions.isError ? (
            <InlineAlert
              message="The revision history could not be refreshed."
              onRetry={() => void revisions.refetch()}
            />
          ) : null}
          <fieldset disabled={rangeApplyBusy}>
            <RevisionHistory
              revisions={revisionItems}
              selectedRevisionId={selectedRevisionId}
              onOpen={(revisionId) => {
                setOpenedRevisionId(revisionId);
                setComparisonOpen(false);
              }}
              onCompare={() => setComparisonOpen(true)}
            />
          </fieldset>
        </>
      )}

      {revision.data && selectedRevisionId ? (
        <MaterialJudgements
          key={`${workspaceId}:${materialId}:${selectedRevisionId}`}
          workspaceId={workspaceId}
          revision={revision.data.revision}
          disabled={disconnected || revision.isFetching || material.isFetching}
          unavailable={!revision.isSuccess || material.isError}
          applyDisabled={editorDirty || save.isPending}
          onApplyBusyChange={setRangeApplyBusy}
          onInspect={() => setOpenedRevisionId(selectedRevisionId)}
          onRefresh={async () => (await revision.refetch()).isSuccess}
        />
      ) : null}

      {!comparisonOpen && openedRevisionId ? (
        <Card>
          <Eyebrow>Opened revision</Eyebrow>
          {selectedRevision ? (
            <>
              {revision.isError ? (
                <div className="mt-3">
                  <InlineAlert
                    message="This opened revision could not be refreshed."
                    onRetry={() => void revision.refetch()}
                  />
                </div>
              ) : null}
              <p className="mt-1 font-mono text-xs text-fg-muted">{selectedRevision.revisionId}</p>
              <section
                aria-label={`Revision ${selectedRevision.revisionId}`}
                className="mt-3 max-h-72 overflow-auto rounded-ok border border-border bg-sunken p-3"
              >
                <pre className="whitespace-pre-wrap font-mono text-xs text-fg">
                  {capInlineOutput(
                    utf8ByteLength(selectedRevision.content),
                    selectedRevision.content
                  )}
                </pre>
              </section>
            </>
          ) : revision.isError ? (
            <div className="mt-3">
              <InlineAlert
                message="Couldn't load this revision."
                onRetry={() => void revision.refetch()}
              />
            </div>
          ) : (
            <div className="mt-3">
              <Skeleton lines={4} />
            </div>
          )}
        </Card>
      ) : null}

      {comparisonOpen && compareBeforeId && compareAfterId ? (
        <Card>
          <Eyebrow>Client-only comparison</Eyebrow>
          <p className="mt-1 text-xs text-fg-muted">
            Read-only comparison of two immutable revisions; it does not change Material state.
          </p>
          {compareBefore.isError || compareAfter.isError ? (
            <div className="mt-3">
              <InlineAlert
                message="Couldn't load both revisions for comparison."
                onRetry={() => {
                  void compareBefore.refetch();
                  void compareAfter.refetch();
                }}
              />
            </div>
          ) : null}
          {compareBefore.data?.revision && compareAfter.data?.revision ? (
            <div className="mt-3">
              <DiffView
                before={compareBefore.data.revision.content}
                after={compareAfter.data.revision.content}
                beforeLabel={`Revision ${compareBeforeId}`}
                afterLabel={`Revision ${compareAfterId}`}
              />
            </div>
          ) : !compareBefore.isError && !compareAfter.isError ? (
            <div className="mt-3">
              <Skeleton lines={4} />
            </div>
          ) : null}
        </Card>
      ) : null}
    </div>
  );
}

/**
 * Registers the live route-only Material surface after authorized Workspace discovery settles.
 *
 * @returns The discovery gate or the current Workspace Material projection.
 * @throws When the registered route omits its required Thread id.
 */
export function MaterialScreen() {
  const workspaces = useWorkspaces();
  const {
    materialId: routeMaterialId,
    threadId,
    workspaceId: routeWorkspaceId,
  } = useSurfaceParams('material');
  const workspaceId = useCurrentWorkspaceId(routeWorkspaceId);
  if (!routeWorkspaceId) throw new Error('The registered Material route requires a Workspace id.');
  if (!threadId) throw new Error('The registered Material route requires a Thread id.');
  const navigate = useNavigate();
  const materials = useWorkspaceMaterials(workspaceId);
  const create = useCreateWorkspaceMaterial(workspaceId);
  const { failed, checking } = useConnection();
  const disconnected = failed || checking;
  const [showNew, setShowNew] = useState(false);
  const [pinnedMaterialId, setPinnedMaterialId] = useState<string | null>(null);
  const listedForSelection = materials.data;
  // An id-less route keeps the open row when a refresh reorders the list.
  let implicitMaterialId: string | null = null;
  if (!routeMaterialId) {
    if (listedForSelection) {
      const pinnedStillListed =
        pinnedMaterialId !== null &&
        listedForSelection.some((item) => item.materialId === pinnedMaterialId);
      implicitMaterialId = pinnedStillListed
        ? pinnedMaterialId
        : (listedForSelection[0]?.materialId ?? null);
      if (implicitMaterialId !== pinnedMaterialId) setPinnedMaterialId(implicitMaterialId);
    } else {
      implicitMaterialId = pinnedMaterialId;
    }
  }
  const selectedMaterialId = routeMaterialId ?? implicitMaterialId;

  if (!workspaces.isSuccess) {
    return (
      <Page>
        {workspaces.isError ? (
          <InlineAlert
            message="Couldn't load workspaces"
            onRetry={() => void workspaces.refetch()}
          />
        ) : (
          <Skeleton lines={8} />
        )}
      </Page>
    );
  }

  return (
    <Page>
      <PageHeader
        eyebrow="Workspace"
        title="Material"
        subtitle="Author and compare immutable workspace content."
        actions={
          workspaceId ? (
            <Button onPress={() => setShowNew(true)} isDisabled={create.isPending || disconnected}>
              New Material
            </Button>
          ) : undefined
        }
      />
      <MaterialSurfaceBody
        workspaceId={workspaceId}
        materials={materials.data}
        selectedMaterialId={selectedMaterialId}
        routeMaterialId={routeMaterialId}
        threadId={threadId}
        onSelect={(id) =>
          navigate(
            `/materials/${encodeURIComponent(routeWorkspaceId)}/${encodeURIComponent(threadId)}/${encodeURIComponent(id)}`
          )
        }
        create={create}
        showNew={showNew}
        disconnected={disconnected}
        materialsLoading={materials.isLoading}
        materialsError={materials.isError}
        onRetryMaterials={() => void materials.refetch()}
        onNew={() => setShowNew(true)}
        onCancel={() => setShowNew(false)}
      />
      {workspaceId ? (
        <ThreadMaterialPanel
          workspaceId={workspaceId}
          threadId={threadId}
          materialId={selectedMaterialId}
        />
      ) : null}
    </Page>
  );
}

/**
 * Renders the Material list and creation/details state within one route.
 *
 * @param props Material read state and registered route context.
 * @param props.threadId Exact Thread from the registered Material route.
 * @returns The selected Material surface state.
 */
function MaterialSurfaceBody({
  workspaceId,
  materials,
  selectedMaterialId,
  routeMaterialId,
  threadId,
  onSelect,
  create,
  showNew,
  disconnected,
  materialsLoading,
  materialsError,
  onRetryMaterials,
  onNew,
  onCancel,
}: {
  workspaceId: string | null;
  materials: WorkspaceMaterial[] | undefined;
  selectedMaterialId: string | null;
  routeMaterialId: string | undefined;
  threadId: string;
  onSelect: (materialId: string) => void;
  create: ReturnType<typeof useCreateWorkspaceMaterial>;
  showNew: boolean;
  disconnected: boolean;
  materialsLoading: boolean;
  materialsError: boolean;
  onRetryMaterials: () => void;
  onNew: () => void;
  onCancel: () => void;
}) {
  if (!workspaceId) return <EmptyState icon="file" title="Choose a Workspace first" />;

  const listedMaterials = materials ?? [];
  // The open Material id, never the list row object. A late list must not change this key.
  const editorMaterialId = routeMaterialId ?? (materials ? selectedMaterialId : null);
  const newMaterialForm = showNew ? (
    <NewMaterialForm
      isPending={create.isPending}
      disconnected={disconnected}
      createError={create.isError}
      onCancel={onCancel}
      onCreate={(input) =>
        create.mutate(input, {
          onSuccess: ({ materialId }) => {
            onCancel();
            onSelect(materialId);
          },
        })
      }
    />
  ) : null;

  if (!editorMaterialId && materialsLoading && !materials) return <Skeleton lines={5} />;
  if (!editorMaterialId && !materials) {
    return <InlineAlert message="Couldn't load Workspace Materials." onRetry={onRetryMaterials} />;
  }
  if (!editorMaterialId) {
    return (
      <>
        {newMaterialForm ?? (
          <EmptyState
            icon="file"
            title="Create your first Material"
            hint="Saved content stays in the Workspace until you explicitly save a revision."
            action={
              <Button onPress={onNew} isDisabled={disconnected}>
                New Material
              </Button>
            }
          />
        )}
        {materialsError ? (
          <InlineAlert
            message="The Material list could not be refreshed."
            onRetry={onRetryMaterials}
          />
        ) : null}
      </>
    );
  }

  const showCatalog = listedMaterials.length > 0;
  return (
    <>
      {newMaterialForm}
      {/* The editor stays the second child so replacing the list slot does not remount it. */}
      <div
        className={
          showCatalog ? 'grid min-h-0 gap-6 lg:grid-cols-[220px_minmax(0,1fr)]' : 'flex flex-col'
        }
      >
        <div>
          {showCatalog ? (
            <Card>
              <Eyebrow>Workspace Materials</Eyebrow>
              <div className="mt-3 flex max-h-72 flex-col gap-1 overflow-y-auto">
                {listedMaterials.map((material) => (
                  <ToggleButton
                    key={material.materialId}
                    size="sm"
                    isQuiet
                    isSelected={material.materialId === selectedMaterialId}
                    className="justify-start rounded-ok text-left"
                    onPress={() => onSelect(material.materialId)}
                  >
                    <span className="truncate">{material.title}</span>
                  </ToggleButton>
                ))}
              </div>
            </Card>
          ) : !materials ? (
            materialsLoading ? (
              <Skeleton lines={5} />
            ) : (
              <InlineAlert
                message="Couldn't load Workspace Materials."
                onRetry={onRetryMaterials}
              />
            )
          ) : materialsError ? (
            <InlineAlert
              message="The Material list could not be refreshed."
              onRetry={onRetryMaterials}
            />
          ) : null}
        </div>
        <section
          aria-label="Material editor"
          className={showCatalog ? 'min-w-0' : 'order-first min-w-0'}
        >
          <MaterialDetail
            key={editorMaterialId}
            workspaceId={workspaceId}
            materialId={editorMaterialId}
            threadId={threadId}
            disconnected={disconnected}
          />
        </section>
      </div>
      {showCatalog && materialsError ? (
        <InlineAlert
          message="The Material list could not be refreshed."
          onRetry={onRetryMaterials}
        />
      ) : null}
      {showCatalog &&
      routeMaterialId &&
      !listedMaterials.some((material) => material.materialId === routeMaterialId) ? (
        <p className="text-xs text-fg-muted">
          The named Material is not in the current list; its server record is shown if available.
        </p>
      ) : null}
    </>
  );
}
