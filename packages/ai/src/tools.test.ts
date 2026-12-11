import { describe, expect, it } from 'vitest';
import { AIMessage, AIMessageChunk, ToolMessage } from '@langchain/core/messages';
import type { ToolDefinition } from '@langchain/core/language_models/base';
import { LangChainChatProvider } from './providers.js';
import type { ChatStreamChunk, ToolSpec } from './types.js';

/**
 * TEST ONLY stubs — no vendor is contacted. They record exactly what the
 * adapter hands LangChain (bindTools definitions/kwargs, messages, signal)
 * and replay scripted chunks, including fragmented tool_call_chunks.
 */
const WEATHER_TOOL: ToolSpec = {
  name: 'get_weather',
  description: 'Get current weather for a city',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
};
const EXPECTED_DEFINITION: ToolDefinition = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get current weather for a city',
    parameters: WEATHER_TOOL.parameters,
  },
};

function stubToolModel(chunks: AIMessageChunk[] = []) {
  const seen = {
    bindToolsCalls: [] as Array<{ tools: ToolDefinition[]; kwargs?: Record<string, unknown> }>,
    bindCalls: [] as Array<Record<string, unknown>>,
    invokeMessages: [] as unknown[],
    streamMessages: [] as unknown[],
  };
  const model = {
    seen,
    bind(kwargs: Record<string, unknown>) { seen.bindCalls.push(kwargs); return this; },
    bindTools(tools: ToolDefinition[], kwargs?: Record<string, unknown>) {
      seen.bindToolsCalls.push({ tools, kwargs });
      return this;
    },
    async invoke(messages: unknown) {
      seen.invokeMessages.push(messages);
      return new AIMessage({
        content: '',
        tool_calls: [{ id: 'call_1', name: 'get_weather', args: { city: 'Dubai' }, type: 'tool_call' as const }],
      });
    },
    async stream(messages: unknown) {
      seen.streamMessages.push(messages);
      return (async function* () { yield* chunks; })();
    },
  };
  return model;
}

