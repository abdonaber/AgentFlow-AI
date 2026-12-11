import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';

const prodBase = {
  NODE_ENV: 'production', MONGODB_URI: 'mongodb://mongo:27017/agentflow', REDIS_URL: 'redis://redis:6379',
  JWT_SECRET: 'a'.repeat(40), JWT_REFRESH_SECRET: 'b'.repeat(40),
};
describe('loadConfig', () => {
  it('fails early in production without JWT secrets', () => {
    expect(() => loadConfig({ ...prodBase, JWT_SECRET: undefined })).toThrow(/JWT_SECRET is required in production/);
    expect(() => loadConfig({ ...prodBase, JWT_REFRESH_SECRET: undefined })).toThrow(/JWT_REFRESH_SECRET/);
  });
  it('fails on short secrets and missing prod infra URIs', () => {
    expect(() => loadConfig({ ...prodBase, JWT_SECRET: 'short' })).toThrow(/at least 32/);
    expect(() => loadConfig({ ...prodBase, MONGODB_URI: undefined })).toThrow(/MONGODB_URI/);
    expect(() => loadConfig({ ...prodBase, REDIS_URL: undefined })).toThrow(/REDIS_URL/);
    expect(() => loadConfig({ ...prodBase, JWT_REFRESH_SECRET: prodBase.JWT_SECRET })).toThrow(/must be different/);
  });
  it('defaults PORT to 4000 and parses CORS + providers', () => {
    const config = loadConfig({ ...prodBase, CORS_ALLOWED_ORIGINS: 'https://app.example.com, https://admin.example.com', OPENAI_API_KEY: 'sk-x' });
    expect(config.port).toBe(4000);
    expect(config.corsAllowedOrigins).toEqual(['https://app.example.com', 'https://admin.example.com']);
    expect(config.llm.openai?.apiKey).toBe('sk-x');
    expect(config.llm.anthropic?.apiKey).toBeUndefined();
    expect(config.ephemeralSecrets).toBe(false);
  });
  it('generates ephemeral secrets only outside production', () => {
    const config = loadConfig({ NODE_ENV: 'development' });
    expect(config.ephemeralSecrets).toBe(true);
    expect(config.jwtSecret.length).toBeGreaterThanOrEqual(32);
    expect(config.jwtSecret).not.toBe(config.jwtRefreshSecret);
  });
  it('rejects invalid port', () => {
    expect(() => loadConfig({ PORT: 'not-a-port' })).toThrow();
  });
});

describe('LLM config (Phase 2)', () => {
  it('defaults LLM_TIMEOUT_MS and parses overrides within bounds', () => {
    expect(loadConfig({ ...prodBase }).llmTimeoutMs).toBe(60000);
    expect(loadConfig({ ...prodBase, LLM_TIMEOUT_MS: '5000' }).llmTimeoutMs).toBe(5000);
    expect(() => loadConfig({ ...prodBase, LLM_TIMEOUT_MS: '10' })).toThrow();
    expect(() => loadConfig({ ...prodBase, LLM_TIMEOUT_MS: '9999999' })).toThrow();
  });
  it('rejects unsupported model overrides at boot', () => {
    expect(() => loadConfig({ ...prodBase, OPENAI_MODEL: 'gpt-9000' })).toThrow(/OPENAI_MODEL/);
    expect(loadConfig({ ...prodBase, OPENAI_MODEL: 'gpt-5' }).llm.openai?.model).toBe('gpt-5');
  });
});
