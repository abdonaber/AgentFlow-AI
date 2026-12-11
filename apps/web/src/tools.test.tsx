// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthProvider } from './lib/auth';
import { ToolsPage } from './pages/tools-page';
import {
  clearSession,
  errorResponse,
  jsonResponse,
  mePayload,
  mockFetch,
  seedSession,
  TEST_ORG,
  TEST_TOOLS,
  toolsPayload,
} from './test-utils';
import type { ToolInfo } from './lib/types';

afterEach(() => {
  cleanup();
  clearSession();
  vi.unstubAllGlobals();
});

function renderToolsPage() {
  return render(
    <AuthProvider>
      <ToolsPage />
    </AuthProvider>,
  );
}

describe('Tools page', () => {
  it('shows tool details and toggles org availability as an admin', async () => {
    seedSession();
    let tools: ToolInfo[] = TEST_TOOLS.map((tool) => ({ ...tool }));
    const { calls } = mockFetch((call) => {
      if (call.url === '/api/v1/me') return jsonResponse(mePayload());
      if (call.method === 'GET' && call.url === '/api/v1/tools') {
        return jsonResponse(toolsPayload(tools));
      }
      if (call.method === 'PATCH' && call.url === '/api/v1/tools/calculator') {
        const enabled = (call.body as { enabled: boolean }).enabled;
        tools = tools.map((tool) =>
          tool.name === 'calculator' ? { ...tool, orgEnabled: enabled } : tool,
        );
        return jsonResponse({ data: tools.find((tool) => tool.name === 'calculator') });
      }
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    renderToolsPage();

    // Details: description, category, inputs, output, badges, config hint.
    expect(await screen.findByRole('heading', { name: 'Tools' })).toBeTruthy();
    expect(await screen.findByText('Evaluate arithmetic expressions safely.')).toBeTruthy();
    expect(screen.getAllByText('utility').length).toBeGreaterThan(0);
    expect(screen.getByText('expression')).toBeTruthy();
    expect(screen.getByText(/string · required — The expression to evaluate/)).toBeTruthy();
    expect(screen.getByText('The numeric result as text.')).toBeTruthy();
    expect(screen.getAllByText('Default for new agents').length).toBe(4);
    expect(screen.getAllByText(/Sensitive — approval required/).length).toBe(2);
    expect(screen.getByText('Not configured on server')).toBeTruthy();
    expect(
      screen.getByText('Set HTTP_TOOL_API_KEY on the server to enable this tool.'),
    ).toBeTruthy();
    expect(screen.getAllByText('Minimum role: admin').length).toBe(2);

    // Toggle calculator off for the organization, then back on.
    const toggle = screen.getByRole('switch', {
      name: 'Disable Calculator for this organization',
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect((toggle as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(
        screen
          .getByRole('switch', { name: 'Enable Calculator for this organization' })
          .getAttribute('aria-checked'),
      ).toBe('false'),
    );
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.url).toBe('/api/v1/tools/calculator');
    expect(patch?.body).toEqual({ enabled: false });

    fireEvent.click(
      screen.getByRole('switch', { name: 'Enable Calculator for this organization' }),
    );
    await waitFor(() =>
      expect(
        screen
          .getByRole('switch', { name: 'Disable Calculator for this organization' })
          .getAttribute('aria-checked'),
      ).toBe('true'),
    );
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2);
  });

  it('disables the switches for a non-admin member, with an explanation', async () => {
    seedSession({
      role: 'member',
      organizations: [{ organization: TEST_ORG, role: 'member' }],
    });
    mockFetch((call) => {
      if (call.url === '/api/v1/me') {
        return jsonResponse({
          data: {
            user: mePayload().data.user,
            organizations: [{ organization: TEST_ORG, role: 'member' }],
          },
        });
      }
      if (call.url === '/api/v1/tools') return jsonResponse(toolsPayload());
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    renderToolsPage();

    expect(
      await screen.findByText(/Only organization owners and admins can enable or disable tools/),
    ).toBeTruthy();
    expect(await screen.findByText('Evaluate arithmetic expressions safely.')).toBeTruthy();
    for (const toggle of screen.getAllByRole('switch')) {
      expect((toggle as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it('shows an honest empty state and recovers from a load error on Retry', async () => {
    seedSession();
    let failFirst = true;
    mockFetch((call) => {
      if (call.url === '/api/v1/me') return jsonResponse(mePayload());
      if (call.url === '/api/v1/tools') {
        if (failFirst) {
          failFirst = false;
          return errorResponse(500, 'INTERNAL', 'Tools service unavailable');
        }
        return jsonResponse(toolsPayload([]));
      }
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    renderToolsPage();

    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Tools service unavailable',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No tools available')).toBeTruthy();
  });

  it('surfaces a toggle failure without changing the switch state', async () => {
    seedSession();
    mockFetch((call) => {
      if (call.url === '/api/v1/me') return jsonResponse(mePayload());
      if (call.method === 'GET' && call.url === '/api/v1/tools') {
        return jsonResponse(toolsPayload());
      }
      if (call.method === 'PATCH') {
        return errorResponse(403, 'FORBIDDEN', 'Only admins can change tool availability');
      }
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    renderToolsPage();
    const toggle = await screen.findByRole('switch', {
      name: 'Disable Calculator for this organization',
    });
    fireEvent.click(toggle);

    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Only admins can change tool availability',
    );
    expect(
      screen
        .getByRole('switch', { name: 'Disable Calculator for this organization' })
        .getAttribute('aria-checked'),
    ).toBe('true');
  });
});
