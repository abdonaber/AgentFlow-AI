import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ProviderError } from '@agentflow/ai';
import { createApp } from '../app.js';
import { buildContext, MAX_CONTEXT_CHARS, MAX_CONTEXT_MESSAGES } from '../agents/runtime.js';
import type { AgentRecord, MessageRecord } from '../repositories.js';
import { makeDeps, makeFakeProviderFactory, testConfig, type FakeProviderBehavior } from './helpers.js';

function makeApp(opts: {
  behavior?: FakeProviderBehavior;
  env?: Record<string, string | undefined>;
  useRealFactory?: boolean;
  heartbeatMs?: number;
} = {}) {
  const deps = makeDeps(testConfig(opts.env));
  const fake = makeFakeProviderFactory(opts.behavior);
  const app = createApp({
    ...deps,
    readiness: { mongo: () => true, redis: () => true },
    ...(opts.useRealFactory ? {} : { providerFactory: fake.factory }),
    sseHeartbeatMs: opts.heartbeatMs,
  });
  return { app, deps, fake };
}

async function registerUser(app: ReturnType<typeof makeApp>['app'], email: string, org: string) {
  const res = await request(app).post('/api/v1/auth/register')
    .send({ name: 'User', email, password: 'long-enough-123', organizationName: org }).expect(201);
  const { tokens, organization, user } = res.body.data;
  const headers = {
    authorization: `Bearer ${tokens.accessToken}`,
    'x-organization-id': organization.id,
  };
  return { tokens, organization, user, headers };
}

const agentBody: Record<string, unknown> = {
  name: 'Support Bot', description: 'Helps customers', instructions: 'Be concise.',
  provider: 'openai', model: 'gpt-5',
};
async function createAgent(app: ReturnType<typeof makeApp>['app'], headers: Record<string, string>, body = agentBody) {
  const res = await request(app).post('/api/v1/agents').set(headers).send(body).expect(201);
  return res.body.data;
}
async function createConversation(app: ReturnType<typeof makeApp>['app'], headers: Record<string, string>, agentId: string, title?: string) {
  const res = await request(app).post(`/api/v1/agents/${agentId}/conversations`)
    .set(headers).send(title ? { title } : {}).expect(201);
  return res.body.data;
}

