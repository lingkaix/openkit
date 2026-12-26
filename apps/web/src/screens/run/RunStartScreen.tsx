import type { ReactNode } from 'react';
import { useSurfaceParams } from '../../app/route-params';
import { Card, EmptyState, InlineAlert, Page, PageHeader, Skeleton } from '../../primitives';
import { useThreadAudience } from '../chat/timeline/audience';
import { BackLink } from '../chat/timeline/BackLink';
import { type RunStart, useRunStarts } from './data';

const NOT_RECORDED = 'Not recorded';

/** Why a Skill was given to the run, in words. */
const SKILL_REASON: Record<string, string> = {
  run: 'Chosen for this run',
  setup: 'Chosen in the setup of the Agent',
  pin: 'Pinned in the Workspace',
  current: 'Current version in the catalog',
};

/**
 * `/w/:workspaceId/t/:threadId/runs/:turnId/environment`: what each start of one run was given.
 *
 * A run that does not exist, a run that this person may not see and a run without a record give the
 * same page, because Core gives the same answer for them.
 */
export function RunStartScreen() {
  const { workspaceId = '', threadId = '', turnId = '' } = useSurfaceParams('run-environment');
  const audience = useThreadAudience([workspaceId]);
  const starts = useRunStarts(workspaceId, turnId);
  const shown =
    starts.kind === 'observed' ? starts.data.filter((start) => start.threadId === threadId) : [];

  return (
    <Page>
      <div className="flex flex-col gap-2">
        <BackLink
          workspaceId={workspaceId}
          threadId={threadId}
          turnId={turnId}
          audience={audience.sourceFor(threadId)}
        />
        <PageHeader
          title="How this run started"
          subtitle="Recorded when the run started. The settings of today can be different."
        />
      </div>
      {starts.kind === 'loading' ? (
        <Skeleton lines={6} />
      ) : starts.kind === 'failed' || (starts.kind === 'observed' && starts.retained) ? (
        <InlineAlert
          message="Couldn't read what was recorded for this run."
          onRetry={() => void starts.refetch()}
        />
      ) : shown.length === 0 ? (
        <EmptyState
          icon="search"
          title="Nothing to show for this run"
          hint="No start is recorded that you can see. A run that didn't use a Worker has none."
        />
      ) : (
        shown.map((start, index) => (
          <Start
            key={start.id}
            start={start}
            title={shown.length === 1 ? 'Start' : `Start ${index + 1} of ${shown.length}`}
          />
        ))
      )}
    </Page>
  );
}

function Start({ start, title }: { start: RunStart; title: string }) {
  const { image, skills } = start;
  return (
    <Card>
      <section aria-label={title} className="flex flex-col gap-4">
        <h2 className="text-sm font-bold text-fg-strong">{title}</h2>
        <dl className="flex flex-col gap-3">
          <Fact name="Time">
            <time dateTime={start.startedAt}>
              {new Date(start.startedAt).toLocaleString(undefined, { timeZoneName: 'short' })}
            </time>
          </Fact>
          <Fact name="Agent">{start.agentName ?? start.agentId}</Fact>
          <Fact name="Runtime">{start.runtime}</Fact>
          <Fact name="Runtime version">{start.runtimeVersion ?? NOT_RECORDED}</Fact>
          <Fact name="Sandbox">{start.sandbox}</Fact>
          <Fact name="Image">
            {image === null
              ? NOT_RECORDED
              : image.kind === 'reference'
                ? image.ref
                : `Built from the Dockerfile ${image.dockerfile}`}
          </Fact>
          <Fact name="Image digest">{start.imageDigest ?? NOT_RECORDED}</Fact>
          <Fact name="Skills">
            {skills === null ? (
              NOT_RECORDED
            ) : skills.length === 0 ? (
              'None'
            ) : (
              <ul className="flex flex-col gap-3">
                {skills.map((skill) => (
                  <li key={`${skill.id}:${skill.digest}`}>
                    <p>{skill.id}</p>
                    <p className="text-xs text-fg-muted">{skill.digest}</p>
                    <p className="text-xs text-fg-muted">
                      {skill.selectionSource
                        ? SKILL_REASON[skill.selectionSource]
                        : 'Why it was chosen is not recorded'}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Fact>
        </dl>
      </section>
    </Card>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="grid gap-x-6 text-sm min-[800px]:grid-cols-[10rem_minmax(0,1fr)]">
      <dt className="text-fg-muted">{name}</dt>
      <dd className="min-w-0 text-fg [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}
