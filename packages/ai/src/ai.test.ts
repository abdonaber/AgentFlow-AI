import { describe, expect, it } from 'vitest';
import {
  createAgentGraph, createLlmProvider, listConfiguredProviders, MissingProviderKeyError,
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
    const openai = createLlmProvider('openai', { openai: { apiKey: 'sk-test-not-real', model: 'gpt-test' } });
    expect(openai.name).toBe('openai');
    expect(openai.model).toBe('gpt-test');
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
