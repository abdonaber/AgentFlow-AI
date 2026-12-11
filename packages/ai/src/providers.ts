import { ChatAnthropic } from '@langchain/anthropic';
import { ChatGoogleGenerativeAI, GoogleGenerativeAIEmbeddings } from '@langchain/google-genai';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type AIMessageChunk, type BaseMessage } from '@langchain/core/messages';
import type { ToolDefinition } from '@langchain/core/language_models/base';
import { ChatOpenAI, OpenAIEmbeddings } from '@langchain/openai';
import {
  MissingProviderKeyError, PROVIDER_NAMES, ProviderError, UnknownProviderError, UnsupportedModelError,
  type ChatMessage, type ChatOptions, type ChatResult, type ChatStreamChunk, type EmbeddingResult,
  type ProviderErrorCode, type LlmProvider, type LlmProvidersConfig, type ProviderConfig,
  type ProviderName, type ToolCall, type ToolSpec,
} from './types.js';

/**
 * Documented, supported chat models per provider (vendor model ids).
 * This is an allow-list: agent creation and provider construction reject
 * anything else, so a typo can never silently reach a vendor API. Extend
 * deliberately when a vendor ships a model we want to offer.
 */
export const SUPPORTED_MODELS: Record<ProviderName, readonly string[]> = {
  anthropic: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5', 'claude-sonnet-4-0'],
  openai: ['gpt-5', 'gpt-5-mini', 'gpt-4o', 'gpt-4o-mini', 'o4-mini'],
  // Verified live against the Gemini API on 2026-12-11: gemini-2.0-flash,
  // gemini-2.5-pro and gemini-2.5-flash-lite return 404 (no longer
  // available to new users) for current accounts, so they are not offered.
  google: ['gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-3.6-flash'],
};
export function isSupportedModel(provider: ProviderName, model: string): boolean {
  return SUPPORTED_MODELS[provider]?.includes(model) ?? false;
}

/**
 * OpenAI reasoning models (GPT-5 family, o-series) reject any non-default
 * temperature with HTTP 400, so temperature must be omitted entirely for
 * them — in the client constructor and in per-call binds alike. The agent
 * default (0.7) would otherwise make every such run fail.
 */
export function supportsTemperature(provider: ProviderName, model: string): boolean {
  if (provider !== 'openai') return true;
  return !(/^(gpt-5|o[134])(-|$)/.test(model));
}

export const DEFAULT_MODELS: Record<ProviderName, string> = {
  anthropic: 'claude-sonnet-4-5',
  openai: 'gpt-4o-mini',
  google: 'gemini-2.5-flash',
};
/** Accepted temperature range per provider (vendor-documented). Anthropic
 * caps at 1; OpenAI and Google accept up to 2. Agent validation enforces
 * this so an out-of-range value never reaches a vendor as a 400. */
export const TEMPERATURE_RANGE: Record<ProviderName, { min: number; max: number }> = {
  anthropic: { min: 0, max: 1 },
  openai: { min: 0, max: 2 },
  google: { min: 0, max: 2 },
};
export function isValidTemperature(provider: ProviderName, temperature: number): boolean {
  const range = TEMPERATURE_RANGE[provider];
  return Number.isFinite(temperature) && temperature >= range.min && temperature <= range.max;
}

export const DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-small';
/** Verified live against the Gemini API on 2026-12-11 (embedContent OK;
 *  text-embedding-004 / embedding-001 return 404 for current accounts). */
export const DEFAULT_GOOGLE_EMBEDDING_MODEL = 'gemini-embedding-001';
/** Bounded output dimensionality: storage/Atlas-index friendly, verified live. */
export const GOOGLE_EMBEDDING_DIMENSIONS = 768;

function requireKey(provider: ProviderName, config: LlmProvidersConfig): ProviderConfig & { apiKey: string } {
  const cfg = config[provider];
  if (!cfg?.apiKey?.trim()) throw new MissingProviderKeyError(provider);
  return { ...cfg, apiKey: cfg.apiKey.trim() };
}

/** Names of providers that actually have a key in the given config. */
export function listConfiguredProviders(config: LlmProvidersConfig): ProviderName[] {
  return PROVIDER_NAMES.filter((p) => Boolean(config[p]?.apiKey?.trim()));
}