describe('tool calling (Phase 4, packages/ai)', () => {
  it('chat passes ToolSpecs to bindTools as LangChain ToolDefinitions, kwargs alongside', async () => {
    const stub = stubToolModel();
    const provider = new LangChainChatProvider('anthropic', 'claude-sonnet-4-5', stub as never, 'maxTokens');
    const result = await provider.chat(
      [{ role: 'user', content: 'weather in Dubai?' }],
      { tools: [WEATHER_TOOL], temperature: 0.3, maxTokens: 512 },
    );
    expect(stub.seen.bindToolsCalls).toEqual([
      { tools: [EXPECTED_DEFINITION], kwargs: { temperature: 0.3, maxTokens: 512 } },
    ]);
    expect(stub.seen.bindCalls).toEqual([]); // single binding, no bind-then-bindTools
    expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'get_weather', args: { city: 'Dubai' } }]);
  });

  it('streamChat binds tools the same way and aggregates fragmented tool_call_chunks', async () => {
    const stub = stubToolModel([
      new AIMessageChunk({ content: 'Let me check. ' }),
      new AIMessageChunk({
        content: '',
        tool_call_chunks: [{ id: 'call_', name: 'get_', args: '{"ci', index: 0, type: 'tool_call_chunk' }],
      }),
      new AIMessageChunk({
        content: '',
        tool_call_chunks: [
          { id: '9', name: 'weather', args: 'ty":"Dubai"}', index: 0, type: 'tool_call_chunk' },
          { id: 'call_10', name: 'get_weather', args: '{"city":"Abu Dhabi"}', index: 1, type: 'tool_call_chunk' },
        ],
      }),
    ]);
    const provider = new LangChainChatProvider('google', 'gemini-2.5-flash', stub as never, 'maxOutputTokens');
    const events: ChatStreamChunk[] = [];
    for await (const chunk of provider.streamChat(
      [{ role: 'user', content: 'weather?' }],
      { tools: [WEATHER_TOOL], temperature: 0.3, maxTokens: 256 },
    )) events.push(chunk);
    expect(stub.seen.bindToolsCalls).toEqual([
      { tools: [EXPECTED_DEFINITION], kwargs: { temperature: 0.3, maxOutputTokens: 256 } },
    ]);
    expect(events).toEqual([
      { type: 'text', delta: 'Let me check. ' },
      {
        type: 'tool_calls',
        toolCalls: [
          { id: 'call_9', name: 'get_weather', args: { city: 'Dubai' } },
          { id: 'call_10', name: 'get_weather', args: { city: 'Abu Dhabi' } },
        ],
      },
    ]);
  });

  it('stream() still yields text only when tools are requested', async () => {
    const stub = stubToolModel([
      new AIMessageChunk({ content: 'hi ' }),
      new AIMessageChunk({
        content: 'there',
        tool_call_chunks: [{ id: 'c1', name: 'get_weather', args: '{}', index: 0, type: 'tool_call_chunk' }],
      }),
    ]);
    const provider = new LangChainChatProvider('openai', 'gpt-4o', stub as never, 'maxTokens');
    const chunks: string[] = [];
    for await (const chunk of provider.stream([{ role: 'user', content: 'hi' }], { tools: [WEATHER_TOOL] })) {
      chunks.push(chunk);
    }
    expect(chunks.join('')).toBe('hi there');
    expect(stub.seen.bindToolsCalls).toHaveLength(1);
  });

  it('omits temperature for OpenAI reasoning models also when tools are bound', async () => {
    const stub = stubToolModel();
    const provider = new LangChainChatProvider('openai', 'gpt-5', stub as never, 'maxTokens');
    await provider.chat(
      [{ role: 'user', content: 'weather?' }],
      { tools: [WEATHER_TOOL], temperature: 0.7, maxTokens: 512 },
    );
    expect(stub.seen.bindToolsCalls[0]?.kwargs).toEqual({ maxTokens: 512 });
  });

  it('requesting tools from a model without bindTools is invalid_request, never silent', async () => {
    const stub = {
      async invoke() { return new AIMessage('ok'); },
      async stream() { return (async function* () { yield new AIMessageChunk({ content: 'ok' }); })(); },
    };
    const provider = new LangChainChatProvider('openai', 'gpt-4o', stub as never, 'maxTokens');
    await expect(provider.chat([{ role: 'user', content: 'hi' }], { tools: [WEATHER_TOOL] }))
      .rejects.toMatchObject({ name: 'ProviderError', code: 'invalid_request' });
    const run = (async () => {
      for await (const _chunk of provider.streamChat([{ role: 'user', content: 'hi' }], { tools: [WEATHER_TOOL] })) {
        // unreachable: bindTools check fires before any chunk
      }
    })();
    await expect(run).rejects.toMatchObject({ name: 'ProviderError', code: 'invalid_request' });
    // Empty tools list is not a request: no bindTools needed.
    await expect(provider.chat([{ role: 'user', content: 'hi' }], { tools: [] })).resolves.toBeDefined();
  });

  it('caller abort during streamChat rejects with AbortError and does not hang', async () => {
    const stub = {
      bindTools() { return this; },
      async invoke() { return new AIMessage('ok'); },
      async stream(_messages: unknown, config?: { signal?: AbortSignal }) {
        const signal = config?.signal;
        return (async function* () {
          yield new AIMessageChunk({ content: 'one ' });
          await new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
            }, { once: true });
          });
          yield new AIMessageChunk({ content: 'two' });
        })();
      },
    };
    const provider = new LangChainChatProvider('google', 'gemini-2.5-flash', stub as never, 'maxOutputTokens');
    const controller = new AbortController();
    const events: ChatStreamChunk[] = [];
    const run = (async () => {
      for await (const chunk of provider.streamChat(
        [{ role: 'user', content: 'hi' }],
        { tools: [WEATHER_TOOL], signal: controller.signal },
      )) {
        events.push(chunk);
        controller.abort();
      }
    })();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(events).toEqual([{ type: 'text', delta: 'one ' }]);
  });

  it('timeout during streamChat rejects with ProviderError timeout', async () => {
    const stub = {
      bindTools() { return this; },
      async invoke() { return new AIMessage('ok'); },
      async stream() {
        return (async function* () {
          yield new AIMessageChunk({ content: 'one ' });
          await new Promise(() => undefined); // stalled vendor stream, ignores signal
        })();
      },
    };
    const provider = new LangChainChatProvider('anthropic', 'claude-sonnet-4-5', stub as never, 'maxTokens');
    const events: ChatStreamChunk[] = [];
    const run = (async () => {
      for await (const chunk of provider.streamChat(
        [{ role: 'user', content: 'hi' }],
        { tools: [WEATHER_TOOL], timeoutMs: 30 },
      )) events.push(chunk);
    })();
    await expect(run).rejects.toMatchObject({ name: 'ProviderError', code: 'timeout' });
    expect(events).toEqual([{ type: 'text', delta: 'one ' }]);
  });

  it('tool messages carry the tool name (explicit toolName, else inferred from the call)', async () => {
    const stub = stubToolModel();
    const provider = new LangChainChatProvider('google', 'gemini-2.5-flash', stub as never, 'maxOutputTokens');
    await provider.chat([
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'get_weather', args: { city: 'Dubai' } }] },
      { role: 'tool', toolCallId: 'call_1', content: '{"tempC":41}' },
      { role: 'tool', toolCallId: 'call_2', toolName: 'get_weather', content: '{"tempC":39}' },
    ], { tools: [WEATHER_TOOL] });
    const sent = stub.seen.invokeMessages[0] as unknown[];
    const toolMessages = sent.filter((m): m is ToolMessage => m instanceof ToolMessage);
    expect(toolMessages.map((m) => ({ id: m.tool_call_id, name: m.name }))).toEqual([
      { id: 'call_1', name: 'get_weather' },
      { id: 'call_2', name: 'get_weather' },
    ]);
  });
});
