import { ApiError } from './api';
import type { ProviderName } from './types';

export const PROVIDER_LABELS: Record<ProviderName, string> = {
  anthropic: 'Anthropic (Claude)',
  openai: 'OpenAI',
  google: 'Google (Gemini)',
};

export function providerLabel(name: string): string {
  return PROVIDER_LABELS[name as ProviderName] ?? name;
}

/** Human-readable message for any thrown value, preferring the API envelope. */
export function errorMessage(cause: unknown, fallback = 'Something went wrong. Please try again.'): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Render token usage defensively — only numeric fields we recognize. */
export function formatUsage(usage: Record<string, unknown> | null | undefined): string | null {
  if (!usage) return null;
  const pick = (...keys: string[]): number | null => {
    for (const key of keys) {
      const value = usage[key];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
    return null;
  };
  const input = pick('inputTokens', 'promptTokens', 'input_tokens', 'prompt_tokens');
  const output = pick('outputTokens', 'completionTokens', 'output_tokens', 'completion_tokens');
  const total = pick('totalTokens', 'total_tokens');
  const parts: string[] = [];
  if (input !== null) parts.push(`${input.toLocaleString()} in`);
  if (output !== null) parts.push(`${output.toLocaleString()} out`);
  if (parts.length === 0 && total !== null) parts.push(`${total.toLocaleString()} tokens`);
  return parts.length > 0 ? parts.join(' · ') : null;
}
