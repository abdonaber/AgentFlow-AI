import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { BrainCircuit, Loader2, Plus, Trash2 } from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Label, Select, Textarea } from '../components/ui/input';
import { createMemory, deleteMemory, listAgents, listMemories, updateAgent } from '../lib/api';
import { errorMessage, formatDateTime } from '../lib/format';
import type { Agent, MemoryEntry } from '../lib/types';

/** Long-term memory: per agent, private to you. Inspect, add, delete, and
 *  toggle memory per agent. Secrets are refused by the server. */
export function MemoryPage() {
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [agentId, setAgentId] = useState<string>('');
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  const agent = agents?.find((a) => a.id === agentId) ?? null;

  const loadMemories = useCallback(async (id: string) => {
    try {
      setMemories(await listMemories(id));
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause, 'Could not load memories.'));
    }
  }, []);

  useEffect(() => {
    listAgents({ limit: 100 })
      .then((result) => {
        setAgents(result.items);
        if (result.items[0]) setAgentId(result.items[0].id);
      })
      .catch((cause: unknown) => setError(errorMessage(cause, 'Could not load agents.')));
  }, []);

  useEffect(() => {
    if (agentId) void loadMemories(agentId);
  }, [agentId, loadMemories]);

  const onAdd = async (event: FormEvent) => {
    event.preventDefault();
    if (!agentId || !draft.trim()) return;
    setSaving(true);
    try {
      await createMemory(agentId, draft.trim());
      setDraft('');
      await loadMemories(agentId);
    } catch (cause) {
      setError(errorMessage(cause, 'Could not save the memory.'));
    } finally {
      setSaving(false);
    }
  };

  const toggleMemory = async () => {
    if (!agent) return;
    try {
      const updated = await updateAgent(agent.id, { memoryEnabled: !agent.memoryEnabled });
      setAgents((current) => current?.map((a) => (a.id === updated.id ? updated : a)) ?? current);
    } catch (cause) {
      setError(errorMessage(cause, 'Could not update the agent.'));
    }
  };

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      <header className="space-y-2">
        <h1 className="flex items-center gap-3 text-2xl font-bold tracking-tight sm:text-3xl">
          <BrainCircuit className="size-7 text-primary" aria-hidden /> Memory
        </h1>
        <p className="text-base text-muted-foreground">
          Long-term facts each agent remembers about you across conversations.
          Private to you, scoped to the agent, and deletable at any time.
        </p>
      </header>

      {error && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      {agents === null && !error && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Loading agents…
        </p>
      )}
      {agents !== null && agents.length === 0 && (
        <p className="text-sm text-muted-foreground">Create an agent first — memories belong to an agent.</p>
      )}

      {agents !== null && agents.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Agent memories</CardTitle>
            <CardDescription>
              Relevant memories are recalled into the agent context automatically.
              Explicit facts you share (“my name is…”, “remember that…”) are stored too.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-56 flex-1 space-y-1.5">
                <Label htmlFor="memory-agent">Agent</Label>
                <Select id="memory-agent" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>{a.name}</option>
                  ))}
                </Select>
              </div>
              {agent && (
                <Button type="button" variant="outline" onClick={() => void toggleMemory()}>
                  Memory: {agent.memoryEnabled ? 'On' : 'Off'} — turn {agent.memoryEnabled ? 'off' : 'on'}
                </Button>
              )}
            </div>

            <form onSubmit={(e) => void onAdd(e)} className="flex flex-col gap-2 sm:flex-row">
              <div className="flex-1 space-y-1.5">
                <Label htmlFor="memory-draft">Add a memory</Label>
                <Textarea
                  id="memory-draft"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder="e.g. Prefers answers in Arabic, short and direct"
                  rows={2}
                  maxLength={1000}
                />
              </div>
              <div className="flex items-end">
                <Button type="submit" disabled={saving || !draft.trim()}>
                  {saving ? <Loader2 className="animate-spin" aria-hidden /> : <Plus aria-hidden />}
                  Save memory
                </Button>
              </div>
            </form>

            {memories.length === 0 && (
              <p className="text-sm text-muted-foreground">No memories stored for this agent yet.</p>
            )}
            <ul className="space-y-2">
              {memories.map((memory) => (
                <li key={memory.id} className="flex flex-wrap items-center gap-3 rounded-md border px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm">{memory.content}</p>
                    <p className="text-xs text-muted-foreground">{formatDateTime(memory.createdAt)}</p>
                  </div>
                  <Badge variant={memory.source === 'manual' ? 'default' : 'secondary'}>{memory.source}</Badge>
                  <Button
                    type="button" variant="outline" size="sm"
                    aria-label="Delete this memory"
                    onClick={() => void deleteMemory(agentId, memory.id).then(() => loadMemories(agentId))}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
