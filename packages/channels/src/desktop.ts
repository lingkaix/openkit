import { randomUUID } from 'node:crypto';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { ChannelFiles } from './files.js';
import type { AgentDelivery } from './history.js';
import {
  type AgentMessage,
  ChannelSchema,
  type DesktopPair,
  isProgramChannel,
  sinceNow,
} from './records.js';

const OFFER_TTL_MS = 10 * 60_000;
const MAX_PAGE_MESSAGES = 20;

export type DesktopEnd = DesktopPair['ends'][0];
export type DesktopDirection = AgentMessage['sender'];

/** Provisional two-party desktop pair offer held only in memory. A restart forgets it. */
export interface PendingDesktopOffer {
  readonly id: string;
  readonly binding: string;
  readonly owner: string;
  readonly workspace: string;
  readonly first: DesktopEnd;
  readonly peerUser: string;
  readonly second: DesktopEnd | null;
  readonly peerMembership: string;
  readonly sendLimit: number;
  readonly replacesId: string | null;
  readonly expiresAt: string;
}

interface StoredOffer {
  readonly id: string;
  readonly binding: string;
  readonly owner: string;
  readonly workspace: string;
  readonly first: DesktopEnd;
  readonly peerUser: string;
  second: DesktopEnd | null;
  readonly peerMembership: string;
  readonly replacesBinding: string | null;
  readonly sendLimit: number;
  readonly replacesId: string | null;
  readonly expires: number;
}

/** Core authorizes both parties. The worker serializes each decision with its durable evidence. */
type Bound = Pick<DesktopPair, 'id' | 'binding'>;
type Direction = Bound & { sender: DesktopDirection };
type Refusal = 'changed' | 'conflict' | 'limit' | 'cursor' | 'not-found' | 'waiting' | 'paused';
export type DesktopProblem =
  | { refused: Refusal }
  | { refused: 'pending'; uncollected: number; unknown: number };
export type DesktopMessageState = 'waiting' | 'unknown' | 'refused' | 'received';
export type DesktopMessageInput = Omit<AgentMessage, 'at' | 'state' | 'senderUser' | 'senderGrant'>;
export type DesktopReceipt = { message: string; state: DesktopMessageState; used: number };

export interface DesktopCalls {
  'pair-offer-propose': {
    input: {
      owner: string;
      workspace: string;
      first: DesktopEnd;
      peerUser: string;
      sendLimit: number;
      peerMembership: string;
      replacesId?: string | undefined;
      replacesBinding?: string | undefined;
    };
    output: PendingDesktopOffer | DesktopProblem;
  };
  'pair-offer-accept': {
    input: {
      id: string;
      binding: string;
      workspace: string;
      owner: string;
      ownerGrant: string;
      second: DesktopEnd;
      sendLimit: number;
    };
    output: PendingDesktopOffer | DesktopProblem;
  };
  'pair-offer-prepare-confirm': {
    input: {
      id: string;
      binding: string;
      owner: string;
      workspace: string;
      firstGrant: string;
      firstMembership: string;
      peerUser: string;
      peerGrant: string;
      peerMembership: string;
      sendLimit: number;
    };
    output: { current: DesktopPair | null; next: DesktopPair } | DesktopProblem;
  };
  'pair-offer-list': {
    input: { user: string };
    output: PendingDesktopOffer[];
  };
  'pair-offer-cancel': {
    input: { id: string; user: string; offerBinding: string };
    output: true | DesktopProblem;
  };
  'pair-change': {
    input: { current: DesktopPair | null; next: DesktopPair | null };
    output: true | DesktopProblem;
  };
  'pair-usage': {
    input: Bound;
    output: { used: number; uncertain: number } | DesktopProblem;
  };
  'message-check': {
    input: DesktopMessageInput;
    output: DesktopReceipt | null | DesktopProblem;
  };
  'message-accept': {
    input: DesktopMessageInput;
    output: DesktopReceipt | DesktopProblem;
  };
  'message-peek': {
    input: Direction & { limit: number };
    output: { messages: AgentMessage[]; uncertain: number } | DesktopProblem;
  };
  'message-claim': {
    input: Direction & { messages: string[]; page: string };
    output: true | DesktopProblem;
  };
  'message-refuse': {
    input: Direction & { messages: string[]; page?: string | undefined };
    output: true | DesktopProblem;
  };
  'message-received': {
    input: Direction & { page: string };
    output: { messages: string[]; settled: boolean } | DesktopProblem;
  };
  'message-retained': {
    input: null;
    output: AgentMessage[];
  };
}

