import { describe, expect, it } from 'vitest';
import { KNOWN_SHIPPED_PLACEHOLDER_SECRETS, loadConfig } from '../config.js';

// Hex-shaped values like init-env generates (32 random bytes, hex).
const JWT = '9f2c7a41b8e05d36c1f4a2970be83d5a6c2f19084d7b3e5a0c9f62184bd735e0';
const REFRESH = '3d8b1f6a05c94e72a1b8d306f5c2974e0a6b9d183f42c75e90a1b6d3f508c2947';
const TRIGGER_KEY = 'c47a09e2f5b1836d0a9c4e71f2b8059d3a6c1e84f0972b5d0a3c6e91f48b2d705';
const PREVIOUS_1 = '71e0b4c9a2f68d135c0a9e47b2d6f80193a5c7e0b4d29618f03a7c5e9b1d4f602';
const PREVIOUS_2 = 'a05d93f1c6b8472e09d5a3f71c8b2046e9d1a5f307c4928b6e0d3a7f15c9b284e';
const prodBase = {
  NODE_ENV: 'production',
  MONGODB_URI: 'mongodb://localhost:27017/agentflow',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: JWT, JWT_REFRESH_SECRET: REFRESH,
};
describe('loadConfig', () => {
  it('fails early in production without JWT secrets', () => {
    expect(() => loadConfig({ ...prodBase, JWT_SECRET: undefined })).toThrow(/JWT_SECRET is required in production/);
    expect(() => loadConfig({ ...prodBase, JWT_REFRESH_SECRET: undefined })).toThrow(/JWT_REFRESH_SECRET is required in production/);
  });
  it('fails on short secrets and missing prod infra URIs', () => {
    expect(() => loadConfig({ ...prodBase, JWT_SECRET: 'short' })).toThrow(/at least 32/);
    expect(() => loadConfig({ ...prodBase, MONGODB_URI: undefined })).toThrow(/MONGODB_URI/);
    expect(() => loadConfig({ ...prodBase, REDIS_URL: undefined })).toThrow(/REDIS_URL/);
    expect(() => loadConfig({ ...prodBase, JWT_REFRESH_SECRET: JWT })).toThrow(/must be different/);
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
    expect(config.warnings.join(' ')).toMatch(/ephemeral/);
  });
  it('rejects invalid port', () => {
    expect(() => loadConfig({ PORT: 'not-a-port' })).toThrow();
  });
});

