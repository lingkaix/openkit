import type { GetArtifactResponse } from '@openkit/core-client';
import { useCoreClient } from '../../app/core-client';
import { Card, Eyebrow, InlineAlert, Skeleton } from '../../primitives';
import { InlineOutput, utf8ByteLength } from '../../primitives/inline-output';
import type { ArtifactReview } from '../goal/data';
import {
  useMaterialProposalText,
  useWorkspaceMaterial,
  useWorkspaceMaterialRevision,
} from './data';

/**
 * Renders one exact reviewed Artifact proposal against its recorded Material base.
 *
 * A typed conflict adds the current immutable Material revision as a third region;
 * no comparison result or client state becomes write authority.
 */
export function ProposalReview({
  workspaceId,
  review,
  artifact,
  conflict,
  onRefresh,
}: {
  workspaceId: string;
  review: ArtifactReview;
  artifact: GetArtifactResponse | null;
  conflict: boolean;
  onRefresh: () => void;
}) {
  const client = useCoreClient();
  const proposal = review.materialProposal;
  const material = useWorkspaceMaterial(
    workspaceId,
    conflict && proposal ? proposal.materialId : null
  );
  const baseRevision = useWorkspaceMaterialRevision(
    workspaceId,
    proposal?.materialId ?? null,
    proposal?.baseRevisionId ?? null
  );
  const currentRevision = useWorkspaceMaterialRevision(
    workspaceId,
    conflict && proposal ? proposal.materialId : null,
    conflict ? (material.data?.material.currentRevisionId ?? null) : null
  );
  const fileProposal = Boolean(proposal && artifact?.content.format === 'file');
  const proposalText = useMaterialProposalText(workspaceId, fileProposal ? artifact : null);
  const proposalHref = client.artifactFiles.browserDownloadUrl({
    workspaceId,
    artifactId: review.artifactId,
    artifactVersion: review.artifactVersion,
  });
  const proposalBody = fileProposal
    ? (proposalText.data ?? null)
    : artifact
      ? artifact.content.format === 'markdown' || artifact.content.format === 'text'
        ? artifact.content.body
        : JSON.stringify(artifact.content, null, 2)
      : null;

  if (artifact && proposal && baseRevision.isLoading) {
    return (
      <Card className="mx-auto max-w-[760px]" aria-busy="true">
        <Skeleton lines={6} />
      </Card>
    );
  }

  return (
    <Card className="mx-auto flex max-w-[760px] flex-col gap-5">
      <section aria-label={artifact ? 'Reviewed artifact proposal' : 'Historical artifact review'}>
        <Eyebrow>{artifact ? 'Reviewed artifact proposal' : 'Historical artifact review'}</Eyebrow>
        <p className="mt-2 font-mono text-xs text-fg-muted">{review.contentDigest}</p>
        {fileProposal && (proposalText.isPending || proposalText.isFetching) ? (
          <div aria-busy="true">
            <p className="mt-3 text-sm text-fg-muted">Loading reviewed proposal text.</p>
            <Skeleton lines={3} />
          </div>
        ) : fileProposal && proposalText.isError ? (
          <InlineAlert
            message="Couldn't load the reviewed proposal text."
            onRetry={() => void proposalText.refetch()}
          />
        ) : proposalBody ? (
          <InlineOutput byteLength={utf8ByteLength(proposalBody)} href={proposalHref}>
            <pre className="mt-3 whitespace-pre-wrap font-sans text-sm leading-relaxed text-fg">
              {proposalBody}
            </pre>
          </InlineOutput>
        ) : (
          <p className="mt-3 text-sm text-fg-muted">
            The reviewed version body is unavailable. Decision evidence remains below.
          </p>
        )}
      </section>

      {proposal ? (
        <section aria-label="Recorded base revision" className="border-t border-separator pt-5">
          <Eyebrow>Recorded base revision</Eyebrow>
          {baseRevision.data ? (
            <>
              <p className="mt-2 font-mono text-xs text-fg-muted">
                {baseRevision.data.revision.revisionId} · {baseRevision.data.revision.contentDigest}
              </p>
              <InlineOutput byteLength={utf8ByteLength(baseRevision.data.revision.content)}>
                <pre className="mt-3 whitespace-pre-wrap font-sans text-sm leading-relaxed text-fg">
                  {baseRevision.data.revision.content}
                </pre>
              </InlineOutput>
            </>
          ) : (
            <p className="mt-2 text-sm text-negative-fg">
              The recorded base revision could not be loaded.
            </p>
          )}
        </section>
      ) : null}

      {conflict && (!material.data || !currentRevision.data) ? (
        <div className="border-t border-separator pt-5" aria-busy="true">
          <Skeleton lines={3} />
        </div>
      ) : null}

      {conflict && currentRevision.data ? (
        <>
          <InlineAlert
            message="The Material changed since the proposal base. Both versions remain unchanged."
            onRetry={onRefresh}
          />
          <section
            aria-label="Current material revision"
            className="border-t border-separator pt-5"
          >
            <Eyebrow>Current material revision</Eyebrow>
            <p className="mt-2 font-mono text-xs text-fg-muted">
              {currentRevision.data.revision.revisionId} ·{' '}
              {currentRevision.data.revision.contentDigest}
            </p>
            <InlineOutput byteLength={utf8ByteLength(currentRevision.data.revision.content)}>
              <pre className="mt-3 whitespace-pre-wrap font-sans text-sm leading-relaxed text-fg">
                {currentRevision.data.revision.content}
              </pre>
            </InlineOutput>
          </section>
        </>
      ) : null}
    </Card>
  );
}
