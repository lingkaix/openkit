import { useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { currentList } from '../../app/sent-change';
import { Button, InlineAlert, Skeleton, TextAreaField, TextField } from '../../primitives';
import {
  type AssessmentInput,
  type EvaluationJudgement,
  judgementError,
  useArtifactJudgements,
  useJudgement,
} from './judgement-data';

/** Shared human assessment fields retain explicit rating bounds and never select actor or time. */
export function AssessmentForm(props: {
  target: EvaluationJudgement['target'] | null;
  disabled: boolean;
  form: ReturnType<typeof useJudgement>['assessment'];
  onRecord: (kind: AssessmentInput['judgement']['kind']) => void;
}) {
  const { note, value, lower, upper } = props.form.values;
  const rating = { value: Number(value), lowerBound: Number(lower), upperBound: Number(upper) };
  const validRating =
    [value, lower, upper].every((text) => text.trim() !== '') &&
    Object.values(rating).every(Number.isFinite) &&
    rating.lowerBound < rating.upperBound &&
    rating.value >= rating.lowerBound &&
    rating.value <= rating.upperBound;
  const blocked = props.disabled || !props.target;
  function record(kind: 'accept' | 'reject' | 'rate') {
    if (!props.target || blocked || (kind === 'rate' && !validRating)) return;
    props.onRecord(kind);
  }
  return (
    <div className="flex flex-col gap-3" data-held={props.form.locked}>
      <TextAreaField
        label="Assessment note"
        value={note}
        onChange={(note) => props.form.edit({ note })}
        isDisabled={props.disabled}
      />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" isDisabled={blocked} onPress={() => record('accept')}>
          Record accept assessment
        </Button>
        <Button size="sm" variant="secondary" isDisabled={blocked} onPress={() => record('reject')}>
          Record reject assessment
        </Button>
      </div>
      <div className="flex flex-wrap gap-3">
        <TextField
          label="Rating value"
          inputMode="decimal"
          value={value}
          onChange={(value) => props.form.edit({ value })}
          isDisabled={props.disabled}
        />
        <TextField
          label="Scale lower bound"
          inputMode="decimal"
          value={lower}
          onChange={(lower) => props.form.edit({ lower })}
          isDisabled={props.disabled}
        />
        <TextField
          label="Scale upper bound"
          inputMode="decimal"
          value={upper}
          onChange={(upper) => props.form.edit({ upper })}
          isDisabled={props.disabled}
        />
      </div>
      <Button
        size="sm"
        variant="secondary"
        isDisabled={blocked || !validRating}
        onPress={() => record('rate')}
      >
        Record rating
      </Button>
      <p className="text-xs text-fg-muted">
        Assessments record your judgement. They do not accept a proposal or start work. Rating
        scales have no implied equivalence.
      </p>
    </div>
  );
}

/** Displays retained server attribution and typed effects without interpreting a rating as absolute quality. */
export function JudgementHistory({ items }: { items: EvaluationJudgement[] }) {
  return (
    <ol aria-label="Judgement history" className="flex flex-col gap-3">
      {items.length === 0 ? (
        <li className="text-sm text-fg-muted">No assessments recorded.</li>
      ) : null}
      {items.map((entry) => (
        <li key={entry.requestId} className="rounded-ok border border-border p-3 text-sm text-fg">
          <p>
            {entry.kind === 'correct'
              ? entry.choice.outcome === 'apply'
                ? 'Applied correction'
                : 'Rejected correction'
              : entry.kind}
          </p>
          <p>
            <span>{entry.actor.id}</span> ·{' '}
            <time dateTime={entry.recordedAt}>{entry.recordedAt}</time>
          </p>
          {entry.target.kind === 'artifact-version' ? (
            <p className="break-all">
              {entry.target.artifactId} · version {entry.target.artifactVersion} ·{' '}
              {entry.target.contentDigest}
            </p>
          ) : entry.target.kind === 'material-range' ? (
            <>
              <p className="break-all">
                {entry.target.materialId} · {entry.target.revisionId} · {entry.target.contentDigest}{' '}
                · UTF-16 {entry.target.start}–{entry.target.end}
              </p>
              <pre className="whitespace-pre-wrap">{entry.target.originalText}</pre>
            </>
          ) : (
            <p>{entry.target.candidateSetId}</p>
          )}
          {entry.kind === 'rate' ? (
            <p>
              {entry.choice.value} on scale {entry.choice.lowerBound}–{entry.choice.upperBound}
            </p>
          ) : null}
          {entry.kind === 'correct' ? (
            <>
              <p>Replacement</p>
              <pre className="whitespace-pre-wrap">
                {entry.choice.replacementText || '(empty text)'}
              </pre>
              {entry.choice.outcome === 'apply' ? (
                <dl>
                  <dt>Resulting revision</dt>
                  <dd>{entry.choice.resultingRevision.revisionId}</dd>
                  <dt>Resulting digest</dt>
                  <dd className="break-all">{entry.choice.resultingRevision.contentDigest}</dd>
                </dl>
              ) : (
                <p>No content change.</p>
              )}
            </>
          ) : null}
          {entry.note ? <p className="whitespace-pre-wrap">{entry.note}</p> : null}
        </li>
      ))}
    </ol>
  );
}

/** A command result offers only explicit same-request replay while its outcome is uncertain. */
export function JudgementCommandStatus(props: {
  command: ReturnType<typeof useJudgement>;
  current?: string | null;
  disabled: boolean;
  refresh?: () => unknown;
}) {
  const { changes, state, refused } = props.command;
  const label =
    state?.operation === 'material.range-correct'
      ? state.reference === 'apply'
        ? 'Apply range correction'
        : 'Reject range correction'
      : state?.reference === 'rate'
        ? 'Record rating'
        : state?.reference === 'accept'
          ? 'Record accept assessment'
          : 'Record reject assessment';
  return state?.phase === 'sending' ? (
    <p role="status" className="text-sm text-fg-muted">
      Recording judgement…
    </p>
  ) : (
    <ChangeStatus
      changes={changes}
      state={state}
      allowRepeat={!props.disabled}
      refresh={props.refresh}
      current={
        <>
          <p>You sent: {label}.</p>
          {state?.looked && (props.current === undefined ? currentList : props.current)}
        </>
      }
      refused={refused && state && <InlineAlert message={judgementError(state)} />}
    />
  );
}

/** Exact Artifact-version assessments, rendered within version inspection. */
export function ArtifactJudgements(props: {
  workspaceId: string;
  artifactId: string;
  artifactVersion: number;
  contentDigest: string;
  disabled: boolean;
  unavailable?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Artifact version assessments" className="flex flex-col gap-3">
      <Button
        size="sm"
        variant="secondary"
        isDisabled={props.disabled || props.unavailable}
        onPress={() => setOpen(true)}
      >
        Assess exact version
      </Button>
      {open ? (
        <ArtifactAssessment
          key={`${props.workspaceId}:${props.artifactId}:${props.artifactVersion}:${props.contentDigest}`}
          {...props}
        />
      ) : null}
    </section>
  );
}

/** Reads current authorization before displaying retained Review assessments for this exact version. */
function ArtifactAssessment(props: Parameters<typeof ArtifactJudgements>[0]) {
  const history = useArtifactJudgements(
    props.workspaceId,
    props.artifactId,
    props.artifactVersion,
    props.contentDigest
  );
  const ready = history.isSuccess && !history.isFetching && !props.unavailable;
  const target = {
    kind: 'artifact-version' as const,
    artifactId: props.artifactId,
    artifactVersion: props.artifactVersion,
    contentDigest: props.contentDigest,
  };
  const command = useJudgement(props.workspaceId, target);
  const items = history.isSuccess ? history.data : [];
  const receipt = command.state?.judgement;
  const displayed =
    receipt && !items.some((r) => r.requestId === receipt.requestId) ? [...items, receipt] : items;
  return (
    <>
      {props.unavailable ? (
        <p className="text-sm text-fg-muted">
          The exact version is unavailable. Refresh its original before continuing.
        </p>
      ) : history.isError ? (
        <InlineAlert
          message="Couldn't load assessment history."
          onRetry={() => void history.refetch()}
        />
      ) : !history.isSuccess ? (
        <Skeleton lines={3} />
      ) : null}
      {history.isSuccess && !props.unavailable ? <JudgementHistory items={displayed} /> : null}
      <AssessmentForm
        form={command.assessment}
        target={target}
        disabled={props.disabled || !ready || command.locked}
        onRecord={command.assess}
      />
      <JudgementCommandStatus
        command={command}
        disabled={props.disabled || !ready}
        refresh={() => history.refetch()}
      />
      {command.refused ? (
        <Button
          size="sm"
          variant="secondary"
          isDisabled={props.disabled || props.unavailable || history.isFetching}
          onPress={async () => {
            const current = await history.refetch();
            if (current.isSuccess) command.reset();
          }}
        >
          Refresh before editing refused request
        </Button>
      ) : null}
    </>
  );
}
