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
import {
  hitsToSources, MAX_KNOWLEDGE_CONTEXT_CHARS, MAX_MEMORY_CONTEXT_CHARS,
  type KnowledgeService, type MemoryService,
} from '../knowledge/service.js';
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

export interface RetrievedContext {
  memories: string[];
  knowledge: Array<{ filename: string; chunkIndex: number; content: string }>;
}

export function buildContext(
  agent: AgentRecord, history: MessageRecord[], newContent: string,
  retrieved: RetrievedContext = { memories: [], knowledge: [] },
): ChatMessage[] {
  const usable = history
    .filter((m) => m.content.length > 0 && (m.role === 'user' ? m.status === 'complete' : m.status === 'complete'))
    .slice(-MAX_CONTEXT_MESSAGES);
  let chars = usable.reduce((sum, m) => sum + m.content.length, 0);
  while (usable.length > 0 && chars > MAX_CONTEXT_CHARS) {
    chars -= usable[0]!.content.length;
    usable.shift();
  }
  // One merged system message: some providers (Gemini via LangChain)
  // reject multiple system messages, verified live in Phase 3.
  const systemParts: string[] = [];
  if (agent.instructions.trim()) systemParts.push(agent.instructions.trim());
  if (retrieved.memories.length > 0) {
    let block = 'Long-term memory about this user (use only when relevant):\n';
    for (const memory of retrieved.memories) {
      if (block.length + memory.length + 3 > MAX_MEMORY_CONTEXT_CHARS) break;
      block += `- ${memory}\n`;
    }
    systemParts.push(block.trim());
  }
  if (retrieved.knowledge.length > 0) {
    let block = 'Knowledge base excerpts. Answer from these excerpts when they are relevant, '
      + 'cite the source filename, and never invent facts that are not in the excerpts. '
      + 'If the excerpts do not answer the question, say so plainly.\n';
    for (const excerpt of retrieved.knowledge) {
      const piece = `\n[${excerpt.filename} #${excerpt.chunkIndex}]\n${excerpt.content}\n`;
      if (block.length + piece.length > MAX_KNOWLEDGE_CONTEXT_CHARS) break;
      block += piece;
    }
    systemParts.push(block.trim());
  }
  const messages: ChatMessage[] = [];
  if (systemParts.length > 0) messages.push({ role: 'system', content: systemParts.join('\n\n') });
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
export interface RuntimeContextServices {
  memory: MemoryService;
  knowledge: KnowledgeService;
}

export class AgentRuntime {
  constructor(
    private readonly agents: AgentRepository,
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly providerFactory: ProviderFactory,
    private readonly timeoutMs: number,
    /** Phase 3: long-term memory + RAG retrieval. Optional so Phase 2
     *  behaviour is unchanged when not wired. */
    private readonly contextServices?: RuntimeContextServices,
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

    // Phase 3 context assembly: conversation history (short-term) +
    // long-term memory recall + knowledge search, each honestly warned
    // about on failure instead of silently pretending.
    const contextWarnings: string[] = [];
    let sources: MessageRecord['sources'];
    const retrieved: RetrievedContext = { memories: [], knowledge: [] };
    if (this.contextServices) {
      const userId = conversation.ownerId;
      const [memoryOutcome, knowledgeOutcome] = await Promise.all([
        agent.memoryEnabled
          ? this.contextServices.memory.recall(organizationId, agent.id, userId, content)
            .catch(() => ({ items: [], warnings: ['Memory recall failed for this run.'] }))
          : Promise.resolve({ items: [], warnings: [] as string[] }),
        agent.knowledgeBaseIds.length > 0
          ? this.contextServices.knowledge.search(organizationId, agent.knowledgeBaseIds, content)
            .catch(() => ({ items: [], warnings: ['Knowledge search failed for this run.'] }))
          : Promise.resolve({ items: [], warnings: [] as string[] }),
      ]);
      retrieved.memories = memoryOutcome.items.map((m) => m.content);
      retrieved.knowledge = knowledgeOutcome.items.map(({ chunk }) => ({
        filename: chunk.filename, chunkIndex: chunk.chunkIndex, content: chunk.content,
      }));
      if (knowledgeOutcome.items.length > 0) sources = hitsToSources(knowledgeOutcome.items);
      contextWarnings.push(...memoryOutcome.warnings, ...knowledgeOutcome.warnings);
      if (agent.knowledgeBaseIds.length > 0 && knowledgeOutcome.items.length === 0
        && knowledgeOutcome.warnings.length === 0) {
        contextWarnings.push('No relevant knowledge base excerpts were found for this question.');
      }
    }
    const context = buildContext(agent, history, content, retrieved);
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
        sources, contextWarnings: contextWarnings.length ? contextWarnings : undefined,
      });
      // Long-term memory extraction from the user message (documented
      // heuristics, secret-filtered); never breaks a completed run.
      if (this.contextServices && agent.memoryEnabled) {
        await this.contextServices.memory
          .extractAndStore(organizationId, agent.id, conversation.ownerId, content)
          .catch(() => 0);
      }
      await this.conversations.touch(organizationId, conversation.id);
      return {
        userMessage: toMessageSummary(userRecord),
        assistantMessage: toMessageSummary(saved ?? { ...assistantRecord, content: partial, status: 'complete', usage }),
      };
    } catch (err) {
      const aborted = options.signal?.aborted || (err instanceof Error && err.name === 'AbortError');
      if (aborted) {
        const saved = await this.messages.update(organizationId, assistantRecord.id, {
          content: partial, status: 'incomplete', sources,
          contextWarnings: contextWarnings.length ? contextWarnings : undefined,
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
