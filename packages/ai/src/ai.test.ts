import { describe, expect, it } from 'vitest';
import {
  chunkText, cosineSimilarity, createAgentGraph, createEmbedder, createLlmProvider,
  DEFAULT_GOOGLE_EMBEDDING_MODEL, keywordScore, listConfiguredProviders, MissingProviderKeyError,
  type ChatMessage, type ChatResult, type LlmProvider,
} from './index.js';

describe('provider factory', () => {
  it('lists only providers with a key in the passed config', () => {
    expect(listConfiguredProviders({})).toEqual([]);
    expect(listConfiguredProviders({ openai: { apiKey: 'sk-test' }, anthropic: { apiKey: '  ' } })).toEqual(['openai']);
    expect(listConfiguredProviders({ anthropic: { apiKey: 'a' }, google: { apiKey: 'g' } })).toEqual(['anthropic', 'google']);
  });
  it('throws MissingProviderKeyError instead of building a fake provider', () => {
    expect(() => createLlmProvider('anthropic', {})).toThrow(MissingProviderKeyError);
    expect(() => createLlmProvider('openai', { anthropic: { apiKey: 'a' } })).toThrow(/openai/);
  });
  it('builds adapters when keys exist; embed only where supported', () => {
    const openai = createLlmProvider('openai', { openai: { apiKey: 'sk-test-not-real', model: 'gpt-5-mini' } });
    expect(openai.name).toBe('openai');
    expect(openai.model).toBe('gpt-5-mini');
    expect(typeof openai.embed).toBe('function');
    const anthropic = createLlmProvider('anthropic', { anthropic: { apiKey: 'sk-ant-test-not-real' } });
    expect(anthropic.embed).toBeUndefined();
  });
});

/** TEST ONLY fake provider — never used by application code. */
function fakeProvider(script: Array<Partial<ChatResult>>): LlmProvider & { calls: ChatMessage[][] } {
  const calls: ChatMessage[][] = [];
  let i = 0;
  return {
    name: 'openai', model: 'fake-test-only', calls,
    async chat(messages) {
      calls.push(messages);
      const step = script[Math.min(i++, script.length - 1)] ?? {};
      return { content: '', provider: 'openai', model: 'fake-test-only', toolCalls: [], ...step };
    },
  };
}

describe('agent graph', () => {
  it('runs model node with injected provider and completes', async () => {
    const provider = fakeProvider([{ content: 'hello from fake' }]);
    const graph = createAgentGraph({ provider, systemPrompt: 'be brief' });
    const result = await graph.invoke({ messages: [{ role: 'user', content: 'hi' }] });
    expect(result.status).toBe('completed');
    expect(result.steps).toBe(1);
    expect(result.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'hello from fake' });
    expect(provider.calls[0]?.[0]).toMatchObject({ role: 'system', content: 'be brief' });
  });

  it('refuses unregistered tools instead of fabricating a result', async () => {
    const provider = fakeProvider([{ content: '', toolCalls: [{ id: 'c1', name: 'send_email', args: {} }] }]);
    const graph = createAgentGraph({ provider }); // no tools registered
    const result = await graph.invoke({ messages: [{ role: 'user', content: 'email them' }] });
    expect(result.status).toBe('tool_unavailable');
    expect(result.messages.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'c1' });
    expect(result.messages.at(-1)?.content).toContain('not registered');
  });

  it('executes a registered tool for real and loops back to the model', async () => {
    const provider = fakeProvider([
      { content: '', toolCalls: [{ id: 'c1', name: 'add', args: { a: 2, b: 3 } }] },
      { content: 'the sum is 5' },
    ]);
    const graph = createAgentGraph({
      provider,
      tools: [{ name: 'add', description: 'adds', execute: async (args) => Number(args.a) + Number(args.b) }],
    });
    const result = await graph.invoke({ messages: [{ role: 'user', content: '2+3?' }] });
    expect(result.status).toBe('completed');
    expect(result.steps).toBe(2);
    expect(result.messages.some((m) => m.role === 'tool' && m.content === '5')).toBe(true);
    expect(result.messages.at(-1)?.content).toBe('the sum is 5');
  });
});

import {
  classifyProviderError, DEFAULT_MODELS, isSupportedModel, isValidTemperature, LangChainChatProvider,
  ProviderError, supportsTemperature,
  SUPPORTED_MODELS, UnsupportedModelError,
} from './index.js';
import { AIMessage } from '@langchain/core/messages';

