/** Provider-agnostic LLM types. Nothing in this package reads process.env:
 *  callers (apps/api) pass configuration explicitly, which keeps the package
 *  testable and free of hidden global state. */

export const PROVIDER_NAMES = ['anthropic', 'openai', 'google'] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

export interface ProviderConfig {
  apiKey?: string;
  /** Chat model id; each adapter has a documented default. */
  model?: string;
  /** Embedding model id (only providers with embeddings use it). */
  embeddingModel?: string;
  temperature?: number;
  maxTokens?: number;
}
export type LlmProvidersConfig = Partial<Record<ProviderName, ProviderConfig>>;

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';
export interface ToolCall { id: string; name: string; args: Record<string, unknown> }
/**
 * A tool the model may call, described provider-agnostically. `parameters`
 * is a JSON Schema object (typically `{type:'object', properties, required}`).
 * Execution is the caller's job (apps/api, Phase 4); this package only
 * advertises tools to the model and surfaces the calls it requests.
 *
 * Support: every provider/model in SUPPORTED_MODELS supports tool calling
 * through LangChain's `bindTools` — verified against the installed
 * @langchain/anthropic, @langchain/openai and @langchain/google-genai type
 * definitions and runtime (all three implement `bindTools(tools, kwargs)`
 * accepting the OpenAI-style ToolDefinition shape). Live verification is
 * per-provider and tracked separately; do not read this as "tested live"
 * for any provider that has not actually been exercised against its API.
 */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the tool arguments. */
  parameters: Record<string, unknown>;
}
export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** For role:'tool' — id of the ToolCall this message answers. */
  toolCallId?: string;
  /** For role:'tool' — name of the tool that produced this result. Google
   *  requires a name on every tool response; when omitted the adapter
   *  infers it from the matching assistant tool call, if present. */
  toolName?: string;
  /** For role:'assistant' — tool calls requested by the model. */
  toolCalls?: ToolCall[];
}
export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  /** Tools the model may call this turn. Empty/omitted = no tool calling.
   *  Requesting tools from a model without bindTools support is an
   *  invalid_request ProviderError, never a silent no-op. */
  tools?: ToolSpec[];
  /** Caller cancellation (e.g. HTTP client disconnect). Forwarded to the
   *  vendor SDK; aborting rejects with an AbortError, not a ProviderError. */
  signal?: AbortSignal;
  /** Per-call deadline in ms. Exceeding it aborts the vendor request and
   *  rejects with ProviderError code 'timeout'. */
  timeoutMs?: number;
}
export interface TokenUsage { inputTokens?: number; outputTokens?: number; totalTokens?: number }
export interface ChatResult {
  content: string;
  provider: ProviderName;
  model: string;
  toolCalls: ToolCall[];
  usage?: TokenUsage;
  finishReason?: string;
}
export interface EmbeddingResult {
  embeddings: number[][];
  provider: ProviderName;
  model: string;
  dimensions: number;
}

/**
 * One streamed piece of a chat turn: incremental text, or — once, at the
 * end of the turn, after all text — the complete tool calls the model
 * requested (partial tool-call fragments are aggregated by the adapter,
 * never surfaced piecemeal).
 */
export type ChatStreamChunk =
  | { type: 'text'; delta: string }
  | { type: 'tool_calls'; toolCalls: ToolCall[] };

export interface LlmProvider {
  readonly name: ProviderName;
  readonly model: string;
  chat(messages: ChatMessage[], options?: ChatOptions): Promise<ChatResult>;
  /** Optional: not every adapter/provider supports streaming. Text only;
   *  tool calls requested during the turn are not surfaced here. */
  stream?(messages: ChatMessage[], options?: ChatOptions): AsyncIterable<string>;
  /** Optional: streaming with tool calls. Same cancellation/timeout
   *  semantics as stream(). */
  streamChat?(messages: ChatMessage[], options?: ChatOptions): AsyncIterable<ChatStreamChunk>;
  /** Optional: Anthropic/Google chat adapters here expose no embeddings. */
  embed?(texts: string[]): Promise<EmbeddingResult>;
}

/** Thrown when a provider is requested without an API key in the passed config. */
export class MissingProviderKeyError extends Error {
  readonly code = 'MISSING_PROVIDER_KEY';
  constructor(readonly provider: ProviderName) {
    super(`No API key configured for LLM provider "${provider}". Pass it in the provider config (the API app reads it from its environment).`);
    this.name = 'MissingProviderKeyError';
  }
}
export class UnknownProviderError extends Error {
  readonly code = 'UNKNOWN_PROVIDER';
  constructor(provider: string) {
    super(`Unknown LLM provider "${provider}". Expected one of: ${PROVIDER_NAMES.join(', ')}.`);
    this.name = 'UnknownProviderError';
  }
}

/** Safe, classified provider failure. The message is a fixed string per code:
 *  it never contains API keys, request/response bodies, or vendor payloads. */
export const PROVIDER_ERROR_CODES = ['rate_limited', 'auth', 'timeout', 'unavailable', 'invalid_request'] as const;
export type ProviderErrorCode = (typeof PROVIDER_ERROR_CODES)[number];

const PROVIDER_ERROR_MESSAGES: Record<ProviderErrorCode, string> = {
  rate_limited: 'The LLM provider rate-limited the request. Please retry later.',
  auth: 'The LLM provider rejected the configured credentials.',
  timeout: 'The LLM provider did not respond within the configured timeout.',
  unavailable: 'The LLM provider is currently unavailable.',
  invalid_request: 'The LLM provider rejected the request as invalid.',
};

export class ProviderError extends Error {
  constructor(
    readonly provider: ProviderName,
    readonly code: ProviderErrorCode,
    /** Vendor HTTP status when known (status only — never the body). */
    readonly status?: number,
  ) {
    super(PROVIDER_ERROR_MESSAGES[code]);
    this.name = 'ProviderError';
  }
}

/** Thrown when a model id is not in the documented SUPPORTED_MODELS list. */
export class UnsupportedModelError extends Error {
  readonly code = 'UNSUPPORTED_MODEL';
  constructor(readonly provider: ProviderName, readonly model: string, supported: readonly string[]) {
    super(`Model "${model}" is not supported for provider "${provider}". Supported: ${supported.join(', ')}.`);
    this.name = 'UnsupportedModelError';
  }
}
