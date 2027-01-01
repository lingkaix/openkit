import type { CoreClient } from '@openkit/core-client';
import { useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { BlockedBy } from '../../app/DraftConflictNotice';
import { Button, InlineAlert, TextAreaField } from '../../primitives';
import {
  AssessmentForm,
  JudgementCommandStatus,
  JudgementHistory,
} from '../artifacts/ArtifactJudgements';
import { judgementFailure, useCorrection, useJudgement } from '../artifacts/judgement-data';
import { MaterialRangeFeedback } from './MaterialRangeFeedback';

/** Assessments and explicit corrections for one inspected immutable Material revision. */
export function MaterialJudgements(props: {
  workspaceId: string;
  revision: Awaited<ReturnType<CoreClient['operations']['material.revision-read']>>['revision'];
  disabled: boolean;
  unavailable?: boolean;
  /** Applying advances the editor baseline; annotations and rejection have no content effect. */
  applyDisabled?: boolean;
  heldRevision?: string;
  correctionStatus?: string | null;
  onRefresh?: (correction?: boolean) => Promise<boolean>;
  onInspect?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Material revision judgements" className="flex flex-col gap-3">
      <Button
        size="sm"
        variant="secondary"
        isDisabled={props.disabled || props.unavailable}
        onPress={() => {
          props.onInspect?.();
          setOpen(true);
        }}
      >
        Assess selected revision
      </Button>
      {open || props.heldRevision ? (
        <MaterialAssessment
          key={`${props.workspaceId}:${props.revision.materialId}:${props.revision.revisionId}:${props.revision.contentDigest}`}
          {...props}
        />
      ) : null}
    </section>
  );
}

/** The existing range picker owns UTF-16 selection; correction never rewrites its original target. */
function MaterialAssessment(props: Parameters<typeof MaterialJudgements>[0]) {
  const revision = props.revision;
  const {
    changes,
    apply: form,
    reject,
  } = useCorrection(props.workspaceId, revision.materialId, revision.revisionId);
  const { note, replacementText, range } = form.values;
  const target = range ? { ...range, kind: 'material-range' as const } : null;
  const assessment = useJudgement(props.workspaceId, target, {
    materialId: revision.materialId,
    revisionId: revision.revisionId,
  });
  const correctionBusy = form.phase === 'sent' || form.behind;
  const refused = form.state?.phase === 'refused';
  const disabled =
    props.disabled || props.unavailable || assessment.locked || correctionBusy || refused;

  const items = revision.judgements.filter(
    (entry) =>
      entry.workspaceId === props.workspaceId &&
      entry.target.kind === 'material-range' &&
      entry.target.materialId === revision.materialId &&
      entry.target.revisionId === revision.revisionId &&
      entry.target.contentDigest === revision.contentDigest
  );
  for (const record of [assessment.state?.judgement, form.state?.judgement])
    if (record && !items.some((entry) => entry.requestId === record.requestId)) items.push(record);
  async function refreshRefused() {
    if (await props.onRefresh?.()) {
      if (assessment.refused) assessment.reset();
      if (refused) changes.dismiss(form.key);
    }
  }
  return (
    <div data-held={correctionBusy} className="contents">
      {props.unavailable ? (
        <p className="text-sm text-fg-muted">
          The selected revision is unavailable. Refresh before continuing.
        </p>
      ) : (
        <MaterialRangeFeedback
          revision={revision}
          value={range}
          onChange={(range) => form.edit({ range })}
          isDisabled={disabled || !!form.by}
        />
      )}
      <BlockedBy change={form.by} />
      <AssessmentForm
        target={target}
        disabled={disabled}
        form={assessment.assessment}
        onRecord={assessment.assess}
      />
      <TextAreaField
        label="Replacement text"
        rows={4}
        value={replacementText}
        onChange={(replacementText) => form.edit({ replacementText })}
        isReadOnly={correctionBusy}
        isDisabled={!correctionBusy && (disabled || form.locked)}
      />
      <TextAreaField
        label="Correction note"
        value={note}
        onChange={(note) => form.edit({ note })}
        isReadOnly={correctionBusy}
        isDisabled={!correctionBusy && (disabled || form.locked)}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          isDisabled={disabled || !target || !form.send || props.applyDisabled}
          onPress={() => void form.send?.()}
        >
          Apply range correction
        </Button>
        <Button
          size="sm"
          variant="secondary"
          isDisabled={disabled || !target || !reject.send}
          onPress={() => void reject.send?.()}
        >
          Reject range correction
        </Button>
      </div>
      <ChangeStatus
        changes={changes}
        state={form.state}
        allowRepeat={!props.disabled && !props.unavailable && !!range}
        refresh={
          props.onRefresh
            ? async () => {
                if (!(await props.onRefresh?.(true))) throw new Error();
              }
            : undefined
        }
        current={
          <>
            <p>You sent: {form.state?.verb}.</p>
            <p>Revision {revision.revisionId}</p>
            {form.state?.looked ? props.correctionStatus : null}
          </>
        }
        refused={
          refused && form.state ? <InlineAlert message={judgementFailure(form.state.code)} /> : null
        }
      />
      {correctionBusy ? (
        <p className="text-xs text-notice-fg">
          The main editor and the revision choice are locked until this correction is settled.
        </p>
      ) : null}
      {props.applyDisabled ? (
        <p className="text-xs text-notice-fg">
          Save the main editor draft before applying a range correction.
        </p>
      ) : null}
      <p className="text-xs text-fg-muted">
        Apply requests a new Material revision from this exact original range. Reject records the
        correction without changing content. Empty replacement text deletes the range.
      </p>
      <JudgementCommandStatus
        command={assessment}
        disabled={props.disabled || props.unavailable === true}
        refresh={props.onRefresh}
      />
      {props.onRefresh && (assessment.refused || refused) ? (
        <Button
          size="sm"
          variant="secondary"
          isDisabled={props.disabled || props.unavailable}
          onPress={() => void refreshRefused()}
        >
          Refresh before editing refused request
        </Button>
      ) : null}
      {!props.unavailable ? <JudgementHistory items={items} /> : null}
    </div>
  );
}
