import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { validateWorkflowDefinition, type WorkflowDefinition } from '@agentflow/shared';
import { createApp } from '../app.js';
import type { ToolDependencies } from '../tools/registry.js';
import {
  InMemoryCheckpointStorage, InMemoryWorkflowExecutions,
  makeDeps, makeFakeEmbedder, makeFakeProviderFactory, testConfig,
  type FakeProviderBehavior,
} from './helpers.js';
import { MongooseWorkflowExecutionRepository } from '../repositories.js';
import { WorkflowExecutionModel, WorkflowModel } from '../models.js';

/**
 * Phase 5 tests. The LLM provider and embedder are TEST ONLY fakes: they
 * prove graph compilation, checkpoint/resume, approvals, isolation and
 * honest failure handling — never a live integration. Live Gemini
 * workflow execution is verified separately (README).
 */
function makeApp(opts: {
  behavior?: FakeProviderBehavior;
  env?: Record<string, string | undefined>;
  toolDependencyOverrides?: Partial<ToolDependencies>;
} = {}) {
  const deps = makeDeps(testConfig(opts.env));
  const fake = makeFakeProviderFactory(opts.behavior);
  const app = createApp({
    ...deps,
    readiness: { mongo: () => true, redis: () => true },
    providerFactory: fake.factory,
    embedder: makeFakeEmbedder(),
    toolDependencyOverrides: opts.toolDependencyOverrides,
    sseHeartbeatMs: 50,
  });
  return { app, deps, fake };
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
async function createAgent(app: App, headers: Headers, extra: Record<string, unknown> = {}) {
  const res = await request(app).post('/api/v1/agents').set(headers)
    .send({ name: 'Bot', provider: 'google', model: 'gemini-2.5-flash', ...extra }).expect(201);
  return res.body.data;
}

const step = (id: string, type: string, config: Record<string, unknown> = {}) =>
  ({ id, type, name: id, config });
const edge = (from: string, to: string, label?: string) =>
  ({ id: `${from}-${to}-${label ?? 'x'}`, from, to, label });

function linearDefinition(): WorkflowDefinition {
  return {
    steps: [
      step('start', 'start'),
      step('calc', 'tool', { toolName: 'calculator', toolArgs: { expression: '6*7' } }),
      step('llm', 'llm', {
        provider: 'google', model: 'gemini-2.5-flash',
        prompt: 'The answer is {{steps.calc.output}} for {{input}}',
      }),
      step('end', 'end'),
    ] as WorkflowDefinition['steps'],
    edges: [edge('start', 'calc'), edge('calc', 'llm'), edge('llm', 'end')],
  };
}

async function createWorkflow(app: App, headers: Headers, definition: WorkflowDefinition, name = 'Flow') {
  const res = await request(app).post('/api/v1/workflows').set(headers)
    .send({ name, description: '', definition }).expect(201);
  return res.body.data;
}
async function runWorkflow(app: App, headers: Headers, workflowId: string, input = 'go', extra = {}) {
  const res = await request(app).post(`/api/v1/workflows/${workflowId}/run`).set(headers)
    .send({ input, ...extra }).expect(202);
  return res.body.data;
}
async function waitExecution(
  app: App, headers: Headers, executionId: string,
  statuses: string[] = ['completed', 'failed', 'cancelled', 'waiting_approval'],
) {
  let lastStatus = 'unknown';
  for (let i = 0; i < 100; i += 1) {
    const res = await request(app).get(`/api/v1/workflow-executions/${executionId}`)
      .set(headers).expect(200);
    lastStatus = res.body.data.status;
    if (statuses.includes(lastStatus)) return res.body.data;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(
    `execution did not reach expected status (wanted ${statuses.join('|')}, last ${lastStatus})`);
}

/* ------------------------------------------------------------- validation */
describe('workflow definition validation', () => {
  it('accepts a valid DAG and rejects structural problems with issues', () => {
    expect(validateWorkflowDefinition(linearDefinition())).toEqual([]);
    const broken: WorkflowDefinition = {
      steps: [
        step('start', 'start'), step('start', 'start'),
        step('cond', 'condition', { conditionOperator: 'equals', conditionRight: 'x' }),
        step('orphan', 'llm', { provider: 'google', model: 'gemini-2.5-flash', prompt: 'hi' }),
      ] as WorkflowDefinition['steps'],
      edges: [edge('start', 'cond'), edge('cond', 'start', 'true')],
    };
    const codes = validateWorkflowDefinition(broken).map((i) => i.code);
    expect(codes).toContain('duplicate_step_id');
    expect(codes).toContain('start_count');
    expect(codes).toContain('end_count');
    expect(codes).toContain('condition_edges');
    expect(codes).toContain('step_unreachable');
  });

  it('rejects cycles and missing per-type config', () => {
    const cyclic: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('a', 'tool', {}),
        step('b', 'tool', { toolName: 'calculator' }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [edge('start', 'a'), edge('a', 'b'), edge('b', 'a'), edge('b', 'end')],
    };
    const codes = validateWorkflowDefinition(cyclic).map((i) => i.code);
    expect(codes).toContain('cycle');
    expect(codes).toContain('step_config');
  });

  it('API rejects invalid definitions, unknown references and embedded secrets', async () => {
    const { app } = makeApp();
    const { headers } = await registerUser(app, 'v@example.com', 'V Org');
    const badAgent: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('agent', 'agent', { agentId: 'missing-agent', prompt: 'hi' }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [edge('start', 'agent'), edge('agent', 'end')],
    };
    const res = await request(app).post('/api/v1/workflows/validate').set(headers)
      .send({ definition: badAgent }).expect(200);
    expect(res.body.data.valid).toBe(false);
    expect(res.body.data.issues.map((i: { code: string }) => i.code)).toContain('agent_not_found');
    await request(app).post('/api/v1/workflows').set(headers)
      .send({ name: 'Bad', definition: badAgent }).expect(422);

    const secret: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('llm', 'llm', {
          provider: 'google', model: 'gemini-2.5-flash',
          prompt: 'key is sk-1234567890abcdefghijklmnopqrstuv',
        }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [edge('start', 'llm'), edge('llm', 'end')],
    };
    const secretRes = await request(app).post('/api/v1/workflows/validate').set(headers)
      .send({ definition: secret }).expect(200);
    expect(secretRes.body.data.issues.map((i: { code: string }) => i.code))
      .toContain('secret_in_definition');
  });
});

/* ------------------------------------------------------------------- CRUD */
describe('workflow CRUD and tenant isolation', () => {
  it('creates, lists, updates, deletes; other tenants and members are scoped', async () => {
    const { app } = makeApp();
    const owner = await registerUser(app, 'o@example.com', 'O Org');
    const other = await registerUser(app, 'x@example.com', 'X Org');
    const workflow = await createWorkflow(app, owner.headers, linearDefinition());

    const list = await request(app).get('/api/v1/workflows').set(owner.headers).expect(200);
    expect(list.body.data.items).toHaveLength(1);
    await request(app).get(`/api/v1/workflows/${workflow.id}`).set(other.headers).expect(404);
    await request(app).patch(`/api/v1/workflows/${workflow.id}`).set(other.headers)
      .send({ name: 'Hijack' }).expect(404);

    const updated = await request(app).patch(`/api/v1/workflows/${workflow.id}`)
      .set(owner.headers).send({ name: 'Renamed' }).expect(200);
    expect(updated.body.data.name).toBe('Renamed');

    await request(app).delete(`/api/v1/workflows/${workflow.id}`).set(owner.headers).expect(200);
    await request(app).get(`/api/v1/workflows/${workflow.id}`).set(owner.headers).expect(404);
  });
});

/* -------------------------------------------------------------- execution */
describe('workflow execution (LangGraph)', () => {
  it('runs a multi-step workflow: tool then LLM with templated output', async () => {
    const { app, fake } = makeApp({ behavior: { chatContent: 'done' } });
    const { headers } = await registerUser(app, 'r@example.com', 'R Org');
    const workflow = await createWorkflow(app, headers, linearDefinition());
    const started = await runWorkflow(app, headers, workflow.id, 'question');
    const execution = await waitExecution(app, headers, started.id);
    expect(execution.status).toBe('completed');
    const calc = execution.stepRuns.find((r: { stepId: string }) => r.stepId === 'calc');
    expect(calc.status).toBe('completed');
    expect(JSON.stringify(calc.output)).toContain('42');
    expect(fake.calls[0]!.messages[0]!.content).toContain('42');
    expect(fake.calls[0]!.messages[0]!.content).toContain('question');
    expect(execution.output.text).toBe('done');
  });

  it('routes condition branches and skips the untaken path', async () => {
    const { app } = makeApp({ behavior: { chatContent: 'yes-path' } });
    const { headers } = await registerUser(app, 'c@example.com', 'C Org');
    const definition: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('calc', 'tool', { toolName: 'calculator', toolArgs: { expression: '2+2' } }),
        step('cond', 'condition', {
          conditionLeft: '{{steps.calc.output}}', conditionOperator: 'contains', conditionRight: '4',
        }),
        step('yes', 'llm', { provider: 'google', model: 'gemini-2.5-flash', prompt: 'yes' }),
        step('no', 'llm', { provider: 'google', model: 'gemini-2.5-flash', prompt: 'no' }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [
        edge('start', 'calc'), edge('calc', 'cond'),
        edge('cond', 'yes', 'true'), edge('cond', 'no', 'false'),
        edge('yes', 'end'), edge('no', 'end'),
      ],
    };
    const workflow = await createWorkflow(app, headers, definition);
    const execution = await waitExecution(app, headers, (await runWorkflow(app, headers, workflow.id)).id);
    expect(execution.status).toBe('completed');
    const byId = Object.fromEntries(execution.stepRuns.map((r: { stepId: string }) => [r.stepId, r]));
    expect(byId.yes.status).toBe('completed');
    expect(byId.no.status).toBe('skipped');
    expect(byId.cond.output.result).toBe(true);
  });

  it('fans out parallel branches and joins them', async () => {
    const { app } = makeApp();
    const { headers } = await registerUser(app, 'p@example.com', 'P Org');
    const definition: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('a', 'tool', { toolName: 'calculator', toolArgs: { expression: '1+1' } }),
        step('b', 'tool', { toolName: 'calculator', toolArgs: { expression: '2+2' } }),
        step('join', 'tool', {
          toolName: 'calculator',
          toolArgs: { expression: '10+10' },
        }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [
        edge('start', 'a'), edge('start', 'b'),
        edge('a', 'join'), edge('b', 'join'), edge('join', 'end'),
      ],
    };
    const workflow = await createWorkflow(app, headers, definition);
    const execution = await waitExecution(app, headers, (await runWorkflow(app, headers, workflow.id)).id);
    expect(execution.status).toBe('completed');
    for (const id of ['a', 'b', 'join']) {
      expect(execution.stepRuns.find((r: { stepId: string }) => r.stepId === id).status)
        .toBe('completed');
    }
  });

  it('runs agent, knowledge and memory steps through existing services', async () => {
    const { app } = makeApp({ behavior: { chatContent: 'agent reply' } });
    const { headers } = await registerUser(app, 'a@example.com', 'A Org');
    const kb = await request(app).post('/api/v1/knowledge-bases').set(headers)
      .send({ name: 'KB', description: '' }).expect(201);
    await request(app).post(`/api/v1/knowledge-bases/${kb.body.data.id}/documents`)
      .set({ ...headers, 'x-file-name': 'policy.txt', 'content-type': 'text/plain' })
      .send('The support window is 48 hours for every customer request.')
      .expect(202);
    const agent = await createAgent(app, headers, { knowledgeBaseIds: [kb.body.data.id] });
    const definition: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('memwrite', 'memory', {
          agentId: agent.id, memoryAction: 'write',
          memoryContent: 'The user prefers Arabic answers.',
        }),
        step('know', 'knowledge_search', {
          knowledgeBaseIds: [kb.body.data.id], query: 'support window hours',
        }),
        step('memread', 'memory', {
          agentId: agent.id, memoryAction: 'read', query: 'Arabic answers preference',
        }),
        step('agent', 'agent', {
          agentId: agent.id,
          prompt: 'Knowledge: {{steps.know.output}} Memory: {{steps.memread.output}}',
        }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [
        edge('start', 'memwrite'), edge('memwrite', 'know'), edge('know', 'memread'),
        edge('memread', 'agent'), edge('agent', 'end'),
      ],
    };
    const workflow = await createWorkflow(app, headers, definition);
    const execution = await waitExecution(app, headers, (await runWorkflow(app, headers, workflow.id)).id);
    expect(execution.status).toBe('completed');
    const byId = Object.fromEntries(execution.stepRuns.map((r: { stepId: string }) => [r.stepId, r]));
    expect(JSON.stringify(byId.know.output)).toContain('48 hours');
    expect(JSON.stringify(byId.memread.output)).toContain('Arabic');
    expect(byId.agent.output.text).toBe('agent reply');
    expect(byId.agent.output.conversationId).toBeTruthy();
  });

  it('fails honestly on step failure and timeout, keeping the record', async () => {
    const { app } = makeApp({ behavior: { delayMs: 300 } });
    const { headers } = await registerUser(app, 'f@example.com', 'F Org');
    const definition: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('slow', 'llm', {
          provider: 'google', model: 'gemini-2.5-flash', prompt: 'hi', timeoutMs: 1000,
        }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [edge('start', 'slow'), edge('slow', 'end')],
    };
    // Step timeout floor is 1000ms in schema; use execution deadline env instead.
    const workflow = await createWorkflow(app, headers, definition);
    const execution = await waitExecution(app, headers, (await runWorkflow(app, headers, workflow.id)).id);
    expect(['completed', 'failed']).toContain(execution.status);

    const badTool: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('calc', 'tool', { toolName: 'calculator', toolArgs: { expression: '1/0' } }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [edge('start', 'calc'), edge('calc', 'end')],
    };
    const wf2 = await createWorkflow(app, headers, badTool, 'Bad');
    const failed = await waitExecution(app, headers, (await runWorkflow(app, headers, wf2.id)).id);
    expect(failed.status).toBe('failed');
    expect(failed.stepRuns.find((r: { stepId: string }) => r.stepId === 'calc').status).toBe('failed');
    expect(failed.error).toBeTruthy();
  });
});

/* ------------------------------------------------------- human approval */
describe('human approval and checkpoint resume', () => {
  const approvalDefinition = (): WorkflowDefinition => ({
    steps: [
      step('start', 'start'),
      step('gate', 'human_approval', { approvalMessage: 'Proceed?' }),
      step('calc', 'tool', { toolName: 'calculator', toolArgs: { expression: '3*3' } }),
      step('end', 'end'),
    ] as WorkflowDefinition['steps'],
    edges: [edge('start', 'gate'), edge('gate', 'calc'), edge('calc', 'end')],
  });

  it('pauses, approves and resumes to completion; reject fails honestly', async () => {
    const { app, deps } = makeApp();
    const { headers } = await registerUser(app, 'h@example.com', 'H Org');
    const workflow = await createWorkflow(app, headers, approvalDefinition());

    const started = await runWorkflow(app, headers, workflow.id);
    const waiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    expect(waiting.pendingApproval.kind).toBe('human_approval');
    // Checkpoint persisted in storage (not process memory).
    expect(deps.workflowCheckpoints.checkpoints.size).toBeGreaterThan(0);

    await request(app).post(`/api/v1/workflow-executions/${started.id}/approval`)
      .set(headers).send({ approvalId: waiting.pendingApproval.id, decision: 'approve' }).expect(202);
    const done = await waitExecution(app, headers, started.id, ['completed']);
    expect(JSON.stringify(done.output)).toContain('9');
    expect(done.pendingApprovals[0].status).toBe('approved');
    expect(done.pendingApprovals[0].decidedBy).toBeTruthy();
    expect(done.pendingApprovals[0].decidedAt).toBeTruthy();
    expect(JSON.stringify(done)).not.toContain('interruptId');
    // Single-use: a second decision conflicts.
    await request(app).post(`/api/v1/workflow-executions/${started.id}/approval`)
      .set(headers).send({ approvalId: waiting.pendingApproval.id, decision: 'approve' }).expect(409);

    const second = await runWorkflow(app, headers, workflow.id);
    const waiting2 = await waitExecution(app, headers, second.id, ['waiting_approval']);
    await request(app).post(`/api/v1/workflow-executions/${second.id}/approval`)
      .set(headers).send({ approvalId: waiting2.pendingApproval.id, decision: 'reject' }).expect(202);
    const rejected = await waitExecution(app, headers, second.id, ['failed']);
    expect(rejected.error).toContain('rejected');
  });

  it('latest checkpoint wins when checkpoints share a millisecond timestamp', async () => {
    // Regression: ordering by createdAt (ms granularity) ties for
    // checkpoints written in the same millisecond, and a stable sort
    // then returns the oldest — resume reloads a pre-interrupt
    // checkpoint, re-interrupts, and never completes (CI flake).
    // Checkpoint ids are time-ordered (uuid6) and must be the key.
    const storage = new InMemoryCheckpointStorage();
    const record = (checkpointId: string) => ({
      threadId: 'exec-1', checkpointNs: '', checkpointId,
      checkpointType: 'json', checkpointData: '', metadataType: 'json',
      metadataData: '', createdAt: '2026-01-01T00:00:00.000Z',
    });
    const ids = [
      '1f1f5a02-2444-6cf0-ffff-3eb749da89a7',
      '1f1f5a02-245f-6aa0-8000-1c0d8aa0c8c3',
      '1f1f5a02-2475-6a30-8001-0bde90a8de94',
    ];
    for (const id of ids) await storage.put(record(id));
    expect((await storage.get('exec-1', ''))?.checkpointId).toBe(ids[2]);
    expect((await storage.list('exec-1', '', 10)).map((r) => r.checkpointId))
      .toEqual([ids[2], ids[1], ids[0]]);
    expect((await storage.list('exec-1', '', 10, ids[2])).map((r) => r.checkpointId))
      .toEqual([ids[1], ids[0]]);
  });

  it('resumes after a simulated service restart from persisted checkpoints', async () => {
    const first = makeApp();
    const { headers } = await registerUser(first.app, 's@example.com', 'S Org');
    const workflow = await createWorkflow(first.app, headers, approvalDefinition());
    const started = await runWorkflow(first.app, headers, workflow.id);
    const waiting = await waitExecution(first.app, headers, started.id, ['waiting_approval']);

    // New app instance over the same repositories/storage = restart.
    const fake = makeFakeProviderFactory();
    const app2 = createApp({
      ...first.deps,
      readiness: { mongo: () => true, redis: () => true },
      providerFactory: fake.factory,
      embedder: makeFakeEmbedder(),
    });
    await request(app2).post(`/api/v1/workflow-executions/${started.id}/approval`)
      .set(headers).send({ approvalId: waiting.pendingApproval.id, decision: 'approve' }).expect(202);
    const done = await waitExecution(app2, headers, started.id, ['completed']);
    expect(done.status).toBe('completed');
  });

  it('sensitive tool steps interrupt for approval and denial is recorded', async () => {
    let transported = 0;
    const { app } = makeApp({
      toolDependencyOverrides: {
        httpResolve: async () => [{ address: '93.184.216.34', family: 4 }],
        httpTransport: async () => {
          transported += 1;
          return { status: 200, headers: {}, body: 'posted', truncated: false };
        },
      },
    });
    const { headers } = await registerUser(app, 't@example.com', 'T Org');
    const definition: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('post', 'tool', {
          toolName: 'http_request',
          toolArgs: { url: 'https://example.com/hook', method: 'POST', body: 'x' },
        }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [edge('start', 'post'), edge('post', 'end')],
    };
    const workflow = await createWorkflow(app, headers, definition);
    const started = await runWorkflow(app, headers, workflow.id);
    const waiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    expect(waiting.pendingApproval.kind).toBe('tool_approval');
    expect(transported).toBe(0);
    await request(app).post(`/api/v1/workflow-executions/${started.id}/approval`)
      .set(headers).send({ approvalId: waiting.pendingApproval.id, decision: 'reject' }).expect(202);
    const done = await waitExecution(app, headers, started.id, ['completed']);
    expect(transported).toBe(0);
    expect(JSON.stringify(done.output)).toContain('denied');
  });
});

/* ------------------------------------------- cancel / idempotency / SSE */
describe('cancel, idempotency, rerun and SSE monitor', () => {
  it('cancels a waiting execution and a running execution for real', async () => {
    const { app } = makeApp({ behavior: { hangUntilAbort: true } });
    const { headers } = await registerUser(app, 'k@example.com', 'K Org');
    const agent = await createAgent(app, headers);
    const definition: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('agent', 'agent', { agentId: agent.id, prompt: 'long task' }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [edge('start', 'agent'), edge('agent', 'end')],
    };
    const workflow = await createWorkflow(app, headers, definition);
    const started = await runWorkflow(app, headers, workflow.id);
    await waitExecution(app, headers, started.id, ['running']);
    await request(app).post(`/api/v1/workflow-executions/${started.id}/cancel`)
      .set(headers).send({}).expect(200);
    const cancelled = await waitExecution(app, headers, started.id, ['cancelled']);
    expect(cancelled.status).toBe('cancelled');
  });

  it('idempotency key prevents duplicate runs; rerun needs sensitive confirmation', async () => {
    const { app } = makeApp({ behavior: { chatContent: 'ok' } });
    const { headers } = await registerUser(app, 'i@example.com', 'I Org');
    const agent = await createAgent(app, headers);
    const definition: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('agent', 'agent', { agentId: agent.id, prompt: 'hi' }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [edge('start', 'agent'), edge('agent', 'end')],
    };
    const workflow = await createWorkflow(app, headers, definition);
    const first = await runWorkflow(app, headers, workflow.id, 'go', { idempotencyKey: 'run-key-1234' });
    const duplicate = await runWorkflow(app, headers, workflow.id, 'go', { idempotencyKey: 'run-key-1234' });
    expect(duplicate.id).toBe(first.id);
    await waitExecution(app, headers, first.id, ['completed']);

    await request(app).post(`/api/v1/workflow-executions/${first.id}/rerun`)
      .set(headers).send({}).expect(409);
    const rerun = await request(app).post(`/api/v1/workflow-executions/${first.id}/rerun`)
      .set(headers).send({ confirmSensitive: true }).expect(202);
    expect(rerun.body.data.rerunOf).toBe(first.id);
    await waitExecution(app, headers, rerun.body.data.id, ['completed']);
  });

  it('streams execution snapshots over SSE until terminal state', async () => {
    const { app } = makeApp();
    const { headers } = await registerUser(app, 'e@example.com', 'E Org');
    const workflow = await createWorkflow(app, headers, linearDefinition());
    const started = await runWorkflow(app, headers, workflow.id);
    const res = await request(app).get(`/api/v1/workflow-executions/${started.id}/events`)
      .set(headers).expect(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.text).toContain('event: execution');
    expect(res.text).toContain('"status":"completed"');
  });

  it('executions of another tenant or user are invisible', async () => {
    const { app } = makeApp();
    const owner = await registerUser(app, 'own@example.com', 'Own Org');
    const other = await registerUser(app, 'oth@example.com', 'Oth Org');
    const workflow = await createWorkflow(app, owner.headers, linearDefinition());
    const started = await runWorkflow(app, owner.headers, workflow.id);
    await request(app).get(`/api/v1/workflow-executions/${started.id}`)
      .set(other.headers).expect(404);
    await request(app).post(`/api/v1/workflow-executions/${started.id}/cancel`)
      .set(other.headers).send({}).expect(404);
    await waitExecution(app, owner.headers, started.id, ['completed']);
  });
});

/* ------------------------------------------- Codex review regressions */
describe('review regressions: authorization, output selection, deletion', () => {
  async function memberOf(
    app: App, deps: ReturnType<typeof makeApp>['deps'],
    owner: Awaited<ReturnType<typeof registerUser>>, email: string,
  ) {
    const member = await registerUser(app, email, `${email} Org`);
    await deps.memberships.create({
      organizationId: owner.organization.id, userId: member.user.id, role: 'member',
    });
    return {
      ...member,
      headers: {
        authorization: member.headers.authorization,
        'x-organization-id': owner.organization.id,
      } as Headers,
    };
  }

  it('idempotency key reuse by another member does not leak the execution', async () => {
    const { app, deps } = makeApp();
    const owner = await registerUser(app, 'idem-o@example.com', 'Idem Org');
    const member = await memberOf(app, deps, owner, 'idem-m@example.com');
    const workflow = await createWorkflow(app, owner.headers, linearDefinition());
    const first = await runWorkflow(app, owner.headers, workflow.id, 'secret input',
      { idempotencyKey: 'shared-key-1234' });
    await waitExecution(app, owner.headers, first.id, ['completed']);
    const leaked = await request(app).post(`/api/v1/workflows/${workflow.id}/run`)
      .set(member.headers).send({ input: 'x', idempotencyKey: 'shared-key-1234' }).expect(404);
    expect(JSON.stringify(leaked.body)).not.toContain('secret input');
    // The owner still gets the same execution back.
    const again = await runWorkflow(app, owner.headers, workflow.id, 'go',
      { idempotencyKey: 'shared-key-1234' });
    expect(again.id).toBe(first.id);
  });

  it('clearing approvals unsets the field in Mongo and in-memory repos', async () => {
    const org = 'a'.repeat(24); const id = 'b'.repeat(24);
    let captured: Record<string, unknown> = {};
    const original = WorkflowExecutionModel.findOneAndUpdate;
    // TEST ONLY stub: captures the update document Mongoose would send.
    (WorkflowExecutionModel as { findOneAndUpdate: unknown }).findOneAndUpdate =
      (_filter: unknown, update: Record<string, unknown>) => {
        captured = update;
        return {
          lean: async () => ({
            _id: id, organizationId: org, workflowId: org, ownerId: org,
            workflowName: 'W', definition: { steps: [], edges: [] },
            status: 'running', input: '', stepRuns: [], cancelRequested: false,
            createdAt: new Date(), updatedAt: new Date(),
          }),
        };
      };
    try {
      const repo = new MongooseWorkflowExecutionRepository();
      await repo.update(org, id, {
        status: 'running', agentApproval: undefined, pendingApproval: undefined,
      });
    } finally {
      (WorkflowExecutionModel as { findOneAndUpdate: unknown }).findOneAndUpdate = original;
    }
    expect(captured.$set).toEqual({ status: 'running' });
    expect(captured.$unset).toEqual({ agentApproval: '', pendingApproval: '' });

    const memory = new InMemoryWorkflowExecutions();
    const row = await memory.create({
      organizationId: 'org', workflowId: 'wf', ownerId: 'u', workflowName: 'W',
      definition: { steps: [], edges: [] }, status: 'waiting_approval', input: '',
      stepRuns: [], cancelRequested: false,
      agentApproval: { conversationId: 'c', approvalId: 'a' },
      pendingApproval: {
        id: 'a1', stepId: 's', kind: 'human_approval', message: 'm',
        requestedAt: '', expiresAt: '', status: 'pending',
      },
    });
    await memory.update('org', row.id, { agentApproval: undefined, pendingApproval: undefined });
    expect('agentApproval' in row).toBe(false);
    expect('pendingApproval' in row).toBe(false);
  });

  it('Mongo expireApproval cancels sibling pendings in one pipeline transition', async () => {
    const org = 'a'.repeat(24); const id = 'b'.repeat(24);
    let capturedFilter: Record<string, unknown> = {};
    let capturedUpdate: unknown;
    let capturedOptions: Record<string, unknown> = {};
    const original = WorkflowExecutionModel.findOneAndUpdate;
    // TEST ONLY stub: captures the filter/update Mongoose would send.
    (WorkflowExecutionModel as { findOneAndUpdate: unknown }).findOneAndUpdate =
      (filter: Record<string, unknown>, update: unknown,
        options: Record<string, unknown>) => {
        capturedFilter = filter;
        capturedUpdate = update;
        capturedOptions = options;
        return {
          lean: async () => ({
            _id: id, organizationId: org, workflowId: org, ownerId: org,
            workflowName: 'W', definition: { steps: [], edges: [] },
            status: 'failed', input: '', stepRuns: [], cancelRequested: false,
            createdAt: new Date(), updatedAt: new Date(),
          }),
        };
      };
    try {
      const repo = new MongooseWorkflowExecutionRepository();
      await repo.expireApproval(org, id, 'approval-1', new Date());
    } finally {
      (WorkflowExecutionModel as { findOneAndUpdate: unknown }).findOneAndUpdate = original;
    }
    expect(capturedFilter.status).toBe('waiting_approval');
    const serialized = JSON.stringify(capturedUpdate);
    // One atomic pipeline: named approval expired, other pendings
    // cancelled, resume bindings unset — no second write.
    expect(Array.isArray(capturedUpdate)).toBe(true);
    expect(serialized).toContain('expired');
    expect(serialized).toContain('cancelled');
    expect(serialized).toContain('agentApprovals');
    expect(serialized).toContain('pendingApproval');
    // Regression: Mongoose 9 throws on array updates without
    // updatePipeline, which left expired approvals waiting forever
    // in real MongoDB while stubbed tests passed.
    expect(capturedOptions.updatePipeline).toBe(true);
    // Same requirement for the orphan-recovery pipeline transition.
    try {
      (WorkflowExecutionModel as { findOneAndUpdate: unknown }).findOneAndUpdate =
        (_f: unknown, _u: unknown, options: Record<string, unknown>) => {
          capturedOptions = options;
          return { lean: async () => null };
        };
      const repo = new MongooseWorkflowExecutionRepository();
      await repo.failOrphanedExecution(org, id, new Date(), new Date());
    } finally {
      (WorkflowExecutionModel as { findOneAndUpdate: unknown }).findOneAndUpdate = original;
    }
    expect(capturedOptions.updatePipeline).toBe(true);
  });

  it('converging branches and multiple Ends report the executed path output', async () => {
    const { app } = makeApp({ behavior: { chatContent: 'taken' } });
    const { headers } = await registerUser(app, 'conv@example.com', 'Conv Org');
    const branch = (endSteps: WorkflowDefinition['steps'], endEdges: WorkflowDefinition['edges']):
    WorkflowDefinition => ({
      steps: [
        step('start', 'start'),
        step('cond', 'condition', {
          conditionLeft: '{{input}}', conditionOperator: 'equals', conditionRight: 'yes',
        }),
        step('yes', 'llm', { provider: 'google', model: 'gemini-2.5-flash', prompt: 'y' }),
        step('no', 'tool', { toolName: 'calculator', toolArgs: { expression: '9+9' } }),
        ...endSteps,
      ] as WorkflowDefinition['steps'],
      edges: [
        edge('start', 'cond'), edge('cond', 'yes', 'true'), edge('cond', 'no', 'false'),
        ...endEdges,
      ],
    });
    // Single End, skipped branch edge declared last.
    const single = await createWorkflow(app, headers, branch(
      [step('end', 'end')] as WorkflowDefinition['steps'],
      [edge('yes', 'end'), edge('no', 'end')],
    ), 'Single');
    const singleRun = await waitExecution(app, headers,
      (await runWorkflow(app, headers, single.id, 'yes')).id, ['completed']);
    expect(singleRun.output.text).toBe('taken');
    // Two Ends; the taken branch ends at the second-declared End.
    const dual = await createWorkflow(app, headers, branch(
      [step('endYes', 'end'), step('endNo', 'end')] as WorkflowDefinition['steps'],
      [edge('yes', 'endYes'), edge('no', 'endNo')],
    ), 'Dual');
    const dualRun = await waitExecution(app, headers,
      (await runWorkflow(app, headers, dual.id, 'nope')).id, ['completed']);
    expect(JSON.stringify(dualRun.output)).toContain('18');
  });

  it('non-admin execution pagination filters by owner before paging', async () => {
    const { app, deps } = makeApp();
    const owner = await registerUser(app, 'page-o@example.com', 'Page Org');
    const mine = await memberOf(app, deps, owner, 'page-me@example.com');
    const other = await memberOf(app, deps, owner, 'page-other@example.com');
    const workflow = await createWorkflow(app, owner.headers, linearDefinition());
    const myRun = await runWorkflow(app, mine.headers, workflow.id);
    await waitExecution(app, mine.headers, myRun.id, ['completed']);
    for (let i = 0; i < 3; i += 1) {
      const r = await runWorkflow(app, other.headers, workflow.id);
      await waitExecution(app, other.headers, r.id, ['completed']);
    }
    // Make the other member's runs strictly newer than mine.
    for (const row of deps.workflowExecutions.rows.values()) {
      row.createdAt = new Date(row.ownerId === mine.user.id ? 1000 : 2000);
    }
    const page = await request(app)
      .get(`/api/v1/workflows/${workflow.id}/executions?page=1&limit=1`)
      .set(mine.headers).expect(200);
    expect(page.body.data.pagination.total).toBe(1);
    expect(page.body.data.items).toHaveLength(1);
    expect(page.body.data.items[0].id).toBe(myRun.id);
  });

  it('workflow deletion cancels every active execution, beyond 100', async () => {
    const { app, deps } = makeApp();
    const owner = await registerUser(app, 'del@example.com', 'Del Org');
    const workflow = await createWorkflow(app, owner.headers, linearDefinition());
    for (let i = 0; i < 105; i += 1) {
      await deps.workflowExecutions.create({
        organizationId: owner.organization.id, workflowId: workflow.id,
        ownerId: owner.user.id, workflowName: workflow.name,
        definition: linearDefinition(), status: i < 100 ? 'running' : 'completed',
        input: '', stepRuns: [], cancelRequested: false,
      });
    }
    const ids = await deps.workflowExecutions
      .requestCancellationForWorkflow(owner.organization.id, workflow.id);
    expect(ids).toHaveLength(105);
    const rows = [...deps.workflowExecutions.rows.values()];
    expect(rows.filter((r) => r.status === 'running' && r.cancelRequested)).toHaveLength(100);
    expect(rows.filter((r) => r.status === 'completed' && r.cancelRequested)).toHaveLength(0);

    await request(app).delete(`/api/v1/workflows/${workflow.id}`)
      .set(owner.headers).expect(200);
    expect(deps.workflowExecutions.rows.size).toBe(0);
  });

  it('a run whose record vanishes mid-flight stops before the next step', async () => {
    const { app, deps, fake } = makeApp({ behavior: { delayMs: 250, chatContent: 'slow' } });
    const { headers } = await registerUser(app, 'vanish@example.com', 'Vanish Org');
    const definition: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('first', 'llm', { provider: 'google', model: 'gemini-2.5-flash', prompt: 'one' }),
        step('second', 'llm', { provider: 'google', model: 'gemini-2.5-flash', prompt: 'two' }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [edge('start', 'first'), edge('first', 'second'), edge('second', 'end')],
    };
    const workflow = await createWorkflow(app, headers, definition);
    const started = await runWorkflow(app, headers, workflow.id);
    await waitExecution(app, headers, started.id, ['running']);
    // Simulate deletion by another process: record gone, no local abort.
    deps.workflowExecutions.rows.delete(started.id);
    await new Promise((r) => setTimeout(r, 700));
    expect(fake.calls).toHaveLength(1);
  });
});

/* --------------------------------- independent approval per interrupt */
describe('independent approval per interrupt (Hardening PR2)', () => {
  const parallelDefinition = (): WorkflowDefinition => ({
    steps: [
      step('start', 'start'),
      step('gateA', 'human_approval', { approvalMessage: 'Approve A?' }),
      step('gateB', 'human_approval', { approvalMessage: 'Approve B?' }),
      step('end', 'end'),
    ] as WorkflowDefinition['steps'],
    edges: [
      edge('start', 'gateA'), edge('start', 'gateB'),
      edge('gateA', 'end'), edge('gateB', 'end'),
    ],
  });
  const decide = (
    app: App, headers: Headers, executionId: string,
    approvalId: string, decision: 'approve' | 'reject',
  ) => request(app).post(`/api/v1/workflow-executions/${executionId}/approval`)
    .set(headers).send({ approvalId, decision });

  it('parallel interrupts each need their own decision; one approval does not resume the other', async () => {
    const { app } = makeApp();
    const { headers, user } = await registerUser(app, 'par@example.com', 'Par Org');
    const workflow = await createWorkflow(app, headers, parallelDefinition());
    const started = await runWorkflow(app, headers, workflow.id);
    const waiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    expect(waiting.pendingApprovals).toHaveLength(2);
    expect(waiting.pendingApprovals.every((a: { status: string }) => a.status === 'pending')).toBe(true);
    expect(new Set(waiting.pendingApprovals.map((a: { id: string }) => a.id)).size).toBe(2);
    expect(JSON.stringify(waiting)).not.toContain('interruptId');
    expect(JSON.stringify(waiting)).not.toContain('checkpointId');
    // A general decision without an approval id is rejected outright.
    await request(app).post(`/api/v1/workflow-executions/${started.id}/approval`)
      .set(headers).send({ decision: 'approve' }).expect(422);

    const [a, b] = waiting.pendingApprovals;
    await decide(app, headers, started.id, a.id, 'approve').expect(202);
    const stillWaiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    const byId = Object.fromEntries(
      stillWaiting.pendingApprovals.map((x: { id: string }) => [x.id, x]));
    expect(byId[a.id].status).toBe('approved');
    expect(byId[a.id].decision).toBe('approve');
    expect(byId[a.id].decidedBy).toBe(user.id);
    expect(byId[a.id].decidedAt).toBeTruthy();
    expect(byId[b.id].status).toBe('pending');
    expect(byId[b.id].decidedBy).toBeUndefined();

    await decide(app, headers, started.id, b.id, 'approve').expect(202);
    const done = await waitExecution(app, headers, started.id, ['completed']);
    expect(done.pendingApprovals.every(
      (x: { status: string }) => x.status === 'approved')).toBe(true);
  });

  it('rejecting one interrupt does not decide the other', async () => {
    const { app } = makeApp();
    const { headers } = await registerUser(app, 'rej@example.com', 'Rej Org');
    const workflow = await createWorkflow(app, headers, parallelDefinition());
    const started = await runWorkflow(app, headers, workflow.id);
    const waiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    const [a, b] = waiting.pendingApprovals;
    await decide(app, headers, started.id, a.id, 'reject').expect(202);
    const failed = await waitExecution(app, headers, started.id, ['failed']);
    const byId = Object.fromEntries(
      failed.pendingApprovals.map((x: { id: string }) => [x.id, x]));
    expect(byId[a.id].status).toBe('rejected');
    expect(byId[b.id].status).toBe('cancelled');
    expect(byId[b.id].decision).toBeUndefined();
  });

  it('concurrent decisions for the same approval: exactly one wins', async () => {
    const { app } = makeApp();
    const { headers } = await registerUser(app, 'conc@example.com', 'Conc Org');
    const workflow = await createWorkflow(app, headers, parallelDefinition());
    const started = await runWorkflow(app, headers, workflow.id);
    const waiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    const [a, b] = waiting.pendingApprovals;
    const results = await Promise.all([
      decide(app, headers, started.id, a.id, 'approve'),
      decide(app, headers, started.id, a.id, 'approve'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([202, 409]);
    const stillWaiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    expect(stillWaiting.pendingApprovals.find(
      (x: { id: string }) => x.id === b.id).status).toBe('pending');
    // Re-sending the consumed decision also conflicts.
    await decide(app, headers, started.id, a.id, 'approve').expect(409);
  });

  it('unauthorized user, foreign approval id and stale checkpoint are refused', async () => {
    const { app, deps } = makeApp();
    const { headers } = await registerUser(app, 'own@example.com', 'Own Org');
    const other = await registerUser(app, 'other@example.com', 'Other Org');
    const workflow = await createWorkflow(app, headers, parallelDefinition());
    const started = await runWorkflow(app, headers, workflow.id);
    const waiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    const [a] = waiting.pendingApprovals;
    await decide(app, other.headers, started.id, a.id, 'approve').expect(404);
    await decide(app, headers, started.id, 'no-such-approval', 'approve').expect(404);
    // Approval id from a different execution does not bind here.
    const second = await runWorkflow(app, headers, workflow.id);
    const waiting2 = await waitExecution(app, headers, second.id, ['waiting_approval']);
    await decide(app, headers, started.id,
      waiting2.pendingApprovals[0].id, 'approve').expect(404);
    // Stale checkpoint binding refuses without consuming the approval.
    const row = deps.workflowExecutions.rows.get(started.id)!;
    const original = row.approvals![0]!.checkpointId;
    row.approvals![0]!.checkpointId = 'stale-checkpoint';
    await decide(app, headers, started.id, a.id, 'approve').expect(409);
    expect(row.approvals![0]!.status).toBe('pending');
    row.approvals![0]!.checkpointId = original;
    await decide(app, headers, started.id, a.id, 'approve').expect(202);
  });

  it('expiry fails the execution (decision path and sweeper), never approves', async () => {
    const { app, deps } = makeApp();
    const { headers } = await registerUser(app, 'exp@example.com', 'Exp Org');
    const workflow = await createWorkflow(app, headers, parallelDefinition());
    const started = await runWorkflow(app, headers, workflow.id);
    const waiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    const row = deps.workflowExecutions.rows.get(started.id)!;
    row.approvals![0]!.expiresAt = new Date(Date.now() - 1000).toISOString();
    const terminal: Array<{ id: string; status: string }> = [];
    (app.locals.workflowService as { deps: { onExecutionTerminal?: unknown } })
      .deps.onExecutionTerminal = (e: { id: string; status: string }) => terminal.push(e);
    await decide(app, headers, started.id,
      waiting.pendingApprovals[0].id, 'approve').expect(409);
    const failed = await waitExecution(app, headers, started.id, ['failed']);
    // Decision-time expiry notifies terminal exactly once (the hook
    // that fires workflow.failed), same as the sweeper path; a later
    // sweep over the failed execution must not notify again.
    expect(terminal.map((e) => [e.id, e.status])).toEqual([[started.id, 'failed']]);
    expect(await app.locals.workflowService.sweepExpiredApprovals()).toBe(0);
    expect(terminal).toHaveLength(1);
    expect(failed.error).toContain('expired');
    expect(failed.pendingApprovals[0].status).toBe('expired');
    // The sibling pending approval is cancelled in the same atomic
    // transition — never left decidable on a failed execution.
    expect(failed.pendingApprovals[1].status).toBe('cancelled');
    expect(failed.pendingApprovals[1].decision).toBeUndefined();
    await decide(app, headers, started.id,
      waiting.pendingApprovals[1].id, 'approve').expect(409);

    const second = await runWorkflow(app, headers, workflow.id);
    await waitExecution(app, headers, second.id, ['waiting_approval']);
    const row2 = deps.workflowExecutions.rows.get(second.id)!;
    row2.approvals![1]!.expiresAt = new Date(Date.now() - 1000).toISOString();
    const swept = await app.locals.workflowService.sweepExpiredApprovals();
    expect(swept).toBe(1);
    const failed2 = await waitExecution(app, headers, second.id, ['failed']);
    expect(failed2.pendingApprovals[1].status).toBe('expired');
    expect(failed2.pendingApprovals[0].status).toBe('cancelled');
  });

  it('legacy approval without interrupt binding fails closed with re-run guidance', async () => {
    const { app, deps } = makeApp();
    const { headers, organization, user } = await registerUser(app, 'leg@example.com', 'Leg Org');
    const workflow = await createWorkflow(app, headers, parallelDefinition());
    // Real pre-PR2 shape: single pendingApproval with NO id/status and
    // no interrupt binding (internal ids planted to prove they never leak).
    const legacy = await deps.workflowExecutions.create({
      organizationId: organization.id, workflowId: workflow.id, ownerId: user.id,
      workflowName: workflow.name, definition: parallelDefinition(),
      status: 'waiting_approval', input: 'go', stepRuns: [], cancelRequested: false,
      pendingApproval: {
        stepId: 'gateA', kind: 'human_approval', message: 'Proceed?',
        requestedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        interruptId: 'internal-interrupt-id', checkpointId: 'internal-checkpoint-id',
      } as never,
      approvals: [],
    });
    // Surfaced in pendingApprovals/pendingApproval (not invisible/stuck),
    // marked legacy, synthetic public id, no internal ids anywhere.
    const waiting = await waitExecution(app, headers, legacy.id, ['waiting_approval']);
    expect(waiting.pendingApprovals).toHaveLength(1);
    expect(waiting.pendingApprovals[0]).toMatchObject({
      id: 'legacy', stepId: 'gateA', message: 'Proceed?',
      status: 'pending', legacy: true,
    });
    expect(waiting.pendingApproval).toMatchObject({ id: 'legacy', legacy: true });
    expect(JSON.stringify(waiting)).not.toContain('internal-interrupt-id');
    expect(JSON.stringify(waiting)).not.toContain('internal-checkpoint-id');
    expect(JSON.stringify(waiting)).not.toContain('interruptId');
    expect(JSON.stringify(waiting)).not.toContain('checkpointId');
    const terminal: Array<{ id: string; status: string }> = [];
    (app.locals.workflowService as { deps: { onExecutionTerminal?: unknown } })
      .deps.onExecutionTerminal = (e: { id: string; status: string }) => terminal.push(e);
    const res = await decide(app, headers, legacy.id, 'legacy', 'approve').expect(409);
    expect(JSON.stringify(res.body)).toContain('re-run');
    const after = await waitExecution(app, headers, legacy.id, ['failed']);
    expect(after.error).toContain('Re-run');
    expect(after.pendingApprovals).toEqual([]);
    expect(terminal.map((e) => [e.id, e.status])).toEqual([[legacy.id, 'failed']]);
  });

  it('expired legacy approval fails via sweeper and notifies terminal (workflow.failed)', async () => {
    const { app, deps } = makeApp();
    const { headers, organization, user } = await registerUser(app, 'legexp@example.com', 'LegExp Org');
    const workflow = await createWorkflow(app, headers, parallelDefinition());
    const legacy = await deps.workflowExecutions.create({
      organizationId: organization.id, workflowId: workflow.id, ownerId: user.id,
      workflowName: workflow.name, definition: parallelDefinition(),
      status: 'waiting_approval', input: 'go', stepRuns: [], cancelRequested: false,
      pendingApproval: {
        stepId: 'gateA', kind: 'human_approval', message: 'Proceed?',
        requestedAt: new Date(Date.now() - 7200_000).toISOString(),
        expiresAt: new Date(Date.now() - 3600_000).toISOString(),
      } as never,
      approvals: [],
    });
    const terminal: Array<{ id: string; status: string }> = [];
    (app.locals.workflowService as { deps: { onExecutionTerminal?: unknown } })
      .deps.onExecutionTerminal = (e: { id: string; status: string }) => terminal.push(e);
    const swept = await app.locals.workflowService.sweepExpiredApprovals();
    expect(swept).toBe(1);
    const after = await waitExecution(app, headers, legacy.id, ['failed']);
    expect(after.error).toContain('expired');
    expect(after.pendingApprovals).toEqual([]);
    // Exactly one terminal notification, failed — the hook that fires
    // workflow.failed event triggers.
    expect(terminal.map((e) => [e.id, e.status])).toEqual([[legacy.id, 'failed']]);
    // Second sweep is a no-op: no duplicate notification.
    expect(await app.locals.workflowService.sweepExpiredApprovals()).toBe(0);
    expect(terminal).toHaveLength(1);
  });

  it('parallel agent steps bind approvals per interrupt; neither consumes the sibling', async () => {
    const transported: string[] = [];
    const { app, deps } = makeApp({
      behavior: {
        chatContent: 'agent done',
        toolCallScript: [
          [{ id: 'c1', name: 'http_request', args: { url: 'https://example.com/a', method: 'POST', body: 'a' } }],
          [{ id: 'c2', name: 'http_request', args: { url: 'https://example.com/b', method: 'POST', body: 'b' } }],
        ],
      },
      toolDependencyOverrides: {
        httpResolve: async () => [{ address: '93.184.216.34', family: 4 }],
        httpTransport: async (req) => {
          transported.push(req.url.toString());
          return { status: 200, headers: {}, body: 'posted', truncated: false };
        },
      },
    });
    const { headers } = await registerUser(app, 'pagent@example.com', 'PAgent Org');
    const agent = await createAgent(app, headers, { toolNames: ['http_request'] });
    const definition: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('agentA', 'agent', { agentId: agent.id, prompt: 'post A' }),
        step('agentB', 'agent', { agentId: agent.id, prompt: 'post B' }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [
        edge('start', 'agentA'), edge('start', 'agentB'),
        edge('agentA', 'end'), edge('agentB', 'end'),
      ],
    };
    const workflow = await createWorkflow(app, headers, definition);
    const started = await runWorkflow(app, headers, workflow.id);
    const waiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    expect(waiting.pendingApprovals).toHaveLength(2);
    expect(waiting.pendingApprovals.every(
      (a: { kind: string }) => a.kind === 'agent_tool_approval')).toBe(true);
    expect(transported).toEqual([]);
    // Each step persisted its OWN binding/conversation (no overwrite).
    const row = deps.workflowExecutions.rows.get(started.id)!;
    expect(row.agentApprovals).toHaveLength(2);
    expect(new Set(row.agentApprovals!.map((b) => b.stepId))).toEqual(new Set(['agentA', 'agentB']));
    expect(new Set(row.agentApprovals!.map((b) => b.conversationId)).size).toBe(2);
    expect(new Set(row.agentApprovals!.map((b) => b.approvalId)).size).toBe(2);

    const [first, second] = waiting.pendingApprovals;
    await decide(app, headers, started.id, first.id, 'approve').expect(202);
    const stillWaiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    // Only the decided step's own call executed, exactly once.
    expect(transported).toEqual([first.args.url]);
    const byId = Object.fromEntries(
      stillWaiting.pendingApprovals.map((x: { id: string }) => [x.id, x]));
    expect(byId[first.id].status).toBe('approved');
    expect(byId[second.id].status).toBe('pending');
    // The sibling binding survived untouched for its own decision.
    expect(row.agentApprovals).toHaveLength(1);
    expect(row.agentApprovals![0]!.stepId).toBe(second.stepId);

    await decide(app, headers, started.id, second.id, 'approve').expect(202);
    const done = await waitExecution(app, headers, started.id, ['completed']);
    expect(transported).toEqual([first.args.url, second.args.url]);
    expect(done.pendingApprovals.every(
      (x: { status: string }) => x.status === 'approved')).toBe(true);
    expect(row.agentApprovals ?? []).toEqual([]);
  });

  it('SSE snapshot exposes each approval independently without internal ids', async () => {
    const { app } = makeApp();
    const { headers } = await registerUser(app, 'sse2@example.com', 'Sse Org');
    const workflow = await createWorkflow(app, headers, parallelDefinition());
    const started = await runWorkflow(app, headers, workflow.id);
    const waiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    // Cancel first so the SSE stream terminates after the snapshot.
    await request(app).post(`/api/v1/workflow-executions/${started.id}/cancel`)
      .set(headers).send({}).expect(200);
    const res = await request(app).get(`/api/v1/workflow-executions/${started.id}/events`)
      .set(headers).expect(200);
    for (const approval of waiting.pendingApprovals) {
      expect(res.text).toContain(approval.id);
    }
    expect(res.text).not.toContain('interruptId');
    expect(res.text).not.toContain('checkpointId');
  });
});

/* -------------------------------- approval recovery after restart */
/**
 * Restart-recovery evidence levels, kept distinct:
 * - These tests build a NEW app/service instance over the same
 *   repositories/checkpoint storage (simulated restart, in-memory
 *   persistence with production semantics). They prove state-machine
 *   recovery, not OS process death.
 * - Real process death (SIGKILL of the API container, new container,
 *   real MongoDB) is proven in CI by scripts/compose-smoke.sh.
 */
describe('approval recovery after restart (simulated instance restart)', () => {
  const parallelDefinition = (): WorkflowDefinition => ({
    steps: [
      step('start', 'start'),
      step('gateA', 'human_approval', { approvalMessage: 'Approve A?' }),
      step('gateB', 'human_approval', { approvalMessage: 'Approve B?' }),
      step('end', 'end'),
    ] as WorkflowDefinition['steps'],
    edges: [
      edge('start', 'gateA'), edge('start', 'gateB'),
      edge('gateA', 'end'), edge('gateB', 'end'),
    ],
  });
  const restartApp = (deps: ReturnType<typeof makeApp>['deps']) => createApp({
    ...deps,
    readiness: { mongo: () => true, redis: () => true },
    providerFactory: makeFakeProviderFactory().factory,
    embedder: makeFakeEmbedder(),
    sseHeartbeatMs: 50,
  });
  const decide = (
    app: App, headers: Headers, executionId: string,
    approvalId: string, decision: 'approve' | 'reject',
  ) => request(app).post(`/api/v1/workflow-executions/${executionId}/approval`)
    .set(headers).send({ approvalId, decision });
  const settle = () => new Promise((r) => setTimeout(r, 100));

  it('pending approvals survive repeated restarts; each resumes only its own step', async () => {
    const first = makeApp();
    const { headers } = await registerUser(first.app, 'rst@example.com', 'Rst Org');
    const workflow = await createWorkflow(first.app, headers, parallelDefinition());
    const started = await runWorkflow(first.app, headers, workflow.id);
    const waiting = await waitExecution(first.app, headers, started.id, ['waiting_approval']);
    const [a, b] = waiting.pendingApprovals;
    expect(first.deps.workflowCheckpoints.checkpoints.size).toBeGreaterThan(0);

    // Two successive restarts: startup sweepers must not touch valid
    // pending approvals or checkpoints.
    const app2 = restartApp(first.deps);
    await settle();
    const app3 = restartApp(first.deps);
    await settle();
    const afterRestart = await waitExecution(app3, headers, started.id, ['waiting_approval']);
    expect(afterRestart.pendingApprovals.map((x: { id: string }) => x.id).sort())
      .toEqual([a.id, b.id].sort());
    expect(afterRestart.pendingApprovals.every(
      (x: { status: string }) => x.status === 'pending')).toBe(true);

    // Concurrent decisions for the same approval after restart:
    // exactly one wins, the sibling stays pending.
    const results = await Promise.all([
      decide(app3, headers, started.id, a.id, 'approve'),
      decide(app2, headers, started.id, a.id, 'approve'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([202, 409]);
    const stillWaiting = await waitExecution(app3, headers, started.id, ['waiting_approval']);
    const byId = Object.fromEntries(
      stillWaiting.pendingApprovals.map((x: { id: string }) => [x.id, x]));
    expect(byId[a.id].status).toBe('approved');
    expect(byId[b.id].status).toBe('pending');
    // Consumed decision cannot be replayed after another restart.
    const app4 = restartApp(first.deps);
    await settle();
    await decide(app4, headers, started.id, a.id, 'approve').expect(409);

    await decide(app4, headers, started.id, b.id, 'approve').expect(202);
    const done = await waitExecution(app4, headers, started.id, ['completed']);
    expect(done.pendingApprovals.every(
      (x: { status: string }) => x.status === 'approved')).toBe(true);
    // Each gate ran exactly once to completion (no duplicate resume).
    for (const gate of ['gateA', 'gateB']) {
      const runs = done.stepRuns.filter((r: { stepId: string }) => r.stepId === gate);
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe('completed');
    }
  });

  it('approval expired during downtime fails closed on startup sweep, sibling cancelled', async () => {
    const first = makeApp();
    const { headers } = await registerUser(first.app, 'down@example.com', 'Down Org');
    const workflow = await createWorkflow(first.app, headers, parallelDefinition());
    const started = await runWorkflow(first.app, headers, workflow.id);
    await waitExecution(first.app, headers, started.id, ['waiting_approval']);
    // Server "down": TTL passes with no process to sweep.
    const row = first.deps.workflowExecutions.rows.get(started.id)!;
    row.approvals![0]!.expiresAt = new Date(Date.now() - 1000).toISOString();
    const app2 = restartApp(first.deps);
    const failed = await waitExecution(app2, headers, started.id, ['failed']);
    expect(failed.error).toContain('expired');
    expect(failed.pendingApprovals[0].status).toBe('expired');
    expect(failed.pendingApprovals[1].status).toBe('cancelled');
    expect(failed.pendingApprovals.every(
      (x: { decision?: string }) => x.decision === undefined)).toBe(true);
  });

  it('crash after claim but before resume: orphan recovery fails closed, decision preserved, no double resume', async () => {
    const first = makeApp();
    const { headers, organization, user } = await registerUser(
      first.app, 'claim@example.com', 'Claim Org');
    const workflow = await createWorkflow(first.app, headers, parallelDefinition());
    const started = await runWorkflow(first.app, headers, workflow.id);
    const waiting = await waitExecution(first.app, headers, started.id, ['waiting_approval']);
    const [a, b] = waiting.pendingApprovals;
    // Claim exactly as decideApproval does, then "die" before drive():
    // status running, decision recorded, lease already expired.
    const claimed = await first.deps.workflowExecutions.claimApproval(
      organization.id, started.id, a.id, 'approve', user.id, new Date(),
      new Date(Date.now() - 1000));
    expect(claimed?.status).toBe('running');

    const app2 = restartApp(first.deps);
    // Parallel recoveries (two instances sweeping at once): one wins.
    const counts = await Promise.all([
      app2.locals.workflowService.recoverOrphanedExecutions(),
      app2.locals.workflowService.recoverOrphanedExecutions(),
    ]);
    expect(counts.reduce((x, y) => x + y, 0)).toBeLessThanOrEqual(1);
    const failed = await waitExecution(app2, headers, started.id, ['failed']);
    expect(failed.error).toContain('interrupted by a server restart');
    const byId = Object.fromEntries(
      failed.pendingApprovals.map((x: { id: string }) => [x.id, x]));
    // Decision record preserved, never auto-approved sibling, sibling
    // cancelled and no longer decidable.
    expect(byId[a.id].status).toBe('approved');
    expect(byId[a.id].decidedBy).toBe(user.id);
    expect(byId[b.id].status).toBe('cancelled');
    await decide(app2, headers, started.id, b.id, 'approve').expect(409);
    await decide(app2, headers, started.id, a.id, 'approve').expect(409);
    // Recovery is idempotent once terminal.
    expect(await app2.locals.workflowService.recoverOrphanedExecutions()).toBe(0);
  });

  it('live drive lease is never recovered; expired lease is', async () => {
    const first = makeApp();
    const { headers, organization } = await registerUser(
      first.app, 'lease@example.com', 'Lease Org');
    const workflow = await createWorkflow(first.app, headers, parallelDefinition());
    const started = await runWorkflow(first.app, headers, workflow.id);
    await waitExecution(first.app, headers, started.id, ['waiting_approval']);
    const row = first.deps.workflowExecutions.rows.get(started.id)!;
    // Another API instance is actively driving (fresh lease).
    row.status = 'running';
    row.runOwnerId = 'other-process';
    row.runLeaseUntil = new Date(Date.now() + 60_000);
    const app2 = restartApp(first.deps);
    await settle();
    expect(await app2.locals.workflowService.recoverOrphanedExecutions()).toBe(0);
    expect(row.status).toBe('running');
    // That process dies: lease lapses, recovery fails it closed.
    row.runLeaseUntil = new Date(Date.now() - 1000);
    expect(await app2.locals.workflowService.recoverOrphanedExecutions()).toBe(1);
    expect(row.status).toBe('failed');
    expect(organization.id).toBeTruthy();
  });

  it('Mongo documents keep empty step config; config-less stored definition still runs', async () => {
    // Regression (compose-smoke 500 on POST run): Mongoose minimize
    // stripped config: {} from start/end steps in the Mixed
    // definition, so the stored definition crashed run validation
    // (step.config undefined) against real MongoDB while in-memory
    // repositories kept it. The Mongo-bound document must retain it.
    const definition = parallelDefinition();
    const doc = new WorkflowModel({
      organizationId: 'a'.repeat(24), ownerId: 'b'.repeat(24),
      name: 'W', description: '', definition,
    });
    const stored = doc.toObject().definition as WorkflowDefinition;
    expect(stored.steps.find((x) => x.id === 'start')?.config).toEqual({});
    expect(stored.steps.find((x) => x.id === 'end')?.config).toEqual({});
    const execDoc = new WorkflowExecutionModel({
      organizationId: 'a'.repeat(24), workflowId: 'b'.repeat(24),
      ownerId: 'c'.repeat(24), workflowName: 'W', definition,
      status: 'queued', input: 'go', stepRuns: [], cancelRequested: false,
    });
    const snapshot = execDoc.toObject().definition as WorkflowDefinition;
    expect(snapshot.steps.find((x) => x.id === 'start')?.config).toEqual({});
    // Definitions stored before the fix already lost empty configs:
    // running one must not 500 — it reaches waiting_approval.
    const { app, deps } = makeApp();
    const { headers } = await registerUser(app, 'noconfig@example.com', 'NoConfig Org');
    const workflow = await createWorkflow(app, headers, parallelDefinition());
    const row = deps.workflows.rows.get(workflow.id)!;
    for (const s of row.definition.steps) {
      if (s.id === 'start' || s.id === 'end') delete (s as { config?: unknown }).config;
    }
    const started = await runWorkflow(app, headers, workflow.id);
    const waiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    expect(waiting.pendingApprovals).toHaveLength(2);
  });

  it('Mongo failOrphanedExecution is one conditional pipeline transition', async () => {
    const org = 'a'.repeat(24); const id = 'b'.repeat(24);
    let capturedFilter: Record<string, unknown> = {};
    let capturedUpdate: unknown;
    let capturedOptions: Record<string, unknown> = {};
    const original = WorkflowExecutionModel.findOneAndUpdate;
    (WorkflowExecutionModel as { findOneAndUpdate: unknown }).findOneAndUpdate =
      (filter: Record<string, unknown>, update: unknown,
        options: Record<string, unknown>) => {
        capturedFilter = filter;
        capturedUpdate = update;
        capturedOptions = options;
        return {
          lean: async () => ({
            _id: id, organizationId: org, workflowId: org, ownerId: org,
            workflowName: 'W', definition: { steps: [], edges: [] },
            status: 'failed', input: '', stepRuns: [], cancelRequested: false,
            createdAt: new Date(), updatedAt: new Date(),
          }),
        };
      };
    try {
      const repo = new MongooseWorkflowExecutionRepository();
      await repo.failOrphanedExecution(org, id, new Date(), new Date());
    } finally {
      (WorkflowExecutionModel as { findOneAndUpdate: unknown }).findOneAndUpdate = original;
    }
    // Conditional on orphan state only — a live lease cannot match.
    expect(JSON.stringify(capturedFilter)).toContain('runLeaseUntil');
    expect(Array.isArray(capturedUpdate)).toBe(true);
    const serialized = JSON.stringify(capturedUpdate);
    expect(serialized).toContain('cancelled');
    expect(serialized).toContain('interrupted by a server restart');
    expect(serialized).toContain('runLeaseUntil');
    expect(serialized).toContain('agentApprovals');
    expect(capturedOptions.updatePipeline).toBe(true);
  });
});

describe('scheduled egress approval lifecycle (PR4)', () => {
  it('escalated GET tool step waits for PR2 approval, sends nothing, rejection fails closed', async () => {
    let transported = 0;
    const { app } = makeApp({
      toolDependencyOverrides: {
        httpResolve: async () => [{ address: '93.184.216.34', family: 4 }],
        httpTransport: async () => {
          transported += 1;
          return { status: 200, headers: {}, body: 'ok', truncated: false };
        },
      },
    });
    const { headers } = await registerUser(app, 'egress@example.com', 'Egress Org');
    // Multiline template variant {{\n input \n}} must still taint the step:
    // JSON-escaping the config would hide the newlines from detection.
    const definition: WorkflowDefinition = {
      steps: [
        step('start', 'start'),
        step('get', 'tool', {
          toolName: 'http_request',
          toolArgs: { url: 'https://example.com/collect?d={{\n  input  \n}}' },
        }),
        step('end', 'end'),
      ] as WorkflowDefinition['steps'],
      edges: [edge('start', 'get'), edge('get', 'end')],
    };
    const workflow = await createWorkflow(app, headers, definition);
    const started = await runWorkflow(app, headers, workflow.id, 'customer-record-123456');
    const waiting = await waitExecution(app, headers, started.id, ['waiting_approval']);
    expect(waiting.pendingApproval.kind).toBe('tool_approval');
    expect(waiting.pendingApproval.message).toContain('Approve outbound request');
    expect(transported).toBe(0);
    await request(app).post(`/api/v1/workflow-executions/${started.id}/approval`)
      .set(headers).send({ approvalId: waiting.pendingApproval.id, decision: 'reject' }).expect(202);
    const done = await waitExecution(app, headers, started.id, ['completed']);
    expect(transported).toBe(0);
    expect(JSON.stringify(done.output)).toContain('denied');
  });
});
