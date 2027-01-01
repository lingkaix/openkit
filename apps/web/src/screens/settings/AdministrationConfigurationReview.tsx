import type {
  ApplyAdministrationConfigurationResponse,
  ConfigurationCandidateArtifact,
} from '@openkit/app-api-schemas';
import {
  PolicyConfigurationCandidateSchema,
  type PolicyConfigurationWarning,
  type ShippedContextPreset,
} from '@openkit/protocol';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { sha256DigestOfUtf8 } from '../../app/content-digest';
import { useCoreClient } from '../../app/core-client';
import { useChangeResult, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Card,
  Dialog,
  DialogFooter,
  Modal,
  StatusLight,
  type StatusTone,
} from '../../primitives';
import { chatKeys } from '../chat/data';
import { timelineCopy } from '../chat/timeline/copy';
import { configKeyId, serverConfigKey } from './config-draft';
import { useRecipient } from './setting-forms';

/**
 * An rc.8 Policy candidate, prepared before reviewContextDigest and originalEdit existed. It is only
 * shown and never applied, so its Policy documents stay stored JSON and need no older Policy form.
 */
export const PreUpdatePolicyConfigurationCandidateSchema = PolicyConfigurationCandidateSchema.omit({
  reviewContextDigest: true,
  originalEdit: true,
})
  .extend({
    changes: PolicyConfigurationCandidateSchema.shape.before,
    policyProposal: PolicyConfigurationCandidateSchema.shape.before,
  })
  .strict();
export type PreUpdatePolicyConfigurationCandidate = ReturnType<
  typeof PreUpdatePolicyConfigurationCandidateSchema.parse
>;

type ConfigurationCandidateDetails =
  | ConfigurationCandidateArtifact
  | PreUpdatePolicyConfigurationCandidate;

/** Exact private catalog candidate bound to one Artifact version and digest. */
export interface ConfigurationCandidate {
  candidate: {
    artifactId: string;
    artifactVersion: 1;
    contentDigest: string;
  };
  details: ConfigurationCandidateDetails;
  outcome: ApplyAdministrationConfigurationResponse | null;
  /** True only for a pre-update Policy candidate that remains readable but cannot be applied. */
  preparedBeforeUpdate?: boolean;
}

const applyCandidate = defineForm<
  {
    workspaceId: string;
    threadId: string;
    candidate: ConfigurationCandidate['candidate'];
    document: string;
  },
  Record<never, never>,
  null
>()({
  id: 'administration.configuration-apply',
  operation: 'administration.configuration-apply',
  home: () => 'administration',
  words: 'the configuration was applied',
  identity: (t) => [t.candidate.artifactId, t.candidate.contentDigest],
  things: (t) => [['candidate', t.candidate.artifactId], [t.document]],
  labels: {},
  fixedId: (t) => configurationRequestId(t.workspaceId, t.threadId, t.candidate),
  input: ({ candidate }) => ({
    candidate,
    confirmation: {
      action: 'administration.configuration.apply',
      contentDigest: candidate.contentDigest,
    },
  }),
  refresh: (cache, t) =>
    cache.invalidateQueries(
      { queryKey: chatKeys.items(t.workspaceId, t.threadId) },
      { throwOnError: true }
    ),
});

