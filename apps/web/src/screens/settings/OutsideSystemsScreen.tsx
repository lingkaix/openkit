import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useConnection } from '../../app/core-client';
import { Button, InlineAlert, Page, PageHeader } from '../../primitives';
import { InstalledOutsideSystems } from './InstalledOutsideSystems';
import { OutsideSystemReview } from './OutsideSystemReview';
import { type ActivationStepKey, STEP_LABELS } from './outside-systems-model';

/** A write that a person stopped waiting for. It is information only: nothing reads it. */
interface EndedAttempt {
  readonly id: number;
  readonly systemName: string;
  readonly step: ActivationStepKey;
}

/**
 * Check, review and turn on an outside system, and inspect the systems on the Server.
 *
 * Everything about a review lives in `OutsideSystemReview`. "Stop with outcome unknown" replaces
 * that component with a new one, so a stop is the same as closing the page and opening it again.
 * This component keeps the two exceptions: the proposal text and one line for each stop.
 */
export function OutsideSystemsScreen() {
  const connection = useConnection();
  const [searchParams] = useSearchParams();
  const address = searchParams.toString();
  const [start, setStart] = useState<{
    readonly review: number;
    readonly proposalText: string;
    /** The proposal link this page has already used. Loading it again would replace the kept text. */
    readonly usedAddress: string | null;
  }>({ review: 0, proposalText: '', usedAddress: null });
  const [endedAttempts, setEndedAttempts] = useState<readonly EndedAttempt[]>([]);
  const [installedEntryId, setInstalledEntryId] = useState('');

  function handleStop(proposalText: string, systemName: string, step: ActivationStepKey) {
    setEndedAttempts((current) => [...current, { id: start.review, systemName, step }]);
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

      {endedAttempts.length > 0 ? (
        <ul aria-label="Ended attempts" className="flex flex-col gap-2">
          {endedAttempts.map((item) => (
            <li
              key={item.id}
              className="flex flex-col gap-1 rounded-ok border border-separator px-3 py-2 text-sm text-fg"
            >
              <span className="font-bold text-fg-strong">{item.systemName}</span>
              <span>{STEP_LABELS[item.step]}</span>
              <span>We don't know whether this was carried out.</span>
              {item.step === 'secret' ? (
                <span>A secret may have been saved. Look under saved secrets.</span>
              ) : null}
              <Button
                variant="secondary"
                onPress={() =>
                  setEndedAttempts((current) => current.filter((line) => line.id !== item.id))
                }
              >
                I've checked
              </Button>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex flex-col gap-6">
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
