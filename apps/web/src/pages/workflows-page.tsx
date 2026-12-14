import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, Check, Loader2, Play, Plus, RotateCcw, Save,
  Square, Trash2, X,
} from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Input, Label, Select, Textarea } from '../components/ui/input';
import {
  ApiError, cancelWorkflowExecution, createWorkflow, decideWorkflowApproval,
  deleteWorkflow, getWorkflowExecution, listAgents, listKnowledgeBases, listProviders, listTools,
  listWorkflowExecutions, listWorkflows, rerunWorkflowExecution, runWorkflow,
  streamWorkflowExecution, updateWorkflow, validateWorkflow,
} from '../lib/api';
import type {
  Agent, KnowledgeBase, ProviderInfo, ToolInfo, Workflow, WorkflowDefinition,
  WorkflowExecution, WorkflowStep, WorkflowStepType, WorkflowValidationIssue,
} from '../lib/types';

const STEP_TYPES: Array<{ type: WorkflowStepType; label: string }> = [
  { type: 'start', label: 'Start' },
  { type: 'agent', label: 'Agent' },
  { type: 'llm', label: 'LLM' },
  { type: 'tool', label: 'Tool' },
  { type: 'condition', label: 'Condition' },
  { type: 'knowledge_search', label: 'Knowledge Search' },
  { type: 'memory', label: 'Memory' },
  { type: 'human_approval', label: 'Human Approval' },
  { type: 'end', label: 'End' },
];
const OPERATORS = [
  'equals', 'not_equals', 'contains', 'greater_than', 'greater_or_equal',
  'less_than', 'less_or_equal', 'truthy', 'falsy',
];

const newDefinition = (): WorkflowDefinition => ({
  steps: [
    { id: 'start', type: 'start', name: 'Start', config: {} },
    { id: 'end', type: 'end', name: 'End', config: {} },
  ],
  edges: [{ id: 'start-end', from: 'start', to: 'end' }],
});

function statusVariant(status: string): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'completed') return 'default';
  if (status === 'failed' || status === 'cancelled') return 'destructive';
  if (status === 'running' || status === 'waiting_approval') return 'secondary';
  return 'outline';
}

