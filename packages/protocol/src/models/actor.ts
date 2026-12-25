import { z } from 'zod';
import { AutomationIdSchema, UserIdSchema } from '../common/ids.js';

/** Human actor whose responsible user is its own stable identifier by definition. */
export const UserActorRefSchema = z
  .object({
    kind: z.literal('user'),
    id: UserIdSchema,
  })
  .strict();

/** Non-human or system actor with explicit nullable responsible-user accountability. */
const ResponsibleActorRefSchema = z
  .object({
    kind: z.enum(['agent', 'integration', 'system']),
    id: z.string().min(1),
    responsibleUserId: UserIdSchema.nullable(),
  })
  .strict();

/** Automation has an allocated entity identity; authored and native actor selectors stay opaque. */
const AutomationActorRefSchema = z
  .object({
    kind: z.literal('automation'),
    id: AutomationIdSchema,
    responsibleUserId: UserIdSchema.nullable(),
  })
  .strict();

/** Stable, non-secret actor identity attached to shared history and governed actions. */
export const ActorRefSchema = z.union([
  UserActorRefSchema,
  ResponsibleActorRefSchema,
  AutomationActorRefSchema,
]);

/** Stable, non-secret actor identity attached to shared history and governed actions. */
export type ActorRef = z.infer<typeof ActorRefSchema>;

/** Maximum verified hand-over hops retained on a Turn or Audit event. */
export const DELEGATED_BY_MAX_ENTRIES = 8;

/**
 * Validates the ordered delegation chain entries: 1 to 8 hops, nearest first, ending in exactly
 * one User, with every earlier non-User entry's responsible user matching that terminal User.
 */
export function refineDelegatedByEntries(
  entries: readonly ActorRef[],
  context: z.RefinementCtx,
  pathPrefix: readonly (string | number)[] = []
): void {
  if (entries.length === 0) return;
  const terminal = entries.at(-1)!;
  if (terminal.kind !== 'user') {
    context.addIssue({
      code: 'custom',
      path: [...pathPrefix, entries.length - 1],
      message: 'Delegation chain must end with a User.',
    });
    return;
  }
  for (let index = 0; index < entries.length - 1; index += 1) {
    const entry = entries[index]!;
    if (entry.kind === 'user') {
      context.addIssue({
        code: 'custom',
        path: [...pathPrefix, index],
        message: 'Only the last entry of a delegation chain may be a User.',
      });
      continue;
    }
    if (entry.responsibleUserId !== null && entry.responsibleUserId !== terminal.id) {
      context.addIssue({
        code: 'custom',
        path: [...pathPrefix, index, 'responsibleUserId'],
        message: 'Delegation entry responsibleUserId must match the terminal User.',
      });
    }
  }
}

/** Evidence of who handed on the work; it grants nothing. */
export const DelegatedBySchema = z
  .array(ActorRefSchema)
  .min(1)
  .max(DELEGATED_BY_MAX_ENTRIES)
  .superRefine((entries, context) => refineDelegatedByEntries(entries, context));

/** Ordered verified hand-over actors, nearest first, ending in one User. */
export type DelegatedBy = z.infer<typeof DelegatedBySchema>;

/**
 * Validates that an optional `delegatedBy` chain agrees with its owning actor: absent for a User
 * or missing actor, and consistent with a non-User actor's `responsibleUserId` when present.
 */
export function validateDelegatedByRelationship(
  actor: ActorRef | null,
  delegatedBy: readonly ActorRef[] | undefined,
  context: z.RefinementCtx,
  path: readonly (string | number)[] = ['delegatedBy']
): void {
  if (delegatedBy === undefined) return;
  if (actor === null) {
    context.addIssue({
      code: 'custom',
      path: [...path],
      message: 'delegatedBy requires a non-User actor.',
    });
    return;
  }
  if (actor.kind === 'user') {
    context.addIssue({
      code: 'custom',
      path: [...path],
      message: 'User actors cannot carry delegatedBy.',
    });
    return;
  }
  const terminal = delegatedBy.at(-1);
  if (
    terminal?.kind === 'user' &&
    actor.responsibleUserId !== null &&
    actor.responsibleUserId !== terminal.id
  ) {
    context.addIssue({
      code: 'custom',
      path: [...path],
      message: 'delegatedBy terminal User must match actor.responsibleUserId.',
    });
  }
}

/**
 * Derives the exact responsible user recorded by an actor reference.
 *
 * @param actor Stable actor reference.
 * @returns The human actor ID, the non-human actor's recorded responsible user, or null.
 */
export function responsibleUserIdForActor(actor: ActorRef): string | null {
  return actor.kind === 'user' ? actor.id : actor.responsibleUserId;
}
