import { isDeepStrictEqual } from 'node:util';
import type { OperationInput } from '@openkit/app-api-schemas';
import type { ResourceCatalogDocument } from '@openkit/config-schema';
import {
  type GeneralConnectorConnection,
  type GeneralConnectorDeclaration,
  isGeneralConnectorConnection,
  isGeneralConnectorDeclaration,
} from '@openkit/config-schema/action-declaration';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import {
  admittedPolicyWrites,
  readAdmittedPolicyDocument,
  resolveAdmittedPolicySnapshot,
  withAdmittedPolicySnapshot,
} from '../policy/admitted-document.js';
import {
  isCurrentDeploymentAdministrator,
  requireAdministratorOperation,
} from '../policy/operation-authorizer.js';
import { selectActionRestrictions } from '../policy/policy-port.js';
import { inspectGeneralConnectorGrant } from '../runtime/team-tool-credentials.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
import {
  checkConnectorProposal,
  compileGeneralConnector,
  type UsableGrantStatus,
} from './connector-compiler.js';
import {
  evaluateSupplyRestrictionHold,
  type ReviewSupplyPolicy,
  type SupplyPolicyRestrictionFact,
} from './restriction-hold.js';
import { readServerCatalogOffMain } from './supply-storage.js';

/** Confirmed supply reads used by the Gateway and Worker selection. */
export {
  readServerCatalogOffMain,
  readToolServersOffMain,
  readWorkspaceCatalogOffMain,
} from './supply-storage.js';

const server = { kind: 'server' as const };
const conflict = () =>
  new OperationError(
    'conflict',
    'Connector proposal, catalog or Policy changed. Review the current proposal again.',
    409
  );

/** Only an administrator sees the current Server supply. A proposal never proves authority. */
export function canReviewServerSupply(dataRoot: string, context: AdmittedOperationContext) {
  if (context.kind !== 'public' || !isCurrentDeploymentAdministrator({ dataRoot }, context.actor))
    return false;
  requireAdministratorOperation({ dataRoot }, context.actor, 'api.call', undefined, 'mcp');
  return true;
}

/** Main owns admitted Policy. Only its bounded facts cross into the storage worker. */
export function readSupplyPolicy(dataRoot: string): ReturnType<ReviewSupplyPolicy> {
  return withAdmittedPolicySnapshot(dataRoot, () => currentPolicy(dataRoot));
}

function currentPolicy(dataRoot: string) {
  const compiled = resolveAdmittedPolicySnapshot(dataRoot)?.serverPolicy;
  if (!compiled || compiled.invalidError)
    throw new OperationError('policy_admission_unavailable', 'Current Policy is unavailable.', 503);
  const document = readAdmittedPolicyDocument({ dataRoot }, compiled.document);
  return {
    writes: admittedPolicyWrites({ dataRoot }),
    restrictions: selectActionRestrictions(document, Date.now()),
  };
}

/** Selection uses the same inventory and same Policy facts as the review, not client-supplied restrictions. */
function reviewSwitch(
  catalog: ResourceCatalogDocument,
  entryId: string,
  declaration: GeneralConnectorDeclaration,
  workspaceIds: readonly string[],
  restrictions: readonly SupplyPolicyRestrictionFact[]
) {
  const entry = catalog.connectors?.entries.find((e) => e.id === entryId);
  const versions = catalog.connectors?.versions.filter((v) => v.entryId === entryId) ?? [];
  const current = versions.find((v) => v.digest === entry?.currentDigest);
  if (entry?.currentDigest && !current) throw conflict();
  const hold = evaluateSupplyRestrictionHold({
    sourceKind: 'connector',
    sourceId: entryId,
    sourceScope: server,
    affectedWorkspaceIds: workspaceIds,
    previousWorkspaceIds:
      entry?.binding?.enabled && !entry.removed ? entry.binding.connection.workspaceIds : [],
    previousActions: current?.declaration.actions ?? [],
    keptHistoricalActions: versions.flatMap((v) =>
      v.declaration.actions.map(({ id, effect }) => ({ id, effect }))
    ),
    nextActions: declaration.actions,
    restrictions,
  });
  return { entry, current, versions, hold };
}

export async function connectorGrants(
  dataRoot: string,
  vault: VaultUnlockState | undefined,
  entryId: string,
  version: string,
  declaration: GeneralConnectorDeclaration,
  connection: GeneralConnectorConnection
) {
  const grants: UsableGrantStatus[] = [];
  for (const audience of ['people', 'workers'] as const) {
    if (!connection.audiences[audience]) continue;
    const grant = await inspectGeneralConnectorGrant(
      dataRoot,
      vault,
      {
        key: { scope: server, entryId },
        version,
        connection,
        authentication: declaration.authentication,
      },
      audience
    );
    grants.push({
      audience,
      field:
        declaration.authentication.kind === 'header'
          ? declaration.authentication.headerName
          : 'none',
      ...grant,
    });
  }
  return grants;
}