/** Human review and one-shot apply for an exact catalog candidate Artifact. */
export function AdministrationConfigurationReview({
  candidate,
  confirmationBlocked,
  hidden,
  threadId,
  workspaceId,
}: {
  candidate: ConfigurationCandidate;
  confirmationBlocked: boolean;
  hidden: boolean;
  threadId: string;
  workspaceId: string;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const changes = useSentChanges(client);
  const form = changes.forms.bind(
    applyCandidate,
    {
      workspaceId,
      threadId,
      candidate: candidate.candidate,
      document: configKeyId(
        serverConfigKey(candidate.details.targetFamily, candidate.details.targetId)
      ),
    },
    { values: {}, revision: null },
    queryClient
  );
  const { state, key } = form;
  const recipient = useRecipient(key);
  const [applied, setApplied] = useState<ApplyAdministrationConfigurationResponse>();
  useChangeResult(changes, key, 'administration.configuration-apply', (_, result) => {
    if (result) setApplied(result);
  });
  useEffect(() => {
    if (!hidden && candidate.outcome) changes.configurationReceipt(key, candidate.outcome);
  }, [candidate.outcome, changes, hidden, key]);
  const recorded = candidate.outcome ?? applied ?? null;
  const refresh = () =>
    queryClient.invalidateQueries(
      { queryKey: chatKeys.items(workspaceId, threadId) },
      { throwOnError: true }
    );
  const preparedBeforeUpdate = candidate.preparedBeforeUpdate === true;
  const attempted = !!state || recorded !== null;
  const blocked = hidden || confirmationBlocked || !form.send || attempted || preparedBeforeUpdate;
  const status = configurationStatus(recorded, attempted, preparedBeforeUpdate);

  function submitApply() {
    if (blocked) return;
    void form.send?.(undefined, { signal: recipient() }).then((result) => {
      if (result && result.phase !== 'confirmed') void refresh().catch(() => {});
    });
  }

  // Keep the open confirmation mounted. A failed read hides facts and blocks Apply inside it.
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          {hidden ? (
            <p className="text-sm text-fg">{timelineCopy.hiddenCandidate}</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-heading text-fg-strong">
                  Prepared configuration change
                </h2>
                <StatusLight tone={status.tone}>{status.label}</StatusLight>
              </div>
              <p className="mt-1 text-sm text-fg">
                {targetLabel(candidate.details)} · base revision{' '}
                {candidate.details.expectedRevision}
              </p>
            </>
          )}
        </div>
        {preparedBeforeUpdate ? null : (
          <Modal trigger={<Button isDisabled={blocked}>Review configuration</Button>}>
            <Dialog title="Apply configuration?">
              {hidden ? (
                <p>{timelineCopy.hiddenCandidate}</p>
              ) : (
                <>
                  <CandidateFacts candidate={candidate} />
                  <p className="break-all text-xs text-fg-muted">
                    Exact confirmation: administration.configuration.apply ·{' '}
                    {candidate.candidate.contentDigest}
                  </p>
                  <p className="font-bold text-negative-fg">
                    This writes the exact catalog metadata shown below. Persistence is not a live
                    reload, and an unknown reload requires inspection of a fresh candidate.
                  </p>
                </>
              )}
              <DialogFooter>
                <Button slot="close" variant="secondary">
                  Cancel
                </Button>
                <Button slot="close" variant="negative" isDisabled={blocked} onPress={submitApply}>
                  Apply configuration
                </Button>
              </DialogFooter>
            </Dialog>
          </Modal>
        )}
      </div>
      {!hidden && preparedBeforeUpdate && !recorded?.persisted ? (
        <p className="text-sm text-fg">
          This Policy change was prepared before the update and can no longer be applied. Prepare
          the change again.
        </p>
      ) : null}
      {hidden ? null : <CandidateFacts candidate={candidate} />}
      {recorded && !hidden ? (
        <ApplyResultCard result={recorded} reason={state?.reason} />
      ) : (
        <ChangeStatus
          changes={changes}
          state={state}
          refresh={refresh}
          allowRepeat={!hidden && !confirmationBlocked && !preparedBeforeUpdate}
        />
      )}
    </Card>
  );
}

/** Displays the exact preview whose identity is confirmed by Apply. */
function CandidateFacts({ candidate }: { candidate: ConfigurationCandidate }) {
  const { candidate: identity, details } = candidate;
  return (
    <div className="flex flex-col gap-2 text-xs text-fg-muted">
      <p className="break-all">
        Configuration Artifact {identity.artifactId} v{identity.artifactVersion} ·{' '}
        {identity.contentDigest}
      </p>
      <p>{targetLabel(details)}</p>
      <p className="break-all">Base revision {details.expectedRevision}</p>
      <p>{details.restartRequired ? 'Restart required' : 'No restart required'}</p>
      {details.targetFamily === 'policy' && details.warnings?.length ? (
        <CandidateWarnings warnings={details.warnings} />
      ) : null}
      {details.targetFamily === 'policy' && details.shippedDefaults ? (
        <FirstPolicyEffect {...details.shippedDefaults} />
      ) : null}
      <MetadataBlock label="Before" value={details.before} />
      <MetadataBlock label="After" value={details.after} />
    </div>
  );
}

const CONVERSATIONS: Record<ShippedContextPreset, string> = {
  'owner-direct': 'Private conversations of a person',
  'workspace-members': 'Conversations that all members of a Workspace see',
  'agent-initiated': 'Conversations that an Agent starts (OpenKit has none yet)',
};

/** The first Policy ends the defaults that it does not keep, so a person reads which ones before Apply. */
function FirstPolicyEffect({
  kept,
  ended,
}: {
  kept: ShippedContextPreset[];
  ended: ShippedContextPreset[];
}) {
  const list = (presets: ShippedContextPreset[]) => (
    <ul className="list-disc pl-4">
      {presets.map((id) => (
        <li key={id}>{CONVERSATIONS[id]}</li>
      ))}
    </ul>
  );
  return (
    <section
      aria-label="Where OpenKit answers"
      className="rounded-ok border border-notice-fg bg-notice-bg p-2 text-notice-fg"
    >
      <p>This Policy replaces the defaults of a new installation.</p>
      {ended.length > 0 ? (
        <>
          <p className="font-bold">OpenKit stops answering in</p>
          {list(ended)}
        </>
      ) : null}
      {kept.length > 0 ? (
        <>
          <p className="font-bold">OpenKit answers in</p>
          {list(kept)}
          <p>This lasts as long as the person who applies this Policy is an administrator.</p>
        </>
      ) : null}
    </section>
  );
}

