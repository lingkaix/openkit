import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChangeStatus } from '../../app/ChangeStatus';
import { useConnection, useCoreClient } from '../../app/core-client';
import { useSentChanges } from '../../app/sent-change';
import { InlineAlert, Page, PageHeader } from '../../primitives';
import { InstalledOutsideSystems } from './InstalledOutsideSystems';
import { OutsideSystemReview } from './OutsideSystemReview';
import { type ActivationStepKey, SECRET_UNCONFIRMED, STEP_LABELS } from './outside-systems-model';

export function OutsideSystemsScreen() {
  const changes = useSentChanges(useCoreClient());
  const connection = useConnection();
  const [searchParams] = useSearchParams();
  const address = searchParams.toString();
  const [start, setStart] = useState<{
    readonly review: number;
    readonly proposalText: string;
    /** The proposal link this page has already used. Loading it again would replace the kept text. */
    readonly usedAddress: string | null;
  }>({ review: 0, proposalText: '', usedAddress: null });
  const [installedEntryId, setInstalledEntryId] = useState('');

  function handleStop(proposalText: string) {
    setStart({ review: start.review + 1, proposalText, usedAddress: address });
  }

  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="Outside systems"
        subtitle="Check what a proposed outside system can read and change without contacting it, then turn it on step by step for chosen Workspaces."
      />

      {connection.failed ? (
        <InlineAlert
          message="Disconnected from OpenKit. Wait for the connection to return or select Retry before changing Server settings."
          onRetry={connection.retry}
        />
      ) : null}

      <div className="flex flex-col gap-6">
        {changes.unshown('connector-review').map((state) => {
          const { entryId, step } = state.context as { entryId: string; step: ActivationStepKey };
          return (
            <section key={state.requestId}>
              <p>
                {entryId} · {STEP_LABELS[step]}
              </p>
              {step === 'secret' ? <p>{SECRET_UNCONFIRMED}</p> : null}
              <ChangeStatus fallback allowRepeat={false} changes={changes} state={state} />
            </section>
          );
        })}
        <OutsideSystemReview
          key={start.review}
          initialProposalText={start.proposalText}
          usedAddress={start.usedAddress}
          installedEntryId={installedEntryId}
          onStop={handleStop}
        />
        <InstalledOutsideSystems entryId={installedEntryId} onEntryIdChange={setInstalledEntryId} />
      </div>
    </Page>
  );
}
