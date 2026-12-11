// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AgentsPage } from './pages/agents-page';
import {
  clearSession,
  errorResponse,
  jsonResponse,
  makeAgent,
  mockFetch,
  providersPayload,
  seedSession,
  toolsPayload,
} from './test-utils';
import type { Agent } from './lib/types';

afterEach(() => {
  cleanup();
  clearSession();
  vi.unstubAllGlobals();
});

function pageOf(items: Agent[], total = items.length, page = 1, totalPages = 1) {
  return jsonResponse({
    data: { items, pagination: { page, limit: 12, total, totalPages } },
  });
}

describe('Agents list', () => {
  it('shows loading, then real agents with status/provider, and sends tenant headers', async () => {
    seedSession();
    const agents = [
      makeAgent(),
      makeAgent({ id: 'agent-2', name: 'Sales bot', status: 'disabled', provider: 'openai', model: 'gpt-5' }),
    ];
    const { calls } = mockFetch((call) => {
      if (call.url.startsWith('/api/v1/agents')) return pageOf(agents);
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<AgentsPage />);
    expect(screen.getByText('Loading agents…')).toBeTruthy();

    expect(await screen.findByText('Support assistant')).toBeTruthy();
    expect(screen.getByText('Sales bot')).toBeTruthy();
    expect(screen.getAllByText('Active').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Disabled').length).toBeGreaterThan(0);
    expect(calls[0].headers.get('Authorization')).toBe('Bearer access-token-1');
    expect(calls[0].headers.get('X-Organization-Id')).toBe('org-1');
  });

  it('searches (debounced) and filters by status and provider via query params', async () => {
    seedSession();
    const { calls } = mockFetch((call) => {
      if (call.url.startsWith('/api/v1/agents')) return pageOf([makeAgent()]);
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<AgentsPage />);
    await screen.findByText('Support assistant');

    fireEvent.change(screen.getByLabelText('Search agents'), { target: { value: 'support' } });
    await waitFor(() =>
      expect(calls.some((c) => c.url.includes('search=support'))).toBe(true),
    );

    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'disabled' } });
    await waitFor(() =>
      expect(calls.some((c) => c.url.includes('status=disabled'))).toBe(true),
    );

    fireEvent.change(screen.getByLabelText('Filter by provider'), { target: { value: 'openai' } });
    await waitFor(() =>
      expect(calls.some((c) => c.url.includes('provider=openai'))).toBe(true),
    );
  });

  it('shows an honest empty state and a filtered-empty state', async () => {
    seedSession();
    mockFetch((call) => {
      if (call.url.startsWith('/api/v1/agents')) return pageOf([]);
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<AgentsPage />);
    expect(await screen.findByText('No agents yet')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create your first agent' })).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Search agents'), { target: { value: 'zzz' } });
    expect(await screen.findByText('No agents match your filters')).toBeTruthy();
  });

  it('shows the server error and recovers on Retry', async () => {
    seedSession();
    let attempts = 0;
    mockFetch((call) => {
      if (call.url.startsWith('/api/v1/agents')) {
        attempts += 1;
        if (attempts === 1) return errorResponse(503, 'SERVICE_UNAVAILABLE', 'Database unavailable');
        return pageOf([makeAgent()]);
      }
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<AgentsPage />);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Database unavailable');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Support assistant')).toBeTruthy();
  });

  it('paginates through agents', async () => {
    seedSession();
    const { calls } = mockFetch((call) => {
      if (call.url.includes('page=2')) {
        return pageOf([makeAgent({ id: 'agent-13', name: 'Second page agent' })], 13, 2, 2);
      }
      if (call.url.startsWith('/api/v1/agents')) return pageOf([makeAgent()], 13, 1, 2);
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<AgentsPage />);
    await screen.findByText('Support assistant');
    expect(screen.getByText(/Page 1 of 2 · 13 agents/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    expect(await screen.findByText('Second page agent')).toBeTruthy();
    expect(calls.some((c) => c.url.includes('page=2'))).toBe(true);
  });
});

describe('Agent create/edit/delete', () => {
  it('validates the create form, shows provider configured state and model list, then creates', async () => {
    seedSession();
    const created = makeAgent({ id: 'agent-new', name: 'Onboarding guide' });
    const { calls } = mockFetch((call) => {
      if (call.url === '/api/v1/providers') return jsonResponse(providersPayload());
      if (call.url === '/api/v1/tools') return jsonResponse(toolsPayload());
      if (call.url.startsWith('/api/v1/knowledge-bases')) {
        return jsonResponse({
          data: { items: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 } },
        });
      }
      if (call.method === 'POST' && call.url === '/api/v1/agents') {
        return jsonResponse({ data: created }, 201);
      }
      if (call.url === '/api/v1/agents/agent-new') return jsonResponse({ data: created });
      if (call.url.startsWith('/api/v1/agents/agent-new/conversations')) {
        return jsonResponse({
          data: { items: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } },
        });
      }
      if (call.url.startsWith('/api/v1/agents')) return pageOf([]);
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<AgentsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create your first agent' }));

    // Provider options carry the real configured state; models come from the API.
    expect(await screen.findByText('Configured on server')).toBeTruthy();
    const providerSelect = screen.getByLabelText('Provider') as HTMLSelectElement;
    expect(providerSelect.value).toBe('anthropic');
    expect(screen.getByRole('option', { name: /OpenAI — not configured/ })).toBeTruthy();
    const modelSelect = screen.getByLabelText('Model') as HTMLSelectElement;
    expect(modelSelect.value).toBe('claude-sonnet-4-5');
    expect(screen.getByRole('option', { name: /claude-haiku-4-5/ })).toBeTruthy();

    // Tools: the four safe built-ins are pre-selected for a new agent;
    // unconfigured / org-disabled tools cannot be selected, with a reason.
    const calculator = await screen.findByRole('checkbox', { name: /Calculator/ });
    expect((calculator as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: /Date & time/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: /Knowledge search/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: /Memory search/ }) as HTMLInputElement).checked).toBe(true);
    const httpRequest = screen.getByRole('checkbox', { name: /HTTP request/ }) as HTMLInputElement;
    expect(httpRequest.disabled).toBe(true);
    expect(screen.getByText('Set HTTP_TOOL_API_KEY on the server to enable this tool.')).toBeTruthy();
    const webSearch = screen.getByRole('checkbox', { name: /Web search/ }) as HTMLInputElement;
    expect(webSearch.disabled).toBe(true);
    expect(screen.getByText(/Disabled for this organization/)).toBeTruthy();
    // Adjust the selection: drop date_time, add the sensitive web_fetch.
    fireEvent.click(screen.getByRole('checkbox', { name: /Date & time/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Web fetch/ }));

    // Client validation blocks an empty submit without any POST.
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }));
    expect(await screen.findByText('Give the agent a name.')).toBeTruthy();
    expect(screen.getByText(/Instructions tell the agent how to behave/)).toBeTruthy();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);

    // Out-of-range generation settings are also caught client-side.
    fireEvent.change(screen.getByLabelText('Temperature'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Max output tokens'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }));
    expect(await screen.findByText('Temperature must be between 0 and 2.')).toBeTruthy();
    expect(screen.getByText(/Max output tokens must be between 1 and/)).toBeTruthy();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Onboarding guide' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Helps new users' } });
    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'Guide new users step by step.' },
    });
    fireEvent.change(screen.getByLabelText('Temperature'), { target: { value: '0.4' } });
    fireEvent.change(screen.getByLabelText('Max output tokens'), { target: { value: '2048' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }));

    expect(await screen.findByRole('heading', { name: 'Onboarding guide' })).toBeTruthy();
    expect(screen.getByText('Agent “Onboarding guide” created.')).toBeTruthy();
    const post = calls.find((c) => c.method === 'POST' && c.url === '/api/v1/agents');
    expect(post?.body).toEqual({
      name: 'Onboarding guide',
      description: 'Helps new users',
      instructions: 'Guide new users step by step.',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      temperature: 0.4,
      maxOutputTokens: 2048,
      status: 'active',
      memoryEnabled: true,
      knowledgeBaseIds: [],
      toolNames: ['calculator', 'knowledge_search', 'memory_search', 'web_fetch'],
    });
  });

  it('warns when the chosen provider is not configured on the server', async () => {
    seedSession();
    mockFetch((call) => {
      if (call.url === '/api/v1/providers') return jsonResponse(providersPayload());
      if (call.url === '/api/v1/tools') return jsonResponse(toolsPayload());
      if (call.url.startsWith('/api/v1/knowledge-bases')) {
        return jsonResponse({
          data: { items: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 } },
        });
      }
      if (call.url.startsWith('/api/v1/agents')) return pageOf([]);
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<AgentsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create your first agent' }));
    await screen.findByText('Configured on server');

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openai' } });
    expect(await screen.findByText('Not configured on server')).toBeTruthy();
    expect(screen.getByText(/cannot reply until an API key is configured/)).toBeTruthy();
    expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('gpt-5');
  });

  it('edits an agent from its detail view and deletes it only after confirmation', async () => {
    seedSession();
    let agent = makeAgent();
    let deleted = false;
    const { calls } = mockFetch((call) => {
      if (call.url === '/api/v1/providers') return jsonResponse(providersPayload());
      if (call.url === '/api/v1/tools') return jsonResponse(toolsPayload());
      if (call.url.startsWith('/api/v1/knowledge-bases')) {
        return jsonResponse({
          data: { items: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 } },
        });
      }
      if (call.method === 'PATCH' && call.url === '/api/v1/agents/agent-1') {
        agent = { ...agent, ...(call.body as Partial<Agent>) };
        return jsonResponse({ data: agent });
      }
      if (call.method === 'DELETE' && call.url === '/api/v1/agents/agent-1') {
        deleted = true;
        return new Response(null, { status: 204 });
      }
      if (call.url === '/api/v1/agents/agent-1') return jsonResponse({ data: agent });
      if (call.url.startsWith('/api/v1/agents/agent-1/conversations')) {
        return jsonResponse({
          data: { items: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } },
        });
      }
      if (call.url.startsWith('/api/v1/agents')) return pageOf(deleted ? [] : [agent]);
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<AgentsPage />);
    fireEvent.click(await screen.findByText('Support assistant'));
    expect(await screen.findByRole('heading', { name: 'Support assistant' })).toBeTruthy();
    expect(screen.getByText('You are a helpful support assistant.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const nameInput = await screen.findByLabelText('Name');
    fireEvent.change(nameInput, { target: { value: 'Support pro' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByRole('heading', { name: 'Support pro' })).toBeTruthy();
    expect(screen.getByText('Agent “Support pro” updated.')).toBeTruthy();
    expect(calls.some((c) => c.method === 'PATCH')).toBe(true);

    // Delete asks first; cancelling keeps the agent.
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete agent' }));
    expect(await screen.findByText('Agent “Support pro” deleted.')).toBeTruthy();
    expect(await screen.findByText('No agents yet')).toBeTruthy();
  });
});