/* --------------------------------------------------------- error mapping */
/**
 * Classify a raw vendor/LangChain failure into a safe ProviderError.
 * Only the HTTP status / error name / error code are inspected — raw bodies
 * and messages (which can echo keys or prompts) are never propagated.
 * Caller aborts are re-thrown as AbortError so callers can tell "client
 * went away" apart from a provider failure.
 */
export function classifyProviderError(provider: ProviderName, err: unknown): Error {
  if (err instanceof ProviderError) return err;
  const e = (err ?? {}) as { name?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  const name = typeof e.name === 'string' ? e.name : '';
  const code = typeof e.code === 'string' ? e.code : '';
  if (name === 'AbortError' || code === 'ABORT_ERR') {
    const abort = new Error('The provider request was aborted');
    abort.name = 'AbortError';
    return abort;
  }
  const rawStatus = e.status ?? e.statusCode ?? e.response?.status;
  const status = typeof rawStatus === 'number' ? rawStatus : undefined;
  let mapped: ProviderErrorCode;
  if (status === 429 || code === 'rate_limit_exceeded' || name === 'RateLimitError') mapped = 'rate_limited';
  else if (status === 401 || status === 403 || name === 'AuthenticationError' || name === 'PermissionDeniedError') mapped = 'auth';
  else if (status === 408 || status === 504 || name === 'APITimeoutError' || code === 'ETIMEDOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') mapped = 'timeout';
  else if (status !== undefined && status >= 400 && status < 500) mapped = 'invalid_request';
  else mapped = 'unavailable'; // 5xx, network failures, unknown shapes
  return new ProviderError(provider, mapped, status);
}

/**
 * Combine caller signal + timeout into one signal for the vendor SDK.
 * `timedOut()` distinguishes our deadline from a caller abort afterwards.
 */
function withDeadline(options?: ChatOptions): { signal?: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const caller = options?.signal;
  const timeoutMs = options?.timeoutMs;
  if (!timeoutMs || timeoutMs <= 0) return { signal: caller, timedOut: () => false, cleanup: () => undefined };
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const onCallerAbort = () => controller.abort();
  if (caller) {
    if (caller.aborted) controller.abort();
    else caller.addEventListener('abort', onCallerAbort, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => { clearTimeout(timer); caller?.removeEventListener('abort', onCallerAbort); },
  };
}

function toLangChainMessages(messages: ChatMessage[]): BaseMessage[] {
  // Tool name by call id, for tool messages that omit toolName: Google
  // rejects a tool response without a name (Anthropic/OpenAI ignore it).
  const toolNameByCallId = new Map<string, string>();
  for (const m of messages) {
    if (m.role === 'assistant') for (const t of m.toolCalls ?? []) toolNameByCallId.set(t.id, t.name);
  }
  return messages.map((m) => {
    switch (m.role) {
      case 'system': return new SystemMessage(m.content);
      case 'user': return new HumanMessage(m.content);
      case 'tool': return new ToolMessage({
        content: m.content,
        tool_call_id: m.toolCallId ?? '',
        name: m.toolName ?? (m.toolCallId ? toolNameByCallId.get(m.toolCallId) : undefined),
      });
      case 'assistant':
        return new AIMessage({
          content: m.content,
          tool_calls: m.toolCalls?.map((t) => ({ id: t.id, name: t.name, args: t.args, type: 'tool_call' as const })),
        });
    }
  });
}

/** ToolSpec -> LangChain ToolDefinition (the OpenAI-style function shape all
 *  three vendor adapters accept in bindTools and convert internally:
 *  Anthropic input_schema, Google functionDeclarations). */
function toToolDefinitions(tools: ToolSpec[]): ToolDefinition[] {
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

/** Aggregated tool-call args are a JSON string; empty means no arguments.
 *  Unparseable JSON (truncated stream) yields {} rather than throwing after
 *  text already streamed — argument validation is the executor's job, and
 *  chat() likewise surfaces only LangChain-parsed tool_calls. */
function parseToolArgs(argsJson: string): Record<string, unknown> {
  if (!argsJson.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(argsJson);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function contentToString(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) =>
      typeof part === 'string' ? part
        : part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text ?? '')
        : '',
    ).join('');
  }
  return '';
}

/** Structural subset of a LangChain chat model used by the adapter.
 *  Exported so tests can verify signal/timeout forwarding with a stub.
 *  All three real vendor models implement bindTools; it stays optional here
 *  so a model without it fails loudly (invalid_request) instead of the
 *  adapter silently dropping requested tools. */
export interface ChatModelLike {
  invoke(messages: BaseMessage[], config?: { signal?: AbortSignal }): Promise<AIMessage>;
  stream(messages: BaseMessage[], config?: { signal?: AbortSignal }): Promise<AsyncIterable<AIMessageChunk>>;
  bind?(kwargs: Record<string, unknown>): ChatModelLike;
  bindTools?(tools: ToolDefinition[], kwargs?: Record<string, unknown>): ChatModelLike;
}

/**
 * Adapter over a LangChain chat model. `maxTokensKey` differs per vendor SDK
 * (Anthropic/OpenAI: maxTokens, Google: maxOutputTokens) for per-call binds.
 * The (possibly deadline-combined) AbortSignal is passed through LangChain's
 * RunnableConfig `{ signal }`, which the vendor SDKs honor for in-flight
 * HTTP requests, for both invoke and stream.
 */
export class LangChainChatProvider implements LlmProvider {
  constructor(
    readonly name: ProviderName,
    readonly model: string,
    private readonly chatModel: ChatModelLike,
    private readonly maxTokensKey: string,
  ) {}

  private withOptions(options?: ChatOptions): ChatModelLike {
    const kwargs: Record<string, unknown> = {};
    if (options?.temperature !== undefined && supportsTemperature(this.name, this.model)) {
      kwargs.temperature = options.temperature;
    }
    if (options?.maxTokens !== undefined) kwargs[this.maxTokensKey] = options.maxTokens;
    if (options?.tools && options.tools.length > 0) {
      if (!this.chatModel.bindTools) throw new ProviderError(this.name, 'invalid_request');
      // One binding carrying both tools and call kwargs: every vendor
      // adapter documents call options as bindTools' second argument
      // (bindTools is withConfig({tools, ...kwargs}) underneath), and the
      // Runnable it returns has no bindTools of its own — so bind-then-
      // bindTools is not an available order, and bindTools-then-bind would
      // need a second binding layer for the same kwargs.
      return this.chatModel.bindTools(toToolDefinitions(options.tools), kwargs);
    }
    if (Object.keys(kwargs).length === 0 || !this.chatModel.bind) return this.chatModel;
    return this.chatModel.bind(kwargs);
  }

  /** Translate a failure: deadline -> ProviderError('timeout'), caller abort
   *  -> AbortError, anything else -> classified ProviderError. */
  private translate(err: unknown, deadline: ReturnType<typeof withDeadline>, options?: ChatOptions): Error {
    if (deadline.timedOut()) return new ProviderError(this.name, 'timeout');
    if (options?.signal?.aborted) {
      const abort = new Error('The provider request was aborted');
      abort.name = 'AbortError';
      return abort;
    }
    return classifyProviderError(this.name, err);
  }

  async chat(messages: ChatMessage[], options?: ChatOptions): Promise<ChatResult> {
    const deadline = withDeadline(options);
    try {
      const response = await this.withOptions(options).invoke(toLangChainMessages(messages), { signal: deadline.signal });
      const toolCalls: ToolCall[] = (response.tool_calls ?? []).map((t) => ({
        id: t.id ?? '', name: t.name, args: (t.args ?? {}) as Record<string, unknown>,
      }));
      const usage = response.usage_metadata;
      const meta = response.response_metadata as Record<string, unknown> | undefined;
      return {
        content: contentToString(response.content),
        provider: this.name,
        model: this.model,
        toolCalls,
        usage: usage ? { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, totalTokens: usage.total_tokens } : undefined,
        finishReason: typeof meta?.finish_reason === 'string' ? meta.finish_reason
          : typeof meta?.stop_reason === 'string' ? meta.stop_reason : undefined,
      };
    } catch (err) {
      throw this.translate(err, deadline, options);
    } finally {
      deadline.cleanup();
    }
  }

  async *stream(messages: ChatMessage[], options?: ChatOptions): AsyncIterable<string> {
    for await (const chunk of this.streamChat(messages, options)) {
      if (chunk.type === 'text') yield chunk.delta;
    }
  }

  /**
   * Streaming turn: text deltas as they arrive, then a single tool_calls
   * event at the end if the model requested any. Vendor tool-call fragments
   * (tool_call_chunks: partial id/name/args-JSON per index — the shape all
   * three adapters emit) are aggregated here, never surfaced piecemeal.
   * Cancellation/timeout semantics match stream(): caller abort rejects
   * with AbortError, deadline with ProviderError 'timeout', and neither
   * waits on a stalled vendor iterator.
   */
  async *streamChat(messages: ChatMessage[], options?: ChatOptions): AsyncIterable<ChatStreamChunk> {
    const deadline = withDeadline(options);
    let iterator: AsyncIterator<AIMessageChunk> | undefined;
    try {
      const chunks = await this.withOptions(options).stream(toLangChainMessages(messages), { signal: deadline.signal });
      iterator = chunks[Symbol.asyncIterator]();
      // Race each chunk against abort: a stalled vendor stream must not be
      // able to ignore client cancellation / the deadline.
      const aborted = new Promise<never>((_resolve, reject) => {
        const fail = () => reject(this.translate(new Error('aborted'), deadline, options));
        if (deadline.signal?.aborted) fail();
        else deadline.signal?.addEventListener('abort', fail, { once: true });
      });
      aborted.catch(() => undefined); // raced below; avoid unhandled rejection
      const partials = new Map<number, { id: string; name: string; argsJson: string }>();
      for (;;) {
        const next = deadline.signal
          ? await Promise.race([iterator.next(), aborted])
          : await iterator.next();
        if (next.done) break;
        const text = contentToString(next.value.content);
        if (text) yield { type: 'text', delta: text };
        for (const fragment of next.value.tool_call_chunks ?? []) {
          // Providers set index per parallel call; without it, a fragment
          // carrying a new id starts a new call, anything else continues
          // the most recent one.
          let index = fragment.index;
          if (index === undefined) {
            const startsNew = fragment.id !== undefined && fragment.id !== ''
              && ![...partials.values()].some((p) => p.id === fragment.id);
            index = startsNew || partials.size === 0 ? partials.size : partials.size - 1;
          }
          const partial = partials.get(index) ?? { id: '', name: '', argsJson: '' };
          // Plain concatenation, matching LangChain's collapseToolCallChunks:
          // id/name/args arrive as substrings (usually whole in fragment 1).
          if (fragment.id) partial.id += fragment.id;
          if (fragment.name) partial.name += fragment.name;
          if (fragment.args) partial.argsJson += fragment.args;
          partials.set(index, partial);
        }
      }
      const toolCalls: ToolCall[] = [...partials.entries()]
        .sort(([a], [b]) => a - b)
        .filter(([, p]) => p.name)
        .map(([, p]) => ({ id: p.id, name: p.name, args: parseToolArgs(p.argsJson) }));
      if (toolCalls.length > 0) yield { type: 'tool_calls', toolCalls };
    } catch (err) {
      throw this.translate(err, deadline, options);
    } finally {
      deadline.cleanup();
      // Close the vendor stream without awaiting it: a stalled iterator may
      // never settle return(), and cancellation must not hang on it.
      void iterator?.return?.().catch(() => undefined);
    }
  }

  // Only assigned when the underlying provider really supports embeddings;
  // see createLlmProvider — for Anthropic `embed` stays undefined (no embeddings API).
  embed?: (texts: string[]) => Promise<EmbeddingResult>;
}

function withEmbeddings(provider: LangChainChatProvider, embeddings: { model: string; embedDocuments(texts: string[]): Promise<number[][]> }): LlmProvider {
  provider.embed = async (texts: string[]): Promise<EmbeddingResult> => {
    if (texts.length === 0) throw new Error('embed() requires at least one text');
    try {
      const vectors = await embeddings.embedDocuments(texts);
      return { embeddings: vectors, provider: provider.name, model: embeddings.model, dimensions: vectors[0]?.length ?? 0 };
    } catch (err) {
      throw classifyProviderError(provider.name, err);
    }
  };
  return provider;
}

/**
 * Build a provider adapter. The adapter (and its LangChain client) is only
 * constructed when a key is present in `config`; otherwise this throws
 * MissingProviderKeyError — it never fabricates a working-looking provider.
 * The model must be in SUPPORTED_MODELS (UnsupportedModelError otherwise).
 */
export function createLlmProvider(provider: ProviderName, config: LlmProvidersConfig): LlmProvider {
  if (!PROVIDER_NAMES.includes(provider)) throw new UnknownProviderError(String(provider));
  const cfg = requireKey(provider, config);
  const model = cfg.model?.trim() || DEFAULT_MODELS[provider];
  if (!isSupportedModel(provider, model)) throw new UnsupportedModelError(provider, model, SUPPORTED_MODELS[provider]);
  switch (provider) {
    case 'anthropic':
      return new LangChainChatProvider('anthropic', model, new ChatAnthropic({
        apiKey: cfg.apiKey, model,
        temperature: cfg.temperature, maxTokens: cfg.maxTokens ?? 4096,
      }) as unknown as ChatModelLike, 'maxTokens');
    case 'google': {
      const embeddingModel = cfg.embeddingModel?.trim() || DEFAULT_GOOGLE_EMBEDDING_MODEL;
      const chat = new LangChainChatProvider('google', model, new ChatGoogleGenerativeAI({
        apiKey: cfg.apiKey, model,
        temperature: cfg.temperature, maxOutputTokens: cfg.maxTokens,
      }) as unknown as ChatModelLike, 'maxOutputTokens');
      return withEmbeddings(chat, {
        model: embeddingModel,
        embedDocuments: (texts) => new GoogleGenerativeAIEmbeddings({
          apiKey: cfg.apiKey, model: embeddingModel,
          outputDimensionality: GOOGLE_EMBEDDING_DIMENSIONS,
        }).embedDocuments(texts),
      });
    }
    case 'openai': {
      const embeddingModel = cfg.embeddingModel?.trim() || DEFAULT_EMBEDDING_MODEL;
      const chat = new LangChainChatProvider('openai', model, new ChatOpenAI({
        apiKey: cfg.apiKey, model,
        temperature: supportsTemperature('openai', model) ? cfg.temperature : undefined, maxTokens: cfg.maxTokens,
      }) as unknown as ChatModelLike, 'maxTokens');
      return withEmbeddings(chat, {
        model: embeddingModel,
        embedDocuments: (texts) => new OpenAIEmbeddings({ apiKey: cfg.apiKey, model: embeddingModel }).embedDocuments(texts),
      });
    }
  }
}

/* ------------------------------------------------------------ embeddings */
/** A standalone embedder (memory + RAG), independent of the chat provider an
 *  agent uses. Anthropic has no embeddings API, so it never appears here. */
export interface Embedder {
  readonly provider: ProviderName;
  readonly model: string;
  embed(texts: string[]): Promise<EmbeddingResult>;
}

/** Providers that can embed, in preference order when both keys exist. */
export const EMBEDDING_PROVIDERS = ['google', 'openai'] as const;

/**
 * Build an embedder from config, or null when no embedding-capable provider
 * has a key (callers must surface that honestly, never fabricate vectors).
 * `preferred` (EMBEDDING_PROVIDER) wins when configured.
 */
export function createEmbedder(
  config: LlmProvidersConfig,
  preferred?: ProviderName,
): Embedder | null {
  const order = preferred
    ? [preferred, ...EMBEDDING_PROVIDERS.filter((p) => p !== preferred)]
    : [...EMBEDDING_PROVIDERS];
  for (const provider of order) {
    if (!(EMBEDDING_PROVIDERS as readonly string[]).includes(provider)) continue;
    const cfg = config[provider];
    if (!cfg?.apiKey?.trim()) continue;
    const apiKey = cfg.apiKey.trim();
    if (provider === 'google') {
      const model = cfg.embeddingModel?.trim() || DEFAULT_GOOGLE_EMBEDDING_MODEL;
      return {
        provider, model,
        async embed(texts) {
          if (texts.length === 0) throw new Error('embed() requires at least one text');
          try {
            const vectors = await new GoogleGenerativeAIEmbeddings({
              apiKey, model, outputDimensionality: GOOGLE_EMBEDDING_DIMENSIONS,
            }).embedDocuments(texts);
            return { embeddings: vectors, provider, model, dimensions: vectors[0]?.length ?? 0 };
          } catch (err) { throw classifyProviderError(provider, err); }
        },
      };
    }
    const model = cfg.embeddingModel?.trim() || DEFAULT_EMBEDDING_MODEL;
    return {
      provider, model,
      async embed(texts) {
        if (texts.length === 0) throw new Error('embed() requires at least one text');
        try {
          const vectors = await new OpenAIEmbeddings({ apiKey, model }).embedDocuments(texts);
          return { embeddings: vectors, provider, model, dimensions: vectors[0]?.length ?? 0 };
        } catch (err) { throw classifyProviderError(provider, err); }
      },
    };
  }
  return null;
}
