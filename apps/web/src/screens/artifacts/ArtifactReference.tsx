import { ApiCallError } from '@openkit/core-client';
import type { Item } from '@openkit/protocol';
import {
  type WorkspaceSyncReviewItem,
  WorkspaceSyncReviewItemSchema,
  workspaceSyncReviewPatchBytes,
} from '@openkit/protocol/retained';
import { Link } from 'react-router-dom';
import {
  ActionButton,
  Button,
  Dialog,
  DialogFooter,
  InlineAlert,
  ItemCard,
  Modal,
  Skeleton,
} from '../../primitives';
import { capInlineOutput, InlineOutput, utf8ByteLength } from '../../primitives/inline-output';
import { fillCopy } from '../chat/timeline/copy';
import { timelineNotices } from '../chat/timeline/notices';
import { useReviewComparisonScope } from '../workspace-sync/data';
import {
  ComparisonNote,
  FilesHereNow,
  filesComparison,
  PATCH_WORDS,
} from '../workspace-sync/files-comparison';
import { useArtifactVersion } from './data';

/** Recorded Artifact reference carried by a Thread Item. */
type ArtifactReferenceItem = Extract<Item, { type: 'artifact-reference' }>;

/** Exact retained-version address in the existing Artifact viewer. */
function exactArtifactHref(
  workspaceId: string,
  artifactId: string,
  artifactVersion: number
): string {
  const params = new URLSearchParams();
  params.set('workspaceId', workspaceId);
  params.set('artifact', artifactId);
  params.set('version', String(artifactVersion));
  return `/artifacts?${params.toString()}`;
}

/** Opens a Thread's exact Artifact reference from either the stream or its side index. */
export function ArtifactReference({
  item,
  onFollowUp,
  followUpUnavailableReason,
}: {
  item: ArtifactReferenceItem;
  /** Focus the owning Thread's existing Composer for a text follow-up. */
  onFollowUp?: () => void;
  /** Current reason the owning Composer cannot accept input. */
  followUpUnavailableReason?: string;
}) {
  const itemWorkspaceId = item.owner.kind === 'workspace' ? item.owner.workspaceId : null;
  const followUpReasonId = `follow-up-unavailable-${item.id}`;
  return (
    <ItemCard
      kind="neutral"
      title={item.title}
      meta={`Saved output · Version ${item.artifactVersion}`}
      actions={
        <>
          {itemWorkspaceId ? (
            <Link
              to={exactArtifactHref(itemWorkspaceId, item.artifactId, item.artifactVersion)}
              className="inline-flex items-center text-sm font-bold text-accent underline"
            >
              Open version {item.artifactVersion}
            </Link>
          ) : null}
          <Modal
            size="L"
            trigger={
              <Button size="sm" variant="secondary">
                View content
              </Button>
            }
          >
            <Dialog title={item.title}>
              <ArtifactContent item={item} />
              <DialogFooter>
                <Button slot="close" variant="secondary">
                  Close
                </Button>
              </DialogFooter>
            </Dialog>
          </Modal>
          {onFollowUp ? (
            <>
              <ActionButton
                size="sm"
                isQuiet
                isDisabled={Boolean(followUpUnavailableReason)}
                aria-describedby={followUpUnavailableReason ? followUpReasonId : undefined}
                onPress={onFollowUp}
              >
                Follow up
              </ActionButton>
              {followUpUnavailableReason ? (
                <span
                  id={followUpReasonId}
                  className="inline-flex items-center text-xs text-fg-muted"
                >
                  {followUpUnavailableReason}
                </span>
              ) : null}
            </>
          ) : null}
        </>
      }
    >
      {item.summary ? (
        <p className="text-xs text-fg-muted">
          {capInlineOutput(utf8ByteLength(item.summary), item.summary)}
        </p>
      ) : null}
    </ItemCard>
  );
}

