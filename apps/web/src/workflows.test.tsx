// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthProvider } from './lib/auth';
import { WorkflowsPage } from './pages/workflows-page';
import {
  clearSession, jsonResponse, makeAgent, mePayload, mockFetch, seedSession,
  TEST_ORG, TEST_TOOLS, TEST_USER, toolsPayload,
} from './test-utils';
import type { Workflow, WorkflowExecution } from './lib/types';

afterEach(() => {
  cleanup();
  clearSession();
  vi.unstubAllGlobals();
});

const definition = {
  steps: [
    { id: 'start', type: 'start', name: 'Start', config: {} },
    { id: 'gate', type: 'human_approval', name: 'Gate', config: { approvalMessage: 'Proceed?' } },
    { id: 'end', type: 'end', name: 'End', config: {} },
  ],
  edges: [
    { id: 'e1', from: 'start', to: 'gate' },
    { id: 'e2', from: 'gate', to: 'end' },
  ],
} as Workflow['definition'];

const workflow: Workflow = {
  id: 'wf-1', organizationId: TEST_ORG.id, ownerId: TEST_USER.id,
  name: 'Approval flow', description: '', definition,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

function execution(status: WorkflowExecution['status']): WorkflowExecution {
  return {
    id: 'exec-1', organizationId: TEST_ORG.id, workflowId: 'wf-1',
    workflowName: 'Approval flow', ownerId: TEST_USER.id, status,
    input: 'go',
    stepRuns: [
      { stepId: 'start', type: 'start', name: 'Start', status: 'completed' },
      {
        stepId: 'gate', type: 'human_approval', name: 'Gate',
        status: status === 'completed' ? 'completed' : 'waiting_approval',
      },
      { stepId: 'end', type: 'end', name: 'End', status: status === 'completed' ? 'completed' : 'pending' },
    ],
    pendingApprovals: status === 'waiting_approval'
      ? [{
        id: 'approval-1', stepId: 'gate', kind: 'human_approval', message: 'Proceed?',
        requestedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-02T00:00:00.000Z',
        status: 'pending' as const,
      }]
      : [],
    pendingApproval: status === 'waiting_approval'
      ? {
        id: 'approval-1', stepId: 'gate', kind: 'human_approval', message: 'Proceed?',
        requestedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-02T00:00:00.000Z',
        status: 'pending' as const,
      }
      : undefined,
    output: status === 'completed' ? { text: 'done' } : undefined,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function sseResponse(events: WorkflowExecution[]): Response {
  const body = events.map((e) => `event: execution\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

function baseHandler(extra: (call: { url: string; method: string; body: unknown }) => Response | null) {
  return (call: { url: string; method: string; body: unknown }) => {
    const handled = extra(call);
    if (handled) return handled;
    if (call.url === '/api/v1/me') return jsonResponse(mePayload());
    if (call.url.startsWith('/api/v1/workflows?')) {
      return jsonResponse({ data: { items: [workflow], pagination: { page: 1, limit: 50, total: 1, totalPages: 1 } } });
    }
    if (call.url.startsWith('/api/v1/agents?')) {
      return jsonResponse({ data: { items: [makeAgent()], pagination: { page: 1, limit: 100, total: 1, totalPages: 1 } } });
    }
    if (call.url.startsWith('/api/v1/knowledge-bases')) {
      return jsonResponse({ data: { items: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 } } });
    }
    if (call.url === '/api/v1/tools') return jsonResponse(toolsPayload(TEST_TOOLS));
    if (call.url === '/api/v1/providers') {
      return jsonResponse({
        data: {
          items: [{
            name: 'google', configured: true,
            models: ['gemini-2.5-flash'], defaultModel: 'gemini-2.5-flash',
          }],
        },
      });
    }
    if (call.url.startsWith('/api/v1/workflows/wf-1/executions')) {
      return jsonResponse({ data: { items: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } } });
    }
    throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
  };
}

describe('Workflows page', () => {
  it('shows the builder with steps, connections and validation issues', async () => {
    seedSession();
    mockFetch(baseHandler((call) => {
      if (call.url === '/api/v1/workflows/validate') {
        return jsonResponse({
          data: {
            valid: false,
            issues: [{ code: 'step_unreachable', message: 'Step "Gate" is not connected from Start.' }],
          },
        });
      }
      return null;
    }));
    render(<AuthProvider><WorkflowsPage /></AuthProvider>);

    expect(await screen.findByRole('heading', { name: 'Workflows' })).toBeTruthy();
    expect(await screen.findByText('Approval flow')).toBeTruthy();
    expect(screen.getByText('Workflow builder')).toBeTruthy();
    expect(screen.getByText('Connections')).toBeTruthy();
    expect(screen.getAllByLabelText('Connection from')).toHaveLength(2);

    // Add a tool step through the builder.
    fireEvent.change(screen.getByLabelText('Step type'), { target: { value: 'tool' } });
    fireEvent.click(screen.getByRole('button', { name: /Add step/ }));
    expect((await screen.findAllByText('tool')).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));
    expect(await screen.findByText(/not connected from Start/)).toBeTruthy();
  });

  it('runs a workflow, streams the monitor, and approves to completion', async () => {
    seedSession();
    let approved = false;
    const { calls } = mockFetch(baseHandler((call) => {
      if (call.method === 'POST' && call.url === '/api/v1/workflows/wf-1/run') {
        return jsonResponse({ data: execution('waiting_approval') }, 202);
      }
      if (call.url === '/api/v1/workflow-executions/exec-1/events') {
        return sseResponse([execution(approved ? 'completed' : 'waiting_approval')]);
      }
      if (call.method === 'POST' && call.url === '/api/v1/workflow-executions/exec-1/approval') {
        approved = (call.body as { decision: string }).decision === 'approve';
        return jsonResponse({ data: execution('running') }, 202);
      }
      return null;
    }));
    render(<AuthProvider><WorkflowsPage /></AuthProvider>);

    expect(await screen.findByText('Approval flow')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Run input'), { target: { value: 'go' } });
    fireEvent.click(screen.getByRole('button', { name: /Run workflow/ }));

    expect(await screen.findByText('Approval required')).toBeTruthy();
    expect(screen.getByText('Proceed?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Approve/ }));

    await waitFor(() => expect(screen.getByText('Final output')).toBeTruthy());
    expect(calls.some((c) => c.url.endsWith('/approval'))).toBe(true);
  });

  it('shows a legacy approval as non-resumable with a fail-and-re-run action', async () => {
    seedSession();
    const legacyExecution: WorkflowExecution = {
      ...execution('waiting_approval'),
      pendingApprovals: [{
        id: 'legacy', stepId: 'gate', kind: 'human_approval', message: 'Proceed?',
        requestedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-02T00:00:00.000Z',
        status: 'pending', legacy: true,
      }],
    };
    legacyExecution.pendingApproval = legacyExecution.pendingApprovals[0];
    let failed = false;
    mockFetch(baseHandler((call) => {
      if (call.method === 'POST' && call.url === '/api/v1/workflows/wf-1/run') {
        return jsonResponse({ data: legacyExecution }, 202);
      }
      if (call.url === '/api/v1/workflow-executions/exec-1/events') {
        return sseResponse([legacyExecution]);
      }
      if (call.method === 'POST' && call.url === '/api/v1/workflow-executions/exec-1/approval') {
        failed = true;
        return jsonResponse(
          { error: { message: 'Legacy approval cannot be resumed safely; re-run the workflow.' } },
          409,
        );
      }
      if (call.method === 'GET' && call.url === '/api/v1/workflow-executions/exec-1') {
        return jsonResponse({
          data: {
            ...execution('failed'), pendingApprovals: [], pendingApproval: undefined,
            error: 'This approval predates independent approval tracking. Re-run the workflow.',
          },
        });
      }
      return null;
    }));
    render(<AuthProvider><WorkflowsPage /></AuthProvider>);

    expect(await screen.findByText('Approval flow')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Run input'), { target: { value: 'go' } });
    fireEvent.click(screen.getByRole('button', { name: /Run workflow/ }));

    expect(await screen.findByText('Approval required')).toBeTruthy();
    expect(screen.getByText(/cannot be resumed safely/)).toBeTruthy();
    // No unsafe/misleading resume actions for a legacy approval.
    expect(screen.queryByRole('button', { name: /^Approve$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Reject$/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Fail execution \(re-run required\)/ }));
    await waitFor(() => expect(failed).toBe(true));
    // Refreshed terminal state offers Re-run.
    expect(await screen.findByRole('button', { name: /Re-run/ })).toBeTruthy();
  });
});
