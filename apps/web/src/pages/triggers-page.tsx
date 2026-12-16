import { useCallback, useEffect, useState } from 'react';
import {
  CalendarClock, Loader2, Play, Plus, RotateCcw, Trash2, Webhook, Zap,
} from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Input, Label, Select, Textarea } from '../components/ui/input';
import {
  ApiError, cancelTriggerJob, createTrigger, deleteTrigger, fireTrigger,
  listTriggerEvents, listTriggerJobs, listTriggers, listWorkflows,
  retryTriggerJob, rotateWebhookSecret, updateTrigger,
} from '../lib/api';
import type {
  TriggerEventRecord, TriggerJob, TriggerType, WebhookSecretOnce,
  Workflow, WorkflowTrigger,
} from '../lib/types';

const TYPE_LABELS: Record<TriggerType, string> = {
  manual: 'Manual',
  schedule: 'Schedule (cron)',
  webhook: 'Webhook',
  event: 'Event',
};
const COMMON_ZONES = [
  'UTC', 'Asia/Dubai', 'Asia/Riyadh', 'Africa/Cairo', 'Europe/London',
  'Europe/Berlin', 'America/New_York', 'America/Chicago', 'America/Los_Angeles',
  'Asia/Karachi', 'Asia/Kolkata', 'Asia/Singapore', 'Australia/Sydney',
];

function statusVariant(status: string): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'succeeded' || status === 'processed') return 'default';
  if (status === 'dead_letter' || status === 'failed') return 'destructive';
  if (status === 'running' || status === 'queued') return 'secondary';
  return 'outline';
}
const fmt = (iso?: string) => (iso ? new Date(iso).toLocaleString() : '—');

/**
 * Triggers & scheduling (Phase 6): manage manual/schedule/webhook/event
 * triggers, see next/last runs, job history with retry, and the event
 * log. Webhook secrets are shown exactly once at creation/rotation and
 * never again — the page cannot display what the API never returns.
 */
