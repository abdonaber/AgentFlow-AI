// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { KnowledgePage } from './pages/knowledge-page';
import { MemoryPage } from './pages/memory-page';
import {
  clearSession, jsonResponse, makeAgent, mockFetch, seedSession,
} from './test-utils';

afterEach(() => {
  cleanup();
  clearSession();
  vi.unstubAllGlobals();
});

const kb = {
  id: 'kb-1', organizationId: 'org-1', ownerId: 'user-1', name: 'Product docs',
  description: 'Manuals', documentCount: 1,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const doc = {
  id: 'doc-1', organizationId: 'org-1', knowledgeBaseId: 'kb-1', ownerId: 'user-1',
  filename: 'policy.txt', mimeType: 'text/plain', sizeBytes: 2048,
  status: 'completed', chunkCount: 3,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const page = (items: unknown[]) => jsonResponse({
  data: { items, pagination: { page: 1, limit: 50, total: items.length, totalPages: 1 } },
});

describe('Knowledge page (Phase 3)', () => {
  it('lists knowledge bases and documents with processing status', async () => {
    seedSession();
    mockFetch((call) => {
      if (call.url.startsWith('/api/v1/knowledge-bases/kb-1/documents')) return page([doc]);
      if (call.url.startsWith('/api/v1/knowledge-bases')) return page([kb]);
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });
    render(<KnowledgePage />);
    expect(await screen.findByText('Product docs (1)')).toBeTruthy();
    expect(await screen.findByText('policy.txt')).toBeTruthy();
    expect(screen.getByText('completed')).toBeTruthy();
    expect(screen.getByText(/3 chunks/)).toBeTruthy();
  });

  it('shows an honest empty state', async () => {
    seedSession();
    mockFetch((call) => {
      if (call.url.startsWith('/api/v1/knowledge-bases')) return page([]);
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });
    render(<KnowledgePage />);
    expect(await screen.findByText(/No knowledge bases yet/)).toBeTruthy();
  });
});

describe('Memory page (Phase 3)', () => {
  it('lists memories for the selected agent and adds a new one', async () => {
    seedSession();
    const agent = makeAgent();
    const memories = [{
      id: 'mem-1', organizationId: 'org-1', agentId: agent.id, userId: 'user-1',
      content: 'Prefers short answers', source: 'extracted',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }];
    const { calls } = mockFetch((call) => {
      if (call.url.includes('/memories') && call.method === 'POST') {
        return jsonResponse({ data: { ...memories[0], id: 'mem-2', content: 'Likes Arabic', source: 'manual' } }, 201);
      }
      if (call.url.includes('/memories')) return jsonResponse({ data: { items: memories } });
      if (call.url.startsWith('/api/v1/agents')) return page([agent]);
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });
    render(<MemoryPage />);
    expect(await screen.findByText('Prefers short answers')).toBeTruthy();
    expect(screen.getByText('extracted')).toBeTruthy();
    expect(screen.getByText(/Memory: On/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Add a memory'), { target: { value: 'Likes Arabic' } });
    fireEvent.click(screen.getByRole('button', { name: /Save memory/ }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url.includes('/memories'))).toBe(true));
  });
});
