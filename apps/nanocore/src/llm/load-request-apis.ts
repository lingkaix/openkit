/**
 * Imports every pi-ai API that a registered provider uses to serve a model request.
 *
 * Those APIs stay behind a lazy import until the first stream. Loading them here compiles them
 * before Core says that it is healthy, so the first conversation does not pay that compile.
 *
 * Lazy imports that stay, because most deployments never run them:
 * - `@earendil-works/pi-ai/api/azure-openai-responses.lazy`
 * - `@earendil-works/pi-ai/api/bedrock-converse-stream.lazy`
 * - `@earendil-works/pi-ai/api/mistral-conversations.lazy`
 * - `@earendil-works/pi-ai/api/llama-cpp-classify.lazy`
 * - `@earendil-works/pi-ai/api/google-vertex.lazy`
 * - `@earendil-works/pi-ai/api/cloudflare-workers-ai-system-one.lazy`
 * - `@earendil-works/pi-ai/api/pi-messages.lazy`
 * - provider `lazyOAuth` loaders, used only when a person signs in with that provider
 * - `local-ai/speech-worker.ts` sherpa-onnx, in the speech child
 * - `context/pdf-text-layer-child.ts` pdf-lib, in the PDF child
 * - `context/vision-view-child.ts` canvas and pdfjs, in the vision child
 */
/** pi-ai API modules that a registered provider loads on the first model request. */
export const REQUEST_SERVING_API_MODULES = {
  'openai-completions': () => import('@earendil-works/pi-ai/api/openai-completions'),
  'openai-decisions': () => import('@earendil-works/pi-ai/api/openai-decisions'),
  'openai-responses': () => import('@earendil-works/pi-ai/api/openai-responses'),
  'anthropic-messages': () => import('@earendil-works/pi-ai/api/anthropic-messages'),
  'google-generative-ai': () => import('@earendil-works/pi-ai/api/google-generative-ai'),
  'openai-codex-responses': () => import('@earendil-works/pi-ai/api/openai-codex-responses'),
  'openrouter-chat-images': () => import('@earendil-works/pi-ai/api/openrouter-chat-images'),
  'openrouter-images': () => import('@earendil-works/pi-ai/api/openrouter-images'),
  'typesafe-system-one': () => import('@earendil-works/pi-ai/api/typesafe-system-one'),
} as const;

export async function loadRequestServingApis(): Promise<void> {
  await Promise.all(Object.values(REQUEST_SERVING_API_MODULES).map((load) => load()));
}
