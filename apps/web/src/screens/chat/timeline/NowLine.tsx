import { timelineCopy } from './copy';
import type { NowModel } from './now';
import { useSandboxDrainNotice } from './sandbox-drain';

/** The Now line. Hidden leaves the header to say when the run finished. */
export function NowLine({
  model,
  emphasize,
  reducedMotion = false,
}: {
  model: NowModel;
  emphasize: boolean;
  reducedMotion?: boolean;
}) {
  const drain = useSandboxDrainNotice();
  if (model.kind === 'hidden' && !drain) return null;
  const unknown = !drain && model.kind === 'unavailable';
  const accent = !drain && model.kind === 'waiting-for-you' && emphasize;
  const live =
    !drain && !reducedMotion && (model.kind === 'step' || model.kind === 'thinking') && model.live;
  return (
    <p
      data-now={drain ? 'sandbox-drain' : model.kind}
      className={`ok-meta flex items-center gap-2 ${accent ? 'text-accent' : ''} ${unknown ? 'text-notice-fg' : ''}`}
      {...(accent ? { 'data-emphasis': 'true' } : {})}
    >
      <span className="ok-now-dot" data-live={live ? 'true' : 'false'} aria-hidden="true" />
      {unknown ? (
        <span className="text-notice-fg" aria-hidden="true">
          {timelineCopy.unknownMark}
        </span>
      ) : null}
      <span>{drain ?? model.text}</span>
    </p>
  );
}