export interface DesktopContext {
  readonly files: ChannelFiles;
  readonly offers: PairOffers;
  now(): number;
}

const same = (a: unknown, b: unknown) => sha256CanonicalJson(a) === sha256CanonicalJson(b);
const refuse = (refused: Refusal): DesktopProblem => ({ refused });

function outstanding(files: ChannelFiles, pair: Bound) {
  let uncollected = 0;
  let unknown = 0;
  for (const { receipt, claim, result } of files.history.messages.values()) {
    if (result || receipt.channel !== pair.id || receipt.binding !== pair.binding) continue;
    if (claim) unknown++;
    else uncollected++;
  }
  return { uncollected, unknown };
}

function replacementProblem(files: ChannelFiles, pair: DesktopPair): DesktopProblem | null {
  if (pair.pausedBy !== 'neither') return refuse('paused');
  const counts = outstanding(files, pair);
  return counts.uncollected || counts.unknown ? { refused: 'pending', ...counts } : null;
}

function pairOf(files: ChannelFiles, { id, binding }: Bound): DesktopPair | null {
  const record = files.configuration.channels.find(
    (c): c is DesktopPair => !isProgramChannel(c) && c.id === id && c.binding === binding
  );
  return record ?? null;
}

function desktopById(files: ChannelFiles, id: string): DesktopPair | null {
  const record = files.configuration.channels.find(
    (c): c is DesktopPair => !isProgramChannel(c) && c.id === id
  );
  return record ?? null;
}

function matches({ receipt }: AgentDelivery, { id, binding, sender }: Direction): boolean {
  return receipt.channel === id && receipt.binding === binding && receipt.sender === sender;
}

function projectOffer(offer: StoredOffer): PendingDesktopOffer {
  return {
    id: offer.id,
    binding: offer.binding,
    owner: offer.owner,
    workspace: offer.workspace,
    first: { ...offer.first },
    peerUser: offer.peerUser,
    second: offer.second ? { ...offer.second } : null,
    sendLimit: offer.sendLimit,
    replacesId: offer.replacesId,
    peerMembership: offer.peerMembership,
    expiresAt: new Date(offer.expires).toISOString(),
  };
}

/** In-memory provisional desktop pair confirmations. Waiting confers zero authority and does not survive restart. */
export class PairOffers {
  private readonly pending = new Map<string, StoredOffer>();

  private prune(now: number): void {
    for (const [id, offer] of this.pending) {
      if (offer.expires <= now) this.pending.delete(id);
    }
  }

  propose(
    files: ChannelFiles,
    input: DesktopCalls['pair-offer-propose']['input'],
    now: number
  ): PendingDesktopOffer | DesktopProblem {
    this.prune(now);
    const { owner, workspace, first, peerUser, sendLimit, replacesId } = input;
    if (
      first.kind !== 'desktop' ||
      first.user !== owner ||
      first.workspace !== workspace ||
      peerUser === owner ||
      !Number.isSafeInteger(sendLimit) ||
      sendLimit <= 0
    )
      return refuse('changed');

    if ((replacesId === undefined) !== (input.replacesBinding === undefined))
      return refuse('changed');
    if (replacesId !== undefined) {
      const existing = desktopById(files, replacesId);
      if (!existing || existing.owner !== owner) return refuse('not-found');
      if (
        existing.binding !== input.replacesBinding ||
        existing.ends[0].workspace !== workspace ||
        existing.ends[0].membership !== first.membership
      )
        return refuse('changed');
      if (existing.pausedBy !== 'neither') return refuse('paused');
    }

    const id = replacesId ?? randomUUID();
    const offer: StoredOffer = {
      id,
      binding: randomUUID(),
      owner,
      workspace,
      first: { ...first },
      peerUser,
      second: null,
      sendLimit,
      replacesId: replacesId ?? null,
      replacesBinding: input.replacesBinding ?? null,
      peerMembership: input.peerMembership,
      expires: now + OFFER_TTL_MS,
    };
    this.pending.set(id, offer);
    return projectOffer(offer);
  }