describe('agent CRUD + validation', () => {
  it('creates with contract shape/defaults, gets, patches, deletes', async () => {
    const { app } = makeApp();
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers);
    expect(agent).toMatchObject({
      organizationId: a.organization.id, ownerId: a.user.id, name: 'Support Bot',
      provider: 'openai', model: 'gpt-5', temperature: 0.7, maxOutputTokens: 1024,
      status: 'active', metadata: {},
    });
    expect(agent.id).toBeTruthy();
    expect(agent.createdAt).toBeTruthy();

    const got = await request(app).get(`/api/v1/agents/${agent.id}`).set(a.headers).expect(200);
    expect(got.body.data.id).toBe(agent.id);

    const patched = await request(app).patch(`/api/v1/agents/${agent.id}`).set(a.headers)
      .send({ name: 'Renamed', temperature: 0.2, status: 'disabled' }).expect(200);
    expect(patched.body.data).toMatchObject({ name: 'Renamed', temperature: 0.2, status: 'disabled' });

    const del = await request(app).delete(`/api/v1/agents/${agent.id}`).set(a.headers).expect(200);
    expect(del.body.data).toEqual({ deleted: true });
    await request(app).get(`/api/v1/agents/${agent.id}`).set(a.headers).expect(404);
  });

  it('rejects invalid payloads and unsupported models', async () => {
    const { app } = makeApp();
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const bad = [
      { ...agentBody, name: '' },
      { ...agentBody, temperature: 3 },
      { ...agentBody, maxOutputTokens: 9000 },
      { ...agentBody, instructions: 'x'.repeat(8001) },
      { ...agentBody, provider: 'mistral' },
      { ...agentBody, metadata: { blob: 'x'.repeat(5000) } },
    ];
    for (const body of bad) {
      const res = await request(app).post('/api/v1/agents').set(a.headers).send(body).expect(422);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    const unsupported = await request(app).post('/api/v1/agents').set(a.headers)
      .send({ ...agentBody, model: 'gpt-9000-ultra' }).expect(422);
    expect(unsupported.body.error.code).toBe('UNSUPPORTED_MODEL');
    // Model valid for another provider is still unsupported here.
    await request(app).post('/api/v1/agents').set(a.headers)
      .send({ ...agentBody, model: 'claude-sonnet-4-5' }).expect(422);
    await request(app).post('/api/v1/agents').send(agentBody).expect(401);
  });

  it('enforces per-provider temperature ranges', async () => {
    const { app } = makeApp();
    const a = await registerUser(app, 'a@example.com', 'Org A');
    // Anthropic caps temperature at 1: 1.5 is schema-valid but provider-invalid.
    const tooHot = await request(app).post('/api/v1/agents').set(a.headers)
      .send({ ...agentBody, provider: 'anthropic', model: 'claude-sonnet-4-5', temperature: 1.5 })
      .expect(422);
    expect(tooHot.body.error.code).toBe('VALIDATION_ERROR');
    // Google accepts up to 2, and the new Gemini default model is supported.
    const gemini = await createAgent(app, a.headers,
      { ...agentBody, provider: 'google', model: 'gemini-2.5-flash', temperature: 1.5 });
    expect(gemini).toMatchObject({ provider: 'google', model: 'gemini-2.5-flash', temperature: 1.5 });
    // Retired Gemini models are no longer offered.
    await request(app).post('/api/v1/agents').set(a.headers)
      .send({ ...agentBody, provider: 'google', model: 'gemini-2.0-flash' }).expect(422);
    // Switching provider on update re-validates the stored temperature.
    await request(app).patch(`/api/v1/agents/${gemini.id}`).set(a.headers)
      .send({ provider: 'anthropic', model: 'claude-sonnet-4-5' }).expect(422);
  });

  it('list supports search/status/provider filters and pagination', async () => {
    const { app } = makeApp();
    const a = await registerUser(app, 'a@example.com', 'Org A');
    await createAgent(app, a.headers, { ...agentBody, name: 'Alpha Bot' });
    await createAgent(app, a.headers, { ...agentBody, name: 'Beta Bot', status: 'disabled' });
    await createAgent(app, a.headers, {
      name: 'Gamma', description: 'alpha inside', instructions: '', provider: 'anthropic', model: 'claude-sonnet-4-5',
    });

    const all = await request(app).get('/api/v1/agents').set(a.headers).expect(200);
    expect(all.body.data.pagination).toMatchObject({ page: 1, limit: 20, total: 3, totalPages: 1 });
    expect(all.body.data.items).toHaveLength(3);

    const search = await request(app).get('/api/v1/agents?search=alpha').set(a.headers).expect(200);
    expect(search.body.data.pagination.total).toBe(2); // name + description match

    const disabled = await request(app).get('/api/v1/agents?status=disabled').set(a.headers).expect(200);
    expect(disabled.body.data.items.map((x: { name: string }) => x.name)).toEqual(['Beta Bot']);

    const byProvider = await request(app).get('/api/v1/agents?provider=anthropic').set(a.headers).expect(200);
    expect(byProvider.body.data.pagination.total).toBe(1);

    const page2 = await request(app).get('/api/v1/agents?page=2&limit=2').set(a.headers).expect(200);
    expect(page2.body.data.items).toHaveLength(1);
    expect(page2.body.data.pagination).toMatchObject({ page: 2, limit: 2, total: 3, totalPages: 2 });

    await request(app).get('/api/v1/agents?status=nope').set(a.headers).expect(422);
  });
});

