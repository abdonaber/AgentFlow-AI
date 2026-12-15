import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@agentflow/shared';
import { createApp } from '../app.js';
import { CronError, nextCronOccurrence, parseCron } from '../triggers/cron.js';
import type { TriggerService } from '../triggers/service.js';
import {
  makeDeps, makeFakeEmbedder, makeFakeProviderFactory, testConfig,
} from './helpers.js';

/**
 * Phase 6 tests. The LLM provider is a TEST ONLY fake; repositories are
 * in-memory mirrors of the Mongo semantics (atomic claims, unique
 * idempotency). These prove scheduling/webhook/event/queue logic and
 * isolation — not a live Mongo/Redis/provider integration.
 */
function makeApp(overrides: Record<string, string | undefined> = {}) {
  const deps = makeDeps(testConfig({ TRIGGER_RETRY_BASE_MS: '100', ...overrides }));
  const fake = makeFakeProviderFactory();
  const app = createApp({
    ...deps,
    readiness: { mongo: () => true, redis: () => true },
    providerFactory: fake.factory,
    embedder: makeFakeEmbedder(),
    sseHeartbeatMs: 50,
  });
  const triggers = app.locals.triggerService as TriggerService;
  return { app, deps, fake, triggers };
}
type App = ReturnType<typeof makeApp>['app'];
type Headers = Record<string, string>;

async function registerUser(app: App, email: string, org: string) {
  const res = await request(app).post('/api/v1/auth/register')
    .send({ name: 'User', email, password: 'long-enough-123', organizationName: org }).expect(201);
  const { tokens, organization, user } = res.body.data;
  return {
    tokens, organization, user,
    headers: { authorization: `Bearer ${tokens.accessToken}`, 'x-organization-id': organization.id } as Headers,
  };
}
const step = (id: string, type: string, config: Record<string, unknown> = {}) =>
  ({ id, type, name: id, config });
const edge = (from: string, to: string, label?: string) =>
  ({ id: `${from}-${to}-${label ?? 'x'}`, from, to, label });

function calcDefinition(): WorkflowDefinition {
  return {
    steps: [
      step('start', 'start'),
      step('calc', 'tool', { toolName: 'calculator', toolArgs: { expression: '6*7' } }),
      step('end', 'end'),
    ] as WorkflowDefinition['steps'],
    edges: [edge('start', 'calc'), edge('calc', 'end')],
  };
}
function approvalDefinition(): WorkflowDefinition {
  return {
    steps: [
      step('start', 'start'),
      step('approve', 'human_approval', { approvalMessage: 'Proceed?' }),
      step('calc', 'tool', { toolName: 'calculator', toolArgs: { expression: '2+2' } }),
      step('end', 'end'),
    ] as WorkflowDefinition['steps'],
    edges: [edge('start', 'approve'), edge('approve', 'calc'), edge('calc', 'end')],
  };
}
async function createWorkflow(app: App, headers: Headers, definition = calcDefinition()) {
  const res = await request(app).post('/api/v1/workflows').set(headers)
    .send({ name: 'Flow', description: '', definition }).expect(201);
  return res.body.data;
}
async function waitExecution(app: App, headers: Headers, executionId: string) {
  for (let i = 0; i < 100; i += 1) {
    const res = await request(app).get(`/api/v1/workflow-executions/${executionId}`)
      .set(headers).expect(200);
    if (['completed', 'failed', 'cancelled', 'waiting_approval'].includes(res.body.data.status)) {
      return res.body.data;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('execution did not settle');
}

/* ------------------------------------------------------------------ cron */
describe('cron parsing and time zones', () => {
  const next = (expr: string, tz: string, after: string) =>
    nextCronOccurrence(parseCron(expr), tz, new Date(after)).toISOString();

  it('computes daily/weekly/monthly occurrences in the given zone', () => {
    expect(next('0 9 * * *', 'Asia/Dubai', '2026-12-12T00:00:00Z'))
      .toBe('2026-12-12T05:00:00.000Z');
    expect(next('0 9 * * MON-FRI', 'Europe/London', '2026-12-12T10:00:00Z'))
      .toBe('2026-12-14T09:00:00.000Z');
    expect(next('30 8 1 * *', 'UTC', '2026-12-12T00:00:00Z'))
      .toBe('2027-01-01T08:30:00.000Z');
    expect(next('*/15 * * * *', 'UTC', '2026-01-01T00:07:30Z'))
      .toBe('2026-01-01T00:15:00.000Z');
    expect(next('0 0 29 2 *', 'UTC', '2026-01-01T00:00:00Z'))
      .toBe('2028-02-29T00:00:00.000Z');
  });

  it('handles DST: gap times are skipped, fold times fire once (first)', () => {
    // 2026-03-08 02:30 does not exist in New York (spring forward).
    expect(next('30 2 * * *', 'America/New_York', '2026-03-07T12:00:00Z'))
      .toBe('2026-03-09T06:30:00.000Z');
    // 2026-11-01 01:30 happens twice; first occurrence (EDT) wins.
    expect(next('30 1 * * *', 'America/New_York', '2026-10-31T12:00:00Z'))
      .toBe('2026-11-01T05:30:00.000Z');
    // After the first fold occurrence, the next is the following day —
    // never the repeated wall time.
    expect(next('30 1 * * *', 'America/New_York', '2026-11-01T05:30:00Z'))
      .toBe('2026-11-02T06:30:00.000Z');
    // Positive-offset fold: 2026-04-05 02:30 in Sydney happens at
    // 15:30Z (AEDT +11) and again 16:30Z (AEST +10); first wins.
    expect(next('30 2 * * *', 'Australia/Sydney', '2026-04-04T00:00:00Z'))
      .toBe('2026-04-04T15:30:00.000Z');
    // Positive-offset gap: 2026-10-04 02:30 does not exist in Sydney
    // (spring forward +10 -> +11); next day 02:30 AEDT = 15:30Z.
    expect(next('30 2 * * *', 'Australia/Sydney', '2026-10-03T00:00:00Z'))
      .toBe('2026-10-04T15:30:00.000Z');
  });

  it('rejects invalid expressions and zones', () => {
    expect(() => parseCron('61 * * * *')).toThrow(CronError);
    expect(() => parseCron('* * * *')).toThrow(CronError);
    expect(() => parseCron('0 9 * FOO *')).toThrow(CronError);
    expect(() => nextCronOccurrence(parseCron('0 9 * * *'), 'Not/AZone', new Date()))
      .toThrow(CronError);
  });
});

/* -------------------------------------------------------------- schedule */
describe('schedule triggers', () => {
  it('creates, computes next run, fires once per occurrence across concurrent ticks, and survives a restart', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'sched@example.com', 'Sched Org');
    const workflow = await createWorkflow(app, user.headers);
    const res = await request(app).post('/api/v1/triggers').set(user.headers)
      .send({
        workflowId: workflow.id, name: 'Daily', type: 'schedule',
        cronExpression: '0 9 * * *', timeZone: 'Asia/Dubai', input: 'daily run',
      }).expect(201);
    const trigger = res.body.data.trigger;
    expect(trigger.nextRunAt).toBeTruthy();
    expect(new Date(trigger.nextRunAt).getUTCHours()).toBe(5);

    // Force due, then race two ticks (two instances): one job, one run.
    const record = deps.workflowTriggers.rows.get(trigger.id)!;
    record.nextRunAt = new Date(Date.now() - 1000);
    await Promise.all([triggers.tick(), triggers.tick()]);
    const jobs = [...deps.triggerJobs.rows.values()];
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.status).toBe('succeeded');
    expect(jobs[0]!.executionId).toBeTruthy();
    const execution = await waitExecution(app, user.headers, jobs[0]!.executionId!);
    expect(execution.status).toBe('completed');
    expect(execution.input).toBe('daily run');

    // Restart simulation: a fresh service over the same durable stores
    // sees the advanced nextRunAt and does not re-fire the occurrence.
    const { TriggerService } = await import('../triggers/service.js');
    const restarted = new TriggerService({
      triggers: deps.workflowTriggers, jobs: deps.triggerJobs, events: deps.triggerEvents,
      workflows: deps.workflows, executions: deps.workflowExecutions,
      workflowService: (app.locals as { workflowService?: never }).workflowService as never
        ?? (triggers as unknown as { deps: { workflowService: never } }).deps.workflowService,
      secretKeyMaterials: ['test'], concurrency: 5, retryBaseMs: 100,
    });
    const result = await restarted.tick();
    expect(result.schedulesFired).toBe(0);
    expect([...deps.triggerJobs.rows.values()]).toHaveLength(1);
    expect(record.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(record.lastStatus).toBe('succeeded');
  });

  it('rejects invalid cron/zone and disabled schedules do not fire', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'bad@example.com', 'Bad Org');
    const workflow = await createWorkflow(app, user.headers);
    await request(app).post('/api/v1/triggers').set(user.headers)
      .send({
        workflowId: workflow.id, name: 'Bad', type: 'schedule',
        cronExpression: '99 9 * * *', timeZone: 'UTC',
      }).expect(422);
    await request(app).post('/api/v1/triggers').set(user.headers)
      .send({
        workflowId: workflow.id, name: 'Bad zone', type: 'schedule',
        cronExpression: '0 9 * * *', timeZone: 'Mars/Olympus',
      }).expect(422);
    const res = await request(app).post('/api/v1/triggers').set(user.headers)
      .send({
        workflowId: workflow.id, name: 'Off', type: 'schedule', enabled: false,
        cronExpression: '0 9 * * *', timeZone: 'UTC',
      }).expect(201);
    expect(res.body.data.trigger.nextRunAt).toBeUndefined();
    const record = deps.workflowTriggers.rows.get(res.body.data.trigger.id)!;
    record.nextRunAt = new Date(Date.now() - 1000);
    await triggers.tick();
    expect([...deps.triggerJobs.rows.values()]).toHaveLength(0);
  });
});

