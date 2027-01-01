import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Badge,
  Card,
  CodeView,
  DisclosureButton,
  InlineAlert,
  ListRow,
  type PickerOption,
  StatusLight,
} from '../../primitives';
import {
  type ActivationRunState,
  type ProjectedConnectorPreview,
  type ProjectedPreviewAction,
  shortDigest,
} from './outside-systems-model';
import { projectSafeValue, redactSecretShapedText } from './secret-safe';

/** What a checked proposal can read and change, as Core compiled it. */
export function OutsideSystemPreview({
  preview,
  changed,
  workspaces,
}: {
  readonly preview: ProjectedConnectorPreview;
  /** The form no longer holds the proposal that was checked. */
  readonly changed: boolean;
  readonly workspaces: readonly PickerOption[];
}) {
  return (
    <Card className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-heading text-fg-strong">
            What {redactSecretShapedText(preview.entryId)} can read and change
          </h2>
          <p className="text-sm text-fg-muted">
            {preview.writeCount} write {preview.writeCount === 1 ? 'Action' : 'Actions'}
            {' (shown first) · '}
            {preview.readCount} read {preview.readCount === 1 ? 'Action' : 'Actions'}
          </p>
        </div>
        <StatusLight tone={preview.selectionHeld ? 'negative' : 'informative'}>
          {preview.selectionHeld ? 'Held by Policy restrictions' : 'Checked without contact'}
        </StatusLight>
      </div>

      {changed ? (
        <InlineAlert
          variant="notice"
          title="Proposal changed after check"
          message="The entry ID, address, or definition changed after you checked it. Select Check proposal again to review the exact version before turning anything on."
        />
      ) : null}

      {preview.selectionHeld ? (
        <InlineAlert
          variant="negative"
          title="Held by Policy restrictions"
          message={
            <div className="flex flex-col gap-2">
              {preview.affectedRestrictions.length > 0 ? (
                <>
                  <p>
                    This version cannot be turned on because an existing Policy restriction would
                    lose its effect. Ask a Server or Workspace Policy administrator to review these
                    restrictions first:
                  </p>
                  <ul className="list-disc pl-5 text-xs">
                    {preview.affectedRestrictions.map((restriction) => {
                      const wsLabel =
                        workspaces.find((ws) => ws.id === restriction.workspaceId)?.label ??
                        restriction.workspaceId;
                      return (
                        <li
                          key={`${restriction.statementId}:${restriction.workspaceId}:${restriction.actionId ?? 'all'}`}
                        >
                          <strong>{restriction.statementId}</strong> ({wsLabel}):{' '}
                          {restriction.detail}
                        </li>
                      );
                    })}
                  </ul>
                </>
              ) : (
                <p>
                  A Policy restriction you cannot view holds this change. Ask a Server or Workspace
                  Policy administrator to review it before turning this version on.
                </p>
              )}
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <Link
                  to="/settings/configuration"
                  className="font-bold text-accent underline underline-offset-2"
                >
                  Open Server configuration
                </Link>
                <Link
                  to="/settings/general"
                  className="font-bold text-accent underline underline-offset-2"
                >
                  Open Workspace settings
                </Link>
              </div>
            </div>
          }
        />
      ) : null}

      {!preview.selectionHeld && preview.affectedRestrictions.length > 0 ? (
        <InlineAlert
          variant="informative"
          title="Existing Policy rules that cover this change"
          message={
            <ul className="list-disc pl-5 text-xs">
              {preview.affectedRestrictions.map((restriction) => (
                <li
                  key={`${restriction.statementId}:${restriction.workspaceId}:${restriction.actionId ?? 'all'}`}
                >
                  <strong>{restriction.statementId}</strong> ({restriction.workspaceId}):{' '}
                  {restriction.detail}
                </li>
              ))}
            </ul>
          }
        />
      ) : null}

      <InlineAlert
        variant="informative"
        title="Verify the address independently"
        message={`Compare ${preview.endpoint} against an independent vendor source before entering a secret.`}
      />

      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs text-fg-muted">Exact destination address</dt>
          <dd className="break-all font-mono text-xs text-fg-strong">{preview.endpoint}</dd>
        </div>
        <div>
          <dt className="text-xs text-fg-muted">Sign-in method</dt>
          <dd className="text-fg">
            {preview.authentication.kind === 'none'
              ? 'No secret'
              : preview.authentication.scheme === 'bearer'
                ? `Bearer secret in ${preview.authentication.headerName}`
                : `Secret in ${preview.authentication.headerName}`}
          </dd>
        </div>
      </dl>

      {preview.diff.length > 0 ? (
        <section
          aria-label="Changes from current version"
          className="flex flex-col gap-2 border-t border-separator pt-3"
        >
          <h3 className="text-base font-heading text-fg-strong">
            Changes from the current version
          </h3>
          {preview.diff.map((entry) => (
            <ListRow key={entry.actionId} className="flex-wrap">
              <div className="min-w-0 flex-1 text-xs">
                <p className="font-bold text-fg-strong">
                  {entry.actionId}{' '}
                  <Badge tone={entry.change === 'unchanged' ? 'neutral' : 'notice'}>
                    {entry.change}
                  </Badge>
                </p>
                {entry.changedFields.length > 0 ? (
                  <p className="text-fg-muted">Changed parts: {entry.changedFields.join(', ')}</p>
                ) : null}
                {entry.constantDiffs.length > 0 ? (
                  <ul className="mt-1 list-disc pl-4 text-fg">
                    {entry.constantDiffs.map((diffItem) => (
                      <li key={`${diffItem.place}:${diffItem.name}`}>
                        Constant {diffItem.place}.{diffItem.name}:{' '}
                        <code>{String(diffItem.before ?? 'none')}</code> →{' '}
                        <code>{String(diffItem.after ?? 'none')}</code>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </ListRow>
          ))}
        </section>
      ) : null}

      {preview.versionHeadersToConfirm.length > 0 ? (
        <section
          aria-label="Version headers to confirm"
          className="flex flex-col gap-2 border-t border-separator pt-3"
        >
          <h3 className="text-base font-heading text-fg-strong">Version headers to confirm</h3>
          <p className="text-xs text-fg-muted">
            Confirm that each fixed header below selects only the vendor interface version at this
            destination.
          </p>
          {preview.versionHeadersToConfirm.map((header) => (
            <ListRow key={`${header.actionId}:${header.name}`} className="flex-wrap">
              <p className="font-mono text-xs text-fg">
                {header.name}: {header.value} · Action {header.actionId} · {header.endpoint}
              </p>
            </ListRow>
          ))}
        </section>
      ) : null}

      <section aria-label="Actions" className="flex flex-col gap-3 border-t border-separator pt-3">
        <h3 className="text-base font-heading text-fg-strong">Actions (changes first)</h3>
        {preview.actions.map((action) => (
          <ActionReviewItem key={action.id} action={action} />
        ))}
      </section>

      {preview.reviewChecks.length > 0 ? (
        <section
          aria-label="Checklist from OpenKit"
          className="flex flex-col gap-1 border-t border-separator pt-3"
        >
          <h3 className="text-sm font-bold text-fg-strong">Before you turn this on</h3>
          <ul className="list-disc pl-5 text-xs text-fg-muted">
            {preview.reviewChecks.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </Card>
  );
}

/** Digests, revisions and exact schemas of a review. Closed until a person opens it. */
export function OutsideSystemTechnicalDetails({
  preview,
  activation,
}: {
  readonly preview: ProjectedConnectorPreview;
  readonly activation: ActivationRunState;
}) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <section
      aria-label="Technical details"
      className="flex flex-col gap-3 border-t border-separator pt-3"
    >
      <div>
        <DisclosureButton isExpanded={isOpen} onPress={() => setIsOpen((prev) => !prev)}>
          Technical details
        </DisclosureButton>
      </div>
      {isOpen ? (
        <div className="flex flex-col gap-3">
          <dl className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2">
            <div>
              <dt className="text-fg-muted">Proposal digest</dt>
              <dd className="break-all font-mono text-fg">{preview.proposalDigest}</dd>
            </div>
            <div>
              <dt className="text-fg-muted">Definition digest</dt>
              <dd className="break-all font-mono text-fg">{preview.declarationDigest}</dd>
            </div>
            <div>
              <dt className="text-fg-muted">Server catalog revision at review</dt>
              <dd className="text-fg">{preview.catalogRevision ?? 'Not reported'}</dd>
            </div>
            <div>
              <dt className="text-fg-muted">Policy write count</dt>
              <dd className="text-fg">{preview.policyWrites ?? 'Not reported'}</dd>
            </div>
          </dl>
          {preview.currentSelection?.enabled ? (
            <div className="rounded-ok border border-border bg-sunken p-3 text-xs text-fg">
              <p className="font-bold text-fg-strong">
                {activation.staleReason ||
                activation.inspection ||
                activation.steps.select.requestId
                  ? 'Connection at review'
                  : 'Currently serving version'}
              </p>
              <p className="mt-1 break-all text-fg-muted">
                Version {shortDigest(preview.currentSelection.versionDigest)} · Binding revision{' '}
                {preview.currentSelection.bindingRevision} · {preview.currentSelection.endpoint} ·
                Account {redactSecretShapedText(preview.currentSelection.accountId)}
              </p>
            </div>
          ) : null}
          {activation.inspection?.selection?.enabled ? (
            <CodeView
              label="Current version and connection"
              value={JSON.stringify(projectSafeValue(activation.inspection.selection), null, 2)}
            />
          ) : null}
          {preview.actions.map((action) => (
            <div key={action.id} className="grid gap-3 lg:grid-cols-2">
              <CodeView
                label={`Input schema (${action.id})`}
                value={JSON.stringify(action.callerInputSchema, null, 2)}
              />
              <CodeView
                label={`Output schema (${action.id})`}
                value={
                  action.emptyBody
                    ? 'Empty response body (no fields returned).'
                    : JSON.stringify(action.outputSchema ?? {}, null, 2)
                }
              />
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function ActionReviewItem({ action }: { readonly action: ProjectedPreviewAction }) {
  return (
    <div className="flex flex-col gap-2 rounded-ok border border-border bg-sunken p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={action.effect === 'write' ? 'notice' : 'informative'}>
            {action.effect === 'write' ? 'Write' : 'Read'}
          </Badge>
          <span className="font-mono text-sm font-bold text-fg-strong">{action.id}</span>
        </div>
        <span className="break-all font-mono text-xs text-fg">
          {action.method} {action.resolvedUrlTemplate}
        </span>
      </div>

      <p className="text-xs text-fg">{action.summary}</p>

      <dl className="grid gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
        <div>
          <dt className="text-fg-muted">Targets</dt>
          <dd className="text-fg">{action.targets.join(', ') || 'None'}</dd>
        </div>
        <div>
          <dt className="text-fg-muted">Secret placement</dt>
          <dd className="text-fg">
            {action.secretPlacement.kind === 'none'
              ? 'No secret'
              : action.secretPlacement.scheme === 'bearer'
                ? `Bearer secret in ${action.secretPlacement.headerName}`
                : `Secret in ${action.secretPlacement.headerName}`}
          </dd>
        </div>
        <div>
          <dt className="text-fg-muted">Fixed constants</dt>
          <dd className="font-mono text-fg">
            {action.constants.length > 0
              ? action.constants.map((c) => `${c.place}.${c.name}=${String(c.value)}`).join(', ')
              : 'None'}
          </dd>
        </div>
        <div>
          <dt className="text-fg-muted">Connection fields</dt>
          <dd className="font-mono text-fg">
            {action.connectionBindings.length > 0
              ? action.connectionBindings
                  .map((b) => `${b.place}.${b.name} <- ${b.connectionField}`)
                  .join(', ')
              : 'None'}
          </dd>
        </div>
        <div>
          <dt className="text-fg-muted">Caller inputs</dt>
          <dd className="font-mono text-fg">
            {action.callerInputs.length > 0
              ? action.callerInputs
                  .map((inp) => `${inp.name} (${inp.place}${inp.required ? ', required' : ''})`)
                  .join(', ')
              : 'None'}
          </dd>
        </div>
        <div>
          <dt className="text-fg-muted">Expected reply</dt>
          <dd className="text-fg">
            Status {action.successStatuses.join(', ')}
            {action.emptyBody ? ' · empty body' : ' · declared JSON fields'}
            {action.successRule ? ` · fails when "${action.successRule.field}" is non-empty` : ''}
            {action.bodyContentType ? ` · sends ${action.bodyContentType}` : ''}
          </dd>
        </div>
      </dl>

      {action.conditionalWrite ? (
        <p className="text-xs text-fg-muted">
          Conditional write:{' '}
          {action.conditionalWrite.kind === 'header'
            ? `sends header ${action.conditionalWrite.name} from ${action.conditionalWrite.inputField}`
            : `checks body field ${action.conditionalWrite.field}`}
        </p>
      ) : null}

      <div className="rounded-ok border border-separator bg-card p-2 text-xs">
        <p className="font-bold text-fg-muted">Author text (not verified by OpenKit)</p>
        <p className="mt-1 text-fg">{action.purpose}</p>
        <p className="mt-1 text-fg-muted">
          Author-stated business object: {action.objectType} · Data class: {action.dataClass}
        </p>
      </div>
    </div>
  );
}
