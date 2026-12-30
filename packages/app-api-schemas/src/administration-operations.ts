import {
  ApplyAdministrationConfigurationRequestSchema,
  ApplyAdministrationConfigurationResponseSchema,
  SubmitAdministrationConversationRequestSchema,
  SubmitAdministrationConversationResponseSchema,
} from './administration.js';
import type { OperationDefinition } from './operation-contract.js';

/** Release-authored family facts; authority, replay and effects remain with their native owners. */
export const ADMINISTRATION_ENTRY_OPERATION_DEFINITIONS = {
  'administration.configuration-apply': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Apply one immutable human-confirmed private configuration candidate.',
    inputSchema: ApplyAdministrationConfigurationRequestSchema,
    outputSchema: ApplyAdministrationConfigurationResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'workspace' },
  },
  'administration.conversation-submit': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    successStatuses: [200, 202],
    description: 'Submit a bounded private administration conversation Turn.',
    inputSchema: SubmitAdministrationConversationRequestSchema,
    outputSchema: SubmitAdministrationConversationResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'workspace' },
  },
} as const satisfies Record<string, OperationDefinition>;
