import { randomBytes } from 'node:crypto';
import { AnswerUserInputRequestSchema, canonicalIdentifierName } from '@openkit/protocol';
import type { CoreServices } from '../composition/core-module.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { storageRequestId } from '../storage/storage-owner.js';
import { coreTarget } from '../storage/workspace-target.js';
import {
  type DiscordReply,
  discordDigest,
  discordViewDigest,
  readVerifiedDiscordCommand,
  discordPrivateReply as reply,
  type VerifiedDiscordInteraction,
} from './discord-interaction.js';
import { inspectPending } from './discord-pending.js';
import { DISCORD_AUTOMATION_NOTICE } from './discord-rest.js';
import { discordStorage } from './discord-storage.js';

const ops = discordStorage.ops;
const unavailable = 'This request is unavailable. Check it in OpenKit.';
const unknown = 'Inspect the original request in OpenKit. This delivery will not be repeated.';

/** Receipts are permanent and contain a digest, not the signed body. Only a newly acknowledged reservation may dispatch. */
export function createDiscordOwner(
  services: CoreServices,
  config: { applicationId: string; publicKey: string },
  appUrl: string
) {
  const { dataRoot } = services;
  const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const target = coreTarget(dataRoot);
  const client = () => getCoreStorageClient(dataRoot);
  async function beginPairing(caller: StorageCaller) {
    const challenge = randomBytes(32).toString('base64url');
    const { value: expiresAt } = await client().write(target, ops.challenge, {
      caller,
      digest: discordDigest(challenge),
    });
    return { challenge, expiresAt };
  }
  async function handleVerified(input: VerifiedDiscordInteraction): Promise<DiscordReply> {
    const verified = readVerifiedDiscordCommand(input, config);
    if (verified.state === 'ping') return { type: 1 };
    if (verified.state !== 'command') return reply('Use a private DM with the OpenKit bot.');
    const { eventId, command } = verified;
    const { applicationId, payloadDigest } = input;
    const requestId = storageRequestId({
      deploymentId,
      sourceOwner: 'communication',
      verb: 'channel.inbound',
      occurrenceKey: canonicalIdentifierName(['discord', applicationId, 'interaction', eventId]),
    });
    const db = client();
    const externalAccountId = command.user.id;
    const { name, options } = command.data.options[0]!;
    const fields = new Map(options.map((o) => [o.name, o.value]));
    const required =
      name === 'pair'
        ? 'challenge'
        : name === 'answer'
          ? 'answers,disclosure,request,thread,workspace'
          : name === 'deny'
            ? 'disclosure,request,thread,workspace'
            : 'request,thread,workspace';
    const valid =
      fields.size === options.length && [...fields.keys()].sort().join(',') === required;
    const source = {
      workspaceId: fields.get('workspace') ?? '',
      threadId: fields.get('thread') ?? '',
      requestId: fields.get('request') ?? '',
    };
    try {
      const binding =
        valid && name !== 'pair' ? await db.read(target, ops.resolve, externalAccountId) : null;
      // Even an invalid or currently inaccessible selector consumes its signed occurrence.
      const view = binding
        ? await inspectPending(services, binding.userId, source).catch(() => null)
        : null;
      // Capture only references confirmed by the Gate. The account and signed fields never enter the receipt.
      const origin =
        binding && view?.status === 'available'
          ? { ...source, userId: binding.userId, revision: binding.revision, turnId: view.turnId }
          : null;
      const outcome = await db.write(target, ops.inbound, {
        requestId,
        eventId,
        applicationId,
        payloadDigest,
        origin,
      });
      if (outcome.replayed) return reply(unknown);
      if (!valid) return reply(unavailable);
      if (name === 'pair') {
        const { value } = await db.write(target, ops.pair, {
          requestId,
          externalAccountId,
          digest: discordDigest(fields.get('challenge')!),
        });
        return reply(
          value
            ? 'Discord account paired.'
            : 'The pairing is unavailable. Start a new pairing in OpenKit.'
        );
      }
      if (!binding || !view) return reply(unavailable);
      const { userId, revision } = binding;
      const { workspaceId, threadId } = source;
      if (view.status === 'unavailable') return reply(unavailable);
      if (view.status === 'app-only' && view.automation)
        return reply(DISCORD_AUTOMATION_NOTICE + ' ' + appUrl);
      if (view.status === 'app-only' || name === 'approve')
        return reply(
          'Open this request in the App. Approval grants require App confirmation. ' + appUrl
        );
      const proof = {
        ...source,
        userId,
        externalAccountId,
        revision,
        kind: view.kind,
        contentDigest: discordViewDigest(view),
      };
      if (name === 'inspect') {
        const token = randomBytes(32).toString('base64url');
        const text =
          view.content +
          '\nDigest: ' +
          proof.contentDigest +
          '\nDisclosure: ' +
          token +
          '\nThis disclosure expires in five minutes.';
        if (text.length > 2000) return reply('Inspect the complete request in OpenKit. ' + appUrl);
        await db.write(target, ops.disclose, { ...proof, tokenDigest: discordDigest(token) });
        return reply(text);
      }
      if ((name === 'deny') !== (view.kind === 'approval') || !view.responseAllowed)
        return reply(unavailable);
      const channelProof = { revision, tokenDigest: discordDigest(fields.get('disclosure')!) };
      const recheckEntry = async () => {
        const current = await inspectPending(services, userId, source);
        if (
          current.status !== 'available' ||
          discordViewDigest(current) !== proof.contentDigest ||
          !(await db.read(target, ops.check, {
            ...proof,
            tokenDigest: channelProof.tokenDigest,
          }))
        )
          throw new OperationError('channel_disclosure_changed', 'Disclosure unavailable.', 409);
      };
      const entry = {
        kind: 'public' as const,
        actor: { kind: 'session' as const, userId },
        publicRequestId: requestId,
        recheckEntry,
        channelProof,
      };
      if (name === 'deny')
        await services.invoke(
          'approval.respond',
          {
            workspaceId,
            threadId,
            turnId: view.turnId,
            approvalRequestId: source.requestId,
            decision: 'denied',
            requestId,
          },
          entry
        );
      else
        await services.invoke(
          'question.answer',
          AnswerUserInputRequestSchema.parse({
            workspaceId,
            threadId,
            userInputRequestId: source.requestId,
            answers: JSON.parse(fields.get('answers')!),
            requestId,
          }),
          entry
        );
      return reply('Response recorded.');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'idempotency_key_conflict')
        return reply('Interaction identity conflict.');
      return reply(
        error instanceof OperationError || error instanceof SyntaxError ? unavailable : unknown
      );
    }
  }
  return { beginPairing, handleVerified };
}
