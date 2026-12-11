// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChatPanel } from './components/chat-panel';
import {
  clearSession,
  controllableSse,
  jsonResponse,
  makeAgent,
  makeConversation,
  makeMessage,
  mockFetch,
  seedSession,
  sseFrame,
  type ControllableStream,
  type FetchCall,
} from './test-utils';
import type { Conversation, Message } from './lib/types';

afterEach(() => {
  cleanup();
  clearSession();
  vi.unstubAllGlobals();
});

const agent = makeAgent();

function conversationsPage(items: Conversation[]) {
  return jsonResponse({
    data: { items, pagination: { page: 1, limit: 20, total: items.length, totalPages: 1 } },
  });
}

function conversationDetail(conversation: Conversation, messages: Message[]) {
  return jsonResponse({ data: { conversation, messages } });
}

describe('Chat panel history', () => {
  it('lists past conversations, resumes one, and marks incomplete/failed replies honestly', async () => {
    seedSession();
    const conversation = makeConversation();
    const messages = [
      makeMessage({ id: 'm1', content: 'Where is my refund?' }),
      makeMessage({
        id: 'm2',
        role: 'assistant',
        content: 'Your refund is on its',
        status: 'incomplete',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
      }),
      makeMessage({ id: 'm3', content: 'Hello?' }),
      makeMessage({ id: 'm4', role: 'assistant', content: '', status: 'failed' }),
    ];
    mockFetch((call) => {
      if (call.url.startsWith('/api/v1/agents/agent-1/conversations')) {
        return conversationsPage([conversation]);
      }
      if (call.url === '/api/v1/conversations/conv-1') {
        return conversationDetail(conversation, messages);
      }
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<ChatPanel agent={agent} providerConfigured />);
    fireEvent.click(await screen.findByRole('button', { name: /^Refund question/ }));

    expect(await screen.findByText('Where is my refund?')).toBeTruthy();
    expect(screen.getByText('Your refund is on its')).toBeTruthy();
    expect(screen.getByText('Incomplete — generation did not finish')).toBeTruthy();
    expect(screen.getByText('Failed')).toBeTruthy();
    // Composer is ready to continue the resumed conversation.
    expect((screen.getByLabelText('Message Support assistant') as HTMLTextAreaElement).disabled).toBe(false);
  });

  it('deletes a conversation after confirmation', async () => {
    seedSession();
    const conversation = makeConversation();
    let deleted = false;
    mockFetch((call) => {
      if (call.method === 'DELETE' && call.url === '/api/v1/conversations/conv-1') {
        deleted = true;
        return new Response(null, { status: 204 });
      }
      if (call.url.startsWith('/api/v1/agents/agent-1/conversations')) {
        return conversationsPage(deleted ? [] : [conversation]);
      }
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<ChatPanel agent={agent} providerConfigured />);
    await screen.findByRole('button', { name: /^Refund question/ });

    fireEvent.click(screen.getByRole('button', { name: 'Delete conversation Refund question' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete conversation' }));

    expect(await screen.findByText('Conversation deleted.')).toBeTruthy();
    expect(await screen.findByText('No conversations yet')).toBeTruthy();
  });

  it('blocks sending with an honest notice when the provider is not configured', async () => {
    seedSession();
    mockFetch((call) => {
      if (call.url.startsWith('/api/v1/agents/agent-1/conversations')) return conversationsPage([]);
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<ChatPanel agent={agent} providerConfigured={false} />);
    expect(
      await screen.findByText(/is not configured on the server, so this agent cannot reply yet/),
    ).toBeTruthy();
  });
});

describe('Chat streaming', () => {
  interface Harness {
    calls: FetchCall[];
    stream: () => ControllableStream;
    conversation: Conversation;
  }

  function setupStreaming(getDetailMessages: () => Message[] = () => []): Harness {
    seedSession();
    const conversation = makeConversation({ id: 'conv-new', title: '' });
    let stream: ControllableStream | undefined;
    const { calls } = mockFetch((call) => {
      if (call.method === 'POST' && call.url === '/api/v1/agents/agent-1/conversations') {
        return jsonResponse({ data: conversation }, 201);
      }
      if (call.url.startsWith('/api/v1/agents/agent-1/conversations')) {
        return conversationsPage([conversation]);
      }
      if (call.method === 'POST' && call.url === '/api/v1/conversations/conv-new/messages/stream') {
        stream = controllableSse(call.signal);
        return stream.response;
      }
      if (call.url === '/api/v1/conversations/conv-new') {
        return conversationDetail(conversation, getDetailMessages());
      }
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });
    return {
      calls,
      conversation,
      stream: () => {
        if (!stream) throw new Error('stream not started');
        return stream;
      },
    };
  }

  async function startAndSend(text: string) {
    fireEvent.click(await screen.findByRole('button', { name: 'New conversation' }));
    const composer = await screen.findByLabelText('Message Support assistant');
    fireEvent.change(composer, { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  }

  it('renders streamed tokens incrementally, then settles on the persisted messages', async () => {
    const harness = setupStreaming();
    render(<ChatPanel agent={agent} providerConfigured />);

    await startAndSend('Say hello');
    await waitFor(() => expect(harness.stream).not.toThrow());

    // Optimistic user message + generating state + Stop button.
    expect(await screen.findByText('Say hello')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();
    expect(screen.getAllByText(/Generating…|Streaming reply…/).length).toBeGreaterThan(0);

    const streamCall = harness.calls.find((c) => c.url.endsWith('/messages/stream'));
    expect(streamCall?.headers.get('Authorization')).toBe('Bearer access-token-1');
    expect(streamCall?.headers.get('X-Organization-Id')).toBe('org-1');
    expect(streamCall?.body).toEqual({ content: 'Say hello' });

    await act(async () => {
      harness.stream().push(sseFrame('token', { delta: 'Hel' }));
    });
    expect(await screen.findByText('Hel')).toBeTruthy();

    await act(async () => {
      harness.stream().push(sseFrame('token', { delta: 'lo!' }));
    });
    expect(await screen.findByText('Hello!')).toBeTruthy();
    // Still streaming: Stop remains available before `done`.
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();

    await act(async () => {
      harness.stream().push(
        sseFrame('done', {
          userMessage: makeMessage({ id: 'm-user', conversationId: 'conv-new', content: 'Say hello' }),
          assistantMessage: makeMessage({
            id: 'm-assistant',
            conversationId: 'conv-new',
            role: 'assistant',
            content: 'Hello!',
            provider: 'anthropic',
            model: 'claude-sonnet-4-5',
            usage: { inputTokens: 12, outputTokens: 3 },
          }),
        }),
      );
      harness.stream().close();
    });

    expect(await screen.findByText(/12 in · 3 out/)).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull(),
    );
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
  });

  it('Stop aborts the request and shows the server-persisted incomplete reply', async () => {
    const persisted = [
      makeMessage({ id: 'm-user', conversationId: 'conv-new', content: 'Tell a long story' }),
      makeMessage({
        id: 'm-partial',
        conversationId: 'conv-new',
        role: 'assistant',
        content: 'Once upon a',
        status: 'incomplete',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
      }),
    ];
    const harness = setupStreaming(() => persisted);
    render(<ChatPanel agent={agent} providerConfigured />);

    await startAndSend('Tell a long story');
    await waitFor(() => expect(harness.stream).not.toThrow());
    await act(async () => {
      harness.stream().push(sseFrame('token', { delta: 'Once upon a' }));
    });
    expect(await screen.findByText('Once upon a')).toBeTruthy();

    const streamCall = harness.calls.find((c) => c.url.endsWith('/messages/stream'));
    expect(streamCall?.signal?.aborted).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));

    // The fetch was really cancelled, and the thread now shows exactly what
    // the server persisted (incomplete), with an honest stopped notice.
    await waitFor(() => expect(streamCall?.signal?.aborted).toBe(true));
    expect(await screen.findByText('Incomplete — generation did not finish')).toBeTruthy();
    expect(screen.getAllByText(/Generation stopped/).length).toBeGreaterThan(0);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull(),
    );
  });

  it('surfaces a stream error event with the failed assistant message', async () => {
    const harness = setupStreaming();
    render(<ChatPanel agent={agent} providerConfigured />);

    await startAndSend('Hi there');
    await waitFor(() => expect(harness.stream).not.toThrow());

    await act(async () => {
      harness.stream().push(
        sseFrame('error', {
          code: 'PROVIDER_ERROR',
          message: 'The provider rejected the request',
          assistantMessage: makeMessage({
            id: 'm-failed',
            conversationId: 'conv-new',
            role: 'assistant',
            content: '',
            status: 'failed',
          }),
        }),
      );
      harness.stream().close();
    });

    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'The provider rejected the request',
    );
    expect(screen.getByText('Failed')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull(),
    );
  });
});
