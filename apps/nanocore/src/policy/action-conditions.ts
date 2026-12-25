import { responsibleUserIdForActor } from '@openkit/protocol';
import { type AuthorityDataRoot, peopleBehind } from '../auth/operation-authorizer.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { OperationInvocationContext } from '../operation-contract.js';
import { readAdmittedPolicyDocument } from './admitted-document.js';
import {
  type ActionConditionRight,
  type HumanCondition,
  selectHumanActionConditions,
} from './statements.js';

/** What the Action conditions are read from: the loaded authority facts and the current Policy. */
export interface ActionConditionOwner extends AuthorityDataRoot {
  readonly runtimeConfig: Pick<RuntimeConfigManager, 'current'>;
}

/**
 * Finds what people decided about one Action right of this caller in one Workspace.
 *
 * Call it inside an admission, where the authority facts and the admitted Policy are loaded. A
 * condition on a person also binds each Token that this person issued.
 */
export function actionConditions(
  owner: ActionConditionOwner,
  entry: Exclude<OperationInvocationContext, { kind: 'bootstrap' }>,
  workspaceId: string,
  action: ActionConditionRight,
  workerPeople?: readonly string[]
): HumanCondition[] {
  return selectHumanActionConditions({
    document: readAdmittedPolicyDocument(
      owner,
      owner.runtimeConfig.current().openKitConfig.policy?.mediation
    ),
    workspaceId,
    action,
    userIds:
      entry.kind === 'worker'
        ? (workerPeople ?? [responsibleUserIdForActor(entry.actor) ?? ''])
        : peopleBehind(owner, entry.actor),
    // A restriction stays in force when its author later loses the right to write one.
    authorCurrent: () => true,
  });
}
