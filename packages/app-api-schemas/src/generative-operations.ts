import { PresentationIdSchema, RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import {
  CreateLightAppResponseSchema,
  LightAppBatchRequestSchema,
  LightAppBatchResponseSchema,
  UpdateLightAppRecordRequestSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  GenerativePresentationDataModelResponseSchema,
  GenerativePresentationResourceResponseSchema,
  GetGenerativePresentationResponseSchema,
  PublishGenerativePresentationRequestSchema,
  PublishGenerativePresentationResponseSchema,
  RefreshGenerativePresentationRequestSchema,
  SubmitGenerativePresentationActionRequestSchema,
} from './generative-ui.js';
import {
  CreateLightAppRequestSchema,
  GetLightAppRecordResponseSchema,
  ListLightAppRecordsResponseSchema,
  ListLightAppsResponseSchema,
  RetireLightAppRequestSchema,
  RetireLightAppResponseSchema,
  UpdateLightAppRecordResponseSchema,
  UpdateLightAppSchemaRequestSchema,
  UpdateLightAppSchemaResponseSchema,
} from './light-apps.js';
import type { OperationDefinition } from './operation-contract.js';

const credentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
  'worker-package',
] as const;
const workspace = { workspaceId: WorkspaceIdSchema };
const app = { ...workspace, appId: z.string().uuid() };
const collection = { ...app, collection: z.string().min(1) };
const record = { ...collection, recordId: z.string().uuid() };
const presentation = { ...workspace, presentationId: PresentationIdSchema };
const revision = z.number().int().positive();
const paging = { page: revision.optional(), perPage: revision.max(100).optional() };

/** Release-authored definitions for the existing remaining Kernel operations; effects remain with NanoCore owners. */
export const KERNEL_REMAINING_OPERATION_DEFINITIONS = {
  'kernel.apps.list': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List Light Apps in the current Workspace.',
    inputSchema: z.object({ ...workspace, ...paging }).strict(),
    outputSchema: ListLightAppsResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'kernel.apps.create': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    description: 'Create one Light App from a file-authored schema.',
    inputSchema: CreateLightAppRequestSchema.safeExtend({
      ...workspace,
      requestId: RequestIdSchema,
    }),
    outputSchema: CreateLightAppResponseSchema,
    credentials,
    target: { kind: 'workspace' },
    successStatus: 201,
  },
  'kernel.schema.update': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Update one Light App schema within the initial evolution ceiling.',
    inputSchema: UpdateLightAppSchemaRequestSchema.extend({ ...app, requestId: RequestIdSchema }),
    outputSchema: UpdateLightAppSchemaResponseSchema,
    credentials,
    target: { kind: 'workspace-light-app', field: 'appId' },
  },
  'kernel.apps.retire': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Retire one Light App and disable writes.',
    inputSchema: RetireLightAppRequestSchema.extend({ ...app, requestId: RequestIdSchema }),
    outputSchema: RetireLightAppResponseSchema,
    credentials,
    target: { kind: 'workspace-light-app', field: 'appId' },
  },
  'kernel.records.list': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List records in one Light App collection.',
    inputSchema: z
      .object({
        ...collection,
        schemaRevision: revision,
        ...paging,
        filter: z.string().optional(),
        sort: z.string().optional(),
        fields: z.string().optional(),
      })
      .strict(),
    outputSchema: ListLightAppRecordsResponseSchema,
    credentials,
    target: { kind: 'workspace-light-app', field: 'appId' },
  },
  'kernel.records.get': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one Light App record.',
    inputSchema: z
      .object({ ...record, schemaRevision: revision, fields: z.string().optional() })
      .strict(),
    outputSchema: GetLightAppRecordResponseSchema,
    credentials,
    target: { kind: 'workspace-light-app', field: 'appId' },
  },
  'kernel.records.update': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Update one Light App record.',
    inputSchema: UpdateLightAppRecordRequestSchema.extend({
      ...record,
      requestId: RequestIdSchema,
    }),
    outputSchema: UpdateLightAppRecordResponseSchema,
    credentials,
    target: { kind: 'workspace-light-app', field: 'appId' },
  },
  'kernel.records.batch': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Apply one atomic Light App record batch.',
    inputSchema: LightAppBatchRequestSchema.extend({ ...app, requestId: RequestIdSchema }),
    outputSchema: LightAppBatchResponseSchema,
    credentials,
    target: { kind: 'workspace-light-app', field: 'appId' },
  },
} as const satisfies Record<string, OperationDefinition>;

/** Release-authored definitions for the existing Generative UI operations; effects remain with NanoCore owners. */
export const GENERATIVE_UI_OPERATION_DEFINITIONS = {
  'generative-ui.publish': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    description: 'Publish one admitted native Generative UI presentation.',
    inputSchema: PublishGenerativePresentationRequestSchema.safeExtend({
      ...workspace,
      requestId: RequestIdSchema,
    }),
    outputSchema: PublishGenerativePresentationResponseSchema,
    credentials,
    target: { kind: 'workspace' },
    successStatus: 201,
  },
  'generative-ui.get': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one retained Generative UI presentation.',
    inputSchema: z.object(presentation).strict(),
    outputSchema: GetGenerativePresentationResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'generative-ui.resource': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read the retained native A2UI resource for one presentation.',
    inputSchema: z.object(presentation).strict(),
    outputSchema: GenerativePresentationResourceResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'generative-ui.refresh': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Refresh one presentation from its current authorized source.',
    inputSchema: RefreshGenerativePresentationRequestSchema.extend(presentation),
    outputSchema: GenerativePresentationDataModelResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'generative-ui.action': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Submit one admitted Kernel record-update action.',
    inputSchema: SubmitGenerativePresentationActionRequestSchema.extend({
      ...presentation,
      requestId: RequestIdSchema,
    }),
    outputSchema: GenerativePresentationDataModelResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
} as const satisfies Record<string, OperationDefinition>;
