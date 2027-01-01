import { z } from 'zod';
import { ThreadIdSchema, UserIdSchema, WorkspaceIdSchema } from '../common/ids.js';

/** OpenKit access-token scope. */
export const OpenKitAccessTokenScopeSchema = z.enum([
  'server-admin',
  'user',
  'workspace',
  'workspace-readonly',
]);

/** OpenKit access-token scope inferred from the shared closed schema. */
export type OpenKitAccessTokenScope = z.infer<typeof OpenKitAccessTokenScopeSchema>;

/** Closed injection visibility classes shared by public, storage, and archive records. */
export const InjectionVisibilitySchema = z.enum([
  'gateway-only',
  'backend-provider',
  'runtime-file',
  'runtime-env',
  'runtime-token',
  'external-handle',
  'core-connection',
]);

/** Injection visibility inferred from the shared closed schema. */
export type InjectionVisibility = z.infer<typeof InjectionVisibilitySchema>;

/**
 * Closed classification of whether a Vault delivery path hands the secret value itself to a
 * process outside OpenKit's control. Only paths proven to keep the value inside OpenKit return
 * false; every other path (including any future unknown path) fails closed and returns true.
 */
export function handsOutSecretValue(path: string): boolean {
  return path !== 'gateway-only' && path !== 'external-handle';
}

/** Closed classes of authority transferred by a credential delivery. */
export const VaultCredentialExposureClassSchema = z.enum([
  'mediated-handle',
  'short-lived-token',
  'guest-direct-bytes',
]);

/** Class of authority transferred by a credential delivery. */
export type VaultCredentialExposureClass = z.infer<typeof VaultCredentialExposureClassSchema>;

/** Public Human name upper bound only; each entry retains its existing minimum and type policy. */
export const HumanDisplayNameInputLimitSchema = z
  .string()
  .refine(
    (value) => [...value].length <= 256,
    'Display name must contain at most 256 Unicode code points.'
  )
  .describe('Human display name: at most 256 Unicode code points.');

/** Public Human email byte bound only; each entry retains its existing email grammar. */
export const HumanEmailInputLimitSchema = z
  .string()
  .max(254, 'Email must contain at most 254 UTF-8 bytes.')
  .refine(
    (value) => value.length <= 254 && new TextEncoder().encode(value).byteLength <= 254,
    'Email must contain at most 254 UTF-8 bytes.'
  )
  .describe('Human email: at most 254 UTF-8 bytes.');

/** New password upper bound only; verification and retained credentials remain uncapped. */
export const HumanCreationPasswordInputLimitSchema = z
  .string()
  .refine(
    (value) => value.length <= 128,
    'New password must contain at most 128 UTF-16 code units.'
  )
  .meta({ maxLength: 128, description: 'New password: at most 128 UTF-16 code units.' });

/** OpenKit access-token issue request. */
export const CreateOpenKitAccessTokenRequestSchema = z
  .object({
    scope: OpenKitAccessTokenScopeSchema,
    workspaceIds: z
      .array(WorkspaceIdSchema)
      .max(1000, 'Workspace bindings must contain at most 1,000 entries before normalization.')
      .default([]),
    expiresAt: z
      .string()
      .datetime()
      .max(64, 'Token expiration must contain at most 64 ISO-text characters.'),
    ownerUserId: UserIdSchema.optional(),
    forMcpClient: z.boolean().optional(),
  })
  .strict();

/** OpenKit server bootstrap token consumption request. */
export const ConsumeOpenKitBootstrapTokenRequestSchema = z
  .object({
    token: z
      .string()
      .regex(/^okt_[A-Za-z0-9_-]+$/)
      .max(256),
    ownerUserId: UserIdSchema,
    displayName: HumanDisplayNameInputLimitSchema.min(1),
    email: HumanEmailInputLimitSchema.email(),
    password: HumanCreationPasswordInputLimitSchema.min(8),
    tokenExpiresAt: z.string().datetime().max(64),
  })
  .strict();

/** OpenKit access-token issue request type. */
export type CreateOpenKitAccessTokenRequest = z.infer<typeof CreateOpenKitAccessTokenRequestSchema>;
/** OpenKit server bootstrap token consumption request type. */
export type ConsumeOpenKitBootstrapTokenRequest = z.infer<
  typeof ConsumeOpenKitBootstrapTokenRequestSchema
>;

/** Complete bounded Gregorian monthly rule; all nominal instants use literal UTC and zero milliseconds. */
export const MonthlyUtcScheduleSchema = z.object({
  zone: z.literal('UTC'),
  dayOfMonth: z.number().int().min(1).max(28),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  second: z.number().int().min(0).max(59),
});

/** Authored monthly timing, independent of elapsed duration or local time. */
export type MonthlyUtcSchedule = z.infer<typeof MonthlyUtcScheduleSchema>;

const automationSelections = {
  agentId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
};

const automationTiming = {
  intervalSeconds: z.number().int().min(5).optional(),
  monthlyUtc: MonthlyUtcScheduleSchema.optional(),
};

function requireOneAutomationTiming(
  value: z.infer<z.ZodObject<typeof automationTiming>>,
  context: z.RefinementCtx
): void {
  if ((value.intervalSeconds === undefined) === (value.monthlyUtc === undefined)) {
    context.addIssue({
      code: 'custom',
      message: 'Exactly one intervalSeconds or monthlyUtc timing rule is required.',
    });
  }
}

/** The two admitted timing shapes preserve fixed-interval retained data without an artificial monthly interval. */
export const AutomationCadenceSchema = z
  .object(automationTiming)
  .superRefine(requireOneAutomationTiming);

/** Validated fixed-interval or monthly UTC cadence fields. */
export type AutomationCadence = z.infer<typeof AutomationCadenceSchema>;

const automationEditable = {
  name: z.string().min(1),
  threadId: ThreadIdSchema,
  ...automationTiming,
  prompt: z.string().min(1),
  ...automationSelections,
};

/** A new schedule is always paused and targets an existing Thread. */
export const CreateAutomationRequestSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    ...automationEditable,
    monthlyUtc: MonthlyUtcScheduleSchema.strict().optional(),
  })
  .superRefine(requireOneAutomationTiming);

/** Revision-checked edit or pause/resume; resume also requires an exact UTC instant. */
export const UpdateAutomationRequestSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    status: z.enum(['paused', 'active']).optional(),
    scheduledAt: z.iso.datetime().optional(),
    name: automationEditable.name.optional(),
    threadId: automationEditable.threadId.optional(),
    intervalSeconds: automationTiming.intervalSeconds,
    monthlyUtc: MonthlyUtcScheduleSchema.strict().optional(),
    prompt: automationEditable.prompt.optional(),
    agentId: automationSelections.agentId.unwrap().nullable().optional(),
    profileId: automationSelections.profileId.unwrap().nullable().optional(),
    modelId: automationSelections.modelId.unwrap().nullable().optional(),
  })
  .superRefine((value, context) => {
    if (value.intervalSeconds !== undefined && value.monthlyUtc !== undefined) {
      context.addIssue({
        code: 'custom',
        message: 'A timing edit must supply only one complete cadence.',
      });
    }
  });

/** Authored paused definition. */
export type CreateAutomationRequest = z.infer<typeof CreateAutomationRequestSchema>;
/** Revision-checked schedule mutation. */
export type UpdateAutomationRequest = z.infer<typeof UpdateAutomationRequestSchema>;