describe('tenant isolation + agent authorization', () => {
  it('cross-tenant agent access is 404 (no existence leak); non-member header is 403', async () => {
    const { app } = makeApp();
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const b = await registerUser(app, 'b@example.com', 'Org B');
    const agent = await createAgent(app, a.headers);

    await request(app).get(`/api/v1/agents/${agent.id}`).set(b.headers).expect(404);
    await request(app).patch(`/api/v1/agents/${agent.id}`).set(b.headers).send({ name: 'Hacked' }).expect(404);
    await request(app).delete(`/api/v1/agents/${agent.id}`).set(b.headers).expect(404);
    await request(app).post(`/api/v1/agents/${agent.id}/conversations`).set(b.headers).send({}).expect(404);
    const list = await request(app).get('/api/v1/agents').set(b.headers).expect(200);
    expect(list.body.data.pagination.total).toBe(0);
    // Forged tenant header without membership -> 403 NOT_MEMBER.
    const forged = await request(app).get('/api/v1/agents')
      .set({ authorization: b.headers.authorization, 'x-organization-id': a.organization.id }).expect(403);
    expect(forged.body.error.code).toBe('NOT_MEMBER');
  });

  it('member non-owner cannot modify; admin can; member can run', async () => {
    const { app, deps } = makeApp();
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const b = await registerUser(app, 'b@example.com', 'Org B');
    await deps.memberships.create({ organizationId: a.organization.id, userId: b.user.id, role: 'member' });
    const bInA = { authorization: b.headers.authorization, 'x-organization-id': a.organization.id };
    const agent = await createAgent(app, a.headers);

    await request(app).get(`/api/v1/agents/${agent.id}`).set(bInA).expect(200);
    await request(app).patch(`/api/v1/agents/${agent.id}`).set(bInA).send({ name: 'Nope' }).expect(403);
    await request(app).delete(`/api/v1/agents/${agent.id}`).set(bInA).expect(403);

    const membership = deps.memberships.rows.find(
      (m) => m.organizationId === a.organization.id && m.userId === b.user.id,
    )!;
    membership.role = 'admin';
    await request(app).patch(`/api/v1/agents/${agent.id}`).set(bInA).send({ name: 'Admin edit' }).expect(200);
  });
});

describe('providers endpoint', () => {
  it('returns all providers with configured flags, models, defaultModel; no keys', async () => {
    const { app } = makeApp({ env: { OPENAI_API_KEY: 'sk-test-secret-value' } });
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const res = await request(app).get('/api/v1/providers').set(a.headers).expect(200);
    const providers = res.body.data.providers;
    expect(providers.map((p: { name: string }) => p.name)).toEqual(['anthropic', 'openai', 'google']);
    const openai = providers.find((p: { name: string }) => p.name === 'openai');
    expect(openai.configured).toBe(true);
    expect(openai.models).toContain('gpt-5');
    expect(openai.defaultModel).toBe('gpt-4o-mini');
    expect(providers.find((p: { name: string }) => p.name === 'anthropic').configured).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('sk-test-secret-value');
    await request(app).get('/api/v1/providers').expect(401);
  });
});

describe('conversations', () => {
  it('create/list/get/delete; owner-only; cascade on conversation and agent delete', async () => {
    const { app, deps } = makeApp();
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const b = await registerUser(app, 'b@example.com', 'Org B');
    await deps.memberships.create({ organizationId: a.organization.id, userId: b.user.id, role: 'admin' });
    const bInA = { authorization: b.headers.authorization, 'x-organization-id': a.organization.id };
    const agent = await createAgent(app, a.headers);

    const conv = await createConversation(app, a.headers, agent.id);
    expect(conv).toMatchObject({ agentId: agent.id, ownerId: a.user.id, title: 'New conversation' });
    const conv2 = await createConversation(app, a.headers, agent.id, 'Second');

    // Other member (even admin) sees none of A's conversations.
    const bList = await request(app).get(`/api/v1/agents/${agent.id}/conversations`).set(bInA).expect(200);
    expect(bList.body.data.pagination.total).toBe(0);
    await request(app).get(`/api/v1/conversations/${conv.id}`).set(bInA).expect(404);
    await request(app).delete(`/api/v1/conversations/${conv.id}`).set(bInA).expect(404);
    await request(app).post(`/api/v1/conversations/${conv.id}/messages`).set(bInA)
      .send({ content: 'intrude' }).expect(404);

    const aList = await request(app).get(`/api/v1/agents/${agent.id}/conversations?page=1&limit=1`)
      .set(a.headers).expect(200);
    expect(aList.body.data.pagination).toMatchObject({ total: 2, totalPages: 2 });
    expect(aList.body.data.items).toHaveLength(1);

    await request(app).post(`/api/v1/conversations/${conv.id}/messages`).set(a.headers)
      .send({ content: 'hello there' }).expect(200);
    const got = await request(app).get(`/api/v1/conversations/${conv.id}`).set(a.headers).expect(200);
    expect(got.body.data.conversation.id).toBe(conv.id);
    expect(got.body.data.messages).toHaveLength(2);
    // Default title replaced by first message snippet.
    expect(got.body.data.conversation.title).toBe('hello there');

    // Conversation delete cascades its messages only.
    await request(app).delete(`/api/v1/conversations/${conv.id}`).set(a.headers).expect(200);
    expect([...deps.messages.rows.values()].filter((m) => m.conversationId === conv.id)).toHaveLength(0);
    await request(app).get(`/api/v1/conversations/${conv.id}`).set(a.headers).expect(404);

    // Agent delete cascades remaining conversations + messages.
    await request(app).post(`/api/v1/conversations/${conv2.id}/messages`).set(a.headers)
      .send({ content: 'again' }).expect(200);
    await request(app).delete(`/api/v1/agents/${agent.id}`).set(a.headers).expect(200);
    expect(deps.conversations.rows.size).toBe(0);
    expect(deps.messages.rows.size).toBe(0);
  });
});