/* --------------------------------------------------------------- webhook */
describe('webhook triggers', () => {
  it('authenticates by HMAC, dedupes replays, never exposes the secret again, and rotation revokes old credentials', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'hook@example.com', 'Hook Org');
    const workflow = await createWorkflow(app, user.headers);
    const res = await request(app).post('/api/v1/triggers').set(user.headers)
      .send({ workflowId: workflow.id, name: 'Hook', type: 'webhook' }).expect(201);
    const { trigger, webhook } = res.body.data;
    expect(webhook.secret).toMatch(/^whsec_/);
    expect(webhook.webhookPath).toMatch(/^\/api\/v1\/webhooks\//);
    // Secret is encrypted at rest, not stored in plaintext.
    const stored = deps.workflowTriggers.rows.get(trigger.id)!;
    expect(stored.webhookSecretCipher).not.toContain(webhook.secret);
    // Later reads never include secret or token hash.
    const listed = await request(app).get('/api/v1/triggers').set(user.headers).expect(200);
    expect(JSON.stringify(listed.body)).not.toContain(webhook.secret);
    expect(JSON.stringify(listed.body)).not.toContain('webhookSecretCipher');

    const payload = JSON.stringify({ input: 'from webhook' });
    const sign = (secret: string, body: string) =>
      `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    // Bad signature and unknown token are rejected.
    await request(app).post(webhook.webhookPath)
      .set('content-type', 'application/json')
      .set('x-agentflow-signature', sign('wrong', payload))
      .send(payload).expect(401);
    await request(app).post('/api/v1/webhooks/unknown-token')
      .set('content-type', 'application/json')
      .set('x-agentflow-signature', sign(webhook.secret, payload))
      .send(payload).expect(404);
    // Valid delivery accepted; exact replay deduped by idempotency.
    const first = await request(app).post(webhook.webhookPath)
      .set('content-type', 'application/json')
      .set('x-agentflow-signature', sign(webhook.secret, payload))
      .set('x-idempotency-key', 'delivery-1')
      .send(payload).expect(202);
    expect(first.body.data.accepted).toBe(true);
    const replay = await request(app).post(webhook.webhookPath)
      .set('content-type', 'application/json')
      .set('x-agentflow-signature', sign(webhook.secret, payload))
      .set('x-idempotency-key', 'delivery-1')
      .send(payload).expect(200);
    expect(replay.body.data.duplicate).toBe(true);
    expect(replay.body.data.jobId).toBe(first.body.data.jobId);

    await triggers.tick();
    const jobs = [...deps.triggerJobs.rows.values()];
    expect(jobs).toHaveLength(1);
    const execution = await waitExecution(app, user.headers, jobs[0]!.executionId!);
    expect(execution.status).toBe('completed');
    expect(execution.input).toBe('from webhook');

    // Rotation: old path/secret die immediately.
    const rotated = await request(app)
      .post(`/api/v1/triggers/${trigger.id}/rotate-webhook-secret`)
      .set(user.headers).send({}).expect(200);
    expect(rotated.body.data.secret).not.toBe(webhook.secret);
    await request(app).post(webhook.webhookPath)
      .set('content-type', 'application/json')
      .set('x-agentflow-signature', sign(webhook.secret, payload))
      .send(payload).expect(404);
  });
});

/* ---------------------------------------------------------------- events */
describe('event triggers and dispatcher', () => {
  it('dispatches external events to matching triggers only, with idempotency and an event log', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'evt@example.com', 'Evt Org');
    const workflow = await createWorkflow(app, user.headers);
    await request(app).post('/api/v1/triggers').set(user.headers)
      .send({
        workflowId: workflow.id, name: 'On signup', type: 'event',
        eventType: 'user.signed_up',
      }).expect(201);
    const res = await request(app).post('/api/v1/events').set(user.headers)
      .send({ type: 'user.signed_up', payload: { input: 'welcome' }, idempotencyKey: 'evt-key-1' })
      .expect(202);
    expect(res.body.data.status).toBe('processed');
    expect(res.body.data.jobIds).toHaveLength(1);
    // Replay with same key: same event, no second job.
    const replay = await request(app).post('/api/v1/events').set(user.headers)
      .send({ type: 'user.signed_up', payload: { input: 'welcome' }, idempotencyKey: 'evt-key-1' })
      .expect(202);
    expect(replay.body.data.id).toBe(res.body.data.id);
    expect([...deps.triggerJobs.rows.values()]).toHaveLength(1);
    // Unmatched event is logged honestly; workflow.* cannot be forged.
    const unmatched = await request(app).post('/api/v1/events').set(user.headers)
      .send({ type: 'nothing.matches', payload: {} }).expect(202);
    expect(unmatched.body.data.status).toBe('no_matching_triggers');
    await request(app).post('/api/v1/events').set(user.headers)
      .send({ type: 'workflow.completed', payload: {} }).expect(403);

    await triggers.tick();
    const job = [...deps.triggerJobs.rows.values()][0]!;
    const execution = await waitExecution(app, user.headers, job.executionId!);
    expect(execution.status).toBe('completed');
    expect(execution.input).toBe('welcome');
    const log = await request(app).get('/api/v1/events').set(user.headers).expect(200);
    expect(log.body.data.items.length).toBeGreaterThanOrEqual(2);
  });

  it('workflow.completed internal event fires a chained workflow without loops', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'chain@example.com', 'Chain Org');
    const first = await createWorkflow(app, user.headers);
    const second = await createWorkflow(app, user.headers);
    await request(app).post('/api/v1/triggers').set(user.headers)
      .send({
        workflowId: second.id, name: 'After first', type: 'event',
        eventType: 'workflow.completed', sourceWorkflowId: first.id,
        concurrencyPolicy: 'allow',
      }).expect(201);
    const run = await request(app).post(`/api/v1/workflows/${first.id}/run`)
      .set(user.headers).send({ input: 'go' }).expect(202);
    await waitExecution(app, user.headers, run.body.data.id);
    // Dispatcher callback is async; wait for the chained job to appear.
    for (let i = 0; i < 50 && deps.triggerJobs.rows.size === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(deps.triggerJobs.rows.size).toBe(1);
    await triggers.tick();
    const job = [...deps.triggerJobs.rows.values()][0]!;
    expect(job.workflowId).toBe(second.id);
    const chained = await waitExecution(app, user.headers, job.executionId!);
    expect(chained.status).toBe('completed');
    // Second workflow completing must not re-trigger itself.
    await new Promise((r) => setTimeout(r, 150));
    expect(deps.triggerJobs.rows.size).toBe(1);
  });

  it('a workflow with an unfiltered completion trigger does not loop on itself', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'selfloop@example.com', 'Loop Org');
    const workflow = await createWorkflow(app, user.headers);
    // Legacy unfiltered trigger seeded directly (new API requires source).
    await deps.workflowTriggers.create({
      organizationId: user.organization.id, workflowId: workflow.id,
      ownerId: user.user.id, name: 'Self', type: 'event', enabled: true,
      input: '', concurrencyPolicy: 'skip_if_running', maxAttempts: 3,
      eventType: 'workflow.completed',
    });
    const run = await request(app).post(`/api/v1/workflows/${workflow.id}/run`)
      .set(user.headers).send({ input: 'go' }).expect(202);
    await waitExecution(app, user.headers, run.body.data.id);
    await new Promise((r) => setTimeout(r, 200));
    await triggers.tick();
    expect(deps.triggerJobs.rows.size).toBe(0);
  });

  it('a workflow with an unfiltered failure trigger does not loop on itself', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'failloop@example.com', 'Fail Org');
    const failing: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('calc', 'tool', { toolName: 'calculator', toolArgs: { expression: '6/0' } }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [edge('start', 'calc'), edge('calc', 'end')],
    };
    const workflow = await createWorkflow(app, user.headers, failing);
    await deps.workflowTriggers.create({
      organizationId: user.organization.id, workflowId: workflow.id,
      ownerId: user.user.id, name: 'SelfFail', type: 'event', enabled: true,
      input: '', concurrencyPolicy: 'skip_if_running', maxAttempts: 3,
      eventType: 'workflow.failed',
    });
    const run = await request(app).post(`/api/v1/workflows/${workflow.id}/run`)
      .set(user.headers).send({ input: 'go' }).expect(202);
    const execution = await waitExecution(app, user.headers, run.body.data.id);
    expect(execution.status).toBe('failed');
    await new Promise((r) => setTimeout(r, 200));
    await triggers.tick();
    expect(deps.triggerJobs.rows.size).toBe(0);
  });

  it('cancelling a job a worker just claimed conflicts instead of false success', async () => {
    const { app, deps } = makeApp();
    const user = await registerUser(app, 'cancelrace@example.com', 'Cancel Org');
    const workflow = await createWorkflow(app, user.headers);
    const res = await request(app).post('/api/v1/triggers').set(user.headers)
      .send({ workflowId: workflow.id, name: 'Manual', type: 'manual' }).expect(201);
    const fired = await request(app)
      .post(`/api/v1/triggers/${res.body.data.trigger.id}/fire`)
      .set(user.headers).send({}).expect(202);
    const jobId = fired.body.data.id;
    // Worker claims it before the cancel lands.
    const claimed = await deps.triggerJobs.claimNextDue(
      new Date(Date.now() + 60_000), new Date(Date.now() + 120_000));
    expect(claimed?.id).toBe(jobId);
    await request(app).post(`/api/v1/trigger-jobs/${jobId}/cancel`)
      .set(user.headers).send({}).expect(409);
    expect(deps.triggerJobs.rows.get(jobId)!.status).toBe('running');
  });
});

/* ------------------------------------------- reliability: retry / DLQ */
describe('job reliability', () => {
  it('retries dispatch failures with backoff, dead-letters, and manual retry recovers', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'retry@example.com', 'Retry Org');
    const workflow = await createWorkflow(app, user.headers);
    const res = await request(app).post('/api/v1/triggers').set(user.headers)
      .send({ workflowId: workflow.id, name: 'Manual', type: 'manual', maxAttempts: 2 })
      .expect(201);
    const triggerId = res.body.data.trigger.id;
    // Break dispatch: delete the workflow definition validity by removing
    // the workflow record (startRun then fails before creating a run).
    const saved = deps.workflows.rows.get(workflow.id)!;
    deps.workflows.rows.delete(workflow.id);
    const fired = await request(app).post(`/api/v1/triggers/${triggerId}/fire`)
      .set(user.headers).send({ input: 'x', idempotencyKey: 'fire-key-1' }).expect(202);
    const jobId = fired.body.data.id;
    await triggers.tick();
    let job = deps.triggerJobs.rows.get(jobId)!;
    expect(job.status).toBe('queued'); // retry scheduled with backoff
    expect(job.attempts).toBe(1);
    expect(job.runAt.getTime()).toBeGreaterThan(Date.now());
    job.runAt = new Date(Date.now() - 1000);
    await triggers.tick();
    job = deps.triggerJobs.rows.get(jobId)!;
    expect(job.status).toBe('dead_letter');
    expect(job.attempts).toBe(2);
    expect(job.lastError).toBeTruthy();
    // Restore and manually retry from dead-letter.
    deps.workflows.rows.set(workflow.id, saved);
    await request(app).post(`/api/v1/trigger-jobs/${jobId}/retry`)
      .set(user.headers).send({}).expect(202);
    await triggers.tick();
    job = deps.triggerJobs.rows.get(jobId)!;
    expect(job.status).toBe('succeeded');
    const execution = await waitExecution(app, user.headers, job.executionId!);
    expect(execution.status).toBe('completed');
  });

  it('skip_if_running policy skips overlapping firings; expired leases are reclaimed', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'skip@example.com', 'Skip Org');
    const workflow = await createWorkflow(app, user.headers, approvalDefinition());
    const res = await request(app).post('/api/v1/triggers').set(user.headers)
      .send({ workflowId: workflow.id, name: 'Manual', type: 'manual' }).expect(201);
    const triggerId = res.body.data.trigger.id;
    await request(app).post(`/api/v1/triggers/${triggerId}/fire`)
      .set(user.headers).send({}).expect(202);
    await triggers.tick();
    const firstJob = [...deps.triggerJobs.rows.values()][0]!;
    const waiting = await waitExecution(app, user.headers, firstJob.executionId!);
    expect(waiting.status).toBe('waiting_approval');
    // Second firing while the first waits for approval: skipped, and the
    // approval gate is untouched (no bypass, no duplicate run).
    await request(app).post(`/api/v1/triggers/${triggerId}/fire`)
      .set(user.headers).send({}).expect(202);
    await triggers.tick();
    const jobs = [...deps.triggerJobs.rows.values()];
    expect(jobs).toHaveLength(2);
    expect(jobs[1]!.status).toBe('skipped');
    expect([...deps.workflowExecutions.rows.values()]).toHaveLength(1);
    // Approve: checkpoint resume completes the automatically-started run.
    await request(app).post(`/api/v1/workflow-executions/${waiting.id}/approval`)
      .set(user.headers).send({ approvalId: waiting.pendingApproval.id, decision: 'approve' }).expect(202);
    const done = await waitExecution(app, user.headers, waiting.id);
    expect(done.status).toBe('completed');

    // Expired lease (worker died mid-dispatch) is reclaimed next tick.
    const { job: stuck } = await deps.triggerJobs.createIdempotent({
      organizationId: user.organization.id, triggerId, workflowId: workflow.id,
      ownerId: user.user.id, status: 'running', source: 'manual', input: 'reclaim',
      attempts: 1, maxAttempts: 3, runAt: new Date(Date.now() - 60_000),
      leaseUntil: new Date(Date.now() - 1000), idempotencyKey: 'stuck-1',
    });
    await triggers.tick();
    expect(deps.triggerJobs.rows.get(stuck.id)!.status).toBe('succeeded');
  });
});

/* ------------------------------------------------------- tenant isolation */
describe('trigger tenant isolation and RBAC', () => {
  it('other organizations cannot read, modify, fire or retry triggers/jobs; members cannot modify others\' triggers', async () => {
    const { app } = makeApp();
    const alice = await registerUser(app, 'alice@example.com', 'Alice Org');
    const bob = await registerUser(app, 'bob@example.com', 'Bob Org');
    const workflow = await createWorkflow(app, alice.headers);
    const res = await request(app).post('/api/v1/triggers').set(alice.headers)
      .send({ workflowId: workflow.id, name: 'Hook', type: 'webhook' }).expect(201);
    const triggerId = res.body.data.trigger.id;
    await request(app).get(`/api/v1/triggers/${triggerId}`).set(bob.headers).expect(404);
    await request(app).patch(`/api/v1/triggers/${triggerId}`).set(bob.headers)
      .send({ enabled: false }).expect(404);
    await request(app).post(`/api/v1/triggers/${triggerId}/fire`).set(bob.headers)
      .send({}).expect(404);
    await request(app).delete(`/api/v1/triggers/${triggerId}`).set(bob.headers).expect(404);
    const bobList = await request(app).get('/api/v1/triggers').set(bob.headers).expect(200);
    expect(bobList.body.data.items).toHaveLength(0);
    // Bob cannot attach a trigger to Alice's workflow.
    await request(app).post('/api/v1/triggers').set(bob.headers)
      .send({ workflowId: workflow.id, name: 'Steal', type: 'manual' }).expect(404);
    // Events dispatched in Bob's org never match Alice's triggers.
    const evt = await request(app).post('/api/v1/events').set(bob.headers)
      .send({ type: 'user.signed_up', payload: {} }).expect(202);
    expect(evt.body.data.status).toBe('no_matching_triggers');
  });
});

/* --------------------------------------- Codex review regressions (PR #7) */
describe('trigger concurrency, fan-out recovery and deletion regressions', () => {
  it('skip_if_running is atomic across a concurrent batch: one starts, the rest skip', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'batch@example.com', 'Batch Org');
    // Approval workflow: the started execution stays active, so every
    // later job must skip whether it loses the reservation or observes
    // the active execution after the winner releases it.
    const workflow = await createWorkflow(app, user.headers, approvalDefinition());
    const res = await request(app).post('/api/v1/triggers').set(user.headers)
      .send({ workflowId: workflow.id, name: 'Manual', type: 'manual' }).expect(201);
    const triggerId = res.body.data.trigger.id;
    for (let i = 0; i < 5; i += 1) {
      await request(app).post(`/api/v1/triggers/${triggerId}/fire`)
        .set(user.headers).send({ idempotencyKey: `batch-key-${i}` }).expect(202);
    }
    // One tick claims the whole batch (concurrency 5) and processes the
    // jobs concurrently — the exact interleaving that used to let all
    // of them observe zero active executions and all start.
    await triggers.tick();
    const jobs = [...deps.triggerJobs.rows.values()];
    expect(jobs.filter((j) => j.status === 'succeeded')).toHaveLength(1);
    expect(jobs.filter((j) => j.status === 'skipped')).toHaveLength(4);
    expect([...deps.workflowExecutions.rows.values()]).toHaveLength(1);
    // Reservation was released after dispatch, not leaked.
    expect(deps.workflows.reservations.size).toBe(0);
  });

  it('run reservation: one holder, token-checked release, expired lease reclaim, missing workflow', async () => {
    const { app, deps } = makeApp();
    const user = await registerUser(app, 'lock@example.com', 'Lock Org');
    const workflow = await createWorkflow(app, user.headers);
    const org = user.organization.id;
    const now = new Date();
    const lease = new Date(now.getTime() + 60_000);
    await expect(deps.workflows.tryAcquireRunReservation(org, workflow.id, 'a', now, lease))
      .resolves.toBe('acquired');
    await expect(deps.workflows.tryAcquireRunReservation(org, workflow.id, 'b', now, lease))
      .resolves.toBe('held');
    // Wrong token cannot release someone else's reservation.
    await expect(deps.workflows.releaseRunReservation(org, workflow.id, 'b'))
      .resolves.toBe(false);
    await expect(deps.workflows.tryAcquireRunReservation(org, workflow.id, 'b', now, lease))
      .resolves.toBe('held');
    // After the lease expires (holder died) another worker reclaims it.
    const later = new Date(now.getTime() + 61_000);
    await expect(deps.workflows.tryAcquireRunReservation(
      org, workflow.id, 'b', later, new Date(later.getTime() + 60_000)))
      .resolves.toBe('acquired');
    // The stale holder's release no longer clears the new reservation.
    await expect(deps.workflows.releaseRunReservation(org, workflow.id, 'a'))
      .resolves.toBe(false);
    await expect(deps.workflows.releaseRunReservation(org, workflow.id, 'b'))
      .resolves.toBe(true);
    await expect(deps.workflows.tryAcquireRunReservation(org, 'missing-id', 'a', now, lease))
      .resolves.toBe('missing');
    // Cross-organization acquisition never touches the workflow.
    await expect(deps.workflows.tryAcquireRunReservation('other-org', workflow.id, 'a', now, lease))
      .resolves.toBe('missing');
  });

  it('event fan-out failure is resumable by idempotent retry without duplicating jobs', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'fanout@example.com', 'Fanout Org');
    const first = await createWorkflow(app, user.headers);
    const second = await createWorkflow(app, user.headers);
    for (const workflow of [first, second]) {
      await request(app).post('/api/v1/triggers').set(user.headers)
        .send({
          workflowId: workflow.id, name: 'On signup', type: 'event',
          eventType: 'user.signed_up', concurrencyPolicy: 'allow',
        }).expect(201);
    }
    // Fail the second enqueue of the first fan-out (simulated crash /
    // transient store failure after the first job was inserted).
    const original = deps.triggerJobs.createIdempotent.bind(deps.triggerJobs);
    let calls = 0;
    deps.triggerJobs.createIdempotent = async (input) => {
      calls += 1;
      if (calls === 2) throw new Error('store unavailable');
      return original(input);
    };
    const failed = await triggers.dispatchEvent(user.organization.id, {
      type: 'user.signed_up', payload: { input: 'welcome' },
      idempotencyKey: 'fanout-key-1',
    });
    expect(failed.status).toBe('failed');
    expect(failed.matchedTriggerIds).toHaveLength(2);
    expect(failed.jobIds).toHaveLength(1);
    expect([...deps.triggerJobs.rows.values()]).toHaveLength(1);
    // Retry with the same key resumes the fan-out: the remaining job is
    // inserted, the existing one is not duplicated.
    deps.triggerJobs.createIdempotent = original;
    const resumed = await triggers.dispatchEvent(user.organization.id, {
      type: 'user.signed_up', payload: { input: 'welcome' },
      idempotencyKey: 'fanout-key-1',
    });
    expect(resumed.id).toBe(failed.id);
    expect(resumed.status).toBe('processed');
    expect(resumed.jobIds).toHaveLength(2);
    expect(new Set(resumed.jobIds).size).toBe(2);
    expect([...deps.triggerJobs.rows.values()]).toHaveLength(2);
    // A further replay of the finished event is a pure no-op.
    const replay = await triggers.dispatchEvent(user.organization.id, {
      type: 'user.signed_up', payload: { input: 'welcome' },
      idempotencyKey: 'fanout-key-1',
    });
    expect(replay.status).toBe('processed');
    expect([...deps.triggerJobs.rows.values()]).toHaveLength(2);
    await triggers.tick();
    expect([...deps.triggerJobs.rows.values()]
      .every((j) => j.status === 'succeeded')).toBe(true);
  });

  it('a pending event left by a crash (expired fan-out lease) resumes on retry', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'crash@example.com', 'Crash Org');
    const workflow = await createWorkflow(app, user.headers);
    const res = await request(app).post('/api/v1/triggers').set(user.headers)
      .send({
        workflowId: workflow.id, name: 'On signup', type: 'event',
        eventType: 'user.signed_up', concurrencyPolicy: 'allow',
      }).expect(201);
    // Durable state a crashed process would leave: event recorded,
    // matched set persisted, fan-out claim held by the dead process.
    const { event } = await deps.triggerEvents.createIdempotent({
      organizationId: user.organization.id, type: 'user.signed_up',
      payload: { input: 'welcome' }, status: 'pending',
      matchedTriggerIds: [res.body.data.trigger.id], jobIds: [],
      idempotencyKey: 'event:system:crash-key-1', actorId: 'system',
      fanoutToken: 'dead-process',
      fanoutLeaseUntil: new Date(Date.now() - 1000),
    });
    const resumed = await triggers.dispatchEvent(user.organization.id, {
      type: 'user.signed_up', payload: { input: 'welcome' },
      idempotencyKey: 'crash-key-1',
    });
    expect(resumed.id).toBe(event.id);
    expect(resumed.status).toBe('processed');
    expect(resumed.jobIds).toHaveLength(1);
    expect([...deps.triggerJobs.rows.values()]).toHaveLength(1);
  });

  it('deleting a workflow removes more than 100 triggers and all their jobs', async () => {
    const { app, deps, triggers } = makeApp();
    const user = await registerUser(app, 'many@example.com', 'Many Org');
    const workflow = await createWorkflow(app, user.headers);
    const other = await createWorkflow(app, user.headers);
    const org = user.organization.id;
    for (let i = 0; i < 105; i += 1) {
      const trigger = await deps.workflowTriggers.create({
        organizationId: org, workflowId: workflow.id, ownerId: user.user.id,
        name: `Sched ${i}`, type: 'schedule', enabled: true, input: '',
        concurrencyPolicy: 'skip_if_running', maxAttempts: 3,
        cronExpression: '0 9 * * *', timeZone: 'UTC',
        nextRunAt: new Date(Date.now() - 1000),
      });
      await deps.triggerJobs.createIdempotent({
        organizationId: org, triggerId: trigger.id, workflowId: workflow.id,
        ownerId: user.user.id, status: 'queued', source: 'schedule', input: '',
        attempts: 0, maxAttempts: 3, runAt: new Date(),
        idempotencyKey: `many-${i}`,
      });
    }
    const survivor = await deps.workflowTriggers.create({
      organizationId: org, workflowId: other.id, ownerId: user.user.id,
      name: 'Survivor', type: 'manual', enabled: true, input: '',
      concurrencyPolicy: 'allow', maxAttempts: 3,
    });
    await triggers.deleteByWorkflow(org, workflow.id);
    expect([...deps.workflowTriggers.rows.values()]
      .filter((t) => t.workflowId === workflow.id)).toHaveLength(0);
    expect([...deps.triggerJobs.rows.values()]
      .filter((j) => j.workflowId === workflow.id)).toHaveLength(0);
    expect(deps.workflowTriggers.rows.get(survivor.id)).toBeTruthy();
    // No leftover schedule can enqueue work for the deleted workflow.
    await triggers.tick();
    expect([...deps.triggerJobs.rows.values()]).toHaveLength(0);
  });
});

/* ------------------------------------------- webhook secret keyring (PR1) */
describe('webhook secret keyring, v2 ciphers and lazy re-wrap', () => {
  const OLD_KEY = 'old-trigger-key-material-0123456789abcdef';
  const NEW_KEY = 'new-trigger-key-material-0123456789abcdef';
  const keyIdOf = (material: string) => createHash('sha256')
    .update(`agentflow-trigger-key-id:${material}`).digest('hex').slice(0, 16);
  const sign = (secret: string, body: string) =>
    `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  /** Fixture built with the pre-keyring algorithm: v1.iv.tag.data,
   *  key = SHA256("agentflow-trigger-secrets:" + material). */
  function v1Cipher(secret: string, material: string): string {
    const key = createHash('sha256')
      .update(`agentflow-trigger-secrets:${material}`).digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'),
      data.toString('base64url')].join('.');
  }
  type Deps = ReturnType<typeof makeApp>['deps'];
  /** A fresh app (new keyring config) over the same durable stores. */
  function restartApp(deps: Deps, overrides: Record<string, string | undefined>) {
    const app = createApp({
      ...deps,
      config: testConfig({ TRIGGER_RETRY_BASE_MS: '100', TRIGGER_SECRET_CIPHER_WRITE_VERSION: 'v2', ...overrides }),
      readiness: { mongo: () => true, redis: () => true },
      providerFactory: makeFakeProviderFactory().factory,
      embedder: makeFakeEmbedder(),
      sseHeartbeatMs: 50,
    });
    return { app, triggers: app.locals.triggerService as TriggerService };
  }
  async function createWebhook(app: App, headers: Headers) {
    const workflow = await createWorkflow(app, headers);
    const res = await request(app).post('/api/v1/triggers').set(headers)
      .send({ workflowId: workflow.id, name: 'Hook', type: 'webhook' }).expect(201);
    return res.body.data as {
      trigger: { id: string };
      webhook: { secret: string; webhookPath: string };
    };
  }
  const deliver = (app: App, path: string, secret: string, key: string) => {
    const payload = JSON.stringify({ input: 'keyring delivery' });
    return request(app).post(path)
      .set('content-type', 'application/json')
      .set('x-agentflow-signature', sign(secret, payload))
      .set('x-idempotency-key', key)
      .send(payload);
  };

  it('encrypts new secrets as v2 with the current keyId', async () => {
    const { app, deps, triggers } = makeApp({ TRIGGER_SECRET_CIPHER_WRITE_VERSION: 'v2', TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY });
    const user = await registerUser(app, 'v2@example.com', 'V2 Org');
    const { trigger, webhook } = await createWebhook(app, user.headers);
    const stored = deps.workflowTriggers.rows.get(trigger.id)!;
    expect(stored.webhookSecretCipher).toMatch(
      new RegExp(`^v2\\.${keyIdOf(NEW_KEY)}\\.[^.]+\\.[^.]+\\.[^.]+$`));
    const status = await triggers.webhookSecretCipherStatus();
    expect(status).toMatchObject({
      currentKeyId: keyIdOf(NEW_KEY), total: 1, notCurrent: 0, needsRewrap: 0,
      undecryptable: 0, unknownFormat: 0, byFormat: { v1: 0, v2: 1, unknown: 0 },
      readyToRemovePreviousKeys: true, migrationComplete: true,
      writeVersion: 'v2', keyRotationStage: 'stable', nextKeyId: undefined,
    });
    expect(status.byKeyId).toEqual({ [keyIdOf(NEW_KEY)]: 1 });
    // Aggregates only: no key material or cipher data in the output.
    expect(JSON.stringify(status)).not.toContain(NEW_KEY);
    expect(JSON.stringify(status)).not.toContain(stored.webhookSecretCipher);
    await deliver(app, webhook.webhookPath, webhook.secret, 'v2-1').expect(202);
  });

  it('decrypts a v1 fixture via a previous key, re-wraps to v2, then survives removing the previous key', async () => {
    const { app, deps, triggers } = makeApp({ TRIGGER_SECRET_CIPHER_WRITE_VERSION: 'v2',
      TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY,
      TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: OLD_KEY,
      TRIGGER_SECRET_KEY_ROTATION_STAGE: 'promote', TRIGGER_SECRET_KEY_ROTATION_FLEET_READY: 'true',
    });
    const user = await registerUser(app, 'v1@example.com', 'V1 Org');
    const { trigger, webhook } = await createWebhook(app, user.headers);
    const stored = deps.workflowTriggers.rows.get(trigger.id)!;
    stored.webhookSecretCipher = v1Cipher(webhook.secret, OLD_KEY);
    expect((await triggers.webhookSecretCipherStatus()).notCurrent).toBe(1);
    expect((await triggers.webhookSecretCipherStatus()).readyToRemovePreviousKeys).toBe(false);

    await deliver(app, webhook.webhookPath, webhook.secret, 'v1-1').expect(202);
    expect(stored.webhookSecretCipher).toMatch(new RegExp(`^v2\\.${keyIdOf(NEW_KEY)}\\.`));
    expect((await triggers.webhookSecretCipherStatus()).notCurrent).toBe(0);

    // Previous key removed only now that the count is zero.
    const restarted = restartApp(deps, { TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY });
    await deliver(restarted.app, webhook.webhookPath, webhook.secret, 'v1-2').expect(202);
  });

  it('rotation current->previous keeps receiving and re-wraps v2 old-key ciphers', async () => {
    const first = makeApp({ TRIGGER_SECRET_CIPHER_WRITE_VERSION: 'v2', TRIGGER_SECRET_ENCRYPTION_KEY: OLD_KEY });
    const user = await registerUser(first.app, 'rot@example.com', 'Rot Org');
    const { trigger, webhook } = await createWebhook(first.app, user.headers);
    const stored = first.deps.workflowTriggers.rows.get(trigger.id)!;
    expect(stored.webhookSecretCipher).toContain(`v2.${keyIdOf(OLD_KEY)}.`);

    const rotated = restartApp(first.deps, {
      TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY,
      TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: OLD_KEY,
      TRIGGER_SECRET_KEY_ROTATION_STAGE: 'promote', TRIGGER_SECRET_KEY_ROTATION_FLEET_READY: 'true',
    });
    await deliver(rotated.app, webhook.webhookPath, webhook.secret, 'rot-1').expect(202);
    expect(stored.webhookSecretCipher).toContain(`v2.${keyIdOf(NEW_KEY)}.`);
  });

  it('adding a dedicated key keeps JWT-derived legacy ciphers decryptable, then re-wraps', async () => {
    // No dedicated key: current material is the JWT secret.
    const first = makeApp();
    const user = await registerUser(first.app, 'legacy@example.com', 'Legacy Org');
    const { trigger, webhook } = await createWebhook(first.app, user.headers);
    const stored = first.deps.workflowTriggers.rows.get(trigger.id)!;
    // Simulate a pre-keyring cipher under the JWT-derived material.
    stored.webhookSecretCipher = v1Cipher(webhook.secret, first.deps.config.jwtSecret);

    const migrated = restartApp(first.deps, { TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY });
    await deliver(migrated.app, webhook.webhookPath, webhook.secret, 'legacy-1').expect(202);
    expect(stored.webhookSecretCipher).toContain(`v2.${keyIdOf(NEW_KEY)}.`);
  });

  it('CAS re-wrap never clobbers a concurrent rotation, and re-wrap failure never fails delivery', async () => {
    const { app, deps } = makeApp({ TRIGGER_SECRET_CIPHER_WRITE_VERSION: 'v2',
      TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY,
      TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: OLD_KEY,
      TRIGGER_SECRET_KEY_ROTATION_STAGE: 'promote', TRIGGER_SECRET_KEY_ROTATION_FLEET_READY: 'true',
    });
    const user = await registerUser(app, 'cas@example.com', 'CAS Org');
    const { trigger, webhook } = await createWebhook(app, user.headers);
    const stored = deps.workflowTriggers.rows.get(trigger.id)!;
    stored.webhookSecretCipher = v1Cipher(webhook.secret, OLD_KEY);

    const repo = deps.workflowTriggers;
    const original = repo.replaceWebhookSecretCipher.bind(repo);
    const rotatedCipher = v1Cipher('whsec_rotated-elsewhere', NEW_KEY);
    repo.replaceWebhookSecretCipher = async (org, id, expected, next) => {
      // A rotation lands between decrypt and re-wrap.
      stored.webhookSecretCipher = rotatedCipher;
      return original(org, id, expected, next);
    };
    await deliver(app, webhook.webhookPath, webhook.secret, 'cas-1').expect(202);
    expect(stored.webhookSecretCipher).toBe(rotatedCipher);

    // Re-wrap store failure: delivery still succeeds, cipher untouched.
    stored.webhookSecretCipher = v1Cipher(webhook.secret, OLD_KEY);
    const before = stored.webhookSecretCipher;
    repo.replaceWebhookSecretCipher = async () => { throw new Error('store down'); };
    await deliver(app, webhook.webhookPath, webhook.secret, 'cas-2').expect(202);
    expect(stored.webhookSecretCipher).toBe(before);
  });

  it('a wholly wrong keyring answers 404, indistinguishable from an unknown token', async () => {
    const first = makeApp({ TRIGGER_SECRET_CIPHER_WRITE_VERSION: 'v2', TRIGGER_SECRET_ENCRYPTION_KEY: OLD_KEY });
    const user = await registerUser(first.app, 'wrong@example.com', 'Wrong Org');
    const { trigger, webhook } = await createWebhook(first.app, user.headers);
    const stored = first.deps.workflowTriggers.rows.get(trigger.id)!;

    const wrong = restartApp(first.deps, { TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY });
    await deliver(wrong.app, webhook.webhookPath, webhook.secret, 'wrong-1').expect(404);

    stored.webhookSecretCipher = v1Cipher(webhook.secret, OLD_KEY);
    await deliver(wrong.app, webhook.webhookPath, webhook.secret, 'wrong-2').expect(404);
  });

  it('rolling key rotation has no unreadable window: distribute decrypts promoted writes', async () => {
    // Replica A still encrypts with OLD while NEW is decrypt-only NEXT.
    const distributing = makeApp({ TRIGGER_SECRET_CIPHER_WRITE_VERSION: 'v2',
      TRIGGER_SECRET_ENCRYPTION_KEY: OLD_KEY,
      TRIGGER_SECRET_ENCRYPTION_KEY_NEXT: NEW_KEY,
      TRIGGER_SECRET_KEY_ROTATION_STAGE: 'distribute',
    });
    const user = await registerUser(distributing.app, 'dist@example.com', 'Dist Org');
    const { trigger, webhook } = await createWebhook(distributing.app, user.headers);
    const stored = distributing.deps.workflowTriggers.rows.get(trigger.id)!;
    expect(stored.webhookSecretCipher).toContain(`v2.${keyIdOf(OLD_KEY)}.`);

    // Replica B promotes only after fleet-ready attestation; it decrypts
    // OLD writes (PREVIOUS retained) and re-wraps to NEW on delivery.
    const promoted = restartApp(distributing.deps, {
      TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY,
      TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: OLD_KEY,
      TRIGGER_SECRET_KEY_ROTATION_STAGE: 'promote',
      TRIGGER_SECRET_KEY_ROTATION_FLEET_READY: 'true',
    });
    await deliver(promoted.app, webhook.webhookPath, webhook.secret, 'dist-1').expect(202);
    expect(stored.webhookSecretCipher).toContain(`v2.${keyIdOf(NEW_KEY)}.`);

    // The not-yet-promoted replica reads the NEW cipher via NEXT, and
    // its delivery does not downgrade the cipher back to OLD.
    await deliver(distributing.app, webhook.webhookPath, webhook.secret, 'dist-2').expect(202);
    expect(stored.webhookSecretCipher).toContain(`v2.${keyIdOf(NEW_KEY)}.`);
    expect((await promoted.triggers.webhookSecretCipherStatus()).notCurrent).toBe(0);
  });

  it('default writes stay v1 for rolling deploy, then v2 opt-in re-wraps', async () => {
    // No write-version flag: a pre-keyring replica must still decrypt.
    const { app, deps, triggers } = makeApp({ TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY });
    const user = await registerUser(app, 'roll@example.com', 'Roll Org');
    const { trigger, webhook } = await createWebhook(app, user.headers);
    const stored = deps.workflowTriggers.rows.get(trigger.id)!;
    expect(stored.webhookSecretCipher).toMatch(/^v1\.[^.]+\.[^.]+\.[^.]+$/);
    expect((await triggers.webhookSecretCipherStatus()).writeVersion).toBe('v1');
    await deliver(app, webhook.webhookPath, webhook.secret, 'roll-1').expect(202);
    // Still v1-on-current-key: no churn re-wrap in v1-write mode.
    expect(stored.webhookSecretCipher).toMatch(/^v1\./);
    // Rollout complete: operator enables v2 writes; next delivery upgrades.
    const upgraded = restartApp(deps, { TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY });
    await deliver(upgraded.app, webhook.webhookPath, webhook.secret, 'roll-2').expect(202);
    expect(stored.webhookSecretCipher).toContain(`v2.${keyIdOf(NEW_KEY)}.`);
  });
  it('JWT rotation with JWT_SECRET_PREVIOUS retained keeps old webhooks decryptable until re-wrap', async () => {
    // Pre-dedicated-key era: ciphers derive from the then-current JWT.
    const first = makeApp();
    const oldJwt = first.deps.config.jwtSecret;
    const user = await registerUser(first.app, 'jwtrot@example.com', 'JwtRot Org');
    const { trigger, webhook } = await createWebhook(first.app, user.headers);
    const stored = first.deps.workflowTriggers.rows.get(trigger.id)!;
    stored.webhookSecretCipher = v1Cipher(webhook.secret, oldJwt);

    // JWT rotated AND dedicated key added in the same deploy; the old
    // JWT value is retained decrypt-only. Without retention this
    // delivery answered 404 (Codex P2).
    const rotated = restartApp(first.deps, {
      JWT_SECRET: 'rotated-jwt-secret-0123456789abcdef0123456789',
      JWT_SECRET_PREVIOUS: oldJwt,
      TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY,
    });
    const before = await rotated.triggers.webhookSecretCipherStatus();
    expect(before.notCurrent).toBe(1);
    expect(before.readyToRemovePreviousKeys).toBe(false);
    expect(before.byFormat).toEqual({ v1: 1, v2: 0, unknown: 0 });
    expect(before.byKeyId).toEqual({ [keyIdOf(oldJwt)]: 1 });
    expect(before.keyring.map((k) => k.role)).toContain('jwt-previous-legacy');

    // Concurrent deliveries on two replicas that both retain the old
    // JWT: both succeed, CAS leaves exactly the re-wrapped cipher.
    const replicaB = restartApp(first.deps, {
      JWT_SECRET: 'rotated-jwt-secret-0123456789abcdef0123456789',
      JWT_SECRET_PREVIOUS: oldJwt,
      TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY,
    });
    const [r1, r2] = await Promise.all([
      deliver(rotated.app, webhook.webhookPath, webhook.secret, 'jwtrot-1'),
      deliver(replicaB.app, webhook.webhookPath, webhook.secret, 'jwtrot-2'),
    ]);
    expect([r1.status, r2.status]).toEqual([202, 202]);
    expect(stored.webhookSecretCipher).toContain(`v2.${keyIdOf(NEW_KEY)}.`);

    const after = await rotated.triggers.webhookSecretCipherStatus();
    expect(after.notCurrent).toBe(0);
    expect(after.readyToRemovePreviousKeys).toBe(true);
    expect(after.migrationComplete).toBe(true);

    // New secrets encrypt with the dedicated key, never the old JWT.
    const rotatedUser = await registerUser(rotated.app, 'jwtrot2@example.com', 'JwtRot2 Org');
    const fresh = await createWebhook(rotated.app, rotatedUser.headers);
    const freshStored = first.deps.workflowTriggers.rows.get(fresh.trigger.id)!;
    expect(freshStored.webhookSecretCipher).toContain(`v2.${keyIdOf(NEW_KEY)}.`);

    // Only now may JWT_SECRET_PREVIOUS be dropped; rollback to the
    // retained-previous config also still decrypts.
    const dropped = restartApp(first.deps, {
      JWT_SECRET: 'rotated-jwt-secret-0123456789abcdef0123456789',
      TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY,
    });
    await deliver(dropped.app, webhook.webhookPath, webhook.secret, 'jwtrot-3').expect(202);
    await deliver(rotated.app, webhook.webhookPath, webhook.secret, 'jwtrot-4').expect(202);
  });

  it('cipher status blocks key removal on undecryptable or unknown rows, aggregates only', async () => {
    const { app, deps, triggers } = makeApp({
      TRIGGER_SECRET_CIPHER_WRITE_VERSION: 'v2', TRIGGER_SECRET_ENCRYPTION_KEY: NEW_KEY,
    });
    const user = await registerUser(app, 'status@example.com', 'Status Org');
    const { trigger } = await createWebhook(app, user.headers);
    const stored = deps.workflowTriggers.rows.get(trigger.id)!;
    const good = stored.webhookSecretCipher!;
    // Rows the current keyring cannot decrypt: v1 under a lost key,
    // v2 under an unknown keyId, and an unknown format.
    const rows = deps.workflowTriggers.rows;
    const clone = (id: string, cipher: string) => rows.set(id, {
      ...stored, id, webhookSecretCipher: cipher,
    });
    clone('lost-v1', v1Cipher('whsec_lost', OLD_KEY));
    clone('unknown-v2', `v2.${keyIdOf(OLD_KEY)}.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA.AAAA`);
    clone('unknown-format', 'v9.not-a-real-cipher');

    const status = await triggers.webhookSecretCipherStatus();
    expect(status.total).toBe(4);
    expect(status.byFormat).toEqual({ v1: 1, v2: 2, unknown: 1 });
    expect(status.undecryptable).toBe(3);
    expect(status.unknownFormat).toBe(1);
    expect(status.notCurrent).toBe(3);
    expect(status.readyToRemovePreviousKeys).toBe(false);
    expect(status.migrationComplete).toBe(false);
    expect(status.byKeyId[keyIdOf(NEW_KEY)]).toBe(1);
    expect(status.byKeyId[keyIdOf(OLD_KEY)]).toBe(1);
    const json = JSON.stringify(status);
    for (const sensitive of [NEW_KEY, OLD_KEY, good, 'whsec_lost', 'not-a-real-cipher']) {
      expect(json).not.toContain(sensitive);
    }
  });

});

