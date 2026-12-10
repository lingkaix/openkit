import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import type {
  KnowledgeOwnerScope,
  PortOutcome,
  PortReadBackKey,
  PortRefusal,
  PortScope,
} from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import type { UserDb } from '../storage/db.js';
import type { NotebookEdit } from './notebook-publication.js';
import type { publishScopedNotebook } from './scoped-notebook-publication.js';

/** Closed refusal codes returned by P14 `KnowledgePort`. */
export type KnowledgeRefusalCode =
  | 'access_denied'
  | 'self_publication_forbidden'
  | 'audience_expansion_forbidden'
  | 'review_required'
  | 'revision_conflict'
  | 'invalid_request'
  | 'knowledge_unavailable'
  | 'query_failed'
  | 'recovery_required';

/** Scoped User or Server notebook revision result returned by `publishScopedNotebook`. */
export type ScopedNotebookPublishResult = Awaited<ReturnType<typeof publishScopedNotebook>>;

/** Scoped User or Server notebook publication input with explicit producer kind. */
export type ScopedNotebookPublishInput = {
  readonly target: { readonly kind: 'user'; readonly userDb: UserDb } | { readonly kind: 'server' };
  readonly actor: Actor;
  readonly producerKind: 'human' | 'model';
  readonly sourceScope?: KnowledgeOwnerScope;
  readonly edit: NotebookEdit;
  readonly requestId: string;
};

/**
 * P14 Knowledge public port (`apps/nanocore/src/knowledge/index.ts`).
 * Distinguishes unpublished `Proposal` candidates from citable published Notebook revisions,
 * refuses model self-publication without human Review, and prevents private-to-shared audience expansion.
 */
export interface KnowledgePort {
  publishScopedRevision(
    input: ScopedNotebookPublishInput
  ): Promise<PortOutcome<ScopedNotebookPublishResult, KnowledgeRefusalCode>>;

  publishWorkspaceRevision(input: {
    readonly request: OperationInput<'knowledge.notebook.update'>;
    readonly context: AdmittedOperationContext;
    readonly producerKind?: 'human' | 'model';
    readonly sourceScope?: KnowledgeOwnerScope;
  }): Promise<
    PortOutcome<
      {
        readonly kind: 'published-revision';
        readonly revision: OperationOutput<'knowledge.notebook.update'>;
      },
      KnowledgeRefusalCode
    >
  >;

  draftProposal(input: {
    readonly request: OperationInput<'knowledge.proposal.draft'>;
    readonly context: AdmittedOperationContext;
    readonly sourceScope?: KnowledgeOwnerScope;
  }): Promise<
    PortOutcome<
      {
        readonly kind: 'unpublished-proposal';
        readonly proposal: OperationOutput<'knowledge.proposal.draft'>;
      },
      KnowledgeRefusalCode
    >
  >;

  decideProposal(input: {
    readonly request: OperationInput<'knowledge.proposal.decide'>;
    readonly context: AdmittedOperationContext;
    readonly deciderKind: 'human' | 'model';
  }): Promise<PortOutcome<OperationOutput<'knowledge.proposal.decide'>, KnowledgeRefusalCode>>;

  registerSource(input: {
    readonly request: OperationInput<'knowledge.source.register'>;
    readonly context: AdmittedOperationContext;
  }): Promise<PortOutcome<OperationOutput<'knowledge.source.register'>, KnowledgeRefusalCode>>;

  retrieveCitations(input: {
    readonly request: OperationInput<'knowledge.retrieval'>;
    readonly context: AdmittedOperationContext;
    readonly includeUnpublishedProposals?: boolean;
  }): Promise<PortOutcome<OperationOutput<'knowledge.retrieval'>, KnowledgeRefusalCode>>;

  askKnowledgeManager(input: {
    readonly workspaceId: string;
    readonly question: string;
    readonly context: AdmittedOperationContext;
    readonly requestId?: string;
  }): Promise<PortOutcome<OperationOutput<'knowledge.ask'>, KnowledgeRefusalCode>>;
}

