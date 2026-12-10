import {
  Bot,
  BrainCircuit,
  LayoutDashboard,
  Library,
  Settings,
  Workflow,
  Wrench,
  type LucideIcon,
} from 'lucide-react';

export type SectionId =
  | 'overview'
  | 'agents'
  | 'workflows'
  | 'knowledge'
  | 'tools'
  | 'memory'
  | 'settings';

/** Honest availability label shown until a section is actually built. */
export type SectionStatus = 'Not configured yet' | 'Coming in next phase';

export interface Section {
  id: SectionId;
  label: string;
  icon: LucideIcon;
  tagline: string;
  description: string;
  status: SectionStatus;
  /** What this section will do once implemented. No placeholder data. */
  upcoming: string[];
}

export const SECTIONS: Section[] = [
  {
    id: 'overview',
    label: 'Overview',
    icon: LayoutDashboard,
    tagline: 'Platform status at a glance',
    description:
      'The home of your AgentFlow workspace: live API connectivity and the state of every building block.',
    status: 'Not configured yet',
    upcoming: [
      'Workspace summary once agents exist',
      'Recent runs and activity once execution ships',
    ],
  },
  {
    id: 'agents',
    label: 'Agents',
    icon: Bot,
    tagline: 'Create and manage AI agents',
    description:
      'Agents are the core of AgentFlow: each one pairs an LLM with instructions, tools, knowledge and memory, scoped to your organization.',
    status: 'Coming in next phase',
    upcoming: [
      'Create an agent and pick its LLM provider and model (Claude, OpenAI or Gemini)',
      'Edit system instructions and generation settings',
      'Chat with an agent and inspect its runs',
      'Per-organization isolation: agents are never shared across workspaces',
    ],
  },
  {
    id: 'workflows',
    label: 'Workflows',
    icon: Workflow,
    tagline: 'Automate multi-step agent tasks',
    description:
      'Workflows chain agents and tools into repeatable automations, orchestrated as graphs so steps can branch, retry and wait for input.',
    status: 'Coming in next phase',
    upcoming: [
      'Visual, graph-based workflow definitions (LangGraph)',
      'Triggers: manual, scheduled and webhook',
      'Run history with step-by-step traces',
    ],
  },
  {
    id: 'knowledge',
    label: 'Knowledge (RAG)',
    icon: Library,
    tagline: 'Ground agents in your documents',
    description:
      'Upload documents and let agents answer from them with retrieval-augmented generation instead of guessing.',
    status: 'Coming in next phase',
    upcoming: [
      'Document upload and indexing per organization',
      'Embeddings and vector search wired into agent prompts',
      'Source citations in agent answers',
    ],
  },
  {
    id: 'tools',
    label: 'Tools',
    icon: Wrench,
    tagline: 'Connect agents to external systems',
    description:
      'Tools give agents hands: APIs, databases and services they can call during a run, under your control.',
    status: 'Coming in next phase',
    upcoming: [
      'Register HTTP/API tools with typed inputs',
      'Attach tools to individual agents',
      'Approve or restrict sensitive tool calls',
    ],
  },
  {
    id: 'memory',
    label: 'Memory',
    icon: BrainCircuit,
    tagline: 'What your agents remember',
    description:
      'Memory lets agents keep context across conversations instead of starting from zero every time.',
    status: 'Coming in next phase',
    upcoming: [
      'Conversation history per agent and user',
      'Long-term facts extracted and stored per organization',
      'Inspect and delete anything an agent has stored',
    ],
  },
  {
    id: 'settings',
    label: 'Settings',
    icon: Settings,
    tagline: 'Workspace and provider configuration',
    description:
      'Organization settings, members and LLM provider configuration. Provider API keys live on the server only — they are never stored in the browser.',
    status: 'Not configured yet',
    upcoming: [
      'Organization profile and member management',
      'LLM provider status (configured server-side via environment)',
      'API keys for programmatic access',
    ],
  },
];

export function getSection(id: SectionId): Section {
  const section = SECTIONS.find((s) => s.id === id);
  if (!section) throw new Error(`Unknown section: ${id}`);
  return section;
}
