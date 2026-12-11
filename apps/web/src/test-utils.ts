/**
 * Test-only helpers: fetch mocks and contract-shaped fixtures.
 * Nothing in the production bundle imports this file.
 */
import { vi } from 'vitest';
import { setSession } from './lib/api';
import type { Agent, Conversation, Message, ProviderInfo, Session } from './lib/types';

export const TEST_USER = {
  id: 'user-1',
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  createdAt: '2026-01-01T00:00:00.000Z',
};

export const TEST_ORG = {
  id: 'org-1',
  name: 'Acme Inc.',
  slug: 'acme',
  createdAt: '2026-01-01T00:00:00.000Z',
};

export function testSession(overrides: Partial<Session> = {}): Session {
  return {
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    user: TEST_USER,
    organization: TEST_ORG,
    role: 'owner',
    organizations: [{ organization: TEST_ORG, role: 'owner' }],
    ...overrides,
  };
}

/** Put the API client into a signed-in state without a network round-trip. */
export function seedSession(overrides: Partial<Session> = {}): Session {
  const session = testSession(overrides);
  setSession(session);
  return session;
}

export function clearSession(): void {
  setSession(null);
  window.localStorage.clear();
}

export function authPayload() {
  return {
    data: {
      user: TEST_USER,
      organization: TEST_ORG,
      role: 'owner',
      tokens: {
        accessToken: 'access-token-1',
        refreshToken: 'refresh-token-1',
        tokenType: 'Bearer',
        expiresIn: 900,
      },
    },
  };
}

export function mePayload() {
  return {
    data: {
      user: TEST_USER,
      organizations: [{ organization: TEST_ORG, role: 'owner' }],
    },
  };
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse({ error: { code, message } }, status);
}

export function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: 'agent-1',
    organizationId: TEST_ORG.id,
    ownerId: TEST_USER.id,
    name: 'Support assistant',
    description: 'Answers customer questions',
    instructions: 'You are a helpful support assistant.',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    temperature: 0.7,
    maxOutputTokens: 1024,
    status: 'active',
    metadata: {},
    memoryEnabled: true,
    knowledgeBaseIds: [],
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

export function makeConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conv-1',
    organizationId: TEST_ORG.id,
    agentId: 'agent-1',
    ownerId: TEST_USER.id,
    title: 'Refund question',
    createdAt: '2026-01-03T00:00:00.000Z',
    updatedAt: '2026-01-03T00:00:00.000Z',
    ...overrides,
  };
}

export function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    conversationId: 'conv-1',
    role: 'user',
    content: 'Hello',
    status: 'complete',
    createdAt: '2026-01-03T00:00:00.000Z',
    ...overrides,
  };
}

export const TEST_PROVIDERS: ProviderInfo[] = [
  {
    name: 'anthropic',
    configured: true,
    models: ['claude-sonnet-4-5', 'claude-haiku-4-5'],
    defaultModel: 'claude-sonnet-4-5',
  },
  {
    name: 'openai',
    configured: false,
    models: ['gpt-5', 'gpt-5-mini'],
    defaultModel: 'gpt-5',
  },
  {
    name: 'google',
    configured: false,
    models: ['gemini-2.5-flash', 'gemini-3.5-flash'],
    defaultModel: 'gemini-2.5-flash',
  },
];

export function providersPayload() {
  return { data: { providers: TEST_PROVIDERS } };
}

export interface FetchCall {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
  signal?: AbortSignal;
}

type FetchHandler = (call: FetchCall) => Response | Promise<Response>;

/**
 * Install a fetch mock driven by `handler`. Every call is recorded so tests
 * can assert URLs, headers and bodies. Unhandled routes throw, which makes
 * unexpected requests fail loudly instead of silently passing.
 */
export function mockFetch(handler: FetchHandler): { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input.toString();
    const call: FetchCall = {
      url,
      method: (init.method ?? 'GET').toUpperCase(),
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      signal: init.signal ?? undefined,
    };
    calls.push(call);
    return Promise.resolve().then(() => handler(call));
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls };
}

export function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export interface ControllableStream {
  response: Response;
  push: (chunk: string) => void;
  close: () => void;
}

/**
 * An SSE response the test feeds chunk by chunk, so incremental rendering
 * can be asserted between tokens. Aborting `signal` errors the stream the
 * way a real fetch abort would.
 */
export function controllableSse(signal?: AbortSignal): ControllableStream {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      signal?.addEventListener('abort', () => {
        try {
          controller.error(new DOMException('The operation was aborted', 'AbortError'));
        } catch {
          /* stream already closed */
        }
      });
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }),
    push: (chunk) => controller.enqueue(encoder.encode(chunk)),
    close: () => controller.close(),
  };
}
