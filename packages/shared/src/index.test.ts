import { describe, expect, it } from 'vitest';
import { hasRoleAtLeast, paginationQuerySchema, registerSchema } from './index.js';

describe('shared schemas', () => {
  it('normalizes email and rejects short passwords', () => {
    const ok = registerSchema.parse({ name: 'A', email: ' A@Example.COM ', password: 'long-enough-123', organizationName: 'Org' });
    expect(ok.email).toBe('a@example.com');
    expect(() => registerSchema.parse({ name: 'A', email: 'a@example.com', password: 'short', organizationName: 'Org' })).toThrow();
  });
  it('coerces and bounds pagination', () => {
    expect(paginationQuerySchema.parse({ page: '2', limit: '50' })).toEqual({ page: 2, limit: 50 });
    expect(() => paginationQuerySchema.parse({ limit: '500' })).toThrow();
  });
  it('ranks roles', () => {
    expect(hasRoleAtLeast('owner', 'admin')).toBe(true);
    expect(hasRoleAtLeast('member', 'admin')).toBe(false);
  });
});

import {
  createAgentSchema, createConversationSchema, listAgentsQuerySchema, sendMessageSchema,
  updateAgentSchema,
} from './index.js';

describe('agent schemas (Phase 2)', () => {
  const base = { name: 'Helper', provider: 'openai', model: 'gpt-5' };
  it('applies defaults and accepts bounds', () => {
    const parsed = createAgentSchema.parse(base);
    expect(parsed).toMatchObject({ description: '', instructions: '', temperature: 0.7, maxOutputTokens: 1024, status: 'active', metadata: {} });
    expect(createAgentSchema.parse({ ...base, temperature: 2, maxOutputTokens: 8192, instructions: 'x'.repeat(8000) })).toBeTruthy();
  });
  it('rejects out-of-bounds fields', () => {
    expect(() => createAgentSchema.parse({ ...base, name: '' })).toThrow();
    expect(() => createAgentSchema.parse({ ...base, name: 'x'.repeat(121) })).toThrow();
    expect(() => createAgentSchema.parse({ ...base, instructions: 'x'.repeat(8001) })).toThrow();
    expect(() => createAgentSchema.parse({ ...base, temperature: 2.01 })).toThrow();
    expect(() => createAgentSchema.parse({ ...base, temperature: -0.1 })).toThrow();
    expect(() => createAgentSchema.parse({ ...base, maxOutputTokens: 0 })).toThrow();
    expect(() => createAgentSchema.parse({ ...base, maxOutputTokens: 8193 })).toThrow();
    expect(() => createAgentSchema.parse({ ...base, provider: 'mistral' })).toThrow();
    expect(() => createAgentSchema.parse({ ...base, metadata: { blob: 'x'.repeat(5000) } })).toThrow();
    expect(() => createAgentSchema.parse({ ...base, metadata: 'nope' })).toThrow();
  });
  it('update requires at least one field', () => {
    expect(updateAgentSchema.parse({ status: 'disabled' })).toEqual({ status: 'disabled' });
    expect(() => updateAgentSchema.parse({})).toThrow();
  });
  it('conversation/message/list schemas', () => {
    expect(createConversationSchema.parse({})).toEqual({});
    expect(createConversationSchema.parse({ title: ' Hi ' })).toEqual({ title: 'Hi' });
    expect(() => createConversationSchema.parse({ title: 'x'.repeat(201) })).toThrow();
    expect(sendMessageSchema.parse({ content: ' hello ' })).toEqual({ content: 'hello' });
    expect(() => sendMessageSchema.parse({ content: '   ' })).toThrow();
    expect(() => sendMessageSchema.parse({ content: 'x'.repeat(8001) })).toThrow();
    expect(listAgentsQuerySchema.parse({ search: 'bot', status: 'active', provider: 'google', page: '2' }))
      .toMatchObject({ search: 'bot', status: 'active', provider: 'google', page: 2, limit: 20 });
    expect(() => listAgentsQuerySchema.parse({ status: 'archived' })).toThrow();
  });
});