/** Handle-free narrow dependencies used to bind P14 `KnowledgePort`. */
export interface KnowledgePortDependencies {
  publishScoped(input: ScopedNotebookPublishInput): Promise<ScopedNotebookPublishResult>;
  publishWorkspace(
    request: OperationInput<'knowledge.notebook.update'>,
    context: AdmittedOperationContext
  ): Promise<OperationOutput<'knowledge.notebook.update'>>;
  draftProposal(
    request: OperationInput<'knowledge.proposal.draft'>,
    context: AdmittedOperationContext
  ): Promise<OperationOutput<'knowledge.proposal.draft'>>;
  decideProposal(
    request: OperationInput<'knowledge.proposal.decide'>,
    context: AdmittedOperationContext
  ): Promise<OperationOutput<'knowledge.proposal.decide'>>;
  registerSource(
    request: OperationInput<'knowledge.source.register'>,
    context: AdmittedOperationContext
  ): Promise<OperationOutput<'knowledge.source.register'>>;
  retrieve(
    request: OperationInput<'knowledge.retrieval'>,
    context: AdmittedOperationContext
  ): Promise<OperationOutput<'knowledge.retrieval'>>;
  askAgent(
    input: { readonly workspaceId: string; readonly question: string },
    context: AdmittedOperationContext
  ): Promise<OperationOutput<'knowledge.ask'>>;
  classifyFailure(error: unknown): {
    readonly status: 'refused-before-post' | 'unknown-after-post';
    readonly code: KnowledgeRefusalCode;
    readonly message: string;
  };
}

