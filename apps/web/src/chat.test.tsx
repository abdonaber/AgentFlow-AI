// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChatPanel } from './components/chat-panel';
import {
  clearSession,
  controllableSse,
  errorResponse,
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

  it('restores a pending tool approval card when a conversation reloads', async () => {
    seedSession();
    const conversation = makeConversation();
    const messages = [
      makeMessage({ id: 'm1', content: 'Post to the webhook' }),
      makeMessage({
        id: 'm2', role: 'assistant', content: '', status: 'incomplete',
        toolCalls: [{
          id: 'tc-1', name: 'http_request',
          args: { url: 'https://api.example.com/hook', method: 'POST' },
          status: 'awaiting_approval', approvalId: 'appr-9',
          startedAt: '2026-01-03T00:00:01.000Z',
        }],
      }),
    ];
    const { calls } = mockFetch((call) => {
      if (call.url.startsWith('/api/v1/agents/agent-1/conversations')) {
        return conversationsPage([conversation]);
      }
      if (call.url === '/api/v1/conversations/conv-1') {
        return jsonResponse({
          data: {
            conversation, messages,
            pendingApproval: {
              id: 'appr-9', conversationId: 'conv-1', messageId: 'm2',
              toolName: 'http_request',
              args: { url: 'https://api.example.com/hook', method: 'POST' },
              expiresAt: '2026-01-03T00:15:00.000Z',
            },
          },
        });
      }
      if (call.method === 'POST' && call.url === '/api/v1/conversations/conv-1/tool-approvals/appr-9') {
        return jsonResponse({
          data: {
            userMessage: messages[0],
            assistantMessage: makeMessage({
              id: 'm2', role: 'assistant', content: 'Posted.', status: 'complete',
            }),
          },
        });
      }
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<ChatPanel agent={agent} providerConfigured />);
    fireEvent.click(await screen.findByRole('button', { name: /^Refund question/ }));

    // The approval card (with both decisions) is back after reload.
    expect(await screen.findByText(/Approval required/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Posted.')).toBeTruthy();
    expect(calls.some((c) => c.url.includes('/tool-approvals/appr-9'))).toBe(true);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull());
  });

  it('shows the tool-call log inside assistant bubbles with status, duration and details', async () => {
    seedSession();
    const conversation = makeConversation();
    const messages = [
      makeMessage({ id: 'm1', content: 'What is 6 * 7, and fetch that page?' }),
      makeMessage({
        id: 'm2',
        role: 'assistant',
        content: 'The answer is 42. The page could not be fetched.',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        toolCalls: [
          {
            id: 'tc-1',
            name: 'calculator',
            args: { expression: '6*7' },
            status: 'completed',
            resultSummary: '42',
            durationMs: 12,
            startedAt: '2026-01-03T00:00:01.000Z',
          },
          {
            id: 'tc-2',
            name: 'web_fetch',
            args: { url: 'https://example.com' },
            status: 'failed',
            error: 'Request timed out',
            durationMs: 2500,
            startedAt: '2026-01-03T00:00:02.000Z',
          },
          {
            id: 'tc-3',
            name: 'http_request',
            args: { url: 'https://api.example.com' },
            status: 'denied',
            startedAt: '2026-01-03T00:00:03.000Z',
          },
        ],
      }),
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

    expect(await screen.findByText('calculator')).toBeTruthy();
    expect(screen.getByText('Completed')).toBeTruthy();
    expect(screen.getByText('12 ms')).toBeTruthy();
    expect(screen.getByText('Result')).toBeTruthy();
    expect(screen.getByText('42')).toBeTruthy();
    expect(screen.getByText('web_fetch')).toBeTruthy();
    expect(screen.getByText('2.5 s')).toBeTruthy();
    expect(screen.getByText('Error details')).toBeTruthy();
    expect(screen.getByText('Request timed out')).toBeTruthy();
    expect(screen.getByText('http_request')).toBeTruthy();
    expect(screen.getByText('Denied')).toBeTruthy();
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

  it('streams tool calls live, pauses for approval, supports chained approvals and rejection', async () => {
    seedSession();
    const conversation = makeConversation({ id: 'conv-new', title: '' });
    let stream: ControllableStream | undefined;
    let approvalAttempts = 0;
    const userMessage = makeMessage({
      id: 'm-user',
      conversationId: 'conv-new',
      content: 'Fetch example.com then call the API',
    });
    const awaitingMessage = makeMessage({
      id: 'm-assistant',
      conversationId: 'conv-new',
      role: 'assistant',
      content: 'I need your approval to fetch that page.',
      status: 'incomplete',
      toolCalls: [
        {
          id: 'tc-1',
          name: 'web_fetch',
          args: { url: 'https://example.com' },
          status: 'awaiting_approval',
          approvalId: 'appr-1',
          startedAt: '2026-01-03T00:00:01.000Z',
        },
      ],
    });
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
      if (
        call.method === 'POST' &&
        call.url === '/api/v1/conversations/conv-new/tool-approvals/appr-1'
      ) {
        approvalAttempts += 1;
        if (approvalAttempts === 1) {
          return errorResponse(500, 'INTERNAL', 'Decision could not be recorded');
        }
        expect(call.body).toEqual({ decision: 'approve' });
        // Approving runs web_fetch, then a second sensitive call pauses.
        return jsonResponse({
          data: {
            userMessage,
            assistantMessage: makeMessage({
              ...awaitingMessage,
              content: 'Fetched. Now I need approval for the API call.',
              toolCalls: [
                {
                  id: 'tc-1',
                  name: 'web_fetch',
                  args: { url: 'https://example.com' },
                  status: 'completed',
                  resultSummary: 'Example Domain',
                  durationMs: 300,
                  startedAt: '2026-01-03T00:00:01.000Z',
                },
                {
                  id: 'tc-2',
                  name: 'http_request',
                  args: { url: 'https://api.example.com/items' },
                  status: 'awaiting_approval',
                  approvalId: 'appr-2',
                  startedAt: '2026-01-03T00:00:05.000Z',
                },
              ],
            }),
            approval: {
              id: 'appr-2',
              conversationId: 'conv-new',
              messageId: 'm-assistant',
              toolName: 'http_request',
              args: { url: 'https://api.example.com/items' },
              expiresAt: '2026-01-03T00:10:00.000Z',
            },
          },
        });
      }
      if (
        call.method === 'POST' &&
        call.url === '/api/v1/conversations/conv-new/tool-approvals/appr-2'
      ) {
        expect(call.body).toEqual({ decision: 'reject' });
        return jsonResponse({
          data: {
            userMessage,
            assistantMessage: makeMessage({
              ...awaitingMessage,
              content: 'Fetched the page; the API call was not run.',
              status: 'complete',
              toolCalls: [
                {
                  id: 'tc-1',
                  name: 'web_fetch',
                  args: { url: 'https://example.com' },
                  status: 'completed',
                  resultSummary: 'Example Domain',
                  durationMs: 300,
                  startedAt: '2026-01-03T00:00:01.000Z',
                },
                {
                  id: 'tc-2',
                  name: 'http_request',
                  args: { url: 'https://api.example.com/items' },
                  status: 'denied',
                  startedAt: '2026-01-03T00:00:05.000Z',
                },
              ],
            }),
          },
        });
      }
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<ChatPanel agent={agent} providerConfigured />);
    fireEvent.click(await screen.findByRole('button', { name: 'New conversation' }));
    const composer = await screen.findByLabelText('Message Support assistant');
    fireEvent.change(composer, { target: { value: 'Fetch example.com then call the API' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(stream).toBeDefined());

    // A live tool_call event renders inside the streaming bubble.
    await act(async () => {
      stream!.push(
        sseFrame('tool_call', {
          toolCall: {
            id: 'tc-0',
            name: 'calculator',
            args: { expression: '1+1' },
            status: 'completed',
            resultSummary: '2',
            durationMs: 5,
            startedAt: '2026-01-03T00:00:00.000Z',
          },
        }),
      );
    });
    expect(await screen.findByText('calculator')).toBeTruthy();
    expect(screen.getByText('Completed')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();

    // approval_required ends the stream (no error) and shows the card.
    await act(async () => {
      stream!.push(
        sseFrame('approval_required', {
          approval: {
            id: 'appr-1',
            conversationId: 'conv-new',
            messageId: 'm-assistant',
            toolName: 'web_fetch',
            args: { url: 'https://example.com' },
            expiresAt: '2026-01-03T00:05:00.000Z',
          },
          userMessage,
          assistantMessage: awaitingMessage,
        }),
      );
      stream!.close();
    });

    expect(await screen.findByText(/Approval required/)).toBeTruthy();
    expect(screen.getByText(/"url": "https:\/\/example.com"/)).toBeTruthy();
    expect(screen.getByText('Awaiting approval')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());
    // The composer is blocked until the decision is made.
    expect((composer as HTMLTextAreaElement).disabled).toBe(true);

    // A failed decision keeps the card and surfaces the error for retry.
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Decision could not be recorded',
    );
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();

    // Approving succeeds and the chained approval replaces the card.
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/"url": "https:\/\/api.example.com\/items"/)).toBeTruthy();
    expect(screen.getByText('Example Domain')).toBeTruthy();
    expect(screen.getByText('300 ms')).toBeTruthy();

    // Rejecting the chained call settles the message as denied, card gone.
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(
      await screen.findByText('Fetched the page; the API call was not run.'),
    ).toBeTruthy();
    expect(screen.getByText('Denied')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull(),
    );
    expect((composer as HTMLTextAreaElement).disabled).toBe(false);
    expect(
      calls.filter((c) => c.url.includes('/tool-approvals/')).map((c) => c.body),
    ).toEqual([{ decision: 'approve' }, { decision: 'approve' }, { decision: 'reject' }]);
  });
});
