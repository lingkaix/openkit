import type { ThreadTimelineResponse } from '@openkit/app-api-schemas';
import { Button, Dialog, DialogTrigger, Popover } from 'react-aria-components';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ActionButton } from '../../../primitives';
import { timelineCopy } from './copy';
import { digestAnchorLocation, type TimelineDigest, visibleDigest } from './digest';
import { timelineJump } from './window';

/** Jump from the top edge to the oldest new message that Core located outside this window. */
export function EarlierMessages({
  recorded,
}: {
  recorded: ThreadTimelineResponse['earlierUnread'];
}) {
  const location = useLocation();
  if (!recorded?.oldest || recorded.count <= 0) return null;
  const target = timelineJump({
    pathname: location.pathname,
    search: location.search,
    jump: { kind: 'item', itemId: recorded.oldest.itemId },
  });
  return (
    <Link
      to={{ pathname: target.pathname, search: target.search }}
      replace
      className="inline-flex min-h-control-md items-center self-start text-sm font-medium text-accent-content underline"
    >
      Earlier new messages · Load
    </Link>
  );
}

/** One reading boundary and the server digest. Unknown history is not a count. */
export function CatchUpDivider({
  digest = null,
  compact = false,
  onActivate,
}: {
  /** Accepted so existing callers still typecheck. It does not paint a count. */
  count?: number;
  /** Accepted so existing callers still typecheck. The divider jumps from `recorded.oldest`. */
  onEarlierUnread?: () => void;
  /** Digest from the timeline window that renders this divider. */
  digest?: TimelineDigest | null;
  compact?: boolean;
  /** Accepted so existing callers still typecheck. Omission is already unknown. */
  earlierUnreadUnresolved?: boolean;
  /** Marks the visible jump so focus lands on this divider after navigation. */
  onActivate?: () => void;
}) {
  const shown = digest;
  const location = useLocation();
  const catchUp = timelineJump({
    pathname: location.pathname,
    search: location.search,
    jump: { kind: 'catch-up' },
  });
  return (
    <fieldset
      data-catch-up-divider=""
      data-voice="fact"
      data-digest-coverage={shown?.coverage}
      className={
        compact
          ? '@container absolute inset-x-0 top-full m-0 flex h-7 pointer-coarse:mt-2 min-w-0 items-center gap-2 border-0 p-0 text-xs text-fg-muted'
          : 'ok-catch-up ok-voice-fact m-0 min-w-0 border-0 p-0'
      }
      aria-label={timelineCopy.newSinceHere}
    >
      <p className={compact ? 'min-w-0 flex-1' : 'ok-meta'}>
        <Link
          to={{ pathname: catchUp.pathname, search: catchUp.search }}
          replace
          className={
            compact ? 'flex h-7 items-center gap-2 whitespace-nowrap' : 'inline-flex items-center'
          }
          aria-keyshortcuts="Control+Shift+3"
          onClick={onActivate}
        >
          <span className={compact ? 'sr-only @2xs:not-sr-only' : undefined}>
            {timelineCopy.newSinceHere}
          </span>
          {compact ? <span className="h-px flex-1 bg-border-strong" /> : null}
        </Link>
      </p>
      {compact && shown && (shown.lines.length > 0 || shown.coverage === 'partial') ? (
        <DialogTrigger>
          <Button className="h-full shrink-0 font-bold text-accent-content underline">
            {timelineCopy['digest-line']}
          </Button>
          <Popover className="ok-popover z-20 max-h-72 w-64 overflow-auto text-fg">
            <Dialog aria-label={timelineCopy['digest-line']}>
              {({ close }) => <DigestLines digest={shown} onJump={close} />}
            </Dialog>
          </Popover>
        </DialogTrigger>
      ) : shown ? (
        <DigestLines digest={shown} />
      ) : null}
    </fieldset>
  );
}

function DigestLines({ digest, onJump }: { digest: TimelineDigest; onJump?: () => void }) {
  const view = visibleDigest(digest);
  const navigate = useNavigate();
  const location = useLocation();
  if (view.lines.length === 0 && !view.partial) return null;
  return (
    <>
      {view.lines.length > 0 ? (
        <ul
          data-digest-lines=""
          className="m-0 flex w-full basis-full list-none flex-col gap-1 p-0 pointer-coarse:gap-3.5"
        >
          {view.lines.map((line) => (
            <li key={line.kind}>
              <ActionButton
                isQuiet
                size="sm"
                data-digest-kind={line.kind}
                onPress={() => {
                  const target = digestAnchorLocation({
                    pathname: location.pathname,
                    search: location.search,
                    anchor: line.anchor,
                  });
                  onJump?.();
                  navigate({ pathname: target.pathname, search: target.search }, { replace: true });
                }}
              >
                {line.label}
              </ActionButton>
            </li>
          ))}
        </ul>
      ) : null}
      {view.partial ? <p className="ok-meta w-full basis-full">{view.partial}</p> : null}
    </>
  );
}
