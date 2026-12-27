import { z } from 'zod';

/** Closed V1 product-operation to NGAC access-right registry. */
export const PRODUCT_OPERATION_ACCESS_RIGHTS = {
  'action.discover': 'ar:action-discover',
  'action.execute': 'ar:action-execute',
  'action.read': 'ar:action-read',
  'api.call': 'ar:core-api-call',
  'administration.configuration.apply': 'ar:worker-git-read-maintenance-apply',
  'approval.respond': 'ar:approval-respond',
  'artifact.read': 'ar:artifact-read',
  'artifact.write': 'ar:artifact-write',
  'audit.read': 'ar:audit-read',
  'deployment.recover': 'ar:deployment-recover',
  'invitation.respond': 'ar:invitation-respond',
  'knowledge.mask': 'ar:knowledge-mask',
  'knowledge.propose': 'ar:knowledge-propose',
  'knowledge.read': 'ar:knowledge-read',
  'knowledge.write': 'ar:knowledge-write',
  'llm.gateway.use': 'ar:llm-gateway-use',
  'membership.manage': 'ar:membership-manage',
  'network.egress': 'ar:network-egress',
  'review.apply': 'ar:review-apply',
  'runtime.launch': 'ar:runtime-launch',
  'thread.read': 'ar:thread-read',
  'tool.grant': 'ar:tool-grant',
  'tool.use': 'ar:tool-use',
  'turn.run': 'ar:turn-run',
  'vault.admin': 'ar:vault-admin',
  'vault.delegate-refresh': 'ar:vault-delegate-refresh',
  'vault.read': 'ar:vault-read',
  'vault.reveal': 'ar:vault-reveal',
  'vault.write': 'ar:vault-write',
  'vault.use': 'ar:vault-use',
  'vault.withdraw': 'ar:vault-withdraw',
  'workspace.configure': 'ar:workspace-configure',
  'workspace.export': 'ar:workspace-export',
  'workspace.leave': 'ar:workspace-leave',
  'workspace.lifecycle': 'ar:workspace-lifecycle',
  'workspace.read': 'ar:workspace-read',
  'workspace.write': 'ar:workspace-write',
} as const;

/** Product operation registered by the V1 authorization vocabulary. */
export type ProductOperation = keyof typeof PRODUCT_OPERATION_ACCESS_RIGHTS;

/**
 * One-way restriction implications: prohibiting a key right also prohibits every listed right.
 * Stored Policy bindings follow this table too: a binding whose scope names a key right also
 * covers the listed rights (`validatePolicyDocument`, `policyScopeIncludesProposal`).
 * The reverse does not hold, and permissions never expand along this table.
 */
export const RESTRICTED_OPERATION_IMPLICATIONS: Readonly<
  Partial<Record<ProductOperation, readonly ProductOperation[]>>
> = {
  'knowledge.write': ['knowledge.mask'],
  'vault.admin': ['vault.withdraw', 'vault.read', 'vault.write', 'vault.reveal'],
  'vault.read': ['vault.reveal'],
};

/** Expands a restricted operation list with any implied narrower rights (deduplicated). */
export function expandRestrictedOperations(operations: readonly string[]): string[] {
  const expanded = new Set<string>();
  for (const operation of operations) {
    expanded.add(operation);
    if (Object.hasOwn(RESTRICTED_OPERATION_IMPLICATIONS, operation)) {
      for (const implied of RESTRICTED_OPERATION_IMPLICATIONS[operation as ProductOperation] ??
        []) {
        expanded.add(implied);
      }
    }
  }
  return [...expanded];
}

/** Registered operations accepted in authored resource Policy; unknown rights fail closed. */
export const ProductOperationSchema = z.enum(
  Object.keys(PRODUCT_OPERATION_ACCESS_RIGHTS) as [ProductOperation, ...ProductOperation[]]
);