describe('runtime (non-streaming)', () => {
  it('runs fake provider, saves user+assistant, sends system+history context', async () => {
    const { app, fake } = makeApp();
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers);
    const conv = await createConversation(app, a.headers, agent.id);

    const first = await request(app).post(`/api/v1/conversations/${conv.id}/messages`)
      .set(a.headers).send({ content: 'first question' }).expect(200);
    expect(first.body.data.userMessage).toMatchObject({ role: 'user', content: 'first question', status: 'complete' });
    expect(first.body.data.assistantMessage).toMatchObject({
      role: 'assistant', content: 'Hello from fake', status: 'complete',
      provider: 'openai', model: 'gpt-5',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    expect(fake.calls[0]?.messages).toEqual([
      { role: 'system', content: expect.stringContaining('Be concise.') },
      { role: 'user', content: 'first question' },
    ]);
    expect(fake.calls[0]?.options).toMatchObject({ temperature: 0.7, maxTokens: 1024, timeoutMs: 60000 });

    await request(app).post(`/api/v1/conversations/${conv.id}/messages`)
      .set(a.headers).send({ content: 'second question' }).expect(200);
    expect(fake.calls[1]?.messages).toEqual([
      { role: 'system', content: expect.stringContaining('Be concise.') },
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'Hello from fake' },
      { role: 'user', content: 'second question' },
    ]);
  });

  it('disabled agent cannot run (409, nothing saved)', async () => {
    const { app, deps } = makeApp();
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers, { ...agentBody, status: 'disabled' });
    const conv = await createConversation(app, a.headers, agent.id);
    const res = await request(app).post(`/api/v1/conversations/${conv.id}/messages`)
      .set(a.headers).send({ content: 'hi' }).expect(409);
    expect(res.body.error.code).toBe('AGENT_DISABLED');
    expect(deps.messages.rows.size).toBe(0);
  });

  it('unconfigured provider (real factory, no keys) -> 503 safe error, nothing saved', async () => {
    const { app, deps } = makeApp({ useRealFactory: true });
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers);
    const conv = await createConversation(app, a.headers, agent.id);
    const res = await request(app).post(`/api/v1/conversations/${conv.id}/messages`)
      .set(a.headers).send({ content: 'hi' }).expect(503);
    expect(res.body.error.code).toBe('PROVIDER_NOT_CONFIGURED');
    expect(res.body.error.message).toContain('openai');
    expect(deps.messages.rows.size).toBe(0);
  });

  it('classified provider error -> mapped status/code, assistant saved failed', async () => {
    const { app, deps } = makeApp({ behavior: { error: new ProviderError('openai', 'rate_limited', 429) } });
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers);
    const conv = await createConversation(app, a.headers, agent.id);
    const res = await request(app).post(`/api/v1/conversations/${conv.id}/messages`)
      .set(a.headers).send({ content: 'hi' }).expect(429);
    expect(res.body.error.code).toBe('PROVIDER_RATE_LIMITED');
    expect(res.body.error.details.assistantMessage.status).toBe('failed');
    const saved = [...deps.messages.rows.values()];
    expect(saved.map((m) => [m.role, m.status])).toEqual([['user', 'complete'], ['assistant', 'failed']]);
  });

  it('unknown provider failure never leaks internals', async () => {
    const { app } = makeApp({ behavior: { error: new Error('boom sk-secret-key at internal-host') } });
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers);
    const conv = await createConversation(app, a.headers, agent.id);
    const res = await request(app).post(`/api/v1/conversations/${conv.id}/messages`)
      .set(a.headers).send({ content: 'hi' }).expect(502);
    expect(res.body.error.code).toBe('PROVIDER_UNAVAILABLE');
    expect(JSON.stringify(res.body)).not.toContain('sk-secret-key');
    expect(JSON.stringify(res.body)).not.toContain('internal-host');
  });

  it('validates message content bounds', async () => {
    const { app } = makeApp();
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers);
    const conv = await createConversation(app, a.headers, agent.id);
    await request(app).post(`/api/v1/conversations/${conv.id}/messages`).set(a.headers)
      .send({ content: '   ' }).expect(422);
    await request(app).post(`/api/v1/conversations/${conv.id}/messages`).set(a.headers)
      .send({ content: 'x'.repeat(8001) }).expect(422);
  });
});