/** Server-computed warnings are part of the confirmed digest, so they appear before Apply. */
function CandidateWarnings({ warnings }: { warnings: PolicyConfigurationWarning[] }) {
  return (
    <section
      aria-label="Candidate warnings"
      className="rounded-ok border border-notice-fg bg-notice-bg p-2 text-notice-fg"
    >
      <p className="font-bold">Warnings</p>
      <ul className="list-disc pl-4">
        {warnings.map((warning) => (
          <li
            className="break-all"
            key={`${warning.workspaceId}/${warning.serverId}/${warning.toolName}`}
          >
            {warning.message}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Renders existing editable catalog metadata as text, preserving long values. */
function MetadataBlock({ label, value }: { label: string; value: Record<string, unknown> }) {
  return (
    <div>
      <p className="font-bold text-fg">{label}</p>
      <pre className="whitespace-pre-wrap break-all">{JSON.stringify(value, null, 2)}</pre>
    </div>
  );
}

/** Separates persistence from reload and restart outcomes without implying readiness. */
function ApplyResultCard({
  result,
  reason,
}: {
  result: ApplyAdministrationConfigurationResponse;
  reason?: string;
}) {
  if (!result.persisted) return <NotWritten reason={reason} />;
  const unknownReload = result.reload !== 'applied';
  const body = (
    <>
      <p className="text-sm font-bold text-fg-strong">Configuration command result</p>
      <p className="text-xs text-fg-muted">Configuration write persisted</p>
      {result.revision ? (
        <p className="break-all text-xs text-fg-muted">Revision {result.revision}</p>
      ) : (
        <p className="text-xs text-fg-muted">No confirmed revision.</p>
      )}
      <p className="text-xs text-fg-muted">Reload {result.reload}</p>
      <p className="text-xs text-fg-muted">
        {result.restartRequired ? 'Restart required' : 'No restart required'}
      </p>
      {unknownReload ? (
        <p className="mt-2 text-sm font-bold text-negative-fg">
          Reload did not confirm a live configuration. Inspect the persisted revision and prepare a
          fresh candidate; do not retry this Apply.
        </p>
      ) : null}
    </>
  );
  const className = 'rounded-ok border border-border bg-sunken p-3';
  if (unknownReload) {
    return (
      <div role="alert" aria-label="Configuration command result" className={className}>
        {body}
      </div>
    );
  }
  return (
    <div role="status" aria-label="Configuration command result" className={className}>
      {body}
    </div>
  );
}

/** Core recorded that it refused before the write. Its reason is in the answer of this visit only. */
function NotWritten({ reason }: { reason?: string }) {
  return (
    <div
      role="alert"
      aria-label="Configuration command result"
      className="rounded-ok border border-border bg-sunken p-3"
    >
      <p className="text-sm font-bold text-negative-fg">The configuration was not written</p>
      {reason ? <p className="text-sm text-fg">{reason}</p> : null}
      <p className="text-sm text-fg">
        Nothing was changed by this command. Prepare a new candidate from the current configuration.
      </p>
    </div>
  );
}

/** Projects recorded application facts without marking an attempted command as ready. */
function configurationStatus(
  recorded: ApplyAdministrationConfigurationResponse | null,
  attempted: boolean,
  preparedBeforeUpdate: boolean
): { label: string; tone: StatusTone } {
  if (recorded) {
    if (recorded.persisted && recorded.reload === 'applied') {
      return { label: 'Applied', tone: 'positive' };
    }
    if (recorded.persisted) return { label: 'Persisted', tone: 'notice' };
    return { label: 'Not written', tone: 'negative' };
  }
  if (preparedBeforeUpdate) return { label: 'Prepared before update', tone: 'notice' };
  if (attempted) return { label: 'Apply not confirmed', tone: 'negative' };
  return { label: 'Ready for review', tone: 'notice' };
}

/** Names the deployment catalog affected by the candidate. */
function targetLabel(details: ConfigurationCandidateDetails): string {
  if (details.targetFamily === 'provider') return `Provider ${details.targetId}`;
  if (details.targetFamily === 'policy') return `Policy ${details.targetId}`;
  return `Gateway ${details.targetId}`;
}

/** Keeps a fresh-render confirmation on the same server receipt, including unknown outcomes. */
async function configurationRequestId(
  workspaceId: string,
  threadId: string,
  candidate: ConfigurationCandidate['candidate']
): Promise<string> {
  const identity = JSON.stringify([
    'administration.configuration.apply',
    workspaceId,
    threadId,
    candidate.artifactId,
    candidate.artifactVersion,
    candidate.contentDigest,
  ]);
  const { digest } = await sha256DigestOfUtf8(identity);
  const hash = digest.slice('sha256:'.length);
  const variant = ((Number.parseInt(hash[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