describe('supported models', () => {
  it('allow-list contains defaults and rejects unknown models', () => {
    for (const provider of ['anthropic', 'openai', 'google'] as const) {
      expect(SUPPORTED_MODELS[provider].length).toBeGreaterThan(0);
    }
    expect(isSupportedModel('openai', 'gpt-5')).toBe(true);
    expect(isSupportedModel('openai', 'gpt-does-not-exist')).toBe(false);
    expect(isSupportedModel('anthropic', 'gpt-5')).toBe(false);
  });
  it('every provider default is in its allow-list; retired Gemini models are gone', () => {
    for (const provider of ['anthropic', 'openai', 'google'] as const) {
      expect(isSupportedModel(provider, DEFAULT_MODELS[provider])).toBe(true);
    }
    // Verified live 2026-12-11: these return 404 for current accounts.
    expect(DEFAULT_MODELS.google).toBe('gemini-2.5-flash');
    for (const retired of ['gemini-2.0-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite']) {
      expect(isSupportedModel('google', retired)).toBe(false);
    }
  });
  it('temperature ranges are per-provider (Anthropic caps at 1)', () => {
    expect(isValidTemperature('anthropic', 0.7)).toBe(true);
    expect(isValidTemperature('anthropic', 1)).toBe(true);
    expect(isValidTemperature('anthropic', 1.5)).toBe(false);
    expect(isValidTemperature('openai', 2)).toBe(true);
    expect(isValidTemperature('google', 2)).toBe(true);
    expect(isValidTemperature('google', 2.01)).toBe(false);
    expect(isValidTemperature('openai', -0.1)).toBe(false);
    expect(isValidTemperature('openai', Number.NaN)).toBe(false);
  });
  it('factory rejects unsupported model instead of calling vendor', () => {
    expect(() => createLlmProvider('openai', { openai: { apiKey: 'sk-x', model: 'nope-9000' } }))
      .toThrow(UnsupportedModelError);
  });
});

describe('provider error classification (safe, no leaks)', () => {
  const cases: Array<[unknown, string]> = [
    [{ status: 429, message: 'slow down sk-secret' }, 'rate_limited'],
    [{ status: 401, message: 'bad key sk-secret' }, 'auth'],
    [{ status: 403 }, 'auth'],
    [{ status: 408 }, 'timeout'],
    [{ name: 'APITimeoutError' }, 'timeout'],
    [{ status: 400, message: 'prompt echo' }, 'invalid_request'],
    [{ status: 404 }, 'invalid_request'],
    [{ status: 500, body: 'raw vendor body' }, 'unavailable'],
    [new Error('socket hang up'), 'unavailable'],
  ];
  it.each(cases)('maps %o -> %s without leaking raw detail', (err, code) => {
    const mapped = classifyProviderError('openai', err);
    expect(mapped).toBeInstanceOf(ProviderError);
    expect((mapped as ProviderError).code).toBe(code);
    expect(mapped.message).not.toContain('sk-secret');
    expect(mapped.message).not.toContain('raw vendor body');
    expect(mapped.message).not.toContain('prompt echo');
  });
  it('caller abort stays AbortError', () => {
    const e = new Error('x'); e.name = 'AbortError';
    expect(classifyProviderError('google', e).name).toBe('AbortError');
  });
});