  accept(
    input: DesktopCalls['pair-offer-accept']['input'],
    now: number
  ): PendingDesktopOffer | DesktopProblem {
    this.prune(now);
    const offer = this.pending.get(input.id);
    if (!offer) return refuse('not-found');
    const { binding, workspace, owner, ownerGrant, second, sendLimit } = input;
    if (
      offer.binding !== binding ||
      offer.workspace !== workspace ||
      offer.owner !== owner ||
      offer.first.grant !== ownerGrant ||
      offer.peerUser !== second.user ||
      offer.peerMembership !== second.membership ||
      offer.sendLimit !== sendLimit ||
      second.kind !== 'desktop' ||
      second.workspace !== workspace ||
      second.grant === offer.first.grant ||
      second.membership === offer.first.membership
    )
      return refuse('changed');
    if (offer.second && !same(offer.second, second)) return refuse('changed');
    offer.second = { ...second };
    return projectOffer(offer);
  }

  prepareConfirm(
    files: ChannelFiles,
    input: DesktopCalls['pair-offer-prepare-confirm']['input'],
    now: number
  ): { current: DesktopPair | null; next: DesktopPair } | DesktopProblem {
    this.prune(now);
    const offer = this.pending.get(input.id);
    if (!offer || offer.owner !== input.owner) return refuse('not-found');
    if (!offer.second) return refuse('waiting');
    if (
      offer.binding !== input.binding ||
      offer.workspace !== input.workspace ||
      offer.first.grant !== input.firstGrant ||
      offer.first.membership !== input.firstMembership ||
      offer.second.user !== input.peerUser ||
      offer.second.grant !== input.peerGrant ||
      offer.second.membership !== input.peerMembership ||
      offer.sendLimit !== input.sendLimit
    )
      return refuse('changed');

    let current: DesktopPair | null = null;
    if (offer.replacesId !== null) {
      current = desktopById(files, offer.replacesId);
      if (
        !current ||
        current.owner !== offer.owner ||
        current.binding !== offer.replacesBinding ||
        current.ends[0].membership !== offer.first.membership ||
        current.ends[0].workspace !== offer.workspace
      )
        return refuse('changed');
      // Before Core replaces the integration Token, not when the offer was created.
      const problem = replacementProblem(files, current);
      if (problem) return problem;
    } else if (files.configuration.channels.some((c) => c.id === offer.id)) {
      return refuse('changed');
    }

    const nextCandidate: DesktopPair = {
      id: offer.id,
      binding: offer.binding,
      owner: offer.owner,
      pausedBy: 'neither',
      since: current ? sinceNow(current, now) : new Date(now).toISOString(),
      ends: [{ ...offer.first }, { ...offer.second }],
      sendLimit: offer.sendLimit,
    };
    const parsed = ChannelSchema.safeParse(nextCandidate);
    if (!parsed.success || isProgramChannel(parsed.data)) return refuse('changed');
    return { current, next: parsed.data };
  }

  list(user: string, now: number): PendingDesktopOffer[] {
    this.prune(now);
    const result: PendingDesktopOffer[] = [];
    for (const offer of this.pending.values()) {
      if (offer.owner === user || offer.peerUser === user) result.push(projectOffer(offer));
    }
    return result;
  }