describe('buildContext bounds', () => {
  const agent = { instructions: 'sys' } as AgentRecord;
  const msg = (role: 'user' | 'assistant', content: string, status: MessageRecord['status'] = 'complete') =>
    ({ role, content, status }) as MessageRecord;
  it('caps message count, trims oldest by chars, skips failed/incomplete', () => {
    const many = Array.from({ length: 30 }, (_, i) => msg('user', `m${i}`));
    const ctx = buildContext(agent, many, 'new');
    expect(ctx).toHaveLength(1 + MAX_CONTEXT_MESSAGES + 1);
    expect(ctx.at(-1)).toEqual({ role: 'user', content: 'new' });
    expect(ctx[1]?.content).toBe('m10');

    const big = [msg('user', 'a'.repeat(MAX_CONTEXT_CHARS)), msg('assistant', 'b'.repeat(100)), msg('user', 'recent')];
    const ctx2 = buildContext(agent, big, 'new');
    expect(ctx2[0]!.content).toContain('sys');
    expect(ctx2.slice(1).map((m) => m.content)).toEqual(['b'.repeat(100), 'recent', 'new']);

    const mixed = [msg('assistant', 'failed reply', 'failed'), msg('assistant', 'partial', 'incomplete'), msg('user', 'ok')];
    expect(buildContext(agent, mixed, 'new').slice(1).map((m) => m.content)).toEqual(['ok', 'new']);
  });
});

/* ------------------------------------------------------------ streaming */
function parseSse(text: string) {
  return text.split('\n\n').filter(Boolean).flatMap((block) => {
    if (block.startsWith(':')) return [{ event: 'comment', data: block }];
    const event = block.match(/^event: (.+)$/m)?.[1] ?? '';
    const data = block.match(/^data: (.+)$/m)?.[1] ?? '{}';
    return [{ event, data: JSON.parse(data) }];
  });
}

