import { fillCopy, timelineCopy } from './copy';
import type { AlignmentModel } from './header';
import { formatAbsolute } from './time';

/** Task alignment: objective, plan progress across runs, and status. Other profiles render nothing. */
export function AlignmentHeader({
  model,
  showStatus = true,
}: {
  model: AlignmentModel | null;
  showStatus?: boolean;
}) {
  if (!model || (!model.objective && !model.progress && !showStatus)) return null;
  return (
    <div data-alignment="task" className="flex flex-col gap-1">
      {model.objective ? (
        <p className="ok-prose max-h-24 overflow-y-auto">
          {fillCopy(timelineCopy.taskObjective, { objective: model.objective })}
        </p>
      ) : null}
      {model.progress ? (
        <p className="ok-meta">
          {model.progress}
          {model.staleLabel && model.planCreatedAt ? (
            <>
              {' · '}
              <time dateTime={model.planCreatedAt} title={formatAbsolute(model.planCreatedAt)}>
                {model.staleLabel}
              </time>
            </>
          ) : null}
        </p>
      ) : null}
      {showStatus ? (
        <p className="ok-meta">
          {fillCopy(timelineCopy.taskStatus, { status: model.statusLabel })}
        </p>
      ) : null}
    </div>
  );
}