  cancel(id: string, user: string, offerBinding: string, now: number): true | DesktopProblem {
    this.prune(now);
    const offer = this.pending.get(id);
    if (
      !offer ||
      offer.binding !== offerBinding ||
      (offer.owner !== user && offer.peerUser !== user)
    )
      return refuse('not-found');
    this.pending.delete(id);
    return true;
  }

  clear(id: string, binding?: string): void {
    const offer = this.pending.get(id);
    if (!offer) return;
    if (binding === undefined || offer.binding === binding) this.pending.delete(id);
  }
}

function checkMessage(
  files: ChannelFiles,
  input: DesktopMessageInput
): DesktopReceipt | DesktopProblem | null {
  const current = pairOf(files, { id: input.channel, binding: input.binding });
  if (current?.pausedBy !== 'neither') return refuse('changed');
  const prior = files.history.messages.get(input.message);
  if (prior) {
    const { receipt, claim, result } = prior;
    const end = current.ends[input.sender === 'first' ? 0 : 1];
    if (
      receipt.senderUser !== end.user ||
      receipt.senderGrant !== end.grant ||
      !matches(prior, { id: current.id, binding: current.binding, sender: input.sender }) ||
      receipt.digest !== input.digest ||
      receipt.generation !== input.generation
    )
      return refuse('conflict');
    return {
      message: input.message,
      state: result?.state ?? (claim ? 'unknown' : 'waiting'),
      used: files.history.usage.get(current.binding) ?? 0,
    };
  }
  const used = files.history.usage.get(current.binding) ?? 0;
  return used >= current.sendLimit ? refuse('limit') : null;
}

type Commands = {
  [K in keyof DesktopCalls]: (
    context: DesktopContext,
    input: DesktopCalls[K]['input']
  ) => DesktopCalls[K]['output'];
};