export async function reviewConnectorProposal(
  dataRoot: string,
  context: AdmittedOperationContext,
  input: OperationInput<'action.connector-check'>,
  vault: VaultUnlockState | undefined
) {
  const { entryId, declaration, endpoint } = input;
  const checked = checkConnectorProposal({ entryId, declaration, endpoint });
  if (!canReviewServerSupply(dataRoot, context)) return checked;
  if (input.connection && input.connection.endpoint !== endpoint) throw conflict();
  const catalog = await readServerCatalogOffMain(dataRoot, context.caller, context.signal, {
    confirmedTargetKinds: ['connector'],
  });
  const binding = catalog.connectors?.entries.find((e) => e.id === entryId)?.binding;
  const selected =
    binding && isGeneralConnectorConnection(binding.connection) ? binding.connection : null;
  const proposed = input.connection ?? (selected?.endpoint === endpoint ? selected : null);
  const grants = proposed
    ? await connectorGrants(
        dataRoot,
        vault,
        entryId,
        checked.declarationDigest,
        declaration,
        proposed
      )
    : [];
  const policy = await readSupplyPolicy(dataRoot);
  const { current, entry, versions, hold } = reviewSwitch(
    catalog,
    entryId,
    declaration,
    proposed?.workspaceIds ?? [input.workspaceId],
    policy.restrictions
  );
  const staged = versions.some((v) => v.digest === checked.declarationDigest);
  const active =
    entry?.currentDigest === checked.declarationDigest &&
    binding?.enabled &&
    isDeepStrictEqual(selected, proposed);
  const noSecret = declaration.authentication.kind === 'none';
  const authorized = grants.length > 0 && grants.every((grant) => grant.usable);
  const secretKnown =
    grants.length > 0 &&
    grants.every((grant) => grant.referenceId !== null && grant.secretVersion !== null);
  return checkConnectorProposal({
    entryId,
    declaration,
    endpoint,
    catalogRevision: catalog.revision,
    policyWrites: policy.writes,
    currentSelection:
      current && binding?.enabled && selected && isGeneralConnectorDeclaration(current.declaration)
        ? {
            versionDigest: current.digest,
            bindingRevision: binding.revision,
            endpoint: selected.endpoint,
            accountId: selected.accountId,
            audiences: selected.audiences,
            declaration: current.declaration,
          }
        : null,
    affectedRestrictions: hold.affectedRestrictions,
    usableGrants: grants,
    activationSteps: [
      { step: 'stage', status: staged ? 'committed' : 'pending' },
      { step: 'secret', status: noSecret || secretKnown ? 'committed' : 'pending' },
      {
        step: 'grant',
        status:
          noSecret || authorized
            ? 'committed'
            : grants.some((g) => g.grantId)
              ? 'stale'
              : 'pending',
      },
      { step: 'select', status: active ? 'committed' : hold.held ? 'stale' : 'pending' },
    ],
  });
}

/** Runs after admission (including the last grant wait), never on a proved replay. */
export async function requireConnectorReview(
  dataRoot: string,
  context: AdmittedOperationContext,
  input:
    | OperationInput<'administration.connector-stage'>
    | OperationInput<'administration.connector-select'>
) {
  if (
    'declaration' in input
      ? !isGeneralConnectorDeclaration(input.declaration)
      : !isGeneralConnectorConnection(input.connection)
  )
    return;
  if (
    input.catalogScope.kind !== 'server' ||
    !input.expectedProposalDigest ||
    input.expectedPolicyWrites === undefined
  )
    throw conflict();
  const catalog = await readServerCatalogOffMain(dataRoot, context.caller, context.signal, {
    confirmedTargetKinds: ['connector'],
  });
  if (catalog.revision !== input.expectedRevision) throw conflict();
  const policy = await readSupplyPolicy(dataRoot);
  if (input.expectedPolicyWrites !== policy.writes) throw conflict();
  if ('declaration' in input) {
    if (!input.proposedEndpoint || !isGeneralConnectorDeclaration(input.declaration))
      throw conflict();
    const checked = checkConnectorProposal({
      entryId: input.entryId,
      declaration: input.declaration,
      endpoint: input.proposedEndpoint,
    });
    if (checked.proposalDigest !== input.expectedProposalDigest) throw conflict();
    return;
  }
  const version = catalog.connectors?.versions.find(
    (v) => v.entryId === input.entryId && v.digest === input.versionDigest
  );
  if (
    !version ||
    !isGeneralConnectorDeclaration(version.declaration) ||
    compileGeneralConnector(version.declaration).digest !== input.versionDigest
  )
    throw conflict();
  const { hold } = reviewSwitch(
    catalog,
    input.entryId,
    version.declaration,
    input.connection.workspaceIds,
    policy.restrictions
  );
  if (hold.held)
    throw new OperationError(
      'forbidden',
      'Selection would lift a current restriction. Ask the Policy owner to review it.',
      403
    );
}
