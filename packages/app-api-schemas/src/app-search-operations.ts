import { z } from 'zod';
import { defineApiOperations } from './operation-contract.js';
import { AppSearchResponseSchema } from './search.js';

/** Existing public read credentials; server scope still requires current administrator authority. */
const publicCredentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
] as const;

/** Complete logical inputs and retained redacted outputs for the app-search reads. */
export const APP_SEARCH_OPERATION_DEFINITIONS = defineApiOperations({
  'app.search': {
    stability: 'settled',
    description:
      'Search authorized Workspaces and visible Threads, Items, Knowledge and Artifacts.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({ query: z.string().default('') }).strict(),
    outputSchema: AppSearchResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'authorized-workspaces' },
  },
});
