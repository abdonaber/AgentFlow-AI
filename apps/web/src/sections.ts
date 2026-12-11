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

/** Honest availability label: built sections say so, the rest say when. */
export type SectionStatus = 'Available' | 'Coming in a later phase';

export interface Section {
  id: SectionId;
  label: string;
  icon: LucideIcon;
  tagline: string;
  description: string;
  status: SectionStatus;
  /** For unbuilt sections: what will live here. No placeholder data. */
  upcoming: string[];
}

export const SECTIONS: Section[] = [
  {
    id: 'overview',
    label: 'Overview',
    icon: LayoutDashboard,
    tagline: 'Platform status at a glance',
    description:
      'The home of your AgentFlow workspace: live API connectivity, real agent counts and provider status.',
    status: 'Available',
    upcoming: [],
  },
  {
    id: 'agents',
    label: 'Agents',
    icon: Bot,
    tagline: 'Create and manage AI agents',
    description:
      'Agents are the core of AgentFlow: each one pairs an LLM provider and model with instructions, scoped to your organization. Chat with them in real time with streaming replies.',
    status: 'Available',
    upcoming: [],
  },
  {
    id: 'workflows',
    label: 'Workflows',
    icon: Workflow,
    tagline: 'Automate multi-step agent tasks',
    description:
      'Workflows chain agents and tools into repeatable automations, orchestrated as graphs so steps can branch, retry and wait for input.',
    status: 'Coming in a later phase',
    upcoming: [
      'Visual, graph-based workflow definitions',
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
      'Upload PDF, TXT and DOCX documents and let agents answer from them with retrieval-augmented generation and source citations instead of guessing.',
    status: 'Available',
    upcoming: [],
  },
  {
    id: 'tools',
    label: 'Tools',
    icon: Wrench,
    tagline: 'Connect agents to external systems',
    description:
      'Tools give agents hands: APIs, databases and services they can call during a run, under your control.',
    status: 'Coming in a later phase',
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
      'Long-term facts each agent remembers about you across conversations — inspect, add, delete, or switch memory off per agent.',
    status: 'Available',
    upcoming: [],
  },
  {
    id: 'settings',
    label: 'Settings',
    icon: Settings,
    tagline: 'Workspace and provider configuration',
    description:
      'Your account, organizations and LLM provider configuration. Provider API keys live on the server only — they are never stored in the browser.',
    status: 'Available',
    upcoming: [],
  },
];

export function getSection(id: SectionId): Section {
  const section = SECTIONS.find((s) => s.id === id);
  if (!section) throw new Error(`Unknown section: ${id}`);
  return section;
}
