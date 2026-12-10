// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import App from './App';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.documentElement.dir = 'ltr';
});

describe('AgentFlow shell', () => {
  it('renders the platform identity, all sections and honest statuses, and reports Offline when the API does not answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('connection refused'))),
    );

    render(<App />);

    expect(screen.getAllByText('AgentFlow AI').length).toBeGreaterThan(0);
    for (const label of [
      'Overview',
      'Agents',
      'Workflows',
      'Knowledge (RAG)',
      'Tools',
      'Memory',
      'Settings',
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
    }
    // Sections not built yet must say so instead of showing fake data.
    expect(screen.getAllByText('Coming in next phase').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Not configured yet').length).toBeGreaterThan(0);

    // Real health check: a rejected fetch must surface as Offline.
    expect(await screen.findByText('Offline')).toBeTruthy();
  });

  it('reports Connected on a successful /health response and navigates to a section empty state', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ status: 'ok' }),
        } as Response),
      ),
    );

    render(<App />);

    expect(await screen.findByText('Connected')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Agents' }));
    expect(screen.getByRole('heading', { name: 'Agents' })).toBeTruthy();
    expect(screen.getByText('What will be here')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Not available yet' })).toBeTruthy();
  });
});