export function TriggersPage() {
  const [triggers, setTriggers] = useState<WorkflowTrigger[]>([]);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [events, setEvents] = useState<TriggerEventRecord[]>([]);
  const [jobs, setJobs] = useState<TriggerJob[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [issuedSecret, setIssuedSecret] = useState<WebhookSecretOnce | null>(null);

  const [name, setName] = useState('');
  const [workflowId, setWorkflowId] = useState('');
  const [type, setType] = useState<TriggerType>('schedule');
  const [cronExpression, setCronExpression] = useState('0 9 * * *');
  const [timeZone, setTimeZone] = useState('Asia/Dubai');
  const [eventType, setEventType] = useState('workflow.completed');
  const [sourceWorkflowId, setSourceWorkflowId] = useState('');
  const [input, setInput] = useState('');
  const [concurrencyPolicy, setConcurrencyPolicy] =
    useState<WorkflowTrigger['concurrencyPolicy']>('skip_if_running');

  const fail = (cause: unknown) =>
    setError(cause instanceof ApiError ? cause.message : 'Something went wrong.');

  const load = useCallback(async () => {
    try {
      const [triggerPage, workflowPage, eventPage] = await Promise.all([
        listTriggers(), listWorkflows(), listTriggerEvents(),
      ]);
      setTriggers(triggerPage.items);
      setWorkflows(workflowPage.items);
      setEvents(eventPage.items);
      if (!workflowId && workflowPage.items[0]) setWorkflowId(workflowPage.items[0].id);
    } catch (cause) {
      fail(cause);
    } finally {
      setLoading(false);
    }
  }, [workflowId]);

  useEffect(() => { void load(); }, [load]);

  const loadJobs = useCallback(async (triggerId: string) => {
    try {
      const page = await listTriggerJobs(triggerId);
      setJobs(page.items);
    } catch { /* history is best-effort beside the list */ }
  }, []);

  useEffect(() => {
    if (selectedId) void loadJobs(selectedId);
  }, [selectedId, loadJobs]);

  const workflowName = (id: string) =>
    workflows.find((w) => w.id === id)?.name ?? id;

  async function act(fn: () => Promise<void>, message?: string) {
    setBusy(true); setError(null); setNotice(null);
    try {
      await fn();
      if (message) setNotice(message);
      await load();
      if (selectedId) await loadJobs(selectedId);
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(false);
    }
  }

  const create = () => act(async () => {
    const result = await createTrigger({
      workflowId, name: name.trim(), type, input, concurrencyPolicy,
      cronExpression: type === 'schedule' ? cronExpression.trim() : undefined,
      timeZone: type === 'schedule' ? timeZone : undefined,
      eventType: type === 'event' ? eventType.trim() : undefined,
      // Source must differ from the target (fan-out skips self-events,
      // so source === target could never fire; the API rejects it).
      sourceWorkflowId: type === 'event' && eventType.trim().startsWith('workflow.')
        && sourceWorkflowId && sourceWorkflowId !== workflowId
        ? sourceWorkflowId : undefined,
    });
    setIssuedSecret(result.webhook ?? null);
    setSelectedId(result.trigger.id);
    setName('');
  }, 'Trigger created.');

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading triggers…
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Triggers &amp; Scheduling</h1>
        <p className="text-sm text-muted-foreground">
          Run workflows automatically on a schedule, from a signed webhook,
          or when an event occurs. Automatic runs keep the same human-approval
          and sensitive-tool gates as manual runs.
        </p>
      </div>
      {error && (
        <div role="alert" className="rounded-md border border-destructive/50 bg-destructive/10 px-4 py-3 text-sm">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-md border px-4 py-3 text-sm">{notice}</div>
      )}
      {issuedSecret && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Webhook className="h-4 w-4" /> Webhook secret — shown once
            </CardTitle>
            <CardDescription>
              Store it now; it cannot be shown again. Sign the raw JSON body with
              HMAC-SHA256 and send it as <code>{issuedSecret.signatureHeader}: sha256=&lt;hex&gt;</code>.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2 break-all text-sm">
            <div>Receive URL path: <code>{issuedSecret.webhookPath}</code></div>
            <div>Secret: <code>{issuedSecret.secret}</code></div>
            <Button variant="outline" size="sm" onClick={() => setIssuedSecret(null)}>
              I stored it — hide
            </Button>
          </CardContent>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">New trigger</CardTitle>
            <CardDescription>Attach a trigger to an existing workflow.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="trigger-name">Name</Label>
              <Input id="trigger-name" value={name} onChange={(e) => setName(e.target.value)}
                placeholder="Daily report" />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="trigger-workflow">Workflow</Label>
                <Select id="trigger-workflow" value={workflowId}
                  onChange={(e) => setWorkflowId(e.target.value)}>
                  {workflows.map((w) => (
                    <option key={w.id} value={w.id}>{w.name}</option>
                  ))}
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="trigger-type">Type</Label>
                <Select id="trigger-type" value={type}
                  onChange={(e) => setType(e.target.value as TriggerType)}>
                  {(Object.keys(TYPE_LABELS) as TriggerType[]).map((t) => (
                    <option key={t} value={t}>{TYPE_LABELS[t]}</option>
                  ))}
                </Select>
              </div>
            </div>
            {type === 'schedule' && (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="trigger-cron">Cron expression</Label>
                  <Input id="trigger-cron" value={cronExpression}
                    onChange={(e) => setCronExpression(e.target.value)}
                    placeholder="0 9 * * MON-FRI" />
                  <p className="text-xs text-muted-foreground">
                    minute hour day month weekday — e.g. <code>0 9 * * *</code> daily 09:00.
                  </p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="trigger-zone">Time zone (IANA)</Label>
                  <Select id="trigger-zone" value={timeZone}
                    onChange={(e) => setTimeZone(e.target.value)}>
                    {COMMON_ZONES.map((z) => <option key={z} value={z}>{z}</option>)}
                  </Select>
                </div>
              </div>
            )}
            {type === 'event' && (
              <div className="space-y-2">
                <Label htmlFor="trigger-event">Event type</Label>
                <Input id="trigger-event" value={eventType}
                  onChange={(e) => setEventType(e.target.value)}
                  placeholder="workflow.completed" />
                <p className="text-xs text-muted-foreground">
                  Internal: workflow.completed / workflow.failed, or an external
                  integration event posted to /api/v1/events.
                </p>
                {eventType.trim().startsWith('workflow.') && (
                  <>
                    <Label htmlFor="trigger-source">Source workflow (required for workflow.*)</Label>
                    <Select id="trigger-source"
                      value={sourceWorkflowId === workflowId ? '' : sourceWorkflowId}
                      onChange={(e) => setSourceWorkflowId(e.target.value)}>
                      <option value="">Select source workflow…</option>
                      {workflows.filter((w) => w.id !== workflowId)
                        .map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                    </Select>
                  </>
                )}
              </div>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="trigger-policy">Overlap policy</Label>
                <Select id="trigger-policy" value={concurrencyPolicy}
                  onChange={(e) => setConcurrencyPolicy(
                    e.target.value as WorkflowTrigger['concurrencyPolicy'])}>
                  <option value="skip_if_running">Skip if still running</option>
                  <option value="allow">Allow overlapping runs</option>
                </Select>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="trigger-input">Default workflow input</Label>
              <Textarea id="trigger-input" value={input}
                onChange={(e) => setInput(e.target.value)} rows={2} />
            </div>
            <Button onClick={create} disabled={busy || !name.trim() || !workflowId}>
              <Plus className="mr-2 h-4 w-4" /> Create trigger
            </Button>
            {workflows.length === 0 && (
              <p className="text-sm text-muted-foreground">
                Create a workflow first, then attach triggers to it.
              </p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Zap className="h-4 w-4" /> Triggers
            </CardTitle>
            <CardDescription>{triggers.length} configured in this organization.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {triggers.length === 0 && (
              <p className="text-sm text-muted-foreground">No triggers yet.</p>
            )}
            {triggers.map((trigger) => (
              <div key={trigger.id}
                className={`rounded-md border p-3 ${selectedId === trigger.id ? 'border-primary' : ''}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className="font-medium"
                    onClick={() => setSelectedId(trigger.id)}>
                    {trigger.name}
                  </button>
                  <Badge variant="outline">{TYPE_LABELS[trigger.type]}</Badge>
                  <Badge variant={trigger.enabled ? 'default' : 'secondary'}>
                    {trigger.enabled ? 'enabled' : 'disabled'}
                  </Badge>
                  {trigger.lastStatus && (
                    <Badge variant={statusVariant(trigger.lastStatus)}>{trigger.lastStatus}</Badge>
                  )}
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  Workflow: {workflowName(trigger.workflowId)}
                  {trigger.type === 'schedule' && (
                    <> · <code>{trigger.cronExpression}</code> ({trigger.timeZone})
                      · next: {fmt(trigger.nextRunAt)}</>
                  )}
                  {trigger.type === 'event' && <> · event: <code>{trigger.eventType}</code></>}
                  {trigger.type === 'webhook' && <> · signed webhook (secret never shown)</>}
                  <> · last run: {fmt(trigger.lastRunAt)}</>
                </div>
                {trigger.lastError && (
                  <div className="mt-1 text-xs text-destructive">{trigger.lastError}</div>
                )}
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={busy || !trigger.enabled}
                    title={trigger.enabled ? undefined : 'Enable the trigger before firing'}
                    onClick={() => act(async () => {
                      await fireTrigger(trigger.id);
                    }, 'Firing queued.')}>
                    <Play className="mr-1 h-3 w-3" /> Fire now
                  </Button>
                  <Button size="sm" variant="outline" disabled={busy}
                    onClick={() => act(async () => {
                      await updateTrigger(trigger.id, { enabled: !trigger.enabled });
                    })}>
                    {trigger.enabled ? 'Disable' : 'Enable'}
                  </Button>
                  {trigger.type === 'webhook' && (
                    <Button size="sm" variant="outline" disabled={busy}
                      onClick={() => act(async () => {
                        setIssuedSecret(await rotateWebhookSecret(trigger.id));
                      }, 'Webhook credentials rotated; old ones no longer work.')}>
                      <RotateCcw className="mr-1 h-3 w-3" /> Rotate secret
                    </Button>
                  )}
                  <Button size="sm" variant="outline" disabled={busy}
                    onClick={() => act(async () => { await deleteTrigger(trigger.id); })}>
                    <Trash2 className="mr-1 h-3 w-3" /> Delete
                  </Button>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <CalendarClock className="h-4 w-4" /> Run history
            </CardTitle>
            <CardDescription>
              {selectedId ? 'Jobs for the selected trigger.' : 'Select a trigger to see its jobs.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {jobs.length === 0 && (
              <p className="text-sm text-muted-foreground">No jobs yet.</p>
            )}
            {jobs.map((job) => (
              <div key={job.id} className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-sm">
                <Badge variant={statusVariant(job.status)}>{job.status}</Badge>
                <span className="text-muted-foreground">{job.source}</span>
                <span>{fmt(job.createdAt)}</span>
                <span className="text-muted-foreground">
                  attempts {job.attempts}/{job.maxAttempts}
                </span>
                {job.lastError && <span className="text-destructive">{job.lastError}</span>}
                {['dead_letter', 'failed', 'skipped', 'cancelled'].includes(job.status) && (
                  <Button size="sm" variant="outline"
                    disabled={busy
                      || triggers.find((t) => t.id === selectedId)?.enabled === false}
                    title={triggers.find((t) => t.id === selectedId)?.enabled === false
                      ? 'Enable the trigger before retrying' : undefined}
                    onClick={() => act(async () => { await retryTriggerJob(job.id); },
                      'Job re-queued.')}>
                    Retry
                  </Button>
                )}
                {job.status === 'queued' && (
                  <Button size="sm" variant="outline" disabled={busy}
                    onClick={() => act(async () => { await cancelTriggerJob(job.id); })}>
                    Cancel
                  </Button>
                )}
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Event log</CardTitle>
            <CardDescription>Recent events dispatched in this organization.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {events.length === 0 && (
              <p className="text-sm text-muted-foreground">No events yet.</p>
            )}
            {events.map((event) => (
              <div key={event.id} className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-sm">
                <code>{event.type}</code>
                <Badge variant={statusVariant(event.status)}>{event.status}</Badge>
                <span className="text-muted-foreground">{fmt(event.createdAt)}</span>
                <span className="text-muted-foreground">
                  {event.matchedTriggerIds.length} trigger(s), {event.jobIds.length} job(s)
                </span>
                {event.error && <span className="text-destructive">{event.error}</span>}
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
