import {
  createLlmProvider, MissingProviderKeyError, ProviderError, UnsupportedModelError,
  type ChatMessage, type LlmProvider, type ProviderName,
} from '@agentflow/ai';
import {
  API_ERROR_CODES, DEFAULT_CONVERSATION_TITLE, type Message,
} from '@agentflow/shared';
import type { AppConfig } from '../config.js';
import { ApiError } from '../errors.js';
import type {
  AgentRecord, AgentRepository, ConversationRecord, ConversationRepository,
  MessageRecord, MessageRepository,
} from '../repositories.js';
import { toMessageSummary } from './service.js';

/** Context window bounds (documented): at most this many prior messages… */
export const MAX_CONTEXT_MESSAGES = 20;
/** …and at most this many characters of prior history (oldest trimmed first).
 *  The system instructions and the new user message are always included. */
export const MAX_CONTEXT_CHARS = 24000;
/** History rows fetched before trimming (bounds the DB read). */
const HISTORY_FETCH_LIMIT = 50;

/** Builds the provider for an agent run. Injected via AppDeps so tests can
 *  substitute a fake (TEST ONLY); production uses createDefaultProviderFactory. */
export type ProviderFactory = (provider: ProviderName, model: string) => LlmProvider;

export function createDefaultProviderFactory(config: AppConfig): ProviderFactory {
  return (provider, model) => createLlmProvider(provider, {
    ...config.llm,
    [provider]: { ...config.llm[provider], model },
  });
}

/** Provider/run failure after the user message was persisted. Carries the
 *  saved messages so API responses can include them in error details. */
export class AgentRunError extends ApiError {
  constructor(
    status: number, code: string, message: string,
    readonly userMessage: Message, readonly assistantMessage: Message,
  ) {
    super(status, code, message, { userMessage, assistantMessage });
    this.name = 'AgentRunError';
  }
}

/** Client cancelled the run; assistant reply is saved as 'incomplete'. */
export class RunAbortedError extends Error {
  constructor(readonly userMessage: Message, readonly assistantMessage: Message) {
    super('Run aborted by client');
    this.name = 'RunAbortedError';
  }
}

const PROVIDER_ERROR_MAP: Record<string, { status: number; code: string }> = {
  rate_limited: { status: 429, code: API_ERROR_CODES.PROVIDER_RATE_LIMITED },
  auth: { status: 502, code: API_ERROR_CODES.PROVIDER_AUTH_FAILED },
  timeout: { status: 504, code: API_ERROR_CODES.PROVIDER_TIMEOUT },
  unavailable: { status: 502, code: API_ERROR_CODES.PROVIDER_UNAVAILABLE },
  invalid_request: { status: 502, code: API_ERROR_CODES.PROVIDER_INVALID_REQUEST },
};

/** Map factory-construction failures to safe API errors (no key material). */
export function mapProviderSetupError(err: unknown, provider: ProviderName): ApiError {
  if (err instanceof MissingProviderKeyError) {
    return new ApiError(503, API_ERROR_CODES.PROVIDER_NOT_CONFIGURED,
      `LLM provider "${provider}" is not configured on this server. Set its API key in the server environment.`);
  }
  if (err instanceof UnsupportedModelError) {
    return new ApiError(422, API_ERROR_CODES.UNSUPPORTED_MODEL, err.message);
  }
  return new ApiError(502, API_ERROR_CODES.PROVIDER_UNAVAILABLE, 'The LLM provider is currently unavailable.');
}

export function buildContext(agent: AgentRecord, history: MessageRecord[], newContent: string): ChatMessage[] {
  const usable = history
    .filter((m) => m.content.length > 0 && (m.role === 'user' ? m.status === 'complete' : m.status === 'complete'))
    .slice(-MAX_CONTEXT_MESSAGES);
  let chars = usable.reduce((sum, m) => sum + m.content.length, 0);
  while (usable.length > 0 && chars > MAX_CONTEXT_CHARS) {
    chars -= usable[0]!.content.length;
    usable.shift();
  }
  const messages: ChatMessage[] = [];
  if (agent.instructions.trim()) messages.push({ role: 'system', content: agent.instructions });
  for (const m of usable) messages.push({ role: m.role, content: m.content });
  messages.push({ role: 'user', content: newContent });
  return messages;
}

export interface PreparedRun {
  agent: AgentRecord;
  conversation: ConversationRecord;
  provider: LlmProvider;
}

export interface RunResult { userMessage: Message; assistantMessage: Message }

/**
 * Agent runtime: separate from CRUD. `prepare` performs every check that can
 * fail before a run starts (ownership, disabled agent, unconfigured
 * provider) so streaming routes can still answer with a JSON error;
 * `execute` persists the user message first, then runs the provider
 * (streaming when onToken is given), and always persists the assistant
 * reply as complete / incomplete (client cancel) / failed (provider error).
 */
