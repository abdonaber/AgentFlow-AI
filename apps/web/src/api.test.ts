// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  decideToolApproval,
  getSession,
  listAgents,
  listTools,
  login,
  setSession,
  setToolEnabled,
  streamMessage,
} from './lib/api';
import {
  authPayload,
  clearSession,
  controllableSse,
  errorResponse,
  jsonResponse,
  makeAgent,
  makeMessage,
  makeTool,
  mockFetch,
  seedSession,
  sseFrame,
  toolsPayload,
} from './test-utils';

afterEach(() => {
  clearSession();
  vi.unstubAllGlobals();
});

describe('API client session handling', () => {
  it('persists the session in localStorage on login', async () => {
    mockFetch((call) => {
      expect(call.url).toBe('/api/v1/auth/login');
      expect(call.body).toEqual({ email: 'ada@example.com', password: 'long-enough-password' });
      return jsonResponse(authPayload());
    });

    const session = await login('ada@example.com', 'long-enough-password');

    expect(session.organization.id).toBe('org-1');
    expect(getSession()?.accessToken).toBe('access-token-1');
    const stored = JSON.parse(window.localStorage.getItem('agentflow.session.v1') ?? '{}') as {
      refreshToken?: string;
      organization?: { id?: string };
    };
    expect(stored.refreshToken).toBe('refresh-token-1');
    expect(stored.organization?.id).toBe('org-1');
  });

  it('sends Authorization and X-Organization-Id, refreshes once on 401 and retries', async () => {
    seedSession();
    let agentCalls = 0;
    const { calls } = mockFetch((call) => {
      if (call.url === '/api/v1/auth/refresh') {
        expect(call.body).toEqual({ refreshToken: 'refresh-token-1' });
        return jsonResponse({
          data: {
            tokens: {
              accessToken: 'access-token-2',
              refreshToken: 'refresh-token-2',
              tokenType: 'Bearer',
              expiresIn: 900,
            },
          },
        });
      }
      if (call.url.startsWith('/api/v1/agents')) {
        agentCalls += 1;
        if (agentCalls === 1) return errorResponse(401, 'TOKEN_EXPIRED', 'Access token expired');
        return jsonResponse({
          data: { items: [makeAgent()], pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } },
        });
      }
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    const result = await listAgents();

    expect(result.items).toHaveLength(1);
    expect(calls.map((c) => c.url)).toEqual([
      '/api/v1/agents',
      '/api/v1/auth/refresh',
      '/api/v1/agents',
    ]);
    expect(calls[0].headers.get('Authorization')).toBe('Bearer access-token-1');
    expect(calls[0].headers.get('X-Organization-Id')).toBe('org-1');
    expect(calls[2].headers.get('Authorization')).toBe('Bearer access-token-2');
    expect(getSession()?.refreshToken).toBe('refresh-token-2');
  });

  it('clears the session when the refresh itself fails', async () => {
    seedSession();
    mockFetch((call) => {
      if (call.url === '/api/v1/auth/refresh') {
        return errorResponse(401, 'TOKEN_REUSED', 'Refresh token reuse detected');
      }
      return errorResponse(401, 'TOKEN_EXPIRED', 'Access token expired');
    });

    await expect(listAgents()).rejects.toMatchObject({ status: 401 });
    expect(getSession()).toBeNull();
    expect(window.localStorage.getItem('agentflow.session.v1')).toBeNull();
  });

  it('surfaces the server error envelope as a readable ApiError', async () => {
    seedSession();
    mockFetch(() => errorResponse(403, 'NOT_MEMBER', 'You are not a member of this organization'));

    const failure = await listAgents().catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe('NOT_MEMBER');
    expect((failure as ApiError).message).toBe('You are not a member of this organization');
  });

  it('turns a network failure into an understandable error', async () => {
    seedSession();
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('connection refused'))));
    const failure = await listAgents().catch((cause: unknown) => cause);
    expect((failure as ApiError).code).toBe('NETWORK_ERROR');
    expect((failure as ApiError).message).toContain('Could not reach the AgentFlow API');
  });
});

