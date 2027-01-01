import { ChangeStatus } from '../../app/ChangeStatus';
import { useConnection } from '../../app/core-client';
import { Button, Card, Eyebrow, InlineAlert, Skeleton } from '../../primitives';
import { useMaterialBinding, useThreadMaterial } from './data';

/** Projects the authoritative Thread Material binding, queue, and inclusion facts. */
export function ThreadMaterialPanel({
  workspaceId,
  threadId,
  materialId,
}: {
  workspaceId: string | null;
  threadId: string;
  materialId: string | null;
}) {
  const { failed, checking } = useConnection();
  const disconnected = failed || checking;
  const projection = useThreadMaterial(workspaceId, threadId);
  const material = projection.data?.material;
  const revisionId = material?.currentRevision?.revisionId;
  const queuedRevisionId = material?.latestQueuedRevisionId;
  const canExclude = material?.inclusionState === 'included' && Boolean(queuedRevisionId);

  const { changes, bind, unbind, exclude, restore, state } = useMaterialBinding(
    workspaceId,
    threadId,
    material?.resource.materialId ?? materialId,
    queuedRevisionId
  );
  const retrying = state && changes.forms.retryRead(state);
  const conflict = state?.code === 'conflict' && state.status === 409;
  const notice = (
    <ChangeStatus
      changes={changes}
      state={state}
      refresh={() => projection.refetch({ throwOnError: true })}
      current={
        state?.looked && projection.isSuccess
          ? material
            ? `The Thread uses ${material.resource.title}. Inclusion: ${material.inclusionState}.`
            : 'No Material is bound now.'
          : undefined
      }
      refused={
        conflict ? (
          <InlineAlert
            message="This Thread Material changed since it was opened."
            onRetry={() => {
              if (changes.get(state.key) === state) changes.dismiss(state.key);
              void projection.refetch();
            }}
          />
        ) : undefined
      }
    />
  );
  if (projection.isLoading && !projection.data) {
    return (
      <Card>
        <div className="flex flex-col gap-3">
          <Eyebrow>Thread Material</Eyebrow>
          {notice}
          <Skeleton lines={6} />
        </div>
      </Card>
    );
  }

  if (!projection.data) {
    return (
      <section aria-label="Thread Material">
        {notice}
        <InlineAlert
          message="Couldn't load Thread Material."
          onRetry={() => void projection.refetch()}
        />
      </section>
    );
  }

  return (
    <section aria-label="Thread Material">
      <Card>
        <div className="flex flex-col gap-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <Eyebrow>Thread Material</Eyebrow>
              <p className="mt-1 text-sm text-fg-muted">
                Authoritative binding and worker-context state for this Thread.
              </p>
            </div>
            <span className="font-mono text-xs text-fg-muted">{threadId}</span>
          </div>

          {projection.isError && !retrying ? (
            <InlineAlert
              message="The latest Thread Material projection could not be refreshed."
              onRetry={() => void projection.refetch()}
            />
          ) : null}

          {notice}
          <dl className="grid gap-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-xs font-bold uppercase tracking-wide text-fg-muted">Binding</dt>
              <dd className="mt-1 capitalize text-fg">{material ? 'bound' : 'unbound'}</dd>
            </div>
            <div>
              <dt className="text-xs font-bold uppercase tracking-wide text-fg-muted">Inclusion</dt>
              <dd className="mt-1 capitalize text-fg">
                {material?.inclusionState ?? 'Unknown / none / not available'}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-bold uppercase tracking-wide text-fg-muted">
                Current revision
              </dt>
              <dd className="mt-1 font-mono text-xs text-fg">
                {revisionId ?? 'Unknown / none / not available'}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-bold uppercase tracking-wide text-fg-muted">
                Queued revision
              </dt>
              <dd className="mt-1 font-mono text-xs text-fg">
                {queuedRevisionId ?? 'Unknown / none / not available'}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-bold uppercase tracking-wide text-fg-muted">
                Worker-seen revision
              </dt>
              <dd className="mt-1 font-mono text-xs text-fg">
                {material?.lastWorkerSeenRevisionId ?? 'Unknown / none / not available'}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-bold uppercase tracking-wide text-fg-muted">
                Current-turn revision
              </dt>
              <dd className="mt-1 font-mono text-xs text-fg">
                {material?.currentTurnRevisionId ?? 'Unknown / none / not available'}
              </dd>
            </div>
          </dl>
          <div className="flex flex-wrap gap-2">
            {!material ? (
              <Button isDisabled={disconnected || !bind.send} onPress={() => void bind.send?.()}>
                Bind Material
              </Button>
            ) : (
              <>
                <Button
                  variant="secondary"
                  isDisabled={disconnected || !unbind.send}
                  onPress={() => void unbind.send?.()}
                >
                  Unbind
                </Button>
                {material.inclusionState === 'included' ? (
                  <Button
                    variant="negative"
                    fillStyle="outline"
                    isDisabled={disconnected || !canExclude || !exclude.send}
                    onPress={() => void exclude.send?.()}
                  >
                    Exclude
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    isDisabled={disconnected || !restore.send}
                    onPress={() => void restore.send?.()}
                  >
                    Restore
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      </Card>
    </section>
  );
}
