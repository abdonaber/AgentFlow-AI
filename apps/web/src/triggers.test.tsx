// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthProvider } from './lib/auth';
import { TriggersPage } from './pages/triggers-page';
import {
  clearSession, jsonResponse, mockFetch, seedSession, TEST_ORG, TEST_USER,
} from './test-utils';
import type { Workflow, WorkflowTrigger } from './lib/types';

afterEach(() => {
  cleanup();
  clearSession();
  vi.unstubAllGlobals();
});

const workflow: Workflow = {
  id: 'wf-1', organizationId: TEST_ORG.id, ownerId: TEST_USER.id,
  name: 'Daily flow', description: '',
  definition: {
    steps: [
      { id: 'start', type: 'start', name: 'Start', config: {} },
      { id: 'end', type: 'end', name: 'End', config: {} },
    ],
    edges: [{ id: 'e1', from: 'start', to: 'end' }],
  },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const scheduleTrigger: WorkflowTrigger = {
  id: 'tr-1', organizationId: TEST_ORG.id, workflowId: 'wf-1', ownerId: TEST_USER.id,
  name: 'Morning run', type: 'schedule', enabled: true, input: '',
  concurrencyPolicy: 'skip_if_running', maxAttempts: 3,
  cronExpression: '0 9 * * *', timeZone: 'Asia/Dubai',
  nextRunAt: '2026-12-13T05:00:00.000Z', lastStatus: 'succeeded',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const paginated = (items: unknown[]) => ({
  data: { items, pagination: { page: 1, limit: 50, total: items.length, totalPages: 1 } },
});

describe('TriggersPage', () => {
  it('lists triggers with next run and creates a schedule trigger', async () => {
    seedSession();
    const { calls } = mockFetch((call) => {
      if (call.url.startsWith('/api/v1/triggers') && call.method === 'GET') {
        return jsonResponse(paginated([scheduleTrigger]));
      }
      if (call.url.startsWith('/api/v1/workflows')) {
        return jsonResponse(paginated([workflow]));
      }
      if (call.url.startsWith('/api/v1/events')) return jsonResponse(paginated([]));
      if (call.url === '/api/v1/triggers' && call.method === 'POST') {
        return jsonResponse({ data: { trigger: scheduleTrigger } }, 201);
      }
      return jsonResponse({ data: {} });
    });
    render(<AuthProvider><TriggersPage /></AuthProvider>);
    expect(await screen.findByText('Morning run')).toBeTruthy();
    expect(screen.getAllByText(/0 9 \* \* \*/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('succeeded')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Evening run' } });
    fireEvent.click(screen.getByRole('button', { name: /Create trigger/ }));
    await waitFor(() => {
      const post = calls.find((c) => c.url === '/api/v1/triggers' && c.method === 'POST');
      expect(post?.body).toMatchObject({
        workflowId: 'wf-1', name: 'Evening run', type: 'schedule',
        cronExpression: '0 9 * * *', timeZone: 'Asia/Dubai',
      });
    });
  });

  it('shows a webhook secret exactly once after creation', async () => {
    seedSession();
    mockFetch((call) => {
      if (call.url.startsWith('/api/v1/triggers') && call.method === 'GET') {
        return jsonResponse(paginated([]));
      }
      if (call.url.startsWith('/api/v1/workflows')) {
        return jsonResponse(paginated([workflow]));
      }
      if (call.url.startsWith('/api/v1/events')) return jsonResponse(paginated([]));
      if (call.url === '/api/v1/triggers' && call.method === 'POST') {
        return jsonResponse({
          data: {
            trigger: { ...scheduleTrigger, type: 'webhook', cronExpression: undefined },
            webhook: {
              webhookPath: '/api/v1/webhooks/token-123',
              secret: 'whsec_test-secret',
              signatureHeader: 'x-agentflow-signature',
              signatureScheme: 'sha256=<hex>',
            },
          },
        }, 201);
      }
      return jsonResponse(paginated([]));
    });
    render(<AuthProvider><TriggersPage /></AuthProvider>);
    await screen.findByText('New trigger');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Hook' } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'webhook' } });
    fireEvent.click(screen.getByRole('button', { name: /Create trigger/ }));
    expect(await screen.findByText(/shown once/)).toBeTruthy();
    expect(screen.getByText(/whsec_test-secret/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /hide/ }));
    await waitFor(() => {
      expect(screen.queryByText(/whsec_test-secret/)).toBeNull();
    });
  });
  it('shows source selector only for workflow.* events and omits it for external events', async () => {
    seedSession();
    const { calls } = mockFetch((call) => {
      if (call.url.startsWith('/api/v1/triggers') && call.method === 'GET') {
        return jsonResponse(paginated([]));
      }
      if (call.url.startsWith('/api/v1/workflows')) {
        return jsonResponse(paginated([
          workflow, { ...workflow, id: 'wf-2', name: 'Source flow' },
        ]));
      }
      if (call.url.startsWith('/api/v1/events')) return jsonResponse(paginated([]));
      if (call.url === '/api/v1/triggers' && call.method === 'POST') {
        return jsonResponse({ data: { trigger: scheduleTrigger } }, 201);
      }
      return jsonResponse(paginated([]));
    });
    render(<AuthProvider><TriggersPage /></AuthProvider>);
    await screen.findByText('New trigger');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ext' } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'event' } });
    // Default event type is workflow.completed: selector visible. The
    // target workflow itself is not offered as a source (source ===
    // target could never fire); pick the other workflow.
    const sourceSelect = screen.getByLabelText(/Source workflow/) as HTMLSelectElement;
    const optionValues = [...sourceSelect.options].map((o) => o.value);
    expect(optionValues).not.toContain('wf-1');
    expect(optionValues).toContain('wf-2');
    fireEvent.change(sourceSelect, { target: { value: 'wf-2' } });
    // Switching to an external event hides the selector...
    fireEvent.change(screen.getByLabelText('Event type'), { target: { value: 'user.signed_up' } });
    expect(screen.queryByLabelText(/Source workflow/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Create trigger/ }));
    await waitFor(() => {
      const post = calls.find((c) => c.url === '/api/v1/triggers' && c.method === 'POST');
      expect(post?.body).toMatchObject({ type: 'event', eventType: 'user.signed_up' });
      expect(post).toBeTruthy();
      expect((post!.body as Record<string, unknown>).sourceWorkflowId).toBeUndefined();
    });
  });

  it('disables Fire now for a disabled trigger', async () => {
    seedSession();
    mockFetch((call) => {
      if (call.url.startsWith('/api/v1/triggers') && call.method === 'GET') {
        return jsonResponse(paginated([
          scheduleTrigger,
          { ...scheduleTrigger, id: 'tr-2', name: 'Paused run', enabled: false },
        ]));
      }
      if (call.url.startsWith('/api/v1/workflows')) {
        return jsonResponse(paginated([workflow]));
      }
      if (call.url.startsWith('/api/v1/events')) return jsonResponse(paginated([]));
      return jsonResponse(paginated([]));
    });
    render(<AuthProvider><TriggersPage /></AuthProvider>);
    expect(await screen.findByText('Paused run')).toBeTruthy();
    const fireButtons = screen.getAllByRole('button', { name: /Fire now/ });
    expect(fireButtons).toHaveLength(2);
    expect((fireButtons[0] as HTMLButtonElement).disabled).toBe(false);
    expect((fireButtons[1] as HTMLButtonElement).disabled).toBe(true);
  });

  it('disables Retry for a job whose trigger is disabled', async () => {
    seedSession();
    const job = {
      id: 'job-1', organizationId: TEST_ORG.id, triggerId: 'tr-2',
      workflowId: 'wf-1', status: 'dead_letter', source: 'manual',
      input: '', attempts: 3, maxAttempts: 3,
      runAt: '2026-12-13T05:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
    mockFetch((call) => {
      if (call.url.includes('/jobs')) return jsonResponse(paginated([job]));
      if (call.url.startsWith('/api/v1/triggers') && call.method === 'GET') {
        return jsonResponse(paginated([
          { ...scheduleTrigger, id: 'tr-2', name: 'Paused run', enabled: false },
        ]));
      }
      if (call.url.startsWith('/api/v1/workflows')) {
        return jsonResponse(paginated([workflow]));
      }
      if (call.url.startsWith('/api/v1/events')) return jsonResponse(paginated([]));
      return jsonResponse(paginated([]));
    });
    render(<AuthProvider><TriggersPage /></AuthProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Paused run' }));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect((retry as HTMLButtonElement).disabled).toBe(true);
  });
});
