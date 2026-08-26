/**
 * @module @cobble/ai
 *
 * One provider-agnostic chat API with streaming, tool calls, usage + cost, and
 * OTel built in. Usable as a plain library or as a kernel plugin providing
 * `ctx.llm` (PLAN.md §5).
 */

export {
  AiError,
  type AiErrorCode,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type ContentPart,
  type Cost,
  type FinishReason,
  type JsonSchema,
  type ModelInfo,
  type ModelPricing,
  type ModelRef,
  type Provider,
  type ProviderEnv,
  type ReasoningEffort,
  type StreamEvent,
  type ThinkingStyle,
  type ToolSpec,
  type Usage,
  ZERO_COST,
  ZERO_USAGE,
} from "./src/types.ts";

export {
  addCost,
  addUsage,
  availableModels,
  Catalog,
  CatalogFileSchema,
  computeCost,
  configuredProviders,
  parseCatalog,
  type ProviderCatalogInfo,
} from "./src/catalog.ts";

export { LlmClient, type LlmClientOptions, MessageAccumulator } from "./src/client.ts";
export { parseSse, sseBody, type SseMessage } from "./src/sse.ts";
export {
  getFetch,
  mergeHeaders,
  normalizeBaseUrl,
  parseToolArgs,
  repairJson,
  setFetch,
} from "./src/http.ts";
export { recordUsage, startChatSpan, withSpan } from "./src/otel.ts";

export {
  type AiCredentialsPort,
  aiPlugin,
  type AiPluginConfig,
  type AiSettingsPort,
  type ProviderSettings,
} from "./src/plugin.ts";

export { anthropic, AnthropicProvider, buildAnthropicBody } from "./providers/anthropic/mod.ts";
export { buildOpenAiBody, openai, OpenAiProvider, strictSchema } from "./providers/openai/mod.ts";
export { buildGoogleBody, geminiSchema, google, GoogleProvider } from "./providers/google/mod.ts";
export {
  buildCompatBody,
  type CompatConfig,
  openaiCompat,
  OpenAiCompatProvider,
} from "./providers/openai-compat/mod.ts";

export const NAME = "@cobble/ai";
export const VERSION = "0.1.0";
