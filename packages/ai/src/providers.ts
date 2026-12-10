import { ChatAnthropic } from '@langchain/anthropic';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { ChatOpenAI, OpenAIEmbeddings } from '@langchain/openai';
import {
  MissingProviderKeyError, PROVIDER_NAMES, UnknownProviderError,
  type ChatMessage, type ChatOptions, type ChatResult, type EmbeddingResult,
  type LlmProvider, type LlmProvidersConfig, type ProviderConfig, type ProviderName, type ToolCall,
} from './types.js';

export const DEFAULT_MODELS: Record<ProviderName, string> = {
  anthropic: 'claude-sonnet-4-5',
  openai: 'gpt-4o-mini',
  google: 'gemini-2.0-flash',
};
export const DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-small';

function requireKey(provider: ProviderName, config: LlmProvidersConfig): ProviderConfig & { apiKey: string } {
  const cfg = config[provider];
  if (!cfg?.apiKey?.trim()) throw new MissingProviderKeyError(provider);
  return { ...cfg, apiKey: cfg.apiKey.trim() };
}

/** Names of providers that actually have a key in the given config. */
export function listConfiguredProviders(config: LlmProvidersConfig): ProviderName[] {
  return PROVIDER_NAMES.filter((p) => Boolean(config[p]?.apiKey?.trim()));
}

function toLangChainMessages(messages: ChatMessage[]): BaseMessage[] {
  return messages.map((m) => {
    switch (m.role) {
      case 'system': return new SystemMessage(m.content);
      case 'user': return new HumanMessage(m.content);
      case 'tool': return new ToolMessage({ content: m.content, tool_call_id: m.toolCallId ?? '' });
      case 'assistant':
        return new AIMessage({
          content: m.content,
          tool_calls: m.toolCalls?.map((t) => ({ id: t.id, name: t.name, args: t.args, type: 'tool_call' as const })),
        });
    }
  });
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

interface ChatModelLike {
  invoke(messages: BaseMessage[], config?: { signal?: AbortSignal }): Promise<AIMessage>;
  stream(messages: BaseMessage[], config?: { signal?: AbortSignal }): Promise<AsyncIterable<AIMessage>>;
  bind?(kwargs: Record<string, unknown>): ChatModelLike;
}

/**
 * Adapter over a LangChain chat model. `maxTokensKey` differs per vendor SDK
 * (Anthropic/OpenAI: maxTokens, Google: maxOutputTokens) for per-call binds.
 */
class LangChainChatProvider implements LlmProvider {
  constructor(
    readonly name: ProviderName,
    readonly model: string,
    private readonly chatModel: ChatModelLike,
    private readonly maxTokensKey: string,
    private readonly embeddings?: { model: string; embedDocuments(texts: string[]): Promise<number[][]> },
  ) {}

  private withOptions(options?: ChatOptions): ChatModelLike {
    if (!options || (options.temperature === undefined && options.maxTokens === undefined)) return this.chatModel;
    if (!this.chatModel.bind) return this.chatModel;
    const kwargs: Record<string, unknown> = {};
    if (options.temperature !== undefined) kwargs.temperature = options.temperature;
    if (options.maxTokens !== undefined) kwargs[this.maxTokensKey] = options.maxTokens;
    return this.chatModel.bind(kwargs);
  }

  async chat(messages: ChatMessage[], options?: ChatOptions): Promise<ChatResult> {
    const response = await this.withOptions(options).invoke(toLangChainMessages(messages), { signal: options?.signal });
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
  }

  async *stream(messages: ChatMessage[], options?: ChatOptions): AsyncIterable<string> {
    const chunks = await this.withOptions(options).stream(toLangChainMessages(messages), { signal: options?.signal });
    for await (const chunk of chunks) {
      const text = contentToString(chunk.content);
      if (text) yield text;
    }
  }

  // Only assigned when the underlying provider really supports embeddings;
  // see createLlmProvider — for Anthropic/Google `embed` stays undefined.
  embed?: (texts: string[]) => Promise<EmbeddingResult>;
}

function withEmbeddings(provider: LangChainChatProvider, embeddings: { model: string; embedDocuments(texts: string[]): Promise<number[][]> }): LlmProvider {
  provider.embed = async (texts: string[]): Promise<EmbeddingResult> => {
    if (texts.length === 0) throw new Error('embed() requires at least one text');
    const vectors = await embeddings.embedDocuments(texts);
    return { embeddings: vectors, provider: provider.name, model: embeddings.model, dimensions: vectors[0]?.length ?? 0 };
  };
  return provider;
}

/**
 * Build a provider adapter. The adapter (and its LangChain client) is only
 * constructed when a key is present in `config`; otherwise this throws
 * MissingProviderKeyError — it never fabricates a working-looking provider.
 */
export function createLlmProvider(provider: ProviderName, config: LlmProvidersConfig): LlmProvider {
  if (!PROVIDER_NAMES.includes(provider)) throw new UnknownProviderError(String(provider));
  const cfg = requireKey(provider, config);
  const model = cfg.model?.trim() || DEFAULT_MODELS[provider];
  switch (provider) {
    case 'anthropic':
      return new LangChainChatProvider('anthropic', model, new ChatAnthropic({
        apiKey: cfg.apiKey, model, temperature: cfg.temperature, maxTokens: cfg.maxTokens,
      }) as unknown as ChatModelLike, 'maxTokens');
    case 'google':
      return new LangChainChatProvider('google', model, new ChatGoogleGenerativeAI({
        apiKey: cfg.apiKey, model, temperature: cfg.temperature, maxOutputTokens: cfg.maxTokens,
      }) as unknown as ChatModelLike, 'maxOutputTokens');
    case 'openai': {
      const embeddingModel = cfg.embeddingModel?.trim() || DEFAULT_EMBEDDING_MODEL;
      const chat = new LangChainChatProvider('openai', model, new ChatOpenAI({
        apiKey: cfg.apiKey, model, temperature: cfg.temperature, maxTokens: cfg.maxTokens,
      }) as unknown as ChatModelLike, 'maxTokens');
      return withEmbeddings(chat, {
        model: embeddingModel,
        embedDocuments: (texts) => new OpenAIEmbeddings({ apiKey: cfg.apiKey, model: embeddingModel }).embedDocuments(texts),
      });
    }
  }
}
