import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input, Label, Select, Textarea } from './ui/input';
import { listKnowledgeBases, listProviders, listTools } from '../lib/api';
import { errorMessage, providerLabel } from '../lib/format';
import {
  DEFAULT_AGENT_TOOL_NAMES,
  type Agent,
  type AgentInput,
  type AgentStatus,
  type KnowledgeBase,
  type ProviderInfo,
  type ProviderName,
  type ToolInfo,
} from '../lib/types';

interface AgentFormProps {
  /** Existing agent when editing; undefined when creating. */
  agent?: Agent;
  onSubmit: (input: AgentInput) => Promise<void>;
  onCancel: () => void;
}

type FieldErrors = Partial<Record<keyof AgentInput, string>>;

const LIMITS = {
  name: 120,
  description: 2000,
  instructions: 8000,
  temperatureMin: 0,
  temperatureMax: 2,
  maxOutputTokensMin: 1,
  maxOutputTokensMax: 8192,
};

/**
 * Create/edit agent form. Provider and model choices come from
 * GET /providers (with each provider's real configured state) — the model
 * list is never hard-coded in the browser.
 */
export function AgentForm({ agent, onSubmit, onCancel }: AgentFormProps) {
  const [providers, setProviders] = useState<ProviderInfo[] | null>(null);
  const [providersError, setProvidersError] = useState<string | null>(null);

  const [name, setName] = useState(agent?.name ?? '');
  const [description, setDescription] = useState(agent?.description ?? '');
  const [instructions, setInstructions] = useState(agent?.instructions ?? '');
  const [provider, setProvider] = useState<ProviderName | ''>(agent?.provider ?? '');
  const [model, setModel] = useState(agent?.model ?? '');
  const [temperature, setTemperature] = useState(String(agent?.temperature ?? 0.7));
  const [maxOutputTokens, setMaxOutputTokens] = useState(String(agent?.maxOutputTokens ?? 1024));
  const [status, setStatus] = useState<AgentStatus>(agent?.status ?? 'active');
  const [memoryEnabled, setMemoryEnabled] = useState(agent?.memoryEnabled ?? true);
  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBase[]>([]);
  const [knowledgeBaseIds, setKnowledgeBaseIds] = useState<string[]>(agent?.knowledgeBaseIds ?? []);
  const [tools, setTools] = useState<ToolInfo[] | null>(null);
  const [toolsError, setToolsError] = useState<string | null>(null);
  // A new agent starts with the safe built-in tools; editing keeps the
  // agent's current selection exactly.
  const [toolNames, setToolNames] = useState<string[]>(
    agent?.toolNames ?? [...DEFAULT_AGENT_TOOL_NAMES],
  );

  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    listProviders()
      .then((result) => {
        if (cancelled) return;
        setProviders(result);
        // Default a new agent to the first configured provider (else the
        // first listed) and that provider's default model.
        if (!agent) {
          const preferred = result.find((p) => p.configured) ?? result[0];
          if (preferred) {
            setProvider((current) => current || preferred.name);
            setModel((current) => current || preferred.defaultModel || preferred.models[0] || '');
          }
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) setProvidersError(errorMessage(cause, 'Could not load providers.'));
      });
    listKnowledgeBases()
      .then((result) => { if (!cancelled) setKnowledgeBases(result.items); })
      .catch(() => { /* KB linking is optional; the Knowledge page surfaces errors. */ });
    listTools()
      .then((result) => { if (!cancelled) setTools(result); })
      .catch((cause: unknown) => {
        if (!cancelled) setToolsError(errorMessage(cause, 'Could not load tools.'));
      });
    return () => {
      cancelled = true;
    };
  }, [agent]);

  const selectedProvider = useMemo(
    () => providers?.find((p) => p.name === provider) ?? null,
    [providers, provider],
  );

  const onProviderChange = (next: ProviderName) => {
    setProvider(next);
    const info = providers?.find((p) => p.name === next);
    if (info) setModel(info.defaultModel || info.models[0] || '');
  };

  const validate = (): AgentInput | null => {
    const errors: FieldErrors = {};
    const trimmedName = name.trim();
    if (!trimmedName) errors.name = 'Give the agent a name.';
    else if (trimmedName.length > LIMITS.name)
      errors.name = `Name must be ${LIMITS.name} characters or fewer.`;
    if (description.trim().length > LIMITS.description)
      errors.description = `Description must be ${LIMITS.description} characters or fewer.`;
    if (!instructions.trim()) errors.instructions = 'Instructions tell the agent how to behave — they are required.';
    else if (instructions.trim().length > LIMITS.instructions)
      errors.instructions = `Instructions must be ${LIMITS.instructions.toLocaleString()} characters or fewer.`;
    if (!provider) errors.provider = 'Choose a provider.';
    if (!model) errors.model = 'Choose a model.';
    else if (selectedProvider && selectedProvider.models.length > 0 && !selectedProvider.models.includes(model))
      errors.model = 'Choose one of the supported models for this provider.';

    const temperatureValue = Number(temperature);
    if (temperature.trim() === '' || Number.isNaN(temperatureValue))
      errors.temperature = 'Enter a number.';
    else if (temperatureValue < LIMITS.temperatureMin || temperatureValue > LIMITS.temperatureMax)
      errors.temperature = `Temperature must be between ${LIMITS.temperatureMin} and ${LIMITS.temperatureMax}.`;

    const tokensValue = Number(maxOutputTokens);
    if (maxOutputTokens.trim() === '' || !Number.isInteger(tokensValue))
      errors.maxOutputTokens = 'Enter a whole number.';
    else if (tokensValue < LIMITS.maxOutputTokensMin || tokensValue > LIMITS.maxOutputTokensMax)
      errors.maxOutputTokens = `Max output tokens must be between ${LIMITS.maxOutputTokensMin} and ${LIMITS.maxOutputTokensMax.toLocaleString()}.`;

    setFieldErrors(errors);
    if (Object.keys(errors).length > 0 || !provider) return null;
    return {
      name: trimmedName,
      description: description.trim(),
      instructions: instructions.trim(),
      provider,
      model,
      temperature: temperatureValue,
      maxOutputTokens: tokensValue,
      status,
      memoryEnabled,
      knowledgeBaseIds,
      toolNames,
    };
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    const input = validate();
    if (!input) return;
    setSubmitting(true);
    try {
      await onSubmit(input);
    } catch (cause) {
      setFormError(errorMessage(cause, 'Could not save the agent. Please try again.'));
    } finally {
      setSubmitting(false);
    }
  };

  const errorFor = (id: keyof AgentInput) =>
    fieldErrors[id] ? (
      <p id={`${id}-error`} role="alert" className="text-sm text-destructive">
        {fieldErrors[id]}
      </p>
    ) : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{agent ? `Edit ${agent.name}` : 'Create agent'}</CardTitle>
        <CardDescription>
          {agent
            ? 'Changes apply to new conversations immediately.'
            : 'Pick a provider and model, then describe how the agent should behave.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} noValidate className="space-y-5">
          <div className="space-y-2">
            <Label htmlFor="name">Name</Label>
            <Input
              id="name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              aria-invalid={Boolean(fieldErrors.name)}
              aria-describedby={fieldErrors.name ? 'name-error' : undefined}
              placeholder="Support assistant"
              maxLength={LIMITS.name + 20}
            />
            {errorFor('name')}
          </div>

          <div className="space-y-2">
            <Label htmlFor="description">Description</Label>
            <Textarea
              id="description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              aria-invalid={Boolean(fieldErrors.description)}
              aria-describedby={fieldErrors.description ? 'description-error' : undefined}
              placeholder="What is this agent for? (shown in the agents list)"
              rows={2}
            />
            {errorFor('description')}
          </div>

          <div className="space-y-2">
            <Label htmlFor="instructions">Instructions</Label>
            <Textarea
              id="instructions"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              aria-invalid={Boolean(fieldErrors.instructions)}
              aria-describedby={fieldErrors.instructions ? 'instructions-error' : undefined}
              placeholder="You are a helpful support assistant. Answer concisely and…"
              rows={6}
            />
            {errorFor('instructions')}
          </div>

          {providersError && (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              Could not load providers: {providersError}
            </p>
          )}

          <div className="grid gap-5 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="provider">Provider</Label>
              <Select
                id="provider"
                value={provider}
                onChange={(e) => onProviderChange(e.target.value as ProviderName)}
                aria-invalid={Boolean(fieldErrors.provider)}
                aria-describedby={fieldErrors.provider ? 'provider-error' : undefined}
                disabled={providers === null && !providersError}
              >
                {provider === '' && <option value="">Loading providers…</option>}
                {(providers ?? []).map((info) => (
                  <option key={info.name} value={info.name}>
                    {providerLabel(info.name)} — {info.configured ? 'configured' : 'not configured'}
                  </option>
                ))}
                {/* Keep the agent's current provider selectable even if the
                    providers request failed while editing. */}
                {agent && providers === null && (
                  <option value={agent.provider}>{providerLabel(agent.provider)}</option>
                )}
              </Select>
              {selectedProvider && (
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  {selectedProvider.configured ? (
                    <Badge variant="success">Configured on server</Badge>
                  ) : (
                    <Badge variant="warning">Not configured on server</Badge>
                  )}
                </p>
              )}
              {errorFor('provider')}
            </div>

            <div className="space-y-2">
              <Label htmlFor="model">Model</Label>
              <Select
                id="model"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                aria-invalid={Boolean(fieldErrors.model)}
                aria-describedby={fieldErrors.model ? 'model-error' : undefined}
                disabled={!selectedProvider || selectedProvider.models.length === 0}
              >
                {model === '' && <option value="">Select a model</option>}
                {(selectedProvider?.models ?? []).map((supported) => (
                  <option key={supported} value={supported}>
                    {supported}
                    {supported === selectedProvider?.defaultModel ? ' (default)' : ''}
                  </option>
                ))}
                {agent && providers === null && <option value={agent.model}>{agent.model}</option>}
              </Select>
              {selectedProvider && selectedProvider.models.length === 0 && (
                <p className="text-xs text-warning">This provider reports no supported models.</p>
              )}
              {errorFor('model')}
            </div>

            <div className="space-y-2">
              <Label htmlFor="temperature">Temperature</Label>
              <Input
                id="temperature"
                type="number"
                inputMode="decimal"
                min={LIMITS.temperatureMin}
                max={LIMITS.temperatureMax}
                step={0.1}
                value={temperature}
                onChange={(e) => setTemperature(e.target.value)}
                aria-invalid={Boolean(fieldErrors.temperature)}
                aria-describedby={fieldErrors.temperature ? 'temperature-error' : 'temperature-hint'}
              />
              <p id="temperature-hint" className="text-xs text-muted-foreground">
                0 is focused and deterministic, 2 is most varied.
              </p>
              {errorFor('temperature')}
            </div>

            <div className="space-y-2">
              <Label htmlFor="maxOutputTokens">Max output tokens</Label>
              <Input
                id="maxOutputTokens"
                type="number"
                inputMode="numeric"
                min={LIMITS.maxOutputTokensMin}
                max={LIMITS.maxOutputTokensMax}
                step={1}
                value={maxOutputTokens}
                onChange={(e) => setMaxOutputTokens(e.target.value)}
                aria-invalid={Boolean(fieldErrors.maxOutputTokens)}
                aria-describedby={fieldErrors.maxOutputTokens ? 'maxOutputTokens-error' : undefined}
              />
              {errorFor('maxOutputTokens')}
            </div>

            <div className="space-y-2">
              <Label htmlFor="status">Status</Label>
              <Select
                id="status"
                value={status}
                onChange={(e) => setStatus(e.target.value as AgentStatus)}
              >
                <option value="active">Active</option>
                <option value="disabled">Disabled</option>
              </Select>
              <p className="text-xs text-muted-foreground">
                Disabled agents cannot start or continue conversations.
              </p>
            </div>
          </div>

          <div className="space-y-3 rounded-md border px-3 py-3">
            <label className="flex items-start gap-2.5 text-sm">
              <input
                type="checkbox"
                className="mt-0.5 size-4"
                checked={memoryEnabled}
                onChange={(e) => setMemoryEnabled(e.target.checked)}
              />
              <span>
                <span className="font-medium">Long-term memory</span>
                <span className="block text-xs text-muted-foreground">
                  Recall relevant facts about the user across conversations and store explicit new ones.
                </span>
              </span>
            </label>
            <div className="space-y-1.5">
              <p className="text-sm font-medium">Knowledge bases (RAG)</p>
              {knowledgeBases.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No knowledge bases yet — create one in the Knowledge section, then link it here.
                </p>
              ) : (
                knowledgeBases.map((kb) => (
                  <label key={kb.id} className="flex items-center gap-2.5 text-sm">
                    <input
                      type="checkbox"
                      className="size-4"
                      checked={knowledgeBaseIds.includes(kb.id)}
                      onChange={(e) => setKnowledgeBaseIds((current) =>
                        e.target.checked ? [...current, kb.id] : current.filter((id) => id !== kb.id))}
                    />
                    <span>{kb.name} <span className="text-xs text-muted-foreground">({kb.documentCount} documents)</span></span>
                  </label>
                ))
              )}
            </div>
          </div>

          <div className="space-y-2 rounded-md border px-3 py-3">
            <p className="text-sm font-medium">Tools</p>
            <p className="text-xs text-muted-foreground">
              Tools this agent may call while replying. Sensitive tools always ask for your
              approval in chat before they run.
            </p>
            {tools === null && !toolsError && (
              <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" aria-hidden /> Loading tools…
              </p>
            )}
            {toolsError && (
              <p role="alert" className="text-sm text-destructive">
                Could not load tools: {toolsError} The current selection is kept as-is.
              </p>
            )}
            {tools !== null && tools.length === 0 && (
              <p className="text-xs text-muted-foreground">No tools are available yet.</p>
            )}
            {(tools ?? []).map((tool) => {
              const checked = toolNames.includes(tool.name);
              const unavailableReason = !tool.configured
                ? tool.configurationHint ?? 'Not configured on the server.'
                : !tool.orgEnabled
                  ? 'Disabled for this organization — an owner or admin can enable it in Tools.'
                  : null;
              return (
                <label key={tool.name} className="flex items-start gap-2.5 text-sm">
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0"
                    checked={checked}
                    // Unavailable tools cannot be newly selected; one that is
                    // already selected stays uncheckable so it can be removed.
                    disabled={unavailableReason !== null && !checked}
                    onChange={(e) => setToolNames((current) =>
                      e.target.checked
                        ? [...current, tool.name]
                        : current.filter((name) => name !== tool.name))}
                  />
                  <span className="min-w-0">
                    <span className="flex flex-wrap items-center gap-2 font-medium">
                      {tool.title}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs font-normal text-muted-foreground">
                        {tool.name}
                      </code>
                      {tool.sensitive && <Badge variant="warning">Sensitive</Badge>}
                      {tool.defaultEnabledForAgent && <Badge variant="outline">Default</Badge>}
                    </span>
                    <span className="block text-xs text-muted-foreground">{tool.description}</span>
                    {unavailableReason && (
                      <span className="block text-xs text-warning">
                        {unavailableReason}
                        {checked ? ' It is currently selected — uncheck to remove it.' : ''}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>

          {selectedProvider && !selectedProvider.configured && (
            <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span>
                {providerLabel(selectedProvider.name)} is not configured on the server yet. You can
                save this agent, but it cannot reply until an API key is configured server-side.
              </span>
            </p>
          )}

          {formError && (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {formError}
            </p>
          )}

          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button type="button" variant="outline" onClick={onCancel} disabled={submitting}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting && <Loader2 className="animate-spin" aria-hidden />}
              {agent ? 'Save changes' : 'Create agent'}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
