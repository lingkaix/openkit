import {
  PresentationIdSchema,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
} from '@openkit/protocol';
import {
  GENERATIVE_UI_PROTOCOL_VERSION,
  GenerativePresentationSchema,
  GenerativeUiActionSchema,
  GenerativeUiItemSourceSchema,
  GenerativeUiKernelRecordsSourceSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';

/** Native A2UI client action event. */
export const GenerativeUiA2uiActionSchema = z
  .object({
    version: z.literal(GENERATIVE_UI_PROTOCOL_VERSION),
    action: z
      .object({
        name: z.string().min(1),
        surfaceId: z.string().min(1),
        sourceComponentId: z.string().min(1),
        timestamp: z.string().min(1),
        context: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  })
  .strict();

/** Publish-only shorthand for bounded model-authored text with no actions. */
export const GenerativeUiAnswerSourceSchema = z
  .object({
    kind: z.literal('answer'),
    text: z
      .string()
      .min(1)
      .max(2 * 1024 * 1024)
      .refine(
        (text) => new TextEncoder().encode(text).byteLength <= 2 * 1024 * 1024,
        'Generated answer text exceeds 2 MiB.'
      ),
  })
  .strict();

/** Publish sources normalize generated text to an ordinary retained Item binding. */
export const GenerativeUiPublishSourceSchema = z.discriminatedUnion('kind', [
  GenerativeUiKernelRecordsSourceSchema,
  GenerativeUiItemSourceSchema,
  GenerativeUiAnswerSourceSchema,
]);

/** Publish input: producer messages plus source and static actions. */
export const PublishGenerativePresentationRequestSchema = z
  .object({
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    title: z.string().min(1).max(256),
    fallbackText: z.string().min(1).max(8192),
    messages: z.array(z.unknown()).min(2).max(2),
    source: GenerativeUiPublishSourceSchema,
    actions: z.array(GenerativeUiActionSchema).max(8),
  })
  .strict()
  .refine((input) => input.source.kind !== 'answer' || input.actions.length === 0, {
    message: 'Generated answer sources accept no actions.',
    path: ['actions'],
  });

/** Publish result. */
export const PublishGenerativePresentationResponseSchema = GenerativePresentationSchema;

/** Get result. */
export const GetGenerativePresentationResponseSchema = GenerativePresentationSchema;

/** Standard A2UI-over-MCP resource body. */
export const GenerativePresentationResourceResponseSchema = z
  .object({
    uri: z.string().min(1),
    mimeType: z.literal('application/a2ui+json'),
    text: z.string().min(1),
  })
  .strict();

/** Refresh request: native refresh event. */
export const RefreshGenerativePresentationRequestSchema = GenerativeUiA2uiActionSchema;

/** Refresh/action data-model result. */
export const GenerativePresentationDataModelResponseSchema = z
  .object({
    presentationId: PresentationIdSchema,
    observedAt: TimestampSchema,
    messages: z.array(z.unknown()).min(1),
    refreshUnavailable: z.boolean().optional(),
    record: z.unknown().optional(),
  })
  .strict();

/** Mutating action request: native update event. */
export const SubmitGenerativePresentationActionRequestSchema = GenerativeUiA2uiActionSchema;

/** Publish result type. */
export type PublishGenerativePresentationRequest = z.infer<
  typeof PublishGenerativePresentationRequestSchema
>;
/** Publish response. */
export type PublishGenerativePresentationResponse = z.infer<
  typeof PublishGenerativePresentationResponseSchema
>;
/** Get-presentation response. */
export type GetGenerativePresentationResponse = z.infer<
  typeof GetGenerativePresentationResponseSchema
>;
/** Refresh request. */
export type RefreshGenerativePresentationRequest = z.infer<
  typeof RefreshGenerativePresentationRequestSchema
>;
/** Mutating action request. */
export type SubmitGenerativePresentationActionRequest = z.infer<
  typeof SubmitGenerativePresentationActionRequestSchema
>;
/** Native A2UI action. */
export type GenerativeUiA2uiAction = z.infer<typeof GenerativeUiA2uiActionSchema>;
/** Data-model response. */
export type GenerativePresentationDataModelResponse = z.infer<
  typeof GenerativePresentationDataModelResponseSchema
>;
/** Resource response. */
export type GenerativePresentationResourceResponse = z.infer<
  typeof GenerativePresentationResourceResponseSchema
>;