export const desktopCommands: Commands = {
  'pair-offer-propose': ({ files, offers, now }, input) => offers.propose(files, input, now()),
  'pair-offer-accept': ({ offers, now }, input) => offers.accept(input, now()),
  'pair-offer-prepare-confirm': ({ files, offers, now }, input) =>
    offers.prepareConfirm(files, input, now()),
  'pair-offer-list': ({ offers, now }, { user }) => offers.list(user, now()),
  'pair-offer-cancel': ({ offers, now }, { id, user, offerBinding }) =>
    offers.cancel(id, user, offerBinding, now()),

  'pair-change': ({ files, offers, now }, { current, next }) => {
    const config = files.configuration;
    if (current) {
      const stored = config.channels.find((c) => c.id === current.id);
      if (!stored || isProgramChannel(stored) || !same(stored, current)) return refuse('changed');
    } else if (next && config.channels.some((c) => c.id === next.id)) {
      return refuse('changed');
    }
    if (current && next) {
      if (current.id !== next.id || current.owner !== next.owner) return refuse('changed');
      if (
        (!same(current.ends, next.ends) || current.sendLimit !== next.sendLimit) &&
        current.binding === next.binding
      )
        return refuse('changed');
    }
    if (next) {
      const parsed = ChannelSchema.safeParse(next);
      if (!parsed.success || isProgramChannel(parsed.data)) return refuse('changed');
      const bindingChanged = !current || next.binding !== current.binding;
      if (bindingChanged) {
        const problem = current && replacementProblem(files, current);
        if (problem) return problem;
        if ((files.history.usage.get(next.binding) ?? 0) > 0) return refuse('changed');
        if (config.channels.some((c) => c.id !== current?.id && c.binding === next.binding))
          return refuse('changed');
      }
    }
    const channels = config.channels.filter((c) => c.id !== current?.id);
    if (next) channels.push(next);
    files.configure({ ...config, channels }, now());
    if (!next && current) offers.clear(current.id);
    else if (next) offers.clear(next.id, next.binding);
    return true;
  },

  'pair-usage': ({ files }, input) => {
    const stored = pairOf(files, input);
    if (!stored) return refuse('changed');
    return {
      used: files.history.usage.get(stored.binding) ?? 0,
      uncertain: outstanding(files, stored).unknown,
    };
  },

  'message-check': ({ files }, input) => checkMessage(files, input),

  'message-accept': ({ files, now }, input) => {
    const existing = checkMessage(files, input);
    if (existing) return existing;
    const pair = pairOf(files, { id: input.channel, binding: input.binding });
    if (!pair) return refuse('changed');
    const end = pair.ends[input.sender === 'first' ? 0 : 1];
    files.append({
      ...input,
      senderUser: end.user,
      senderGrant: end.grant,
      state: 'waiting',
      at: new Date(now()).toISOString(),
    });
    return {
      message: input.message,
      state: 'waiting',
      used: files.history.usage.get(input.binding) ?? 0,
    };
  },

  'message-peek': ({ files }, input) => {
    const pair = pairOf(files, input);
    if (pair?.pausedBy !== 'neither') return refuse('changed');
    const end = pair.ends[input.sender === 'first' ? 0 : 1];
    const limit = Math.max(1, Math.min(MAX_PAGE_MESSAGES, Math.trunc(input.limit)));
    const messages: AgentMessage[] = [];
    let uncertain = 0;
    for (const delivery of files.history.messages.values()) {
      if (!matches(delivery, input) || delivery.result) continue;
      if (delivery.receipt.senderUser !== end.user || delivery.receipt.senderGrant !== end.grant)
        return refuse('changed');
      if (delivery.claim) {
        uncertain += 1;
        continue;
      }
      if (messages.length < limit) messages.push(delivery.receipt);
    }
    return { messages, uncertain };
  },

  'message-claim': ({ files, now }, input) => {
    if (pairOf(files, input)?.pausedBy !== 'neither') return refuse('changed');
    if (
      input.messages.length === 0 ||
      input.messages.length > MAX_PAGE_MESSAGES ||
      new Set(input.messages).size !== input.messages.length ||
      files.history.pages.has(input.page)
    )
      return refuse('changed');
    for (const messageId of input.messages) {
      const delivery = files.history.messages.get(messageId);
      if (!delivery || !matches(delivery, input) || delivery.claim || delivery.result)
        return refuse('changed');
    }
    const at = new Date(now()).toISOString();
    for (const messageId of input.messages) {
      files.append({ message: messageId, page: input.page, state: 'claimed', at });
    }
    return true;
  },

  'message-refuse': ({ files, now }, input) => {
    if (input.messages.length === 0 || new Set(input.messages).size !== input.messages.length)
      return refuse('changed');
    for (const messageId of input.messages) {
      const delivery = files.history.messages.get(messageId);
      if (
        !delivery ||
        !matches(delivery, input) ||
        delivery.result ||
        delivery.claim?.page !== input.page
      )
        return refuse('changed');
    }
    const at = new Date(now()).toISOString();
    for (const messageId of input.messages) {
      files.append({ message: messageId, state: 'refused', at });
    }
    return true;
  },

  'message-received': ({ files, now }, input) => {
    const group = files.history.pages.get(input.page);
    if (
      pairOf(files, input)?.pausedBy !== 'neither' ||
      !group ||
      group.length === 0 ||
      group.some((delivery) => !matches(delivery, input) || delivery.result?.state === 'refused')
    )
      return refuse('cursor');
    const unsettled = group.filter((delivery) => !delivery.result);
    if (unsettled.length > 0) {
      const at = new Date(now()).toISOString();
      for (const delivery of unsettled) {
        files.append({ message: delivery.receipt.message, state: 'received', at });
      }
    }
    return {
      messages: group.map((delivery) => delivery.receipt.message),
      settled: unsettled.length > 0,
    };
  },

  'message-retained': ({ files }) => {
    const retained: AgentMessage[] = [];
    for (const { receipt, result } of files.history.messages.values()) {
      if (!result && pairOf(files, { id: receipt.channel, binding: receipt.binding }))
        retained.push(receipt);
    }
    return retained;
  },
};
