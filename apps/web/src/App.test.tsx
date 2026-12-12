// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import App from './App';
import {
  authPayload,
  clearSession,
  errorResponse,
  jsonResponse,
  mePayload,
  mockFetch,
  providersPayload,
  seedSession,
} from './test-utils';

afterEach(() => {
  cleanup();
  clearSession();
  vi.unstubAllGlobals();
  document.documentElement.dir = 'ltr';
});

/** Routes for a signed-in console with real (mocked-at-the-network) data. */
function consoleHandler(call: { url: string; method: string }) {
  if (call.url === '/health') return jsonResponse({ status: 'ok' });
  if (call.url === '/api/v1/me') return jsonResponse(mePayload());
  if (call.url.startsWith('/api/v1/agents')) {
    const activeOnly = call.url.includes('status=active');
    return jsonResponse({
      data: {
        items: [],
        pagination: { page: 1, limit: 1, total: activeOnly ? 1 : 2, totalPages: 2 },
      },
    });
  }
  if (call.url === '/api/v1/providers') return jsonResponse(providersPayload());
  if (call.url.startsWith('/api/v1/workflows')) {
    return jsonResponse({ data: { items: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 } } });
  }
  if (call.url.startsWith('/api/v1/knowledge-bases')) {
    return jsonResponse({ data: { items: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 } } });
  }
  if (call.url === '/api/v1/tools') return jsonResponse({ data: { items: [] } });
  if (call.url === '/api/v1/auth/logout') return new Response(null, { status: 204 });
  throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
}

describe('AgentFlow console', () => {
  it('shows sign-in when there is no session and reports invalid credentials honestly', async () => {
    mockFetch((call) => {
      if (call.url === '/api/v1/auth/login') {
        return errorResponse(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }
      throw new Error(`Unexpected fetch ${call.method} ${call.url}`);
    });

    render(<App />);

    expect(screen.getByRole('heading', { name: 'Welcome back' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Invalid email or password',
    );
    // Still on the sign-in screen — no fake session was created.
    expect(screen.getByRole('heading', { name: 'Welcome back' })).toBeTruthy();
  });

  it('validates the create-account form on the client before calling the API', async () => {
    const { calls } = mockFetch((call) => {
      if (call.url === '/api/v1/auth/register') return jsonResponse(authPayload(), 201);
      return consoleHandler(call);
    });

    render(<App />);
    fireEvent.click(screen.getByRole('tab', { name: 'Create account' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

    expect(await screen.findByText('Enter your name.')).toBeTruthy();
    expect(screen.getByText('Enter your organization name.')).toBeTruthy();
    expect(screen.getByText('Enter a valid email address.')).toBeTruthy();
    expect(screen.getByText('Password must be at least 12 characters.')).toBeTruthy();
    expect(calls.filter((c) => c.url.includes('/auth/register'))).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Ada Lovelace' } });
    fireEvent.change(screen.getByLabelText('Organization name'), { target: { value: 'Acme Inc.' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'long-enough-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

    expect(await screen.findByText('Your agents')).toBeTruthy();
    const registerCall = calls.find((c) => c.url === '/api/v1/auth/register');
    expect(registerCall?.body).toEqual({
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      password: 'long-enough-password',
      organizationName: 'Acme Inc.',
    });
  });

  it('signs in and shows real overview counts, honest section statuses and sign-out', async () => {
    const { calls } = mockFetch((call) => {
      if (call.url === '/api/v1/auth/login') return jsonResponse(authPayload());
      return consoleHandler(call);
    });

    render(<App />);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'long-enough-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    // Real counts from the API: 2 agents (1 active), 1 of 3 providers.
    expect(await screen.findByText('Your agents')).toBeTruthy();
    expect(await screen.findByText('2')).toBeTruthy();
    expect(screen.getByText(/1 active/)).toBeTruthy();
    expect(await screen.findByText('1 / 3')).toBeTruthy();
    expect(await screen.findByText('Connected')).toBeTruthy();
    expect(screen.getByText(/Signed in as Ada Lovelace \(owner\) in Acme Inc\./)).toBeTruthy();

    for (const label of ['Overview', 'Agents', 'Workflows', 'Knowledge (RAG)', 'Tools', 'Memory', 'Settings']) {
      expect(screen.getByRole('button', { name: new RegExp(`^${label.replace(/[()]/g, '\\$&')}`) })).toBeTruthy();
    }
    // Phase 5 built Workflows: every section is now Available.
    expect(screen.queryByText('Coming in a later phase')).toBeNull();
    expect(screen.getAllByText('Available').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Welcome back' })).toBeTruthy();
    expect(calls.some((c) => c.url === '/api/v1/auth/logout')).toBe(true);
    expect(window.localStorage.getItem('agentflow.session.v1')).toBeNull();
  });

  it('restores a stored session, revalidates it, and shows Offline when the API is down', async () => {
    seedSession();
    mockFetch((call) => {
      if (call.url === '/health') throw new Error('connection refused');
      return consoleHandler(call);
    });

    render(<App />);

    expect(await screen.findByText('Your agents')).toBeTruthy();
    expect(await screen.findByText('Offline')).toBeTruthy();
  });

  it('navigates to the real Workflows builder (Phase 5)', async () => {
    seedSession();
    mockFetch(consoleHandler);

    render(<App />);
    expect(await screen.findByText('Your agents')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Workflows/ }));
    expect(await screen.findByRole('heading', { name: 'Workflows' })).toBeTruthy();
    expect(await screen.findByText('Workflow builder')).toBeTruthy();
    expect(screen.getByText('No workflows yet. Build your first one.')).toBeTruthy();
  });
});