describe('SSE streaming client', () => {
  it('parses token frames split across chunk boundaries and resolves on done', async () => {
    seedSession();
    const userMessage = makeMessage({ id: 'msg-user', content: 'Hi' });
    const assistantMessage = makeMessage({
      id: 'msg-assistant',
      role: 'assistant',
      content: 'Hello there',
    });
    let stream: ReturnType<typeof controllableSse> | undefined;
    mockFetch((call) => {
      expect(call.url).toBe('/api/v1/conversations/conv-1/messages/stream');
      expect(call.body).toEqual({ content: 'Hi' });
      stream = controllableSse(call.signal);
      return stream.response;
    });

    const deltas: string[] = [];
    const pending = streamMessage('conv-1', 'Hi', { onToken: (delta) => deltas.push(delta) });
    // Let the fetch resolve and the reader attach.
    await vi.waitFor(() => expect(stream).toBeDefined());

    const first = sseFrame('token', { delta: 'Hello ' });
    stream!.push(first.slice(0, 10)); // split mid-frame
    stream!.push(first.slice(10));
    stream!.push(sseFrame('token', { delta: 'there' }));
    stream!.push(sseFrame('done', { userMessage, assistantMessage }));
    stream!.close();

    const done = await pending;
    expect(deltas).toEqual(['Hello ', 'there']);
    expect(done.assistantMessage.content).toBe('Hello there');
  });

  it('rejects with the server error event, including the persisted assistant message', async () => {
    seedSession();
    const failed = makeMessage({ id: 'msg-failed', role: 'assistant', content: '', status: 'failed' });
    let stream: ReturnType<typeof controllableSse> | undefined;
    mockFetch((call) => {
      stream = controllableSse(call.signal);
      return stream.response;
    });

    const pending = streamMessage('conv-1', 'Hi', { onToken: () => undefined });
    await vi.waitFor(() => expect(stream).toBeDefined());
    stream!.push(
      sseFrame('error', {
        code: 'PROVIDER_NOT_CONFIGURED',
        message: 'Anthropic is not configured on the server',
        assistantMessage: failed,
      }),
    );
    stream!.close();

    const failure = await pending.catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe('PROVIDER_NOT_CONFIGURED');
    expect((failure as ApiError).assistantMessage?.status).toBe('failed');
  });

  it('delivers tool_call events and resolves approval_required with the approval', async () => {
    seedSession();
    const userMessage = makeMessage({ id: 'msg-user', content: 'Fetch it' });
    const assistantMessage = makeMessage({
      id: 'msg-assistant',
      role: 'assistant',
      content: 'Approval needed.',
      status: 'incomplete',
    });
    let stream: ReturnType<typeof controllableSse> | undefined;
    mockFetch((call) => {
      stream = controllableSse(call.signal);
      return stream.response;
    });

    const toolCalls: string[] = [];
    const pending = streamMessage('conv-1', 'Fetch it', {
      onToken: () => undefined,
      onToolCall: (toolCall) => toolCalls.push(`${toolCall.name}:${toolCall.status}`),
    });
    await vi.waitFor(() => expect(stream).toBeDefined());

    stream!.push(
      sseFrame('tool_call', {
        toolCall: {
          id: 'tc-1',
          name: 'calculator',
          args: { expression: '1+1' },
          status: 'completed',
          resultSummary: '2',
          durationMs: 4,
          startedAt: '2026-01-03T00:00:00.000Z',
        },
      }),
    );
    stream!.push(
      sseFrame('approval_required', {
        approval: {
          id: 'appr-1',
          conversationId: 'conv-1',
          messageId: 'msg-assistant',
          toolName: 'web_fetch',
          args: { url: 'https://example.com' },
          expiresAt: '2026-01-03T00:05:00.000Z',
        },
        userMessage,
        assistantMessage,
      }),
    );
    // Deliberately do not close: approval_required is terminal on its own.

    const done = await pending;
    expect(toolCalls).toEqual(['calculator:completed']);
    expect(done.approval?.id).toBe('appr-1');
    expect(done.approval?.toolName).toBe('web_fetch');
    expect(done.assistantMessage.id).toBe('msg-assistant');
  });

  it('setSession(null) removes the persisted session', () => {
    seedSession();
    expect(window.localStorage.getItem('agentflow.session.v1')).not.toBeNull();
    setSession(null);
    expect(window.localStorage.getItem('agentflow.session.v1')).toBeNull();
  });
});

describe('Tools API client (Phase 4)', () => {
  it('lists tools, toggles org availability and decides approvals', async () => {
    seedSession();
    const disabled = makeTool({ orgEnabled: false });
    const { calls } = mockFetch((call) => {
      if (call.method === 'GET' && call.url === '/api/v1/tools') {
        return jsonResponse(toolsPayload([makeTool()]));
      }
      if (call.method === 'PATCH' && call.url === '/api/v1/tools/calculator') {
        return jsonResponse({ data: disabled });
      }
      if (
        call.method === 'POST' &&
        call.url === '/api/v1/conversations/conv-1/tool-approvals/appr-1'
      ) {
        return jsonResponse({
          data: {
            userMessage: makeMessage({ id: 'msg-user' }),
            assistantMessage: makeMessage({
              id: 'msg-assistant',
              role: 'assistant',
              content: 'Done.',
            }),
          },
        });
      }
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    const tools = await listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['calculator']);
    expect(tools[0]?.orgEnabled).toBe(true);

    const updated = await setToolEnabled('calculator', false);
    expect(updated.orgEnabled).toBe(false);
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ enabled: false });

    const result = await decideToolApproval('conv-1', 'appr-1', 'reject');
    expect(result.assistantMessage.content).toBe('Done.');
    expect(result.approval).toBeUndefined();
    expect(calls.at(-1)?.body).toEqual({ decision: 'reject' });
    for (const call of calls) {
      expect(call.headers.get('Authorization')).toBe('Bearer access-token-1');
      expect(call.headers.get('X-Organization-Id')).toBe('org-1');
    }
  });
});
