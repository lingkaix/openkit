import type { GoalCard } from '@openkit/protocol/retained';
import type {
  IncompleteBoardChangeProposal,
  IncompleteCompletionProposal,
  NamedCardRef,
  ParsedBoardChangeProposal,
  ParsedCompletionProposal,
} from './goal-proposals';

function CardRefText({ item }: { readonly item: NamedCardRef }) {
  return (
    <span>
      {item.title ? (
        <>
          <span className="font-medium text-fg-strong">{item.title}</span>{' '}
          <span className="font-mono text-[11px] text-fg-muted">
            ({item.id}
            {item.revision !== undefined ? ` · rev ${item.revision}` : ''})
          </span>
        </>
      ) : (
        <span className="font-mono text-fg-strong">
          {item.id}
          {item.revision !== undefined ? ` (rev ${item.revision})` : ''}
        </span>
      )}
    </span>
  );
}

/** Discloses every operation, replacement mapping, group, and input of a board change proposal. */
export function BoardChangeProposalDetails({
  parsed,
}: {
  readonly parsed: ParsedBoardChangeProposal | IncompleteBoardChangeProposal;
}) {
  if (!parsed.complete) {
    return (
      <div className="space-y-1 text-xs text-fg-muted">
        {parsed.summary ? <p>{parsed.summary}</p> : null}
        <p className="text-notice-fg">Full details of this change are not available to review.</p>
      </div>
    );
  }

  return (
    <div className="space-y-2 text-xs text-fg-muted">
      <p className="text-sm text-fg-strong">{parsed.summary}</p>
      <p className="font-bold text-fg-strong">Proposed changes ({parsed.operations.length}):</p>
      <ul className="space-y-2 pl-4 list-disc">
        {parsed.operations.map((op) => (
          <li key={op.key} className="space-y-1">
            <div>
              <span className="font-bold text-fg-strong">{op.heading}</span>
              {op.primaryRef ? (
                <>
                  {': '}
                  <CardRefText item={op.primaryRef} />
                </>
              ) : null}
            </div>
            {op.sources && op.sources.length > 0 ? (
              <div className="pl-2">
                <span className="font-bold text-fg-strong">Replaces: </span>
                {op.sources.map((source, index) => (
                  <span key={`${source.id}:${source.revision ?? ''}`}>
                    {index > 0 ? ', ' : null}
                    <CardRefText item={source} />
                  </span>
                ))}
              </div>
            ) : null}
            {op.replacements && op.replacements.length > 0 ? (
              <div className="pl-2">
                <span className="font-bold text-fg-strong">Replaced by: </span>
                {op.replacements.map((replacement, index) => (
                  <span key={replacement.id}>
                    {index > 0 ? ', ' : null}
                    <CardRefText item={replacement} />
                  </span>
                ))}
              </div>
            ) : null}
            {op.fields.length > 0 ? (
              <dl className="space-y-0.5 pl-2">
                {op.fields.map((field) => (
                  <div key={`${op.key}:${field.label}`}>
                    <dt className="inline font-bold text-fg-strong">{field.label}: </dt>
                    <dd className="inline break-words">
                      {field.refs && field.refs.length > 0
                        ? field.refs.map((ref, index) => (
                            <span key={`${ref.id}:${ref.revision ?? ''}`}>
                              {index > 0 ? ', ' : null}
                              <CardRefText item={ref} />
                            </span>
                          ))
                        : field.value}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Discloses every accepted card with its exact delivery, unresolved work, and evidence before acceptance. */
export function CompletionAcceptanceDetails({
  parsed,
  cards: _cards,
}: {
  readonly parsed: ParsedCompletionProposal | IncompleteCompletionProposal;
  readonly cards: readonly GoalCard[];
}) {
  if (!parsed.complete) {
    return (
      <div className="space-y-1 text-xs text-fg-muted">
        {parsed.summary ? <p>{parsed.summary}</p> : null}
        <p className="text-notice-fg">
          Full details of this completion are not available to review.
        </p>
      </div>
    );
  }

  const { candidate, acceptedCards } = parsed;
  return (
    <div className="space-y-2 text-xs text-fg-muted">
      <p className="text-sm text-fg-strong">{candidate.summary}</p>
      <p>
        <span className="font-bold text-fg-strong">
          Goal intent (rev {candidate.intentRevision}):{' '}
        </span>
        {candidate.intent}
      </p>
      <div className="space-y-1">
        <p className="font-bold text-fg-strong">Accepted cards ({acceptedCards.length}):</p>
        {acceptedCards.length === 0 ? (
          <p>None recorded.</p>
        ) : (
          <ul className="list-disc space-y-1 pl-5">
            {acceptedCards.map((entry) =>
              entry.unavailable ? (
                <li key={entry.key} className="text-fg-muted">
                  {entry.message}
                </li>
              ) : (
                <li key={`${entry.cardId}:${entry.deliveryItemId}`} className="space-y-0.5">
                  <div>
                    <CardRefText
                      item={{
                        id: entry.cardId,
                        title: entry.title,
                        revision: entry.cardRevision,
                      }}
                    />{' '}
                    <span className="font-mono text-[11px] text-fg-muted">
                      (requirement rev {entry.requirementRevision})
                    </span>
                  </div>
                  <div className="break-all pl-2">
                    <span className="font-bold text-fg-strong">Accepted delivery: </span>
                    <span className="font-mono">{entry.deliveryItemId}</span>
                  </div>
                  {entry.resultRefs.length > 0 ? (
                    <ul className="list-disc pl-6">
                      {entry.resultRefs.map((ref) => (
                        <li
                          key={`${ref.artifactId}:${ref.artifactVersion}:${ref.digest}`}
                          className="break-all font-mono text-[11px]"
                        >
                          Artifact {ref.artifactId} v{ref.artifactVersion} ({ref.digest})
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              )
            )}
          </ul>
        )}
      </div>
      {candidate.unresolvedWork.length > 0 ? (
        <div className="space-y-1">
          <p className="font-bold text-fg-strong">Unresolved work:</p>
          <ul className="list-disc pl-5">
            {candidate.unresolvedWork.map((work) => (
              <li key={work}>{work}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {candidate.evidence.length > 0 ? (
        <div className="space-y-1">
          <p className="font-bold text-fg-strong">Evidence:</p>
          <ul className="list-disc pl-5">
            {candidate.evidence
              .map((entry, position) => ({ entry, key: `ev:${position + 1}` }))
              .map(({ entry, key }) =>
                entry.kind === 'unavailable' ? (
                  <li key={key} className="text-fg-muted">
                    {entry.message}
                  </li>
                ) : (
                  <li
                    key={`${entry.kind}:${entry.id}:${entry.digest}`}
                    className="break-all font-mono"
                  >
                    {entry.kind} {entry.id} {entry.digest}
                  </li>
                )
              )}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