describe('streaming (SSE)', () => {
  it('emits token events then done; assistant saved complete', async () => {
    const { app, deps } = makeApp({ behavior: { tokens: ['Hel', 'lo ', 'world'] } });
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers);
    const conv = await createConversation(app, a.headers, agent.id);
    const res = await request(app).post(`/api/v1/conversations/${conv.id}/messages/stream`)
      .set(a.headers).send({ content: 'hi' }).expect(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const events = parseSse(res.text);
    expect(events.map((e) => e.event)).toEqual(['token', 'token', 'token', 'done']);
    expect(events.slice(0, 3).map((e) => e.data.delta).join('')).toBe('Hello world');
    expect(events[3]?.data.assistantMessage).toMatchObject({ content: 'Hello world', status: 'complete' });
    expect(events[3]?.data.userMessage).toMatchObject({ content: 'hi', status: 'complete' });
    expect([...deps.messages.rows.values()].map((m) => m.status)).toEqual(['complete', 'complete']);
  });

  it('tokens arrive incrementally over real HTTP (not buffered)', async () => {
    const { app } = makeApp({ behavior: { tokens: ['a', 'b', 'c'], delayMs: 60 } });
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers);
    const conv = await createConversation(app, a.headers, agent.id);
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const started = Date.now();
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/conversations/${conv.id}/messages/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...a.headers },
        body: JSON.stringify({ content: 'hi' }),
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      let firstTokenAt = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        if (!firstTokenAt && text.includes('event: token')) firstTokenAt = Date.now() - started;
      }
      const total = Date.now() - started;
      expect(parseSse(text).map((e) => e.event)).toEqual(['token', 'token', 'token', 'done']);
      expect(firstTokenAt).toBeGreaterThan(0);
      expect(firstTokenAt).toBeLessThan(total - 60); // first token well before completion
    } finally {
      server.close();
    }
  });

  it('heartbeat comments are sent while waiting', async () => {
    const { app } = makeApp({ behavior: { tokens: ['x'], delayMs: 90 }, heartbeatMs: 25 });
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers);
    const conv = await createConversation(app, a.headers, agent.id);
    const res = await request(app).post(`/api/v1/conversations/${conv.id}/messages/stream`)
      .set(a.headers).send({ content: 'hi' }).expect(200);
    expect(res.text).toContain(': heartbeat');
    expect(parseSse(res.text).at(-1)?.event).toBe('done');
  });

  it('mid-stream provider failure emits error event, saves partial as failed', async () => {
    const { app, deps } = makeApp({
      behavior: { tokens: ['par', 'tial', 'rest'], error: new ProviderError('openai', 'unavailable', 503), streamErrorAfter: 2 },
    });
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers);
    const conv = await createConversation(app, a.headers, agent.id);
    const res = await request(app).post(`/api/v1/conversations/${conv.id}/messages/stream`)
      .set(a.headers).send({ content: 'hi' }).expect(200);
    const events = parseSse(res.text);
    expect(events.map((e) => e.event)).toEqual(['token', 'token', 'error']);
    expect(events[2]?.data.code).toBe('PROVIDER_UNAVAILABLE');
    expect(events[2]?.data.assistantMessage).toMatchObject({ content: 'partial', status: 'failed' });
    const assistant = [...deps.messages.rows.values()].find((m) => m.role === 'assistant');
    expect(assistant).toMatchObject({ content: 'partial', status: 'failed' });
  });

  it('pre-run failures are JSON errors, not SSE (disabled / unconfigured / cross-user)', async () => {
    const { app } = makeApp();
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers, { ...agentBody, status: 'disabled' });
    const conv = await createConversation(app, a.headers, agent.id);
    const res = await request(app).post(`/api/v1/conversations/${conv.id}/messages/stream`)
      .set(a.headers).send({ content: 'hi' }).expect(409);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body.error.code).toBe('AGENT_DISABLED');

    const real = makeApp({ useRealFactory: true });
    const u = await registerUser(real.app, 'u@example.com', 'Org U');
    const ag = await createAgent(real.app, u.headers);
    const cv = await createConversation(real.app, u.headers, ag.id);
    const res2 = await request(real.app).post(`/api/v1/conversations/${cv.id}/messages/stream`)
      .set(u.headers).send({ content: 'hi' }).expect(503);
    expect(res2.body.error.code).toBe('PROVIDER_NOT_CONFIGURED');
  });

  it('client disconnect aborts provider and saves assistant as incomplete', async () => {
    const { app, deps, fake } = makeApp({ behavior: { tokens: ['first', 'second'], hangUntilAbort: true } });
    const a = await registerUser(app, 'a@example.com', 'Org A');
    const agent = await createAgent(app, a.headers);
    const conv = await createConversation(app, a.headers, agent.id);
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const controller = new AbortController();
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/conversations/${conv.id}/messages/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...a.headers },
        body: JSON.stringify({ content: 'hi' }),
        signal: controller.signal,
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      while (!text.includes('first')) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      expect(text).toContain('event: token');
      controller.abort();
      // Give the server a moment to observe the disconnect and persist.
      for (let i = 0; i < 50; i += 1) {
        const assistant = [...deps.messages.rows.values()].find((m) => m.role === 'assistant');
        if (assistant?.status === 'incomplete' && assistant.content === 'first') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(fake.wasAborted()).toBe(true);
      const assistant = [...deps.messages.rows.values()].find((m) => m.role === 'assistant');
      expect(assistant).toMatchObject({ content: 'first', status: 'incomplete' });
    } finally {
      server.close();
    }
  });
});
