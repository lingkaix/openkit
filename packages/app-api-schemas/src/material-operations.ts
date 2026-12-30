import {
  MaterialIdSchema,
  MaterialRevisionIdSchema,
  ThreadIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  BindThreadMaterialRequestSchema,
  BindThreadMaterialResponseSchema,
  CreateWorkspaceMaterialRequestSchema,
  CreateWorkspaceMaterialResponseSchema,
  ExcludeThreadMaterialRequestSchema,
  ExcludeThreadMaterialResponseSchema,
  RestoreThreadMaterialRequestSchema,
  RestoreThreadMaterialResponseSchema,
  SaveWorkspaceMaterialRevisionRequestSchema,
  SaveWorkspaceMaterialRevisionResponseSchema,
  UnbindThreadMaterialRequestSchema,
  UnbindThreadMaterialResponseSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  GetThreadMaterialResponseSchema,
  GetWorkspaceMaterialResponseSchema,
  GetWorkspaceMaterialRevisionResponseSchema,
  ListWorkspaceMaterialRevisionsResponseSchema,
  ListWorkspaceMaterialsResponseSchema,
} from './material.js';
import type { OperationDefinition } from './operation-contract.js';

const workspace = { workspaceId: WorkspaceIdSchema };
const credentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
] as const;

/** Material definitions preserve metadata, exact revisions and singular Thread binding commands. */
export const MATERIAL_OPERATION_DEFINITIONS = {
  'material.list': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List Workspace Material metadata.',
    inputSchema: z.object({ ...workspace }).strict(),
    outputSchema: ListWorkspaceMaterialsResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'material.create': {
    remoteMcp: 'native',
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 201,
    description: 'Create one Workspace Material.',
    inputSchema: CreateWorkspaceMaterialRequestSchema.extend({ ...workspace }).strict(),
    outputSchema: CreateWorkspaceMaterialResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'material.read': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one Workspace Material metadata record.',
    inputSchema: z.object({ ...workspace, materialId: MaterialIdSchema }).strict(),
    outputSchema: GetWorkspaceMaterialResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'material.revision-list': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List immutable Workspace Material revision metadata.',
    inputSchema: z.object({ ...workspace, materialId: MaterialIdSchema }).strict(),
    outputSchema: ListWorkspaceMaterialRevisionsResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'material.revision-save': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 201,
    description: 'Save one immutable Workspace Material revision.',
    inputSchema: SaveWorkspaceMaterialRevisionRequestSchema.extend({
      ...workspace,
      materialId: MaterialIdSchema,
    }).strict(),
    outputSchema: SaveWorkspaceMaterialRevisionResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'material.revision-read': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one exact Workspace Material revision.',
    inputSchema: z
      .object({ ...workspace, materialId: MaterialIdSchema, revisionId: MaterialRevisionIdSchema })
      .strict(),
    outputSchema: GetWorkspaceMaterialRevisionResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'material.thread-read': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read the singular Thread Material projection.',
    inputSchema: z.object({ ...workspace, threadId: ThreadIdSchema }).strict(),
    outputSchema: GetThreadMaterialResponseSchema,
    credentials,
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
  },
  'material.bind': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Bind one Workspace Material to a Thread.',
    inputSchema: BindThreadMaterialRequestSchema.extend({
      ...workspace,
      threadId: ThreadIdSchema,
      materialId: MaterialIdSchema,
    }).strict(),
    outputSchema: BindThreadMaterialResponseSchema,
    credentials,
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
  },
  'material.unbind': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Unbind one Workspace Material from a Thread.',
    inputSchema: UnbindThreadMaterialRequestSchema.extend({
      ...workspace,
      threadId: ThreadIdSchema,
      materialId: MaterialIdSchema,
    }).strict(),
    outputSchema: UnbindThreadMaterialResponseSchema,
    credentials,
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
  },
  'material.exclude': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Exclude one bound Workspace Material from worker context.',
    inputSchema: ExcludeThreadMaterialRequestSchema.extend({
      ...workspace,
      threadId: ThreadIdSchema,
      materialId: MaterialIdSchema,
    }).strict(),
    outputSchema: ExcludeThreadMaterialResponseSchema,
    credentials,
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
  },
  'material.restore': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Restore one bound Workspace Material to worker context.',
    inputSchema: RestoreThreadMaterialRequestSchema.extend({
      ...workspace,
      threadId: ThreadIdSchema,
      materialId: MaterialIdSchema,
    }).strict(),
    outputSchema: RestoreThreadMaterialResponseSchema,
    credentials,
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
  },
} as const satisfies Record<string, OperationDefinition>;
