import type { CoreClient } from '@openkit/core-client';
import { useCoreClient } from '../../app/core-client';
import { useObservedQuery } from '../../primitives';
import { projectAepSnapshotDetail } from '../settings/data';
import { projectSafeValue } from '../settings/secret-safe';

type EnvironmentRecord = Awaited<
  ReturnType<CoreClient['operations']['environment.snapshot-list']>
>['items'][number];

/** What Core recorded when it started one run on a Worker. A field is null when the record does not hold it. */
export interface RunStart {
  id: string;
  threadId: string;
  startedAt: string;
  agentId: string;
  agentName: string | null;
  runtime: string;
  runtimeVersion: string | null;
  sandbox: string;
  image: { kind: 'reference'; ref: string } | { kind: 'build'; dockerfile: string } | null;
  imageDigest: string | null;
  skills: ReturnType<typeof projectAepSnapshotDetail>['skills'];
}

export const runStartsKey = (workspaceId: string, turnId: string) =>
  ['run-starts', workspaceId, turnId] as const;

const recorded = (value: unknown): string | null =>
  typeof value === 'string' && value ? (projectSafeValue(value) as string) : null;

function recordedImage(image: unknown): RunStart['image'] {
  const { kind, ref, input } = (image ?? {}) as {
    kind?: unknown;
    ref?: unknown;
    input?: { digest?: unknown };
  };
  const reference = recorded(ref);
  if (kind === 'reference' && reference) return { kind, ref: reference };
  const dockerfile = recorded(input?.digest);
  return kind === 'build' && dockerfile ? { kind, dockerfile } : null;
}

/** Takes the fields that a person may see from a record. The rest of the record is never copied. */
export function projectRunStart(record: EnvironmentRecord): RunStart {
  const { agent, runtime } = record.snapshot;
  return {
    id: record.snapshotId,
    threadId: record.threadId,
    startedAt: record.createdAt,
    agentId: projectSafeValue(record.agentId) as string,
    agentName: recorded(agent?.displayName),
    runtime: projectSafeValue(record.runtimeKind) as string,
    runtimeVersion: recorded(agent?.runtimeVersion),
    sandbox: projectSafeValue(record.backendKind) as string,
    image: recordedImage(runtime?.image),
    imageDigest: recorded(runtime?.environment?.imageDigest),
    skills: projectAepSnapshotDetail(record).skills,
  };
}

/** Every start that Core recorded for one run and that this person may see, oldest first. */
export function useRunStarts(workspaceId: string | null, turnId: string | null) {
  const client = useCoreClient();
  return useObservedQuery(
    {
      queryKey: runStartsKey(workspaceId ?? '', turnId ?? ''),
      queryFn: async () => {
        const { items } = await client.operations['environment.snapshot-list']({
          workspaceId: workspaceId as string,
          turnId: turnId as string,
        });
        return items.map(projectRunStart);
      },
      enabled: Boolean(workspaceId && turnId),
    },
    {
      staleAfterMs: 60_000,
      scope: workspaceId ? { kind: 'workspace', workspaceId } : [],
    }
  );
}
