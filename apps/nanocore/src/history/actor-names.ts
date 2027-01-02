import type { ThreadParticipant, TimelineItem } from '@openkit/app-api-schemas';
import { type ActorRef, readRetainedV1 } from '@openkit/protocol';
import {
  activeUserDisplayName,
  isCanonicalUserActiveInTx,
  lookupCanonicalUserInTx,
} from '../auth/canonical-user-records.js';
import { readAccessTokenClientNameInTx } from '../auth/identity-tx.js';
import { boundedJsonText } from '../bounded-read-text.js';
import { readRecurringSchedule } from '../runtime/recurring-records.js';
import type { StorageReadContext } from '../storage/core-write-operation-table.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { coreAgentDisplayName } from './core-agent-ids.js';

/** What the storage read cannot know itself: the configured Agents, and what Policy allows. */
export interface ActorNameFacts {
  readonly agents: readonly { readonly id: string; readonly displayName: string }[];
  /** Without the Workspace a person learns the name of nobody else. */
  readonly seesWorkspace: boolean;
}

/** The names of the Agents in a configuration. */
export function configuredAgents(config: {
  readonly agentManifests: ActorNameFacts['agents'];
}): ActorNameFacts['agents'] {
  return config.agentManifests.map(({ id, displayName }) => ({ id, displayName }));
}

/** The actors that one answer about a Thread refers to, each once and with a name to show. */
export interface ActorNames {
  /** Grows with `add`. */
  readonly participants: ThreadParticipant[];
  /** Names the actors that are not in the list yet, without adding them. */
  readonly missing: (actors: readonly ActorRef[]) => readonly ThreadParticipant[];
  readonly add: (participants: readonly ThreadParticipant[]) => void;
}

const MAX_NAME_BYTES = 256;
const AGENT_OF = "'s agent";
const jsonContentBytes = (value: string) => Buffer.byteLength(JSON.stringify(value)) - 2;
const AGENT_WRAPPER_JSON_BYTES = jsonContentBytes(`${AGENT_OF} ()`);
const keyOf = ({ kind, id }: Pick<ActorRef, 'kind' | 'id'>) => `${kind}:${id}`;

/**
 * Gives the name of each actor as it is now. A name is never an account ID, a token ID or the name
 * that an owner gave to a token.
 */
export function readActorNames(
  { tx, coreTx }: Pick<StorageReadContext, 'tx' | 'coreTx'>,
  thread: { readonly workspaceId: string; readonly threadId: string },
  caller: StorageCaller,
  { agents, seesWorkspace }: ActorNameFacts
): ActorNames {
  if (!coreTx) throw new Error('The names of actors need a read of Core.');
  const participants: ThreadParticipant[] = [];
  const listed = new Set<string>();

  const personName = (userId: string): string => {
    if (!seesWorkspace && !(caller.kind === 'user' && caller.userId === userId)) return 'Member';
    const user = lookupCanonicalUserInTx(coreTx, { targetUserId: userId });
    return (
      activeUserDisplayName(user, userId) ??
      (isCanonicalUserActiveInTx(coreTx, userId) ? 'Member' : 'Former member')
    );
  };

  const automationName = (id: string): string | null => {
    const row = seesWorkspace
      ? tx.get<{ readonly schemaVersion: number; readonly record: string }>(
          `SELECT schema_version AS schemaVersion, record_json AS record
           FROM recurring_schedules WHERE id = ? AND workspace_id = ?`,
          id,
          thread.workspaceId
        )
      : undefined;
    if (!row) return null;
    try {
      const schedule = readRetainedV1(row, () => readRecurringSchedule(row.record));
      // A schedule that moved can belong to a Thread that this reader may not see.
      return schedule.threadId === thread.threadId ? schedule.name : null;
    } catch {
      // The owner of schedules reports a damaged one. It must not close the Thread.
      return null;
    }
  };

  const integrationName = (tokenId: string, responsibleUserId: string): string => {
    const person = personName(responsibleUserId);
    const client =
      seesWorkspace || (caller.kind === 'user' && caller.userId === responsibleUserId)
        ? readAccessTokenClientNameInTx(coreTx, tokenId)
        : null;
    if (!client) {
      // Only the name gives way: without the words after it, the agent would read as its person.
      return boundedJsonText(person, MAX_NAME_BYTES - AGENT_OF.length) + AGENT_OF;
    }
    const full = `${person}${AGENT_OF} (${client})`;
    if (Buffer.byteLength(JSON.stringify(full)) <= MAX_NAME_BYTES) return full;
    const contentBudget = MAX_NAME_BYTES - 2 - AGENT_WRAPPER_JSON_BYTES;
    const personBytes = jsonContentBytes(person);
    const clientBytes = jsonContentBytes(client);
    const personBudget = Math.min(
      personBytes,
      Math.max(contentBudget - clientBytes, Math.floor(contentBudget / 2))
    );
    const boundedPerson = boundedJsonText(person, personBudget + 2);
    const clientBudget = contentBudget - jsonContentBytes(boundedPerson);
    const boundedClient = boundedJsonText(client, clientBudget + 2);
    return `${boundedPerson}${AGENT_OF} (${boundedClient})`;
  };

  const nameOf = (actor: ActorRef): string => {
    switch (actor.kind) {
      case 'user':
        return personName(actor.id);
      case 'integration':
        return actor.responsibleUserId
          ? integrationName(actor.id, actor.responsibleUserId)
          : 'Outside agent';
      case 'automation':
        return automationName(actor.id) || 'Automation';
      case 'system':
        return 'OpenKit';
      case 'agent':
        return (
          coreAgentDisplayName(actor.id) ??
          ((seesWorkspace && agents.find(({ id }) => id === actor.id)?.displayName) || actor.id)
        );
    }
  };

  return {
    participants,
    missing: (actors) => {
      const fresh = new Map<string, ThreadParticipant>();
      for (const actor of actors) {
        const key = keyOf(actor);
        if (listed.has(key) || fresh.has(key)) continue;
        const displayName = boundedJsonText(nameOf(actor), MAX_NAME_BYTES);
        fresh.set(key, { kind: actor.kind, id: actor.id, displayName } as ThreadParticipant);
      }
      return [...fresh.values()];
    },
    add: (fresh) => {
      for (const participant of fresh) {
        listed.add(keyOf(participant));
        participants.push(participant);
      }
    },
  };
}

/** Who started a run, and the Agent that works in it. */
export function actorsOfRun(run: {
  readonly triggerActor: ActorRef;
  readonly agentId?: string | null | undefined;
}): ActorRef[] {
  const { triggerActor, agentId } = run;
  return agentId
    ? [triggerActor, { kind: 'agent', id: agentId, responsibleUserId: null }]
    : [triggerActor];
}

/** Who wrote an Item, as far as the Item says so in the form in which the reader gets it. */
export function writersOf({ actor, detail }: TimelineItem): ActorRef[] {
  if (actor) return [actor];
  if (detail.kind !== 'complete' || detail.value.type !== 'status') return [];
  const { goalEntry, goalBoardChange } = detail.value;
  // An entry of a kind that this release does not know names nobody.
  if (goalEntry) return 'author' in goalEntry ? [goalEntry.author] : [];
  return goalBoardChange ? [{ kind: 'user', id: goalBoardChange.actorId }] : [];
}