describe('production secret hardening (PR1)', () => {
  it('rejects every shipped placeholder in every environment and role', () => {
    expect(KNOWN_SHIPPED_PLACEHOLDER_SECRETS.length).toBeGreaterThanOrEqual(6);
    for (const placeholder of KNOWN_SHIPPED_PLACEHOLDER_SECRETS) {
      for (const nodeEnv of ['production', 'development', 'test']) {
        const base = { ...prodBase, NODE_ENV: nodeEnv };
        expect(() => loadConfig({ ...base, JWT_SECRET: placeholder })).toThrow(/known placeholder/);
        expect(() => loadConfig({ ...base, JWT_REFRESH_SECRET: placeholder })).toThrow(/known placeholder/);
        expect(() => loadConfig({ ...base, TRIGGER_SECRET_ENCRYPTION_KEY: placeholder })).toThrow(/known placeholder/);
        expect(() => loadConfig({ ...base, TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: placeholder })).toThrow(/known placeholder/);
      }
    }
  });

  it('rejects placeholder patterns and low entropy in production, accepts them in test', () => {
    const weak = [
      'a'.repeat(40),
      'ab'.repeat(20),
      'abcd1234'.repeat(5),
      'change-me-this-is-a-long-enough-value-1234',
      'dev-only-secret-that-is-long-enough-123456',
      'abcdefghijklmnopqrstuvwxyz0123456789',
      'qwertyuiopasdfghjklzxcvbnm1234567890',
      '01234567890123456789012345678901',
    ];
    for (const value of weak) {
      expect(() => loadConfig({ ...prodBase, JWT_SECRET: value })).toThrow(/low-entropy|placeholder/);
      expect(() => loadConfig({ ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: value })).toThrow(/low-entropy|placeholder/);
      expect(() => loadConfig({ ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: value })).toThrow(/low-entropy|placeholder/);
      expect(loadConfig({ NODE_ENV: 'test', JWT_SECRET: value }).jwtSecret).toBe(value);
    }
    expect(loadConfig({ ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY })
      .triggers.secretEncryptionKey).toBe(TRIGGER_KEY);
  });

  it('enforces pairwise distinctness of JWT/refresh/trigger keys in production only', () => {
    expect(() => loadConfig({ ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: JWT })).toThrow(/must be different/);
    expect(() => loadConfig({ ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: REFRESH })).toThrow(/must be different/);
    expect(() => loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
      TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: TRIGGER_KEY,
    })).toThrow(/must be different/);
    expect(() => loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
      TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: JWT,
    })).toThrow(/must be different/);
    const config = loadConfig({
      NODE_ENV: 'test', JWT_SECRET: JWT, JWT_REFRESH_SECRET: REFRESH,
      TRIGGER_SECRET_ENCRYPTION_KEY: JWT,
    });
    expect(config.triggers.secretKeyMaterials).toEqual([JWT]);
  });

  it('parses TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS and composes the keyring', () => {
    const config = loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
      TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: `${PREVIOUS_1}, ${PREVIOUS_2}`,
      TRIGGER_SECRET_KEY_ROTATION_STAGE: 'promote', TRIGGER_SECRET_KEY_ROTATION_FLEET_READY: 'true',
    });
    expect(config.triggers.previousSecretEncryptionKeys).toEqual([PREVIOUS_1, PREVIOUS_2]);
    expect(config.triggers.secretKeyMaterials).toEqual([TRIGGER_KEY, PREVIOUS_1, PREVIOUS_2, JWT]);

    // PREVIOUS without a dedicated current/promotion gate is refused:
    // one-step promotion must not bypass decrypt-only distribution.
    expect(() => loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: PREVIOUS_1,
    })).toThrow(/distribute the new key as NEXT first/);

    expect(() => loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: 'short',
    })).toThrow(/at least 32/);
    expect(() => loadConfig({
      ...prodBase,
      TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: `${PREVIOUS_1},${PREVIOUS_1}`,
    })).toThrow(/duplicates/);
    expect(() => loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: `${PREVIOUS_1},,${PREVIOUS_2}`,
    })).toThrow(/empty entries/);
  });

  it('cipher writes default to v1 (rolling-deploy safe); v2 is explicit opt-in', () => {
    expect(loadConfig({ ...prodBase }).triggers.cipherWriteVersion).toBe('v1');
    expect(loadConfig({
      ...prodBase, TRIGGER_SECRET_CIPHER_WRITE_VERSION: 'v2',
    }).triggers.cipherWriteVersion).toBe('v2');
    expect(() => loadConfig({
      ...prodBase, TRIGGER_SECRET_CIPHER_WRITE_VERSION: 'v3',
    })).toThrow();
  });

  it('percent-encodes raw Mongo/Redis passwords into URI userinfo', () => {
    const config = loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
      MONGODB_URI: 'mongodb://agentflow@mongo:27017/agentflow?authSource=agentflow&replicaSet=rs0',
      MONGO_APP_PASSWORD: 'p@ss:w/rd#1',
      REDIS_URL: 'redis://redis:6379',
      REDIS_PASSWORD: 'r@d:is',
    });
    expect(new URL(config.mongoUri).password).toBe('p%40ss%3Aw%2Frd%231');
    expect(decodeURIComponent(new URL(config.mongoUri).password)).toBe('p@ss:w/rd#1');
    expect(new URL(config.redisUrl).password).toBe('r%40d%3Ais');
    expect(config.warnings.join(' ')).not.toMatch(/without credentials/);
  });

  it('encodes the complete password component exactly once (% $ @ : / together)', () => {
    for (const password of ['%40', '$', 'p@ss', 'a:b', 'a/b', '%40$@:/x#y?z']) {
      const config = loadConfig({
        ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
        MONGODB_URI: 'mongodb://agentflow@mongo:27017/agentflow?authSource=agentflow',
        MONGO_APP_PASSWORD: password,
        REDIS_URL: 'redis://redis:6379',
        REDIS_PASSWORD: password,
      });
      expect(decodeURIComponent(new URL(config.mongoUri).password)).toBe(password);
      expect(decodeURIComponent(new URL(config.redisUrl).password)).toBe(password);
      expect(new URL(config.mongoUri).password).not.toContain('$');
      expect(new URL(config.redisUrl).password).not.toContain('$');
    }
    // Already-encoded embedded credentials are left untouched (no
    // double-encoding) when no separate raw password is supplied.
    const embedded = loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
      MONGODB_URI: 'mongodb://agentflow:p%2540%24@mongo:27017/agentflow',
      REDIS_URL: 'redis://:p%2540%24@redis:6379',
    });
    expect(embedded.mongoUri).toContain('p%2540%24');
    expect(decodeURIComponent(new URL(embedded.mongoUri).password)).toBe('p%40$');
  });

  it('preserves Mongo/Redis passwords literally, including leading/trailing spaces', () => {
    // Regression (Codex P2): optionalString trimmed raw passwords while
    // Compose passed the original to MongoDB/Redis, so the API
    // authenticated with a different credential and could not connect.
    for (const password of [
      '  p@ss:w/rd  ', ' leading', 'trailing ', 'inner space $ $$ @ : /',
      '  $ $$ @ : /  ', '   ',
    ]) {
      const config = loadConfig({
        ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
        MONGODB_URI: 'mongodb://agentflow@mongo:27017/agentflow?authSource=agentflow',
        MONGO_APP_PASSWORD: password,
        REDIS_URL: 'redis://redis:6379',
        REDIS_PASSWORD: password,
      });
      expect(decodeURIComponent(new URL(config.mongoUri).password)).toBe(password);
      expect(decodeURIComponent(new URL(config.redisUrl).password)).toBe(password);
      // Spaces are encoded, never dropped or left raw in the URI.
      expect(new URL(config.mongoUri).password).not.toContain(' ');
    }
    // Absent/empty means no password; whitespace-only above is a real
    // one and was NOT converted to absent.
    const absent = loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
      MONGODB_URI: 'mongodb://agentflow@mongo:27017/agentflow',
      MONGO_APP_PASSWORD: '',
      REDIS_URL: 'redis://redis:6379',
      REDIS_PASSWORD: undefined,
    });
    expect(absent.mongoUri).not.toContain(':@');
    expect(new URL(absent.redisUrl).password).toBe('');
  });

  it('gates trigger key rotation: distribute NEXT decrypt-only, promote only fleet-ready', () => {
    const distribute = loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
      TRIGGER_SECRET_ENCRYPTION_KEY_NEXT: PREVIOUS_1,
      TRIGGER_SECRET_KEY_ROTATION_STAGE: 'distribute',
    });
    // Current still encrypts (first); NEXT is decrypt-only in keyring.
    expect(distribute.triggers.secretKeyMaterials[0]).toBe(TRIGGER_KEY);
    expect(distribute.triggers.secretKeyMaterials).toContain(PREVIOUS_1);
    expect(distribute.triggers.keyRotationStage).toBe('distribute');
    expect(() => loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
      TRIGGER_SECRET_ENCRYPTION_KEY_NEXT: PREVIOUS_1,
    })).toThrow(/STAGE=distribute/);
    expect(() => loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: PREVIOUS_1,
      TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: TRIGGER_KEY,
      TRIGGER_SECRET_KEY_ROTATION_STAGE: 'promote',
    })).toThrow(/FLEET_READY=true only after every replica/);
    const promote = loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: PREVIOUS_1,
      TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: TRIGGER_KEY,
      TRIGGER_SECRET_KEY_ROTATION_STAGE: 'promote',
      TRIGGER_SECRET_KEY_ROTATION_FLEET_READY: 'true',
    });
    expect(promote.triggers.secretKeyMaterials[0]).toBe(PREVIOUS_1);
    expect(promote.triggers.secretKeyMaterials).toContain(TRIGGER_KEY);
  });

  it('retains JWT_SECRET_PREVIOUS decrypt-only in the keyring, never as current', () => {
    const OLD_JWT = PREVIOUS_2;
    const config = loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
      JWT_SECRET_PREVIOUS: OLD_JWT,
    });
    // Current encrypting material is the dedicated key; current and
    // previous JWT values are legacy decrypt-only entries after it.
    expect(config.triggers.secretKeyMaterials).toEqual([TRIGGER_KEY, JWT, OLD_JWT]);
    expect(config.triggers.secretKeyring.map((e) => e.role))
      .toEqual(['current', 'jwt-legacy', 'jwt-previous-legacy']);
    // Also without a dedicated key: new JWT encrypts, old only decrypts.
    const noDedicated = loadConfig({ ...prodBase, JWT_SECRET_PREVIOUS: OLD_JWT });
    expect(noDedicated.triggers.secretKeyMaterials).toEqual([JWT, OLD_JWT]);
    expect(noDedicated.triggers.secretKeyring.map((e) => e.role))
      .toEqual(['current', 'jwt-previous-legacy']);
    // Same validation as every other secret; distinct in production.
    expect(() => loadConfig({ ...prodBase, JWT_SECRET_PREVIOUS: 'short' }))
      .toThrow(/at least 32/);
    expect(() => loadConfig({
      ...prodBase, JWT_SECRET_PREVIOUS: KNOWN_SHIPPED_PLACEHOLDER_SECRETS[0],
    })).toThrow(/known placeholder/);
    expect(() => loadConfig({ ...prodBase, JWT_SECRET_PREVIOUS: JWT }))
      .toThrow(/must be different/);
  });

  it('warns instead of rejecting when the dedicated trigger key is absent in production', () => {
    const config = loadConfig({ ...prodBase });
    expect(config.triggers.secretKeyMaterials).toEqual([JWT]);
    expect(config.warnings.join(' ')).toMatch(/TRIGGER_SECRET_ENCRYPTION_KEY is not set in production/);
    const withKey = loadConfig({ ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY });
    expect(withKey.warnings).toEqual([]);
  });

  it('warns on credential-less or non-TLS non-localhost URIs without rejecting them', () => {
    const config = loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
      MONGODB_URI: 'mongodb://mongo:27017/agentflow?replicaSet=rs0',
      REDIS_URL: 'redis://redis:6379',
    });
    expect(config.warnings.join(' ')).toMatch(/MONGODB_URI .*without credentials/);
    expect(config.warnings.join(' ')).toMatch(/MONGODB_URI .*without TLS/);
    expect(config.warnings.join(' ')).toMatch(/REDIS_URL .*without credentials/);
    expect(config.warnings.join(' ')).toMatch(/REDIS_URL .*without TLS/);
    expect(config.warnings.join(' ')).not.toContain('mongo:27017');

    const authed = loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
      MONGODB_URI: 'mongodb://app:secretpw@db.internal:27017/agentflow',
      REDIS_URL: 'redis://:secretpw@cache.internal:6379',
    });
    expect(authed.warnings).toHaveLength(2);
    expect(authed.warnings.join(' ')).toMatch(/without TLS/);
    expect(authed.warnings.join(' ')).not.toContain('secretpw');

    const managed = loadConfig({
      ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY,
      MONGODB_URI: 'mongodb+srv://app:secretpw@cluster.example.net/agentflow',
      REDIS_URL: 'rediss://:secretpw@cache.example.net:6379',
    });
    expect(managed.warnings).toEqual([]);
    const local = loadConfig({ ...prodBase, TRIGGER_SECRET_ENCRYPTION_KEY: TRIGGER_KEY });
    expect(local.warnings).toEqual([]);
  });

  it('rejects CORS wildcard in production, tolerates it in test', () => {
    expect(() => loadConfig({ ...prodBase, CORS_ALLOWED_ORIGINS: '*' })).toThrow(/CORS/);
    expect(() => loadConfig({
      ...prodBase, CORS_ALLOWED_ORIGINS: 'https://app.example.com,*',
    })).toThrow(/CORS/);
    expect(loadConfig({ NODE_ENV: 'test', CORS_ALLOWED_ORIGINS: '*' })
      .corsAllowedOrigins).toEqual(['*']);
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