/** Loads only while the dialog is mounted. The head read cannot replace the referenced version. */
function ArtifactContent({ item }: { item: ArtifactReferenceItem }) {
  const itemWorkspaceId = item.owner.kind === 'workspace' ? item.owner.workspaceId : null;
  const exact = useArtifactVersion(
    itemWorkspaceId ?? '',
    item.artifactId,
    item.artifactVersion,
    Boolean(itemWorkspaceId)
  );
  if (!itemWorkspaceId) {
    return <p>{fillCopy(timelineNotices.versionUnavailable, { version: item.artifactVersion })}</p>;
  }
  if (exact.isLoading) return <Skeleton lines={4} />;
  const notRetained =
    exact.isError && exact.error instanceof ApiCallError && exact.error.status === 404;
  if (notRetained) {
    const params = new URLSearchParams();
    params.set('workspaceId', itemWorkspaceId);
    params.set('artifact', item.artifactId);
    return (
      <div className="flex min-w-0 flex-col gap-2">
        <p>{fillCopy(timelineNotices.versionUnavailable, { version: item.artifactVersion })}</p>
        <Link
          to={`/artifacts?${params.toString()}`}
          className="inline-flex items-center text-sm font-bold text-accent underline"
        >
          {timelineNotices.openVersionList}
        </Link>
      </div>
    );
  }
  if (exact.isError || !exact.data) {
    return (
      <InlineAlert message="Couldn't load that artifact." onRetry={() => void exact.refetch()} />
    );
  }
  const artifact = exact.data.artifact;
  const { content } = artifact;
  const openHref = exactArtifactHref(itemWorkspaceId, item.artifactId, item.artifactVersion);
  let review = null;
  if (artifact.kind === 'diff' && content.format === 'json') {
    try {
      const parsed = WorkspaceSyncReviewItemSchema.safeParse({
        ...JSON.parse(content.body),
        artifactId: item.artifactId,
      });
      if (
        parsed.success &&
        itemWorkspaceId !== null &&
        parsed.data.changeSet.workspaceId === itemWorkspaceId &&
        parsed.data.review.workspaceId === itemWorkspaceId
      )
        review = parsed.data;
    } catch {
      // Non-review content remains readable as escaped text below.
    }
  }
  if (content.format === 'file') {
    return (
      <div className="flex min-w-0 flex-col gap-2 text-sm text-fg-muted">
        <p>
          Version {artifact.version} · {content.mediaType} · {content.byteLength.toLocaleString()}{' '}
          bytes
        </p>
        <p className="break-all">{artifact.contentDigest}</p>
        <p>Inspect this exact version in Artifacts to download its original bytes.</p>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-xs text-fg-muted">Version {artifact.version}</p>
      <p className="text-xs text-fg-muted">
        Type: {review ? 'Workspace change review' : artifact.kind}
      </p>
      {review ? (
        <>
          <RecordedReview review={review} openHref={openHref} />
          <details>
            <summary className="cursor-pointer">Full recorded content</summary>
            <InlineOutput byteLength={utf8ByteLength(content.body)} href={openHref}>
              <pre className="whitespace-pre-wrap text-xs">{content.body}</pre>
            </InlineOutput>
          </details>
        </>
      ) : (
        <InlineOutput byteLength={utf8ByteLength(content.body)} href={openHref}>
          <pre className="whitespace-pre-wrap text-xs">{content.body}</pre>
        </InlineOutput>
      )}
    </div>
  );
}

const RECORDED_NOUN = {
  changes: 'changes',
  'files-here-now': 'files',
  'recorded-patch': 'patch',
} as const;

/** The files of a recorded review. The Artifact does not hold what they were compared with. */
function RecordedReview({
  review,
  openHref,
}: {
  review: WorkspaceSyncReviewItem;
  openHref: string;
}) {
  const { workspaceId, id } = review.review;
  const scope = useReviewComparisonScope(workspaceId, id);
  if (scope.isPending) return <Skeleton lines={4} />;
  const comparison = filesComparison(scope.isError ? 'unreadable' : scope.data);
  const { view } = comparison;
  const patch = review.patchPayload ? workspaceSyncReviewPatchBytes(review.patchPayload) : null;
  return (
    <>
      <p>
        Recorded workspace {RECORDED_NOUN[view]}. Current review decisions are available in
        Workspace changes.
      </p>
      <ComparisonNote comparison={comparison} onRetry={() => void scope.refetch()} />
      <ul className="flex flex-col gap-2">
        {review.changeSet.changedPaths.map((path) => (
          <li key={path.path}>
            <p className="font-mono">
              {view === 'changes' && path.oldPath ? `${path.oldPath} → ` : ''}
              {path.path}
            </p>
            <p className="text-xs text-fg-muted">
              {[view === 'changes' ? path.status : null, path.binaryReview?.summary]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </li>
        ))}
      </ul>
      {view === 'recorded-patch' && patch ? <p>Recorded patch</p> : null}
      {patch ? (
        <InlineOutput byteLength={patch.byteLength} href={openHref}>
          {view === 'files-here-now' ? (
            <FilesHereNow patch={new TextDecoder().decode(patch)} />
          ) : (
            <pre className="overflow-x-auto whitespace-pre text-xs">
              {new TextDecoder().decode(patch)}
            </pre>
          )}
        </InlineOutput>
      ) : (
        <p>{PATCH_WORDS[view].none}</p>
      )}
    </>
  );
}
