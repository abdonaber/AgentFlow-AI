import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { makeDeps, testConfig } from './helpers.js';

function makeApp(overrides: Parameters<typeof makeDeps>[0] = testConfig(), readiness = { mongo: () => true, redis: () => true }) {
  const deps = makeDeps(overrides);
  const app = createApp({ ...deps, readiness });
  return { app, deps };
}
const register = (app: ReturnType<typeof makeApp>['app'], email = 'a@example.com', org = 'Org A') =>
  request(app).post('/api/v1/auth/register').send({ name: 'A', email, password: 'long-enough-123', organizationName: org });

describe('health & readiness', () => {
  it('health is liveness-only; readiness reflects injected checks', async () => {
    const { app } = makeApp(testConfig(), { mongo: () => true, redis: () => false });
    await request(app).get('/health').expect(200, { status: 'ok' });
    const res = await request(app).get('/readiness').expect(503);
    expect(res.body).toMatchObject({ status: 'not_ready', checks: { mongo: true, redis: false } });
  });
  it('production readiness leaks no detail', async () => {
    const prod = testConfig({ NODE_ENV: 'production', MONGODB_URI: 'mongodb://x/y', REDIS_URL: 'redis://x' });
    const { app } = makeApp(prod, { mongo: () => false, redis: () => true });
    const res = await request(app).get('/readiness').expect(503);
    expect(res.body).toEqual({ status: 'not_ready' });
  });
});

describe('auth + organizations flow', () => {
  it('register -> me -> organizations -> members; duplicate email conflicts', async () => {
    const { app } = makeApp();
    const reg = await register(app).expect(201);
    const { tokens, organization, role } = reg.body.data;
    expect(role).toBe('owner');
    await register(app).expect(409);

    const me = await request(app).get('/api/v1/me').set('authorization', `Bearer ${tokens.accessToken}`).expect(200);
    expect(me.body.data.user.email).toBe('a@example.com');
    expect(me.body.data.organizations).toHaveLength(1);

    const members = await request(app)
      .get(`/api/v1/organizations/${organization.id}/members`)
      .set('authorization', `Bearer ${tokens.accessToken}`).expect(200);
    expect(members.body.data.pagination.total).toBe(1);

    await request(app).get('/api/v1/me').expect(401);
    await request(app).post('/api/v1/auth/login')
      .send({ email: 'a@example.com', password: 'wrong-password-123' }).expect(401);
    const login = await request(app).post('/api/v1/auth/login')
      .send({ email: 'a@example.com', password: 'long-enough-123' }).expect(200);
    const refreshed = await request(app).post('/api/v1/auth/refresh')
      .send({ refreshToken: login.body.data.tokens.refreshToken }).expect(200);
    expect(refreshed.body.data.tokens.accessToken).toBeTruthy();
    await request(app).post('/api/v1/auth/logout')
      .send({ refreshToken: refreshed.body.data.tokens.refreshToken }).expect(204);
  });

  it('cross-tenant access is denied and member role cannot rename org', async () => {
    const { app, deps } = makeApp();
    const a = (await register(app).expect(201)).body.data;
    const b = (await register(app, 'b@example.com', 'Org B').expect(201)).body.data;
    // A tries to read B's members (also with forged header) -> 403 NOT_MEMBER
    await request(app).get(`/api/v1/organizations/${b.organization.id}/members`)
      .set('authorization', `Bearer ${a.tokens.accessToken}`)
      .set('x-organization-id', b.organization.id).expect(403);
    // Demote A to member in own org: rename must fail RBAC, listing still works.
    const membership = deps.memberships.rows.find((m) => m.organizationId === a.organization.id)!;
    membership.role = 'member';
    await request(app).patch(`/api/v1/organizations/${a.organization.id}`)
      .set('authorization', `Bearer ${a.tokens.accessToken}`).send({ name: 'Renamed' }).expect(403);
    await request(app).get(`/api/v1/organizations/${a.organization.id}/members`)
      .set('authorization', `Bearer ${a.tokens.accessToken}`).expect(200);
  });

  it('validation errors use the unified envelope', async () => {
    const { app } = makeApp();
    const res = await request(app).post('/api/v1/auth/register')
      .send({ name: 'A', email: 'not-an-email', password: 'short', organizationName: 'O' }).expect(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.requestId).toBeTruthy();
  });
});

describe('providers endpoint', () => {
  it('lists all providers with configured flags/models, never keys', async () => {
    const { app } = makeApp(testConfig({ OPENAI_API_KEY: 'sk-test-secret' }));
    const a = (await register(app).expect(201)).body.data;
    const res = await request(app).get('/api/v1/providers')
      .set('authorization', `Bearer ${a.tokens.accessToken}`)
      .set('x-organization-id', a.organization.id).expect(200);
    const providers = res.body.data.providers;
    expect(providers.map((p: { name: string }) => p.name)).toEqual(['anthropic', 'openai', 'google']);
    const openai = providers.find((p: { name: string }) => p.name === 'openai');
    expect(openai).toMatchObject({ configured: true, defaultModel: 'gpt-4o-mini' });
    expect(openai.models).toContain('gpt-5');
    expect(providers.find((p: { name: string }) => p.name === 'anthropic').configured).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('sk-test-secret');
  });
});

describe('static web serving + SPA fallback', () => {
  it('serves index for browser routes, JSON 404 for /api, keeps health', async () => {
    const dist = mkdtempSync(path.join(tmpdir(), 'agentflow-web-'));
    writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>AgentFlow</title>');
    const { app } = makeApp(testConfig({ WEB_DIST_DIR: dist }));
    const spa = await request(app).get('/dashboard/agents').expect(200);
    expect(spa.text).toContain('AgentFlow');
    const api404 = await request(app).get('/api/v1/does-not-exist').expect(404);
    expect(api404.body.error.code).toBe('NOT_FOUND');
    await request(app).get('/health').expect(200, { status: 'ok' });
    await request(app).get('/missing-asset.js').expect(404);
  });
  it('production mode (as in docker-compose) serves root + SPA, API stays JSON', async () => {
    const dist = mkdtempSync(path.join(tmpdir(), 'agentflow-web-prod-'));
    writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>AgentFlow AI</title>');
    const { app } = makeApp(testConfig({
      NODE_ENV: 'production', MONGODB_URI: 'mongodb://x/y', REDIS_URL: 'redis://x', WEB_DIST_DIR: dist,
    }));
    const root = await request(app).get('/').expect(200);
    expect(root.text).toContain('AgentFlow AI');
    const spa = await request(app).get('/dashboard/agents').expect(200);
    expect(spa.text).toContain('AgentFlow AI');
    const api404 = await request(app).get('/api/v1/does-not-exist').expect(404);
    expect(api404.body.error.code).toBe('NOT_FOUND');
    await request(app).get('/health').expect(200, { status: 'ok' });
    await request(app).get('/readiness').expect(200, { status: 'ready' });
  });
  it('missing web dist does not break the API', async () => {
    const { app } = makeApp(testConfig({ WEB_DIST_DIR: '/nonexistent/agentflow-web-dist' }));
    await request(app).get('/health').expect(200);
    await request(app).get('/some/route').expect(404);
  });
});