export function WorkflowsPage() {
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [definition, setDefinition] = useState<WorkflowDefinition>(newDefinition());
  const [issues, setIssues] = useState<WorkflowValidationIssue[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBase[]>([]);
  const [tools, setTools] = useState<ToolInfo[]>([]);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [executions, setExecutions] = useState<WorkflowExecution[]>([]);
  const [execution, setExecution] = useState<WorkflowExecution | null>(null);
  const [runInput, setRunInput] = useState('');
  const [newStepType, setNewStepType] = useState<WorkflowStepType>('agent');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const watchAbort = useRef<AbortController | null>(null);

  const fail = (cause: unknown) =>
    setError(cause instanceof ApiError ? cause.message : 'Something went wrong.');

  const loadExecutions = useCallback(async (workflowId: string) => {
    try {
      const page = await listWorkflowExecutions(workflowId);
      setExecutions(page.items);
    } catch { /* list is best-effort beside the monitor */ }
  }, []);

  const openWorkflow = useCallback((workflow: Workflow | null) => {
    watchAbort.current?.abort();
    setExecution(null);
    setIssues([]);
    setError(null);
    setNotice(null);
    if (workflow) {
      setSelectedId(workflow.id);
      setName(workflow.name);
      setDescription(workflow.description);
      setDefinition(structuredClone(workflow.definition));
      void loadExecutions(workflow.id);
    } else {
      setSelectedId(null);
      setName('');
      setDescription('');
      setDefinition(newDefinition());
      setExecutions([]);
    }
  }, [loadExecutions]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [wf, ag, kb, tl, pr] = await Promise.all([
          listWorkflows(), listAgents({ limit: 100 }), listKnowledgeBases(),
          listTools().catch(() => []), listProviders().catch(() => []),
        ]);
        if (cancelled) return;
        setWorkflows(wf.items);
        setAgents(ag.items);
        setKnowledgeBases(kb.items);
        setTools(tl);
        setProviders(pr);
        if (wf.items[0]) openWorkflow(wf.items[0]);
      } catch (cause) {
        if (!cancelled) fail(cause);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; watchAbort.current?.abort(); };
  }, [openWorkflow]);

  const watch = useCallback((executionId: string) => {
    watchAbort.current?.abort();
    const controller = new AbortController();
    watchAbort.current = controller;
    void streamWorkflowExecution(executionId, (next) => {
      setExecution(next);
      setExecutions((prev) => {
        const rest = prev.filter((e) => e.id !== next.id);
        return [next, ...rest];
      });
    }, controller.signal).catch(() => undefined);
  }, []);

  /* ---------------------------------------------------------- builder */
  const patchStep = (stepId: string, patch: Partial<WorkflowStep>) =>
    setDefinition((d) => ({
      ...d,
      steps: d.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s)),
    }));
  const patchConfig = (stepId: string, patch: Partial<WorkflowStep['config']>) =>
    setDefinition((d) => ({
      ...d,
      steps: d.steps.map((s) =>
        s.id === stepId ? { ...s, config: { ...s.config, ...patch } } : s),
    }));

  const addStep = () => {
    const base = newStepType.replace(/_/g, '-');
    let id = base;
    let n = 2;
    while (definition.steps.some((s) => s.id === id)) { id = `${base}-${n}`; n += 1; }
    const label = STEP_TYPES.find((t) => t.type === newStepType)?.label ?? newStepType;
    const config: WorkflowStep['config'] = {};
    if (newStepType === 'agent' || newStepType === 'memory') config.agentId = agents[0]?.id;
    if (newStepType === 'agent') config.prompt = '{{input}}';
    if (newStepType === 'llm') {
      const provider = providers.find((p) => p.configured) ?? providers[0];
      config.provider = provider?.name ?? 'google';
      config.model = provider?.defaultModel ?? 'gemini-2.5-flash';
      config.prompt = '{{input}}';
    }
    if (newStepType === 'tool') { config.toolName = tools[0]?.name ?? 'calculator'; config.toolArgs = {}; }
    if (newStepType === 'condition') {
      config.conditionLeft = '{{input}}';
      config.conditionOperator = 'contains';
      config.conditionRight = '';
    }
    if (newStepType === 'knowledge_search') {
      config.knowledgeBaseIds = knowledgeBases[0] ? [knowledgeBases[0].id] : [];
      config.query = '{{input}}';
    }
    if (newStepType === 'memory') { config.memoryAction = 'read'; config.query = '{{input}}'; }
    if (newStepType === 'human_approval') config.approvalMessage = 'Approve continuing?';
    setDefinition((d) => ({
      ...d,
      steps: [...d.steps, { id, type: newStepType, name: label, config }],
    }));
  };

  const removeStep = (stepId: string) =>
    setDefinition((d) => ({
      steps: d.steps.filter((s) => s.id !== stepId),
      edges: d.edges.filter((e) => e.from !== stepId && e.to !== stepId),
    }));

  const moveStep = (stepId: string, delta: number) =>
    setDefinition((d) => {
      const steps = [...d.steps];
      const index = steps.findIndex((s) => s.id === stepId);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= steps.length) return d;
      [steps[index], steps[target]] = [steps[target]!, steps[index]!];
      return { ...d, steps };
    });

  const addEdge = () => {
    const from = definition.steps[0]?.id ?? '';
    const to = definition.steps[1]?.id ?? from;
    setDefinition((d) => ({
      ...d,
      edges: [...d.edges, { id: `edge-${Date.now()}`, from, to }],
    }));
  };

  const validate = async (): Promise<boolean> => {
    try {
      const result = await validateWorkflow(definition);
      setIssues(result.issues);
      if (result.valid) setNotice('Workflow definition is valid.');
      return result.valid;
    } catch (cause) {
      fail(cause);
      return false;
    }
  };

  const save = async () => {
    setBusy(true); setError(null); setNotice(null);
    try {
      if (!(await validate())) return;
      const saved = selectedId
        ? await updateWorkflow(selectedId, { name, description, definition })
        : await createWorkflow({ name: name || 'Untitled workflow', description, definition });
      setWorkflows((prev) => [saved, ...prev.filter((w) => w.id !== saved.id)]);
      setSelectedId(saved.id);
      setNotice('Workflow saved.');
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!selectedId) return;
    setBusy(true);
    try {
      await deleteWorkflow(selectedId);
      setWorkflows((prev) => prev.filter((w) => w.id !== selectedId));
      openWorkflow(null);
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    if (!selectedId) { setError('Save the workflow before running it.'); return; }
    setBusy(true); setError(null);
    try {
      const started = await runWorkflow(selectedId, runInput);
      setExecution(started);
      watch(started.id);
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(false);
    }
  };

  const decide = async (approvalId: string, decision: 'approve' | 'reject') => {
    if (!execution) return;
    setBusy(true); setError(null);
    try {
      const next = await decideWorkflowApproval(execution.id, approvalId, decision);
      setExecution(next);
      watch(next.id);
    } catch (cause) {
      fail(cause);
      // A rejected decision can still have moved the execution (legacy
      // fail-closed, expiry): refresh so the card/Re-run state is real.
      await getWorkflowExecution(execution.id).then(setExecution).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" aria-hidden /> Loading workflows…
      </p>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Workflows</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Multi-step automations orchestrated by LangGraph: chain agents, tools,
          knowledge and memory, branch on conditions, and pause for human approval.
          Templates: <code>{'{{input}}'}</code> and <code>{'{{steps.<id>.output}}'}</code>.
        </p>
      </div>
      {error && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-md border px-3 py-2 text-sm">{notice}</p>
      )}

      <div className="grid gap-6 lg:grid-cols-[280px_1fr]">
        {/* ------------------------------------------------ workflow list */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Your workflows</CardTitle>
            <CardDescription>Saved in this organization.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <Button type="button" variant="outline" className="w-full"
              onClick={() => openWorkflow(null)}>
              <Plus aria-hidden /> New workflow
            </Button>
            {workflows.length === 0 && (
              <p className="text-sm text-muted-foreground">No workflows yet. Build your first one.</p>
            )}
            {workflows.map((workflow) => (
              <button key={workflow.id} type="button"
                onClick={() => openWorkflow(workflow)}
                aria-current={workflow.id === selectedId || undefined}
                className={`w-full rounded-md border px-3 py-2 text-start text-sm ${
                  workflow.id === selectedId ? 'border-primary bg-primary/10' : 'hover:bg-accent'}`}>
                <span className="block font-medium">{workflow.name}</span>
                <span className="block text-xs text-muted-foreground">
                  {workflow.definition.steps.length} steps
                </span>
              </button>
            ))}
          </CardContent>
        </Card>

        {/* ----------------------------------------------------- builder */}
        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Workflow builder</CardTitle>
              <CardDescription>
                Add steps, connect them, then validate and save. Condition steps need
                true/false connections; several outgoing connections run in parallel.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="wf-name">Name</Label>
                  <Input id="wf-name" value={name} onChange={(e) => setName(e.target.value)}
                    placeholder="Support triage" />
                </div>
                <div>
                  <Label htmlFor="wf-desc">Description</Label>
                  <Input id="wf-desc" value={description}
                    onChange={(e) => setDescription(e.target.value)} />
                </div>
              </div>

              <ol className="space-y-3">
                {definition.steps.map((step, index) => (
                  <li key={step.id} className="rounded-lg border p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary">{step.type}</Badge>
                      <code className="text-xs text-muted-foreground">{step.id}</code>
                      <Input aria-label={`Name of step ${step.id}`} value={step.name}
                        className="h-8 w-44"
                        onChange={(e) => patchStep(step.id, { name: e.target.value })} />
                      <span className="ms-auto flex gap-1">
                        <Button type="button" variant="ghost" size="icon"
                          aria-label={`Move ${step.name} up`} disabled={index === 0}
                          onClick={() => moveStep(step.id, -1)}>
                          <ArrowUp aria-hidden />
                        </Button>
                        <Button type="button" variant="ghost" size="icon"
                          aria-label={`Move ${step.name} down`}
                          disabled={index === definition.steps.length - 1}
                          onClick={() => moveStep(step.id, 1)}>
                          <ArrowDown aria-hidden />
                        </Button>
                        <Button type="button" variant="ghost" size="icon"
                          aria-label={`Delete step ${step.name}`}
                          onClick={() => removeStep(step.id)}>
                          <Trash2 aria-hidden />
                        </Button>
                      </span>
                    </div>
                    <StepConfigFields step={step} agents={agents}
                      knowledgeBases={knowledgeBases} tools={tools} providers={providers}
                      onChange={(patch) => patchConfig(step.id, patch)} />
                  </li>
                ))}
              </ol>

              <div className="flex flex-wrap items-end gap-2">
                <div>
                  <Label htmlFor="wf-new-step">Step type</Label>
                  <Select id="wf-new-step" value={newStepType}
                    onChange={(e) => setNewStepType(e.target.value as WorkflowStepType)}>
                    {STEP_TYPES.map((t) => (
                      <option key={t.type} value={t.type}>{t.label}</option>
                    ))}
                  </Select>
                </div>
                <Button type="button" variant="outline" onClick={addStep}>
                  <Plus aria-hidden /> Add step
                </Button>
              </div>

              <div>
                <h3 className="text-sm font-medium">Connections</h3>
                <ul className="mt-2 space-y-2">
                  {definition.edges.map((edge) => (
                    <li key={edge.id} className="flex flex-wrap items-center gap-2">
                      <Select aria-label="Connection from" value={edge.from} className="w-40"
                        onChange={(e) => setDefinition((d) => ({
                          ...d,
                          edges: d.edges.map((x) => x.id === edge.id ? { ...x, from: e.target.value } : x),
                        }))}>
                        {definition.steps.map((s) => (
                          <option key={s.id} value={s.id}>{s.name} ({s.id})</option>
                        ))}
                      </Select>
                      <span aria-hidden>→</span>
                      <Select aria-label="Connection to" value={edge.to} className="w-40"
                        onChange={(e) => setDefinition((d) => ({
                          ...d,
                          edges: d.edges.map((x) => x.id === edge.id ? { ...x, to: e.target.value } : x),
                        }))}>
                        {definition.steps.map((s) => (
                          <option key={s.id} value={s.id}>{s.name} ({s.id})</option>
                        ))}
                      </Select>
                      <Select aria-label="Connection label" value={edge.label ?? ''} className="w-32"
                        onChange={(e) => setDefinition((d) => ({
                          ...d,
                          edges: d.edges.map((x) => x.id === edge.id
                            ? { ...x, label: e.target.value || undefined } : x),
                        }))}>
                        <option value="">(no label)</option>
                        <option value="true">true</option>
                        <option value="false">false</option>
                      </Select>
                      <Button type="button" variant="ghost" size="icon"
                        aria-label="Delete connection"
                        onClick={() => setDefinition((d) => ({
                          ...d, edges: d.edges.filter((x) => x.id !== edge.id),
                        }))}>
                        <Trash2 aria-hidden />
                      </Button>
                    </li>
                  ))}
                </ul>
                <Button type="button" variant="outline" size="sm" className="mt-2" onClick={addEdge}>
                  <Plus aria-hidden /> Add connection
                </Button>
              </div>

              {issues.length > 0 && (
                <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
                  <p className="text-sm font-medium">Fix these problems before running:</p>
                  <ul className="mt-1 list-inside list-disc text-sm">
                    {issues.map((issue, i) => <li key={i}>{issue.message}</li>)}
                  </ul>
                </div>
              )}

              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" disabled={busy}
                  onClick={() => void validate()}>
                  Validate
                </Button>
                <Button type="button" disabled={busy} onClick={() => void save()}>
                  {busy ? <Loader2 className="animate-spin" aria-hidden /> : <Save aria-hidden />}
                  Save workflow
                </Button>
                {selectedId && (
                  <Button type="button" variant="destructive" disabled={busy}
                    onClick={() => void remove()}>
                    <Trash2 aria-hidden /> Delete
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>

          {/* ------------------------------------------------ run + monitor */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Run &amp; execution monitor</CardTitle>
              <CardDescription>
                Executions stream live over SSE. Sensitive tool calls and approval
                steps pause here for your decision.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-56 flex-1">
                  <Label htmlFor="wf-input">Run input</Label>
                  <Input id="wf-input" value={runInput}
                    onChange={(e) => setRunInput(e.target.value)}
                    placeholder="Input passed to the Start step" />
                </div>
                <Button type="button" disabled={busy || !selectedId} onClick={() => void run()}>
                  <Play aria-hidden /> Run workflow
                </Button>
              </div>

              {executions.length > 0 && (
                <ul className="space-y-1">
                  {executions.map((item) => (
                    <li key={item.id}>
                      <button type="button"
                        className="flex w-full items-center gap-2 rounded-md border px-3 py-2 text-start text-sm hover:bg-accent"
                        onClick={() => { setExecution(item); watch(item.id); }}>
                        <Badge variant={statusVariant(item.status)}>{item.status}</Badge>
                        <span className="truncate">{item.input || '(no input)'}</span>
                        <span className="ms-auto text-xs text-muted-foreground">
                          {new Date(item.createdAt).toLocaleString()}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              {execution && (
                <div className="space-y-3 rounded-lg border p-3" aria-live="polite">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={statusVariant(execution.status)}>{execution.status}</Badge>
                    <code className="text-xs text-muted-foreground">{execution.id}</code>
                    <span className="ms-auto flex gap-2">
                      {(execution.status === 'running' || execution.status === 'waiting_approval'
                        || execution.status === 'queued') && (
                        <Button type="button" variant="outline" size="sm" disabled={busy}
                          onClick={() => void cancelWorkflowExecution(execution.id)
                            .then(setExecution).catch(fail)}>
                          <Square aria-hidden /> Stop
                        </Button>
                      )}
                      {['completed', 'failed', 'cancelled'].includes(execution.status) && (
                        <Button type="button" variant="outline" size="sm" disabled={busy}
                          onClick={() => void rerunWorkflowExecution(execution.id, true)
                            .then((next) => { setExecution(next); watch(next.id); }).catch(fail)}>
                          <RotateCcw aria-hidden /> Re-run
                        </Button>
                      )}
                    </span>
                  </div>
                  {execution.error && (
                    <p role="alert" className="text-sm text-destructive">{execution.error}</p>
                  )}
                  {(execution.pendingApprovals ?? [])
                    .filter((a) => a.status === 'pending')
                    .map((approval) => (
                    <div key={approval.id} className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3">
                      <p className="text-sm font-medium">Approval required</p>
                      <p className="mt-1 text-sm">{approval.message}</p>
                      {approval.args && (
                        <pre className="mt-2 overflow-x-auto text-xs">
                          {JSON.stringify(approval.args, null, 2)}
                        </pre>
                      )}
                      {approval.legacy ? (
                        <>
                          <p className="mt-2 text-sm text-muted-foreground">
                            This approval predates independent approval tracking and
                            cannot be resumed safely. Ending it fails this execution;
                            re-run the workflow for a fresh approval.
                          </p>
                          <div className="mt-3 flex gap-2">
                            <Button type="button" size="sm" variant="destructive" disabled={busy}
                              onClick={() => void decide(approval.id, 'reject')}>
                              <X aria-hidden /> Fail execution (re-run required)
                            </Button>
                          </div>
                        </>
                      ) : (
                        <div className="mt-3 flex gap-2">
                          <Button type="button" size="sm" disabled={busy}
                            onClick={() => void decide(approval.id, 'approve')}>
                            <Check aria-hidden /> Approve
                          </Button>
                          <Button type="button" size="sm" variant="destructive" disabled={busy}
                            onClick={() => void decide(approval.id, 'reject')}>
                            <X aria-hidden /> Reject
                          </Button>
                        </div>
                      )}
                    </div>
                  ))}
                  <ol className="space-y-2">
                    {execution.stepRuns.map((runStep) => (
                      <li key={runStep.stepId} className="rounded-md border px-3 py-2 text-sm">
                        <span className="flex flex-wrap items-center gap-2">
                          <Badge variant={statusVariant(runStep.status)}>{runStep.status}</Badge>
                          <span className="font-medium">{runStep.name}</span>
                          <span className="text-xs text-muted-foreground">{runStep.type}</span>
                          {runStep.durationMs !== undefined && (
                            <span className="ms-auto text-xs text-muted-foreground">
                              {runStep.durationMs} ms
                            </span>
                          )}
                        </span>
                        {runStep.error && (
                          <p className="mt-1 text-destructive">{runStep.error}</p>
                        )}
                        {runStep.output !== undefined && (
                          <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap text-xs">
                            {typeof runStep.output === 'string'
                              ? runStep.output
                              : JSON.stringify(runStep.output, null, 2)}
                          </pre>
                        )}
                      </li>
                    ))}
                  </ol>
                  {execution.output !== undefined && (
                    <div>
                      <h3 className="text-sm font-medium">Final output</h3>
                      <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 text-xs">
                        {JSON.stringify(execution.output, null, 2)}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

function StepConfigFields(props: {
  step: WorkflowStep;
  agents: Agent[];
  knowledgeBases: KnowledgeBase[];
  tools: ToolInfo[];
  providers: ProviderInfo[];
  onChange: (patch: Partial<WorkflowStep['config']>) => void;
}) {
  const { step, agents, knowledgeBases, tools, providers, onChange } = props;
  const c = step.config;
  const field = (label: string, control: React.ReactNode) => (
    <div>
      <Label>{label}</Label>
      {control}
    </div>
  );
  const agentSelect = (value: string | undefined, required: boolean) => (
    <Select aria-label={`${step.name} agent`} value={value ?? ''}
      onChange={(e) => onChange({ agentId: e.target.value || undefined })}>
      {!required && <option value="">(no agent context)</option>}
      {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
    </Select>
  );

  switch (step.type) {
    case 'agent':
      return (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {field('Agent', agentSelect(c.agentId, true))}
          {field('Prompt', (
            <Textarea aria-label={`${step.name} prompt`} value={c.prompt ?? ''}
              onChange={(e) => onChange({ prompt: e.target.value })} />
          ))}
        </div>
      );
    case 'llm': {
      const provider = providers.find((p) => p.name === c.provider);
      return (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {field('Provider', (
            <Select aria-label={`${step.name} provider`} value={c.provider ?? 'google'}
              onChange={(e) => {
                const next = providers.find((p) => p.name === e.target.value);
                onChange({
                  provider: e.target.value as WorkflowStep['config']['provider'],
                  model: next?.defaultModel,
                });
              }}>
              {(providers.length ? providers : [{ name: 'google' } as ProviderInfo]).map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}{p.configured === false ? ' (not configured)' : ''}
                </option>
              ))}
            </Select>
          ))}
          {field('Model', (
            <Select aria-label={`${step.name} model`} value={c.model ?? ''}
              onChange={(e) => onChange({ model: e.target.value })}>
              {(provider?.models ?? [c.model ?? 'gemini-2.5-flash']).map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </Select>
          ))}
          {field('Prompt', (
            <Textarea aria-label={`${step.name} prompt`} value={c.prompt ?? ''}
              onChange={(e) => onChange({ prompt: e.target.value })} />
          ))}
        </div>
      );
    }
    case 'tool':
      return (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {field('Tool', (
            <Select aria-label={`${step.name} tool`} value={c.toolName ?? ''}
              onChange={(e) => onChange({ toolName: e.target.value })}>
              {tools.map((t) => (
                <option key={t.name} value={t.name}>
                  {t.title}{t.configured ? '' : ' (not configured)'}
                  {t.orgEnabled ? '' : ' (disabled)'}
                </option>
              ))}
            </Select>
          ))}
          {field('Agent context (for knowledge/memory tools)', agentSelect(c.agentId, false))}
          {field('Arguments (JSON, templates allowed)', (
            <Textarea aria-label={`${step.name} arguments`}
              defaultValue={JSON.stringify(c.toolArgs ?? {}, null, 2)}
              onBlur={(e) => {
                try { onChange({ toolArgs: JSON.parse(e.target.value || '{}') }); } catch { /* keep */ }
              }} />
          ))}
        </div>
      );
    case 'condition':
      return (
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          {field('Left value (template)', (
            <Input aria-label={`${step.name} left`} value={c.conditionLeft ?? ''}
              onChange={(e) => onChange({ conditionLeft: e.target.value })} />
          ))}
          {field('Operator', (
            <Select aria-label={`${step.name} operator`} value={c.conditionOperator ?? 'contains'}
              onChange={(e) => onChange({ conditionOperator: e.target.value })}>
              {OPERATORS.map((op) => <option key={op} value={op}>{op}</option>)}
            </Select>
          ))}
          {field('Right value', (
            <Input aria-label={`${step.name} right`} value={c.conditionRight ?? ''}
              onChange={(e) => onChange({ conditionRight: e.target.value })} />
          ))}
        </div>
      );
    case 'knowledge_search':
      return (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div>
            <Label>Knowledge bases</Label>
            <div className="space-y-1">
              {knowledgeBases.map((kb) => (
                <label key={kb.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox"
                    checked={(c.knowledgeBaseIds ?? []).includes(kb.id)}
                    onChange={(e) => onChange({
                      knowledgeBaseIds: e.target.checked
                        ? [...(c.knowledgeBaseIds ?? []), kb.id]
                        : (c.knowledgeBaseIds ?? []).filter((id) => id !== kb.id),
                    })} />
                  {kb.name}
                </label>
              ))}
              {knowledgeBases.length === 0 && (
                <p className="text-sm text-muted-foreground">No knowledge bases yet.</p>
              )}
            </div>
          </div>
          {field('Query', (
            <Textarea aria-label={`${step.name} query`} value={c.query ?? ''}
              onChange={(e) => onChange({ query: e.target.value })} />
          ))}
        </div>
      );
    case 'memory':
      return (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {field('Agent', agentSelect(c.agentId, true))}
          {field('Action', (
            <Select aria-label={`${step.name} action`} value={c.memoryAction ?? 'read'}
              onChange={(e) => onChange({ memoryAction: e.target.value as 'read' | 'write' })}>
              <option value="read">Read (recall)</option>
              <option value="write">Write (remember)</option>
            </Select>
          ))}
          {c.memoryAction === 'write'
            ? field('Content to remember', (
              <Textarea aria-label={`${step.name} content`} value={c.memoryContent ?? ''}
                onChange={(e) => onChange({ memoryContent: e.target.value })} />
            ))
            : field('Query', (
              <Textarea aria-label={`${step.name} query`} value={c.query ?? ''}
                onChange={(e) => onChange({ query: e.target.value })} />
            ))}
        </div>
      );
    case 'human_approval':
      return (
        <div className="mt-3">
          {field('Approval message', (
            <Input aria-label={`${step.name} message`} value={c.approvalMessage ?? ''}
              onChange={(e) => onChange({ approvalMessage: e.target.value })} />
          ))}
        </div>
      );
    default:
      return null;
  }
}