describe('hardening PR3 trigger/event permissions', () => {
  async function twoMembers() {
    const ctx = makeApp();
    const a = await registerUser(ctx.app, 'a@pr3.example.com', 'PR3 Org');
    const b = await registerUser(ctx.app, 'b@pr3.example.com', 'Other Org');
    await ctx.deps.memberships.create({
      organizationId: a.organization.id, userId: b.user.id, role: 'member',
    });
    const bHeaders = {
      authorization: `Bearer ${b.tokens.accessToken}`,
      'x-organization-id': a.organization.id,
    } as Headers;
    return { ...ctx, a, b, bHeaders };
  }

  it('ownership rule: source owner cannot create on another target; admin can link cross-owner', async () => {
    const { app, deps, a, b, bHeaders } = await twoMembers();
    const targetA = await createWorkflow(app, a.headers);
    const sourceB = await createWorkflow(app, bHeaders);
    // B owns source only -> 403, no trigger/secret issued.
    await request(app).post('/api/v1/triggers').set(bHeaders).send({
      workflowId: targetA.id, name: 'X', type: 'event',
      eventType: 'workflow.completed', sourceWorkflowId: sourceB.id,
    }).expect(403);
    // Regular user owning target only -> 403 (must own source too).
    const sourceA = await createWorkflow(app, a.headers);
    await request(app).post('/api/v1/triggers').set(bHeaders).send({
      workflowId: sourceB.id, name: 'X', type: 'event',
      eventType: 'workflow.completed', sourceWorkflowId: sourceA.id,
    }).expect(403);
    expect(deps.workflowTriggers.rows.size).toBe(0);
    // A is org owner (admin-level): explicit cross-owner link succeeds.
    await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: targetA.id, name: 'Admin link', type: 'event',
      eventType: 'workflow.completed', sourceWorkflowId: sourceB.id,
    }).expect(201);
    // workflow.* without explicit source -> 422.
    await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: targetA.id, name: 'NoSource', type: 'event',
      eventType: 'workflow.completed',
    }).expect(422);
    void b;
  });

  it('matrix: target/source owners disable only; jobs and input redacted', async () => {
    const { app, deps, a, bHeaders } = await twoMembers();
    const targetA = await createWorkflow(app, a.headers);
    const sourceB = await createWorkflow(app, bHeaders);
    const created = await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: targetA.id, name: 'Link', type: 'event', input: 'secret-input',
      eventType: 'workflow.completed', sourceWorkflowId: sourceB.id,
    }).expect(201);
    const id = created.body.data.trigger.id;
    // B (source owner) cannot read jobs or input, cannot delete/fire.
    await request(app).get(`/api/v1/triggers/${id}/jobs`).set(bHeaders).expect(403);
    const got = await request(app).get(`/api/v1/triggers/${id}`).set(bHeaders).expect(200);
    expect(got.body.data.input).toBe('');
    await request(app).delete(`/api/v1/triggers/${id}`).set(bHeaders).expect(403);
    await request(app).post(`/api/v1/triggers/${id}/fire`).set(bHeaders).send({}).expect(403);
    // B can disable only.
    await request(app).patch(`/api/v1/triggers/${id}`).set(bHeaders)
      .send({ name: 'rename' }).expect(403);
    await request(app).patch(`/api/v1/triggers/${id}`).set(bHeaders)
      .send({ enabled: false }).expect(200);
    expect(deps.workflowTriggers.rows.get(id)!.enabled).toBe(false);
  });

  it('trusted actor: payload impersonation ignored; unauthorized event does not disable valid trigger', async () => {
    const { app, deps, triggers, a, b, bHeaders } = await twoMembers();
    const wf = await createWorkflow(app, a.headers);
    const created = await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: wf.id, name: 'Evt', type: 'event', eventType: 'user.signed_up',
    }).expect(201);
    const id = created.body.data.trigger.id;
    // B emits with forged actor fields in payload: no match, trigger stays enabled.
    const ev = await request(app).post('/api/v1/events').set(bHeaders).send({
      type: 'user.signed_up',
      payload: { actorId: a.user.id, userId: a.user.id, role: 'admin' },
      idempotencyKey: 'forge-key-1',
    }).expect(202);
    expect(ev.body.data.actorId).toBe(b.user.id);
    expect(ev.body.data.matchedTriggerIds).toEqual([]);
    expect(deps.workflowTriggers.rows.get(id)!.enabled).toBe(true);
    await triggers.tick();
    expect(deps.triggerJobs.rows.size).toBe(0);
    // workflow.* external forgery rejected.
    await request(app).post('/api/v1/events').set(bHeaders).send({
      type: 'workflow.completed', payload: {},
    }).expect(403);
  });

  it('legacy non-compliant trigger is disabled instead of executed; membership revoked before execution blocks job', async () => {
    const { app, deps, triggers, a, b, bHeaders } = await twoMembers();
    const targetA = await createWorkflow(app, a.headers);
    // Legacy: B owns trigger on A's target.
    const legacy = await deps.workflowTriggers.create({
      organizationId: a.organization.id, workflowId: targetA.id, ownerId: b.user.id,
      name: 'Legacy', type: 'manual', enabled: true, input: '',
      concurrencyPolicy: 'allow', maxAttempts: 1,
    });
    await request(app).post(`/api/v1/triggers/${legacy.id}/fire`)
      .set(bHeaders).send({}).expect(409);
    expect(deps.workflowTriggers.rows.get(legacy.id)!.enabled).toBe(false);
    // Race: valid job queued, membership revoked before tick executes it.
    const wfB = await createWorkflow(app, bHeaders);
    const created = await request(app).post('/api/v1/triggers').set(bHeaders).send({
      workflowId: wfB.id, name: 'ManualB', type: 'manual',
    }).expect(201);
    await request(app).post(`/api/v1/triggers/${created.body.data.trigger.id}/fire`)
      .set(bHeaders).send({}).expect(202);
    deps.memberships.rows = deps.memberships.rows.filter(
      (m) => !(m.organizationId === a.organization.id && m.userId === b.user.id));
    await triggers.tick();
    const job = [...deps.triggerJobs.rows.values()][0]!;
    expect(job.status).toBe('dead_letter');
    expect(job.executionId).toBeUndefined();
    expect(deps.workflowTriggers.rows.get(created.body.data.trigger.id)!.enabled).toBe(false);
  });
  it('update cannot convert to workflow.* without source; external source filter is dropped', async () => {
    const { app, deps, a } = await twoMembers();
    const target = await createWorkflow(app, a.headers);
    const source = await createWorkflow(app, a.headers);
    const created = await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: target.id, name: 'Ext', type: 'event',
      eventType: 'user.signed_up', sourceWorkflowId: source.id,
    }).expect(201);
    const id = created.body.data.trigger.id;
    // External events carry no source: filter dropped at creation.
    expect(created.body.data.trigger.sourceWorkflowId).toBeUndefined();
    // Converting to workflow.* without a source is rejected, unchanged.
    await request(app).patch(`/api/v1/triggers/${id}`).set(a.headers)
      .send({ eventType: 'workflow.completed' }).expect(422);
    expect(deps.workflowTriggers.rows.get(id)!.eventType).toBe('user.signed_up');
    // With an explicit source it succeeds; clearing it afterwards fails.
    await request(app).patch(`/api/v1/triggers/${id}`).set(a.headers)
      .send({ eventType: 'workflow.completed', sourceWorkflowId: source.id }).expect(200);
    await request(app).patch(`/api/v1/triggers/${id}`).set(a.headers)
      .send({ sourceWorkflowId: null }).expect(422);
    expect(deps.workflowTriggers.rows.get(id)!.sourceWorkflowId).toBe(source.id);
    // Converting back to external drops the source filter.
    const back = await request(app).patch(`/api/v1/triggers/${id}`).set(a.headers)
      .send({ eventType: 'user.signed_up' }).expect(200);
    expect(back.body.data.sourceWorkflowId).toBeUndefined();
  });

  it('legacy source-less workflow.* trigger can be disabled with a pure {enabled:false} patch only', async () => {
    const { app, deps, a } = await twoMembers();
    const target = await createWorkflow(app, a.headers);
    // Pre-PR3 row seeded directly: workflow.* with no sourceWorkflowId.
    const legacy = await deps.workflowTriggers.create({
      organizationId: a.organization.id, workflowId: target.id, ownerId: a.user.id,
      name: 'LegacyUnfiltered', type: 'event', enabled: true, input: '',
      concurrencyPolicy: 'skip_if_running', maxAttempts: 1,
      eventType: 'workflow.completed',
    });
    // A non-pure patch still hits source validation and changes nothing.
    await request(app).patch(`/api/v1/triggers/${legacy.id}`).set(a.headers)
      .send({ enabled: false, name: 'rename' }).expect(422);
    expect(deps.workflowTriggers.rows.get(legacy.id)!.enabled).toBe(true);
    expect(deps.workflowTriggers.rows.get(legacy.id)!.name).toBe('LegacyUnfiltered');
    // Pure disable succeeds.
    const disabled = await request(app).patch(`/api/v1/triggers/${legacy.id}`)
      .set(a.headers).send({ enabled: false }).expect(200);
    expect(disabled.body.data.enabled).toBe(false);
    expect(deps.workflowTriggers.rows.get(legacy.id)!.enabled).toBe(false);
    // Re-enabling without a source is still rejected.
    await request(app).patch(`/api/v1/triggers/${legacy.id}`).set(a.headers)
      .send({ enabled: true }).expect(422);
    expect(deps.workflowTriggers.rows.get(legacy.id)!.enabled).toBe(false);
  });

  it('legacy event retry is bound to its original actor; actorless or mismatched rows are neither returned nor resumed', async () => {
    const { app, deps, a, b, bHeaders } = await twoMembers();
    const wfA = await createWorkflow(app, a.headers);
    const trigA = await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: wfA.id, name: 'EvtA', type: 'event', eventType: 'user.signed_up',
    }).expect(201);
    const wfB = await createWorkflow(app, bHeaders);
    const trigB = await request(app).post('/api/v1/triggers').set(bHeaders).send({
      workflowId: wfB.id, name: 'EvtB', type: 'event', eventType: 'user.signed_up',
    }).expect(201);
    // Actorless pre-PR3 row, fan-out pending, sensitive payload.
    const { event: actorless } = await deps.triggerEvents.createIdempotent({
      organizationId: a.organization.id, type: 'user.signed_up',
      payload: { secret: 'a-only' }, status: 'pending',
      matchedTriggerIds: [], jobIds: [], idempotencyKey: 'event:legacy-key-1',
    });
    // B guessing the key gets neither the row nor its payload, and the
    // pending row is not resumed as 'system' into A's trigger: B's own
    // fresh actor-scoped event matches only B's trigger.
    const bRetry = await request(app).post('/api/v1/events').set(bHeaders).send({
      type: 'user.signed_up', payload: { n: 2 }, idempotencyKey: 'legacy-key-1',
    }).expect(202);
    expect(bRetry.body.data.id).not.toBe(actorless.id);
    expect(bRetry.body.data.payload).toEqual({ n: 2 });
    expect(bRetry.body.data.actorId).toBe(b.user.id);
    expect(bRetry.body.data.matchedTriggerIds).toEqual([trigB.body.data.trigger.id]);
    expect(deps.triggerEvents.rows.get(actorless.id)!.status).toBe('pending');
    expect([...deps.triggerJobs.rows.values()]
      .filter((j) => j.triggerId === trigA.body.data.trigger.id)).toHaveLength(0);
    // A legacy row that does record its actor: only that actor may
    // resume/return it; B again gets a fresh event of their own.
    const { event: owned } = await deps.triggerEvents.createIdempotent({
      organizationId: a.organization.id, type: 'user.signed_up',
      payload: { secret: 'a-only-2' }, actorId: a.user.id, status: 'pending',
      matchedTriggerIds: [], jobIds: [], idempotencyKey: 'event:legacy-key-2',
    });
    const bRetry2 = await request(app).post('/api/v1/events').set(bHeaders).send({
      type: 'user.signed_up', payload: { n: 3 }, idempotencyKey: 'legacy-key-2',
    }).expect(202);
    expect(bRetry2.body.data.id).not.toBe(owned.id);
    expect(bRetry2.body.data.payload).toEqual({ n: 3 });
    expect(deps.triggerEvents.rows.get(owned.id)!.status).toBe('pending');
    // The original actor (org owner/admin here) resumes it exactly once.
    const aRetry = await request(app).post('/api/v1/events').set(a.headers).send({
      type: 'user.signed_up', payload: { secret: 'a-only-2' },
      idempotencyKey: 'legacy-key-2',
    }).expect(202);
    expect(aRetry.body.data.id).toBe(owned.id);
    expect(aRetry.body.data.matchedTriggerIds)
      .toContain(trigA.body.data.trigger.id);
    const aJobs = [...deps.triggerJobs.rows.values()]
      .filter((j) => j.triggerId === trigA.body.data.trigger.id);
    expect(aJobs).toHaveLength(1);
    expect(aJobs[0]!.actorId).toBe(a.user.id);
    const aAgain = await request(app).post('/api/v1/events').set(a.headers).send({
      type: 'user.signed_up', payload: { secret: 'a-only-2' },
      idempotencyKey: 'legacy-key-2',
    }).expect(202);
    expect(aAgain.body.data.id).toBe(owned.id);
    expect([...deps.triggerJobs.rows.values()]
      .filter((j) => j.triggerId === trigA.body.data.trigger.id)).toHaveLength(1);
  });

  it('actor-scoped key colliding with a planted legacy row never returns or resumes it', async () => {
    const { app, deps, a, b, bHeaders } = await twoMembers();
    const wfA = await createWorkflow(app, a.headers);
    const trigA = await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: wfA.id, name: 'EvtA', type: 'event', eventType: 'user.signed_up',
    }).expect(201);
    const wfB = await createWorkflow(app, bHeaders);
    const trigB = await request(app).post('/api/v1/triggers').set(bHeaders).send({
      workflowId: wfB.id, name: 'EvtB', type: 'event', eventType: 'user.signed_up',
    }).expect(201);
    // Pre-PR3 row planted under a client key `<bUserId>:planted-key`,
    // stored as `event:<bUserId>:planted-key` — exactly B's new
    // actor-scoped key for `planted-key`. Actorless, pending, secret.
    const { event: planted } = await deps.triggerEvents.createIdempotent({
      organizationId: a.organization.id, type: 'user.signed_up',
      payload: { secret: 'planted' }, status: 'pending',
      matchedTriggerIds: [], jobIds: [],
      idempotencyKey: `event:${b.user.id}:planted-key`,
    });
    const first = await request(app).post('/api/v1/events').set(bHeaders).send({
      type: 'user.signed_up', payload: { n: 1 }, idempotencyKey: 'planted-key',
    }).expect(202);
    expect(first.body.data.id).not.toBe(planted.id);
    expect(first.body.data.payload).toEqual({ n: 1 });
    expect(first.body.data.actorId).toBe(b.user.id);
    expect(first.body.data.matchedTriggerIds).toEqual([trigB.body.data.trigger.id]);
    expect(deps.triggerEvents.rows.get(planted.id)!.status).toBe('pending');
    expect([...deps.triggerJobs.rows.values()]
      .filter((j) => j.triggerId === trigA.body.data.trigger.id)).toHaveLength(0);
    // Retry deterministically reaches B's own row, no duplicate jobs.
    const retry = await request(app).post('/api/v1/events').set(bHeaders).send({
      type: 'user.signed_up', payload: { n: 1 }, idempotencyKey: 'planted-key',
    }).expect(202);
    expect(retry.body.data.id).toBe(first.body.data.id);
    expect([...deps.triggerJobs.rows.values()]
      .filter((j) => j.triggerId === trigB.body.data.trigger.id)).toHaveLength(1);
  });

  it('actorless legacy event job dead-letters unverifiable; schedule/webhook jobs without actor still run', async () => {
    const { app, deps, triggers, a } = await twoMembers();
    const wf = await createWorkflow(app, a.headers);
    const mkTrigger = (name: string, type: 'event' | 'schedule' | 'webhook') =>
      deps.workflowTriggers.create({
        organizationId: a.organization.id, workflowId: wf.id, ownerId: a.user.id,
        name, type, enabled: true, input: '', concurrencyPolicy: 'allow',
        maxAttempts: 3,
        ...(type === 'event' ? { eventType: 'user.signed_up' } : {}),
      });
    const eventTrig = await mkTrigger('Evt', 'event');
    const schedTrig = await mkTrigger('Sched', 'schedule');
    const hookTrig = await mkTrigger('Hook', 'webhook');
    const mkJob = (triggerId: string, source: 'event' | 'schedule' | 'webhook') =>
      deps.triggerJobs.createIdempotent({
        organizationId: a.organization.id, triggerId, workflowId: wf.id,
        ownerId: a.user.id, status: 'queued', source, input: 'go',
        attempts: 0, maxAttempts: 3, runAt: new Date(Date.now() - 1000),
        idempotencyKey: `actorless-${source}`,
      });
    const { job: eventJob } = await mkJob(eventTrig.id, 'event');
    const { job: schedJob } = await mkJob(schedTrig.id, 'schedule');
    const { job: hookJob } = await mkJob(hookTrig.id, 'webhook');
    await triggers.tick();
    const dead = deps.triggerJobs.rows.get(eventJob.id)!;
    expect(dead.status).toBe('dead_letter');
    expect(dead.lastError).toContain('no verifiable actor');
    expect(dead.executionId).toBeUndefined();
    // The valid trigger is not disabled by the unverifiable job.
    expect(deps.workflowTriggers.rows.get(eventTrig.id)!.enabled).toBe(true);
    expect(deps.triggerJobs.rows.get(schedJob.id)!.status).toBe('succeeded');
    expect(deps.triggerJobs.rows.get(hookJob.id)!.status).toBe('succeeded');
    expect([...deps.workflowExecutions.rows.values()]).toHaveLength(2);
  });

  it('disable-only PATCH response masks input/lastError for non-owner target/source owners', async () => {
    const { app, deps, a, bHeaders } = await twoMembers();
    const targetA = await createWorkflow(app, a.headers);
    const sourceB = await createWorkflow(app, bHeaders);
    const created = await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: targetA.id, name: 'Link', type: 'event', input: 'secret-input',
      eventType: 'workflow.completed', sourceWorkflowId: sourceB.id,
    }).expect(201);
    const id = created.body.data.trigger.id;
    deps.workflowTriggers.rows.get(id)!.lastError = 'secret-error-detail';
    // B (source owner, neither trigger owner nor admin) disables: the
    // PATCH response is masked exactly like GET/list.
    const disabled = await request(app).patch(`/api/v1/triggers/${id}`)
      .set(bHeaders).send({ enabled: false }).expect(200);
    expect(disabled.body.data.enabled).toBe(false);
    expect(disabled.body.data.input).toBe('');
    expect(disabled.body.data.lastError).toBeUndefined();
    expect(JSON.stringify(disabled.body)).not.toContain('secret-input');
    expect(JSON.stringify(disabled.body)).not.toContain('secret-error-detail');
    // The stored values are untouched, and the owner still sees them.
    const ownerView = await request(app).get(`/api/v1/triggers/${id}`)
      .set(a.headers).expect(200);
    expect(ownerView.body.data.input).toBe('secret-input');
    expect(ownerView.body.data.lastError).toBe('secret-error-detail');
    // An owner PATCH response stays unmasked.
    const ownerPatch = await request(app).patch(`/api/v1/triggers/${id}`)
      .set(a.headers).send({ enabled: false }).expect(200);
    expect(ownerPatch.body.data.input).toBe('secret-input');
    expect(ownerPatch.body.data.lastError).toBe('secret-error-detail');
  });

  it('manual fire on a disabled trigger is rejected before enqueueing', async () => {
    const { app, deps, a } = await twoMembers();
    const wf = await createWorkflow(app, a.headers);
    const created = await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: wf.id, name: 'Manual', type: 'manual', enabled: false,
    }).expect(201);
    const id = created.body.data.trigger.id;
    // No 202 and no queued job that would only dead-letter at claim.
    const rejected = await request(app).post(`/api/v1/triggers/${id}/fire`)
      .set(a.headers).send({ idempotencyKey: 'fire-key-1' }).expect(409);
    expect(rejected.body.error.message).toContain('disabled');
    expect(deps.triggerJobs.rows.size).toBe(0);
    // After enabling, the same idempotency key fires normally (the
    // rejection consumed nothing).
    await request(app).patch(`/api/v1/triggers/${id}`).set(a.headers)
      .send({ enabled: true }).expect(200);
    const fired = await request(app).post(`/api/v1/triggers/${id}/fire`)
      .set(a.headers).send({ idempotencyKey: 'fire-key-1' }).expect(202);
    expect(fired.body.data.status).toBe('queued');
    expect(deps.triggerJobs.rows.size).toBe(1);
  });

  it('retry of a job on a disabled trigger is rejected until re-enabled', async () => {
    const { app, deps, a } = await twoMembers();
    const wf = await createWorkflow(app, a.headers);
    const created = await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: wf.id, name: 'Manual', type: 'manual', enabled: false,
    }).expect(201);
    const id = created.body.data.trigger.id;
    const { job } = await deps.triggerJobs.createIdempotent({
      organizationId: a.organization.id, triggerId: id, workflowId: wf.id,
      ownerId: a.user.id, status: 'dead_letter', source: 'manual',
      input: 'go', attempts: 3, maxAttempts: 3,
      runAt: new Date(Date.now() - 1000), idempotencyKey: 'retry-disabled-1',
    });
    // No 202 and no re-queue that would only dead-letter at claim; the
    // job keeps its finished state and attempt count.
    const rejected = await request(app)
      .post(`/api/v1/trigger-jobs/${job.id}/retry`)
      .set(a.headers).send({}).expect(409);
    expect(rejected.body.error.message).toContain('disabled');
    const stored = deps.triggerJobs.rows.get(job.id)!;
    expect(stored.status).toBe('dead_letter');
    expect(stored.attempts).toBe(3);
    // After enabling, the same job retries normally.
    await request(app).patch(`/api/v1/triggers/${id}`).set(a.headers)
      .send({ enabled: true }).expect(200);
    const retried = await request(app)
      .post(`/api/v1/trigger-jobs/${job.id}/retry`)
      .set(a.headers).send({}).expect(202);
    expect(retried.body.data.status).toBe('queued');
    expect(deps.triggerJobs.rows.get(job.id)!.attempts).toBe(0);
  });

  it('workflow trigger sourced from its own target is rejected on create and update', async () => {
    const { app, deps, a } = await twoMembers();
    const target = await createWorkflow(app, a.headers);
    const source = await createWorkflow(app, a.headers);
    // Create with source === target: fan-out could never match it.
    await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: target.id, name: 'Self', type: 'event',
      eventType: 'workflow.completed', sourceWorkflowId: target.id,
    }).expect(422);
    expect(deps.workflowTriggers.rows.size).toBe(0);
    // A valid trigger cannot be patched into the self-sourced state.
    const created = await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: target.id, name: 'Link', type: 'event',
      eventType: 'workflow.completed', sourceWorkflowId: source.id,
    }).expect(201);
    const id = created.body.data.trigger.id;
    await request(app).patch(`/api/v1/triggers/${id}`).set(a.headers)
      .send({ sourceWorkflowId: target.id }).expect(422);
    expect(deps.workflowTriggers.rows.get(id)!.sourceWorkflowId).toBe(source.id);
    // Converting an external trigger to workflow.* with itself as
    // source is likewise rejected and leaves it unchanged.
    const external = await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: target.id, name: 'Ext', type: 'event',
      eventType: 'user.signed_up',
    }).expect(201);
    await request(app).patch(`/api/v1/triggers/${external.body.data.trigger.id}`)
      .set(a.headers)
      .send({ eventType: 'workflow.completed', sourceWorkflowId: target.id })
      .expect(422);
    expect(deps.workflowTriggers.rows
      .get(external.body.data.trigger.id)!.eventType).toBe('user.signed_up');
    // A legacy self-sourced row can still be pure-disabled, but cannot
    // be re-enabled or fired: compliance disables it instead.
    const legacy = await deps.workflowTriggers.create({
      organizationId: a.organization.id, workflowId: target.id, ownerId: a.user.id,
      name: 'LegacySelf', type: 'event', enabled: true, input: '',
      concurrencyPolicy: 'allow', maxAttempts: 1,
      eventType: 'workflow.completed', sourceWorkflowId: target.id,
    });
    await request(app).post(`/api/v1/triggers/${legacy.id}/fire`)
      .set(a.headers).send({}).expect(409);
    expect(deps.workflowTriggers.rows.get(legacy.id)!.enabled).toBe(false);
    await request(app).patch(`/api/v1/triggers/${legacy.id}`).set(a.headers)
      .send({ enabled: false }).expect(200);
    // Re-enable hits the compliance gate (409) before source validation.
    await request(app).patch(`/api/v1/triggers/${legacy.id}`).set(a.headers)
      .send({ enabled: true }).expect(409);
    expect(deps.workflowTriggers.rows.get(legacy.id)!.enabled).toBe(false);
  });

  it('authorized retry adopts an event job whose original actor lost permission', async () => {
    const { app, deps, triggers, a, b, bHeaders } = await twoMembers();
    const wf = await createWorkflow(app, a.headers);
    const created = await request(app).post('/api/v1/triggers').set(a.headers).send({
      workflowId: wf.id, name: 'Evt', type: 'event', eventType: 'user.signed_up',
    }).expect(201);
    const id = created.body.data.trigger.id;
    // Dead-lettered event job whose original actor B is now only a
    // member (not trigger owner, not admin): dispatch would reject it.
    const { job } = await deps.triggerJobs.createIdempotent({
      organizationId: a.organization.id, triggerId: id, workflowId: wf.id,
      ownerId: a.user.id, actorId: b.user.id, status: 'dead_letter',
      source: 'event', input: 'go', attempts: 3, maxAttempts: 3,
      runAt: new Date(Date.now() - 1000), idempotencyKey: 'retry-adopt-1',
    });
    // B cannot retry (not owner/admin) and the actor is untouched.
    await request(app).post(`/api/v1/trigger-jobs/${job.id}/retry`)
      .set(bHeaders).send({}).expect(403);
    expect(deps.triggerJobs.rows.get(job.id)!.actorId).toBe(b.user.id);
    expect(deps.triggerJobs.rows.get(job.id)!.status).toBe('dead_letter');
    // Owner A retries: the job is adopted by A at re-queue time, so it
    // dispatches instead of dead-lettering on the stale actor.
    const retried = await request(app)
      .post(`/api/v1/trigger-jobs/${job.id}/retry`)
      .set(a.headers).send({}).expect(202);
    expect(retried.body.data.status).toBe('queued');
    expect(deps.triggerJobs.rows.get(job.id)!.actorId).toBe(a.user.id);
    await triggers.tick();
    expect(deps.triggerJobs.rows.get(job.id)!.status).toBe('succeeded');
    expect([...deps.workflowExecutions.rows.values()]).toHaveLength(1);
    // A legacy actorless event job is not adoptable: retry is rejected
    // before any success, and the job stays dead-lettered.
    const { job: legacyJob } = await deps.triggerJobs.createIdempotent({
      organizationId: a.organization.id, triggerId: id, workflowId: wf.id,
      ownerId: a.user.id, status: 'dead_letter', source: 'event',
      input: 'go', attempts: 3, maxAttempts: 3,
      runAt: new Date(Date.now() - 1000), idempotencyKey: 'retry-legacy-1',
    });
    await request(app).post(`/api/v1/trigger-jobs/${legacyJob.id}/retry`)
      .set(a.headers).send({}).expect(409);
    expect(deps.triggerJobs.rows.get(legacyJob.id)!.status).toBe('dead_letter');
    expect(deps.triggerJobs.rows.get(legacyJob.id)!.actorId).toBeUndefined();
  });
});