export class AgentRuntime {
  constructor(
    private readonly agents: AgentRepository,
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly providerFactory: ProviderFactory,
    private readonly timeoutMs: number,
  ) {}

  async prepare(organizationId: string, conversationId: string, userId: string): Promise<PreparedRun> {
    const conversation = await this.conversations.findOwned(organizationId, conversationId, userId);
    if (!conversation) throw ApiError.notFound('Conversation not found');
    const agent = await this.agents.findById(organizationId, conversation.agentId);
    if (!agent) throw ApiError.notFound('Agent not found');
    if (agent.status !== 'active') {
      throw new ApiError(409, API_ERROR_CODES.AGENT_DISABLED, 'This agent is disabled and cannot be run.');
    }
    let provider: LlmProvider;
    try {
      provider = this.providerFactory(agent.provider, agent.model);
    } catch (err) {
      throw mapProviderSetupError(err, agent.provider);
    }
    return { agent, conversation, provider };
  }

  async execute(
    prepared: PreparedRun, content: string,
    options: { signal?: AbortSignal; onToken?: (delta: string) => void } = {},
  ): Promise<RunResult> {
    const { agent, conversation, provider } = prepared;
    const organizationId = conversation.organizationId;
    const history = await this.messages.listByConversation(organizationId, conversation.id, HISTORY_FETCH_LIMIT);

    const userRecord = await this.messages.create({
      organizationId, agentId: agent.id, conversationId: conversation.id,
      role: 'user', content, status: 'complete',
    });
    if (history.length === 0 && (conversation.title === DEFAULT_CONVERSATION_TITLE || conversation.title === '')) {
      const snippet = content.replace(/\s+/g, ' ').trim();
      await this.conversations.setTitle(organizationId, conversation.id,
        snippet.length > 60 ? `${snippet.slice(0, 60)}…` : snippet);
    }
    const assistantRecord = await this.messages.create({
      organizationId, agentId: agent.id, conversationId: conversation.id,
      role: 'assistant', content: '', status: 'incomplete',
      provider: agent.provider, model: agent.model,
    });

    const context = buildContext(agent, history, content);
    const chatOptions = {
      temperature: agent.temperature, maxTokens: agent.maxOutputTokens,
      signal: options.signal, timeoutMs: this.timeoutMs,
    };
    let partial = '';
    try {
      let usage: MessageRecord['usage'];
      if (options.onToken && provider.stream) {
        for await (const delta of provider.stream(context, chatOptions)) {
          partial += delta;
          options.onToken(delta);
        }
      } else {
        const result = await provider.chat(context, chatOptions);
        partial = result.content;
        usage = result.usage;
        options.onToken?.(partial);
      }
      const saved = await this.messages.update(organizationId, assistantRecord.id, {
        content: partial, status: 'complete', provider: agent.provider, model: agent.model, usage,
      });
      await this.conversations.touch(organizationId, conversation.id);
      return {
        userMessage: toMessageSummary(userRecord),
        assistantMessage: toMessageSummary(saved ?? { ...assistantRecord, content: partial, status: 'complete', usage }),
      };
    } catch (err) {
      const aborted = options.signal?.aborted || (err instanceof Error && err.name === 'AbortError');
      if (aborted) {
        const saved = await this.messages.update(organizationId, assistantRecord.id, {
          content: partial, status: 'incomplete',
        }).catch(() => null);
        await this.conversations.touch(organizationId, conversation.id).catch(() => undefined);
        throw new RunAbortedError(
          toMessageSummary(userRecord),
          toMessageSummary(saved ?? { ...assistantRecord, content: partial, status: 'incomplete' }),
        );
      }
      const saved = await this.messages.update(organizationId, assistantRecord.id, {
        content: partial, status: 'failed',
      }).catch(() => null);
      await this.conversations.touch(organizationId, conversation.id).catch(() => undefined);
      const assistantMessage = toMessageSummary(saved ?? { ...assistantRecord, content: partial, status: 'failed' });
      if (err instanceof ProviderError) {
        const mapped = PROVIDER_ERROR_MAP[err.code] ?? PROVIDER_ERROR_MAP.unavailable!;
        throw new AgentRunError(mapped.status, mapped.code, err.message, toMessageSummary(userRecord), assistantMessage);
      }
      if (err instanceof MissingProviderKeyError || err instanceof UnsupportedModelError) {
        const mapped = mapProviderSetupError(err, agent.provider);
        throw new AgentRunError(mapped.status, mapped.code, mapped.message, toMessageSummary(userRecord), assistantMessage);
      }
      // Unknown failure: never leak internals to the client.
      throw new AgentRunError(502, API_ERROR_CODES.PROVIDER_UNAVAILABLE,
        'The LLM provider is currently unavailable.', toMessageSummary(userRecord), assistantMessage);
    }
  }
}