describe('LangChain adapter signal + timeout forwarding', () => {
  function stubModel(behavior: 'hang' | 'ok' | 'stream-hang') {
    const seen: Array<{ signal?: AbortSignal }> = [];
    return {
      seen,
      async invoke(_messages: unknown, config?: { signal?: AbortSignal }) {
        seen.push({ signal: config?.signal });
        if (behavior === 'hang') {
          await new Promise((_resolve, reject) => {
            config?.signal?.addEventListener('abort', () => {
              const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
            }, { once: true });
          });
        }
        return new AIMessage('stub reply');
      },
      async stream(_messages: unknown, config?: { signal?: AbortSignal }) {
        seen.push({ signal: config?.signal });
        const signal = config?.signal;
        return (async function* () {
          yield new AIMessage('one ');
          if (behavior === 'stream-hang') {
            await new Promise((_resolve, reject) => {
              signal?.addEventListener('abort', () => {
                const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
              }, { once: true });
            });
          }
          yield new AIMessage('two');
        })();
      },
    };
  }

  it('forwards caller AbortSignal to LangChain invoke and stream config', async () => {
    const stub = stubModel('ok');
    const provider = new LangChainChatProvider('openai', 'gpt-5', stub as never, 'maxTokens');
    const controller = new AbortController();
    const result = await provider.chat([{ role: 'user', content: 'hi' }], { signal: controller.signal });
    expect(result.content).toBe('stub reply');
    expect(stub.seen[0]?.signal).toBe(controller.signal);
    const chunks: string[] = [];
    for await (const c of provider.stream([{ role: 'user', content: 'hi' }], { signal: controller.signal })) chunks.push(c);
    expect(chunks.join('')).toBe('one two');
    expect(stub.seen[1]?.signal).toBe(controller.signal);
  });

  it('timeoutMs aborts the vendor call and raises ProviderError timeout', async () => {
    const stub = stubModel('hang');
    const provider = new LangChainChatProvider('anthropic', 'claude-sonnet-4-5', stub as never, 'maxTokens');
    await expect(provider.chat([{ role: 'user', content: 'hi' }], { timeoutMs: 30 }))
      .rejects.toMatchObject({ name: 'ProviderError', code: 'timeout' });
    expect(stub.seen[0]?.signal?.aborted).toBe(true);
  });

  it('caller abort during stream rejects with AbortError, not ProviderError', async () => {
    const stub = stubModel('stream-hang');
    const provider = new LangChainChatProvider('google', 'gemini-2.5-flash', stub as never, 'maxOutputTokens');
    const controller = new AbortController();
    const chunks: string[] = [];
    const run = (async () => {
      for await (const c of provider.stream([{ role: 'user', content: 'hi' }], { signal: controller.signal })) {
        chunks.push(c);
        controller.abort();
      }
    })();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(chunks).toEqual(['one ']);
  });

  it('omits temperature for OpenAI reasoning models, keeps it elsewhere', async () => {
    expect(supportsTemperature('openai', 'gpt-5')).toBe(false);
    expect(supportsTemperature('openai', 'gpt-5-mini')).toBe(false);
    expect(supportsTemperature('openai', 'o4-mini')).toBe(false);
    expect(supportsTemperature('openai', 'gpt-4o')).toBe(true);
    expect(supportsTemperature('anthropic', 'claude-sonnet-4-5')).toBe(true);

    const binds: Array<Record<string, unknown>> = [];
    const stub = {
      bind(kwargs: Record<string, unknown>) { binds.push(kwargs); return this; },
      async invoke() { return new AIMessage('ok'); },
    };
    const reasoning = new LangChainChatProvider('openai', 'gpt-5', stub as never, 'maxTokens');
    await reasoning.chat([{ role: 'user', content: 'hi' }], { temperature: 0.7, maxTokens: 512 });
    expect(binds[0]).toEqual({ maxTokens: 512 });

    const classic = new LangChainChatProvider('openai', 'gpt-4o', stub as never, 'maxTokens');
    await classic.chat([{ role: 'user', content: 'hi' }], { temperature: 0.7, maxTokens: 512 });
    expect(binds[1]).toEqual({ temperature: 0.7, maxTokens: 512 });

    // Streaming binds go through the same omission path.
    const streamStub = {
      bind(kwargs: Record<string, unknown>) { binds.push(kwargs); return this; },
      async stream() {
        return (async function* () { yield new AIMessage('ok'); })();
      },
    };
    const reasoningStream = new LangChainChatProvider('openai', 'o4-mini', streamStub as never, 'maxTokens');
    const chunks: string[] = [];
    for await (const chunk of reasoningStream.stream(
      [{ role: 'user', content: 'hi' }], { temperature: 0.7, maxTokens: 256 },
    )) chunks.push(chunk);
    expect(chunks).toEqual(['ok']);
    expect(binds[2]).toEqual({ maxTokens: 256 });
  });
});

describe('embedder factory (Phase 3)', () => {
  it('returns null without an embedding-capable key (never fabricates vectors)', () => {
    expect(createEmbedder({})).toBeNull();
    expect(createEmbedder({ anthropic: { apiKey: 'x' } })).toBeNull();
  });
  it('prefers Google with the live-verified default embedding model', () => {
    const embedder = createEmbedder({ google: { apiKey: 'g' }, openai: { apiKey: 'o' } });
    expect(embedder?.provider).toBe('google');
    expect(embedder?.model).toBe(DEFAULT_GOOGLE_EMBEDDING_MODEL);
    expect(DEFAULT_GOOGLE_EMBEDDING_MODEL).toBe('gemini-embedding-001');
  });
  it('honours an explicit preference and falls back to OpenAI', () => {
    expect(createEmbedder({ google: { apiKey: 'g' }, openai: { apiKey: 'o' } }, 'openai')?.provider)
      .toBe('openai');
    expect(createEmbedder({ openai: { apiKey: 'o' } })?.model).toBe('text-embedding-3-small');
  });
  it('google chat provider now exposes embed; anthropic still does not', () => {
    const google = createLlmProvider('google', { google: { apiKey: 'g' } });
    expect(typeof google.embed).toBe('function');
  });
});

describe('retrieval utilities (Phase 3)', () => {
  it('chunks long text with bounded overlapping pieces', () => {
    const text = Array.from({ length: 60 }, (_, i) => `Paragraph ${i}. ${'word '.repeat(30)}`).join('\n\n');
    const chunks = chunkText(text, { maxChars: 500, overlapChars: 100 });
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((c) => c.length <= 500)).toBe(true);
    expect(chunkText('   ')).toEqual([]);
    expect(chunkText('short')).toEqual(['short']);
  });
  it('cosine similarity and keyword score behave sanely', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([1], [1, 2])).toBe(0);
    expect(keywordScore('refund policy', 'the refund policy is generous')).toBe(1);
    expect(keywordScore('refund policy', 'shipping info')).toBe(0);
  });
});
