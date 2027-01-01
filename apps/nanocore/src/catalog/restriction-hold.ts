import type { McpBindingRecord } from '@openkit/config-schema';
import {
  CatalogScopeSchema,
  type ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { ResourceDigestSchema } from '@openkit/config-schema/config-identity';
import { z } from 'zod';

/**
 * Policy restriction summary used both by compiled proposal preview (`checkConnectorProposal`)
 * and by catalog selection hold enforcement (`Answer §6.3`).
 */
export interface AffectedRestrictionSummary {
  readonly statementId: string;
  readonly workspaceId: string;
  readonly scope: 'action' | 'source' | 'workspace';
  readonly effect: 'prohibit' | 'require_approval';
  readonly actionId: string | null;
  readonly reason:
    | 'added-action-beside-missing-restricted-action'
    | 'another-catalog-supplies-prohibited-name'
    | 'workspace-rule-lifted-by-class-change'
    | 'added-beside-restricted-action'
    | 'covered-by-whole-source-rule';
  readonly holdsSelection: boolean;
  readonly detail: string;
}

/** Internal projection only. Never accepted from the public catalog command. */
const SupplyPolicyRestrictionSchema = z.strictObject({
  statementId: z.string().min(1),
  workspaceId: z.string().min(1),
  effect: z.enum(['prohibit', 'require_approval']),
  resourceKind: z.enum(['action', 'source', 'workspace']),
  sourceKind: z.enum(['connector', 'mcp', 'app']).optional(),
  sourceScope: CatalogScopeSchema.optional(),
  sourceId: z.string().min(1).optional(),
  memberName: z.string().min(1).nullable().optional(),
  workspaceOperation: z.enum(['action.discover', 'action.read', 'action.execute']).optional(),
});
export type SupplyPolicyRestrictionFact = z.infer<typeof SupplyPolicyRestrictionSchema>;
export const SupplyPolicyReviewSchema = z.strictObject({
  revisionId: ResourceDigestSchema,
  writes: z.int().nonnegative(),
  restrictions: z.array(SupplyPolicyRestrictionSchema),
});
export type ReviewSupplyPolicy = (
  dataRoot: string
) => Promise<z.infer<typeof SupplyPolicyReviewSchema>>;

export interface ActionClassEntry {
  readonly id: string;
  readonly effect: 'read' | 'write' | null;
}

export interface EvaluateSupplyRestrictionHoldInput {
  readonly sourceKind: 'connector' | 'mcp';
  readonly sourceScope: ResourceCatalogOwner;
  readonly sourceId: string;
  readonly affectedWorkspaceIds: readonly string[];
  /** MCP keeps the current binding only, so a gap can leave the old class unknown. */
  readonly previousClassUnknown?: boolean;
  /** A binding that served a neighbour is not proof of continuity in this Workspace. */
  readonly previousWorkspaceIds?: readonly string[];
  /** Actions in the currently serving version (empty if newly installed or previously disabled). */
  readonly previousActions: readonly ActionClassEntry[];
  /** Actions in ALL kept historical versions of this entry (used to detect class changes after gaps). */
  readonly keptHistoricalActions: readonly ActionClassEntry[];
  /** Actions in the candidate version being selected. */
  readonly nextActions: readonly ActionClassEntry[];
  /** Active Policy restriction facts for the affected Workspaces. */
  readonly restrictions: readonly SupplyPolicyRestrictionFact[];
}

export interface SupplyRestrictionHoldResult {
  readonly held: boolean;
  readonly affectedRestrictions: readonly AffectedRestrictionSummary[];
}

function personActions(binding: McpBindingRecord | undefined): ActionClassEntry[] {
  if (!binding?.enabled) return [];
  const actions: ActionClassEntry[] = [];
  for (const tool of binding.personActions?.tools ?? []) {
    if (
      binding.allowedTools.includes(tool.name) &&
      (tool.effect === 'read' || tool.effect === 'write')
    ) {
      actions.push({ id: tool.name, effect: tool.effect });
    }
  }
  return actions;
}

/** A null predecessor marks a shared server returning after a local disable. */
export function mcpRestrictionHold(
  scope: ResourceCatalogOwner,
  sourceId: string,
  previous: McpBindingRecord | undefined | null,
  next: McpBindingRecord | undefined,
  restrictions: readonly SupplyPolicyRestrictionFact[]
) {
  const source = {
    sourceKind: 'mcp' as const,
    sourceScope: scope,
    sourceId,
    affectedWorkspaceIds:
      scope.kind === 'workspace'
        ? [scope.workspaceId]
        : [...new Set(restrictions.map((r) => r.workspaceId))],
    keptHistoricalActions: [],
  };
  // A Worker tool can already exist when a person gains access to an Action with that name.
  const people = evaluateSupplyRestrictionHold({
    ...source,
    previousActions: personActions(previous ?? undefined),
    nextActions: personActions(next),
    previousClassUnknown: previous !== undefined,
    restrictions,
  });
  if (people.held) return people;
  // Worker tools have names, but no person Action effect class.
  const tools = (binding: McpBindingRecord | undefined) =>
    binding?.enabled ? binding.allowedTools.map((id) => ({ id, effect: null })) : [];
  return evaluateSupplyRestrictionHold({
    ...source,
    previousActions: tools(previous ?? undefined),
    nextActions: tools(next),
    restrictions: restrictions.filter((rule) => rule.resourceKind !== 'workspace'),
  });
}

function scopesMatch(a: ResourceCatalogOwner | undefined, b: ResourceCatalogOwner): boolean {
  if (!a || a.kind !== b.kind) return false;
  return a.kind === 'server' || (b.kind === 'workspace' && a.workspaceId === b.workspaceId);
}

/**
 * Single owner of Answer §6.3 restriction preservation across catalog version and source switches:
 * 1. Holds when switching adds an Action to a source while a current rule names an Action that
 *    this source no longer has after the switch (covers rename AND A -> B remove -> C add).
 * 2. Holds when another catalog begins supplying a tool of a prohibited name (even after a gap).
 * 3. Holds when a Workspace-wide rule (e.g. `action.execute`) applied to an Action before (or in
 *    any kept historical version when returning after a gap) and would no longer apply after the
 *    switch (e.g. write -> read).
 * 4. Reports whole-source rules covering added Actions without holding.
 */
export function evaluateSupplyRestrictionHold(
  input: EvaluateSupplyRestrictionHoldInput
): SupplyRestrictionHoldResult {
  const nextMap = new Map(input.nextActions.map((a) => [a.id, a.effect]));

  // Track every class ever seen in kept historical versions for each Action ID (Answer §6.3:
  // when an Action returns after a gap, Core never guesses which kept version was in effect).
  const historicalEffectsByAction = new Map<string, Set<'read' | 'write'>>();
  for (const hist of [...input.previousActions, ...input.keptHistoricalActions]) {
    if (hist.effect === null) continue;
    let set = historicalEffectsByAction.get(hist.id);
    if (!set) {
      set = new Set();
      historicalEffectsByAction.set(hist.id, set);
    }
    set.add(hist.effect);
  }

  const affected: AffectedRestrictionSummary[] = [];

  for (const workspaceId of input.affectedWorkspaceIds) {
    const previous =
      input.previousWorkspaceIds && !input.previousWorkspaceIds.includes(workspaceId)
        ? []
        : input.previousActions;
    const previousMap = new Map(previous.map((a) => [a.id, a.effect]));
    const addedIds = input.nextActions.filter((a) => !previousMap.has(a.id)).map((a) => a.id);
    const wsRules = input.restrictions.filter((r) => r.workspaceId === workspaceId);

    for (const rule of wsRules) {
      if (rule.resourceKind === 'source') {
        if (
          rule.sourceKind === input.sourceKind &&
          rule.sourceId === input.sourceId &&
          scopesMatch(rule.sourceScope, input.sourceScope) &&
          addedIds.length > 0
        ) {
          affected.push({
            statementId: rule.statementId,
            workspaceId,
            scope: 'source',
            effect: rule.effect,
            actionId: null,
            reason: 'covered-by-whole-source-rule',
            holdsSelection: false,
            detail: `Whole-source ${rule.effect} rule automatically covers added Action(s): ${addedIds.join(', ')}.`,
          });
        }
        continue;
      }

      if (rule.resourceKind === 'action' && rule.memberName) {
        const sameSource =
          rule.sourceKind === input.sourceKind &&
          rule.sourceId === input.sourceId &&
          scopesMatch(rule.sourceScope, input.sourceScope);

        if (sameSource) {
          const neighbours = addedIds.filter((id) => id !== rule.memberName);
          if (nextMap.has(rule.memberName) && neighbours.length) {
            affected.push({
              statementId: rule.statementId,
              workspaceId,
              scope: 'action',
              effect: rule.effect,
              actionId: rule.memberName,
              reason: 'added-beside-restricted-action',
              holdsSelection: false,
              detail: `The restriction on ${rule.memberName} does not cover added Action(s): ${neighbours.join(', ')}.`,
            });
          } else if (!nextMap.has(rule.memberName) && addedIds.length > 0) {
            affected.push({
              statementId: rule.statementId,
              workspaceId,
              scope: 'action',
              effect: rule.effect,
              actionId: rule.memberName,
              reason: 'added-action-beside-missing-restricted-action',
              holdsSelection: true,
              detail: `Switch adds Action(s) (${addedIds.join(', ')}) while restricted Action "${rule.memberName}" is absent from the candidate version. Policy owner must update or confirm rule ${rule.statementId}.`,
            });
          }
        } else if (
          rule.sourceKind === input.sourceKind &&
          nextMap.has(rule.memberName) &&
          !previousMap.has(rule.memberName)
        ) {
          // Rule 2: another catalog/source begins supplying a tool of the restricted name.
          affected.push({
            statementId: rule.statementId,
            workspaceId,
            scope: 'action',
            effect: rule.effect,
            actionId: rule.memberName,
            reason: 'another-catalog-supplies-prohibited-name',
            holdsSelection: true,
            detail: `Another ${input.sourceKind} source begins supplying restricted name "${rule.memberName}" restricted by rule ${rule.statementId}. Policy owner must review before activation.`,
          });
        }
        continue;
      }

      if (rule.resourceKind === 'workspace' && rule.workspaceOperation) {
        // Rule 3: Workspace-wide rule (e.g. prohibit/require_approval on action.execute or action.read)
        // would be lifted by a class change (write -> read or read -> write), including after a gap!
        const restrictedEffect: 'read' | 'write' | null =
          rule.workspaceOperation === 'action.execute'
            ? 'write'
            : rule.workspaceOperation === 'action.read'
              ? 'read'
              : null;
        if (!restrictedEffect) continue;

        for (const nextAction of input.nextActions) {
          if (nextAction.effect === null || nextAction.effect === restrictedEffect) continue;
          const prevEffect = previousMap.get(nextAction.id);
          const historicalEffects = historicalEffectsByAction.get(nextAction.id);
          const previouslyInRestrictedClass =
            prevEffect === restrictedEffect ||
            (prevEffect === undefined &&
              (input.previousClassUnknown || historicalEffects?.has(restrictedEffect) === true));
          if (previouslyInRestrictedClass) {
            affected.push({
              statementId: rule.statementId,
              workspaceId,
              scope: 'workspace',
              effect: rule.effect,
              actionId: nextAction.id,
              reason: 'workspace-rule-lifted-by-class-change',
              holdsSelection: true,
              detail: `Action "${nextAction.id}" moves from ${restrictedEffect} to ${nextAction.effect}, which would lift Workspace ${rule.workspaceOperation} rule ${rule.statementId}. Policy owner must review before activation.`,
            });
          }
        }
      }
    }
  }

  return {
    held: affected.some((item) => item.holdsSelection),
    affectedRestrictions: affected,
  };
}