function makeKnowledgeRefusal(
  code: KnowledgeRefusalCode,
  message: string,
  requestId?: string
): PortRefusal<KnowledgeRefusalCode> {
  return {
    code,
    message,
    owner: 'knowledge',
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

function makeKnowledgeReadBackKey(
  scope: PortScope,
  operation: string,
  requestId: string
): PortReadBackKey {
  return {
    owner: 'knowledge',
    scope,
    operation,
    requestId,
  };
}

function expandsPrivateAudience(
  sourceScope: KnowledgeOwnerScope | undefined,
  targetKind: 'user' | 'workspace' | 'server',
  targetUserId?: string
): boolean {
  if (!sourceScope) return false;
  if (sourceScope.kind === 'user') {
    if (targetKind !== 'user') return true;
    return targetUserId !== undefined && sourceScope.userId !== targetUserId;
  }
  if (sourceScope.kind === 'workspace' && targetKind === 'server') {
    return true;
  }
  return false;
}

/** Binds P14 `KnowledgePort` to `publishScopedNotebook`, workspace notebook operations, and KM retrieval. */
export function bindKnowledgePort(dependencies: KnowledgePortDependencies): KnowledgePort {
  const settle = async <T>(
    scope: PortScope,
    operation: string,
    requestId: string,
    run: () => Promise<T>
  ): Promise<PortOutcome<T, KnowledgeRefusalCode>> => {
    try {
      const value = await run();
      return { status: 'committed', value };
    } catch (error) {
      const classified = dependencies.classifyFailure(error);
      if (classified.status === 'unknown-after-post') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeKnowledgeReadBackKey(scope, operation, requestId),
          reason: classified.message,
        };
      }
      return {
        status: 'refused-before-post',
        refusal: makeKnowledgeRefusal(classified.code, classified.message, requestId),
      };
    }
  };

  return {
    async publishScopedRevision(input) {
      if (input.producerKind === 'model') {
        return {
          status: 'refused-before-post',
          refusal: makeKnowledgeRefusal(
            'self_publication_forbidden',
            'Model output cannot directly self-publish a scoped Notebook revision; create a Proposal for human Review.',
            input.requestId
          ),
        };
      }
      if (
        expandsPrivateAudience(
          input.sourceScope,
          input.target.kind,
          input.target.kind === 'user' ? input.actor.userId : undefined
        )
      ) {
        return {
          status: 'refused-before-post',
          refusal: makeKnowledgeRefusal(
            'audience_expansion_forbidden',
            'Private User or Workspace Knowledge sources cannot expand into a broader shared scope.',
            input.requestId
          ),
        };
      }
      const scope: PortScope =
        input.target.kind === 'user'
          ? { kind: 'user', userId: input.actor.userId }
          : { kind: 'server' };
      return settle(scope, 'knowledge.publishScopedRevision', input.requestId, () =>
        dependencies.publishScoped(input)
      );
    },

    async publishWorkspaceRevision({ request, context, producerKind, sourceScope }) {
      if (producerKind === 'model' || context.delivery === 'model') {
        return {
          status: 'refused-before-post',
          refusal: makeKnowledgeRefusal(
            'self_publication_forbidden',
            'Model output cannot directly publish Workspace Knowledge; draft a Proposal instead.',
            request.requestId
          ),
        };
      }
      if (expandsPrivateAudience(sourceScope, 'workspace')) {
        return {
          status: 'refused-before-post',
          refusal: makeKnowledgeRefusal(
            'audience_expansion_forbidden',
            'Private User Memory sources cannot be published into shared Workspace Knowledge.',
            request.requestId
          ),
        };
      }
      return settle(
        { kind: 'workspace', workspaceId: request.workspaceId },
        'knowledge.publishWorkspaceRevision',
        request.requestId,
        async () => ({
          kind: 'published-revision' as const,
          revision: await dependencies.publishWorkspace(request, context),
        })
      );
    },

    async draftProposal({ request, context, sourceScope }) {
      if (expandsPrivateAudience(sourceScope, 'workspace')) {
        return {
          status: 'refused-before-post',
          refusal: makeKnowledgeRefusal(
            'audience_expansion_forbidden',
            'Private User Memory cannot be proposed into shared Workspace Knowledge.',
            request.requestId
          ),
        };
      }
      return settle(
        { kind: 'workspace', workspaceId: request.workspaceId },
        'knowledge.draftProposal',
        request.requestId,
        async () => ({
          kind: 'unpublished-proposal' as const,
          proposal: await dependencies.draftProposal(request, context),
        })
      );
    },

    async decideProposal({ request, context, deciderKind }) {
      if (deciderKind === 'model' || context.delivery === 'model') {
        return {
          status: 'refused-before-post',
          refusal: makeKnowledgeRefusal(
            'self_publication_forbidden',
            'Only an authorized human reviewer can decide a Knowledge Proposal.',
            request.requestId
          ),
        };
      }
      return settle(
        { kind: 'workspace', workspaceId: request.workspaceId },
        'knowledge.decideProposal',
        request.requestId,
        () => dependencies.decideProposal(request, context)
      );
    },

    registerSource({ request, context }) {
      return settle(
        { kind: 'workspace', workspaceId: request.workspaceId },
        'knowledge.registerSource',
        request.requestId,
        () => dependencies.registerSource(request, context)
      );
    },

    async retrieveCitations({ request, context, includeUnpublishedProposals }) {
      if (includeUnpublishedProposals === true) {
        return {
          status: 'refused-before-post',
          refusal: makeKnowledgeRefusal(
            'review_required',
            'Unpublished Knowledge Proposals are not citable and cannot be returned by retrieval.'
          ),
        };
      }
      return settle(
        { kind: 'workspace', workspaceId: request.workspaceId },
        'knowledge.retrieveCitations',
        `${request.workspaceId}:retrieval`,
        () => dependencies.retrieve(request, context)
      );
    },

    askKnowledgeManager({ workspaceId, question, context, requestId }) {
      return settle(
        { kind: 'workspace', workspaceId },
        'knowledge.ask',
        requestId ?? `${workspaceId}:ask`,
        () => dependencies.askAgent({ workspaceId, question }, context)
      );
    },
  };
}
